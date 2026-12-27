// On-demand per-page two-hop NOSTR relay pull (Tier 1) and opt-in
// Live Open-Web Discovery safety gate (Tier 2).
//
// Pure orchestration: takes an injected `queryRelays(filter, relays, timeoutMs)`
// callback (implemented in background/ via NostrClient, keeping nostr-client.js
// strictly inside src/background/ per structure-guards Rule 1/2).
//
// Two-hop resolution for any URL:
//   Hop 1 — URL / Video ID match (`#r` + `#i`) for articles, claims,
//           assessments, cross-claim links, forensic findings, verdicts,
//           integrity findings, audits, and NIP-32 labels.
//   Hop 2 — Follow discovered article hashes (`#x` -> CaseBriefs 30068,
//           Audits 30056/30057, Extractions 30070), discovered claim
//           coordinates (`#a` -> judgments/links that omitted `r`),
//           paired counterpart 30040 claims referenced by 30055 edges
//           (so contradicting court-testimony quotes render immediately!),
//           and kind-0 author profiles.

import { replaceableKey } from '../nostr-events.js';
import { widenRelays } from '../network-feed.js';
import { extractRawMirrorTarget } from '../url-identity.js';
import { CASE_BRIEF_MARKER } from '../corpus-publish.js';
import { ENTITY_PAGE_MARKER } from '../entity-page-publish.js';
import { exactWebDiscoveryKey, discoveryUrlKey, discoveryUrlCandidates, eventMatchesPageUrls } from './anchor-resolve.js';

export const HOP1_URL_KINDS = Object.freeze([
    30023, 30040, 30054, 30055,
    30056, 30057, 30062, 30063, 30064, 30072, 30073, 1985
]);
export const HOP1_NIP73_KINDS = Object.freeze([30023, 30040, 30054, 30055, 30056, 30057, 30062, 30063, 30064, 30072, 30073]);
export const HOP2_HASH_KINDS = Object.freeze([30056, 30057, 30058, 30068, 30070, 30072, 30073]);
export const HOP2_CLAIM_KINDS = Object.freeze([30054, 30055, 30061, 30063, 30064, 1985]);

const HEX64_RE = /^[0-9a-f]{64}$/i;
const COORD_30040_RE = /^30040:([0-9a-f]{64}):(.+)$/i;
const MAX_WRAPPER_DEPTH = 3;
const HASH_SEED_ATOM_KINDS = new Set([30040, 30072, 30073]);

// Default sensitive host suffixes never auto-queried in Tier 2 Live Discovery.
export const DEFAULT_DISCOVERY_BLOCKLIST = Object.freeze([
    'localhost',
    'mail.google.com',
    'docs.google.com',
    'drive.google.com',
    'outlook.live.com',
    'outlook.office.com',
    'icloud.com',
    'chase.com',
    'bankofamerica.com',
    'wellsfargo.com',
    'fidelity.com',
    'schwab.com',
    'paypal.com',
    'stripe.com',
    'mychart.org'
]);

function isPrivateOrLocalIp(host) {
    const h = host.replace(/^\[|\]$/g, '').toLowerCase();
    if (!h) return true;
    if (h === 'localhost' || h === '::1' || h === '0.0.0.0') return true;
    if (/^fe[89ab][0-9a-f]:/.test(h) || /^f[cd][0-9a-f]{2}:/.test(h)) return true;
    if (/^::ffff:/.test(h)) return isPrivateOrLocalIp(h.slice(7));
    const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
    if (!ipv4) return false;
    const [a, b] = [Number(ipv4[1]), Number(ipv4[2])];
    if (a === 10 || a === 127 || a === 0) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    return false;
}

// eslint-disable-next-line no-control-regex
const BLOCKLIST_HOST_RE = /^(?:\*\.)?[^\s*/:?#\\@\x00-\x1f\x7f]+$/;
const EMBEDDED_DIR_RE = /%23(?:(?!%23)[^?#&])*?(?:%3a|:)(?:%7e|~)(?:%3a|:)[^#&]*/i;

function normalizeBlocklistHost(raw) {
    const t = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
    if (!t || !BLOCKLIST_HOST_RE.test(t)) return '';
    try {
        const u = new URL(`https://${t.replace(/^\*\./, '')}`);
        if (u.pathname !== '/' || u.port || u.username || u.password) return '';
        const h = u.hostname.toLowerCase().replace(/\.$/, '');
        return (!h || h.includes('*') || h.startsWith('.') || h.endsWith('.') || h.includes('..')) ? '' : h;
    } catch (_) { return ''; }
}

export const isValidDiscoveryBlocklist = (list) => Array.isArray(list) && list.every((e) => !!normalizeBlocklistHost(e));

function decodeEmbeddedTarget(rawTarget) {
    let cur = String(rawTarget || '').trim();
    for (let i = 0; i < 2 && /^https?%3a/i.test(cur); i++) {
        try { cur = decodeURIComponent(cur); } catch (_) { break; }
    }
    return !cur ? '' : (/^[a-z][a-z0-9+.-]*:/i.test(cur) ? cur : `https://${cur.replace(/^\/+/, '')}`);
}

function stripMirrorDirective(inner) {
    const h = inner.indexOf('#'), base = h === -1 ? inner : inner.slice(0, h), m = EMBEDDED_DIR_RE.exec(base);
    if (!m) return h === -1 ? null : base;
    const q = base.indexOf('?'), tail = base.slice(m.index + m[0].length);
    return (q !== -1 && m.index > q && tail.startsWith('&') && !/^&text=/i.test(tail)) ? base.slice(0, m.index) + tail : base.slice(0, m.index);
}

// Clean validated mirror wrappers carrying fragments/text directives before expansion; ordinary %23 stays data.
function mirrorDiscoverySource(rawUrl) {
    let inner = rawUrl, hasFragment = false;
    for (let depth = 0; depth < MAX_WRAPPER_DEPTH; depth++) {
        const target = extractRawMirrorTarget(inner)?.target;
        if (!target) break;
        inner = decodeEmbeddedTarget(target);
        if (stripMirrorDirective(inner) !== null) hasFragment = true;
    }
    return hasFragment ? (stripMirrorDirective(inner) ?? inner) : rawUrl;
}

function dedupeReplaceableDeterministic(events) {
    const best = new Map(), out = [], emitted = new Set();
    for (const ev of events || []) {
        const key = ev ? replaceableKey(ev) : null;
        if (key === null) continue;
        const s = best.get(key), evTs = ev.created_at || 0, sTs = s ? (s.created_at || 0) : -Infinity;
        if (!s || evTs > sTs || (evTs === sTs && String(ev.id || '').toLowerCase() < String(s.id || '').toLowerCase())) best.set(key, ev);
    }
    for (const ev of events || []) {
        if (!ev) continue;
        const key = replaceableKey(ev);
        if (key === null) out.push(ev);
        else if (!emitted.has(key) && best.get(key) === ev) { out.push(ev); emitted.add(key); }
    }
    return out;
}

/**
 * Tier 2 opt-in Live Open-Web Discovery URL safety gate.
 * Strictly admits public `https://` pages without embedded credentials,
 * non-local hosts, and outside the default + user-configured blocklist.
 */
export function isSafeForLiveDiscovery(rawUrl, userBlocklist = [], _depth = 0) {
    if (typeof rawUrl !== 'string' || !rawUrl) return false;
    if (!isValidDiscoveryBlocklist(userBlocklist)) return false;
    let u;
    try { u = new URL(rawUrl); } catch (_) { return false; }
    if (u.protocol !== 'https:') return false;
    if (u.username || u.password) return false;
    const host = u.hostname.toLowerCase().replace(/\.+$/, '');
    if (!host || !host.includes('.')) return false;
    if (isPrivateOrLocalIp(host)) return false;
    if (/\.(?:local|internal|lan|home|arpa|onion)$/i.test(host)) return false;

    const blocked = [...DEFAULT_DISCOVERY_BLOCKLIST, ...(Array.isArray(userBlocklist) ? userBlocklist : [])];
    for (const raw of blocked) {
        const entry = normalizeBlocklistHost(raw);
        if (!entry) continue;
        if (host === entry || host.endsWith('.' + entry)) return false;
    }

    const mirrorInfo = extractRawMirrorTarget(rawUrl);
    if (mirrorInfo && mirrorInfo.hasWrapperPath) {
        if (_depth >= MAX_WRAPPER_DEPTH || !mirrorInfo.target) return false;
        const innerUrl = decodeEmbeddedTarget(mirrorInfo.target);
        if (!innerUrl || innerUrl === rawUrl || !isSafeForLiveDiscovery(innerUrl, userBlocklist, _depth + 1)) return false;
    }
    return true;
}

/** Validate base URL, canonicalHref, and raw aliases before expansion; re-validate and strip embedded mirror fragments after. */
export function safeLiveDiscoveryCandidates(url, userBlocklist = [], { canonicalHref = null, includeWwwToggle = true, rawAliases = [], extraCandidates = [] } = {}) {
    if (!isSafeForLiveDiscovery(url, userBlocklist)) return [];
    let safeCanonical = null, cleanedCanonical = null;
    if (typeof canonicalHref === 'string' && canonicalHref) {
        try {
            const base = new URL(url), rel = new URL(canonicalHref, base.href);
            if (isSafeForLiveDiscovery(rel.href, userBlocklist)) {
                const cleaned = mirrorDiscoverySource(rel.href);
                if (cleaned === rel.href) safeCanonical = rel.href;
                else if (base.hostname.toLowerCase().replace(/^www\./, '') === rel.hostname.toLowerCase().replace(/^www\./, '')) cleanedCanonical = cleaned;
            }
        } catch (_) { /* ignore */ }
    }
    const out = new Set();
    const collect = (raw, expand = false, canonical = null) => {
        if (!isSafeForLiveDiscovery(raw, userBlocklist)) return;
        const source = mirrorDiscoverySource(raw);
        if (source !== raw) return collect(source, true);
        if (expand) for (const cand of discoveryUrlCandidates(raw, { canonicalHref: canonical, includeWwwToggle })) collect(cand);
        else out.add(raw);
    };
    collect(url, true, safeCanonical);
    if (cleanedCanonical) collect(cleanedCanonical, true);
    for (const alias of Array.isArray(rawAliases) ? rawAliases : []) collect(alias, true);
    for (const extra of Array.isArray(extraCandidates) ? extraCandidates : []) {
        if (!isSafeForLiveDiscovery(extra, userBlocklist)) continue;
        const src = mirrorDiscoverySource(extra);
        collect(exactWebDiscoveryKey(src));
        collect(discoveryUrlKey(src));
    }
    return [...out];
}

// ------------------------------------------------------------------
// Filter builders (pure)
// ------------------------------------------------------------------

/**
 * Hop 1 filters: query by canonical URL candidates across both `#r` (verbatim)
 * and `#i` (NIP-73 normalized URL identifier).
 */
export function buildUrlLookupFilters(urlCandidates, { authors = null, limit = 150 } = {}) {
    const rUrls = [], iUrls = [];
    for (const raw of urlCandidates || []) {
        if (typeof raw !== 'string' || !raw) continue;
        if (!rUrls.includes(raw)) rUrls.push(raw);
        const key = exactWebDiscoveryKey(raw);
        if (key) {
            if (!rUrls.includes(key)) rUrls.push(key);
            if (!iUrls.includes(key)) iUrls.push(key);
        }
    }
    if (!rUrls.length) return [];
    const authorFilter = Array.isArray(authors) && authors.length
        ? { authors: [...new Set(authors.filter((a) => HEX64_RE.test(String(a || ''))).map((a) => a.toLowerCase()))] }
        : {};
    if (Array.isArray(authors) && (!authorFilter.authors || authorFilter.authors.length === 0)) {
        return [];
    }
    const filters = [{ kinds: [...HOP1_URL_KINDS], '#r': rUrls, limit, ...authorFilter }];
    if (iUrls.length) filters.push({ kinds: [...HOP1_NIP73_KINDS], '#i': iUrls, limit, ...authorFilter });
    return filters;
}

export const isSyntheticArticleEvent = (ev) => Array.isArray(ev?.tags) && ev.tags.some(
    (t) => Array.isArray(t) && t[0] === 't' && (t[1] === CASE_BRIEF_MARKER || t[1] === ENTITY_PAGE_MARKER)
);

/** True iff `ev` is a non-synthetic `30023` capture whose own web identity matches `urlSet`. */
export function isArticleSnapshotOfUrls(ev, urlSet) {
    if (!ev || ev.kind !== 30023 || isSyntheticArticleEvent(ev) || !urlSet || urlSet.size === 0) return false;
    return eventMatchesPageUrls(ev, urlSet);
}

/**
 * Hop 2 filters derived from Hop 1 events + any locally known hashes:
 *   - `#x` for CaseBriefs (30068), Audits (30056/30057), Extractions (30070)
 *   - `#a` for judgments/links on discovered 30040 claims
 *   - paired counterpart 30040 claims referenced by 30055 edges (so
 *     cross-document contradictions show the paired quote immediately!)
 *   - kind-0 author profiles for attribution
 */
export function buildGraphJoinFilters(hop1Events, { authors = null, knownHashes = [], urlCandidates = null, limit = 150 } = {}) {
    const hashes = new Set((knownHashes || []).filter((h) => HEX64_RE.test(String(h || ''))).map((h) => h.toLowerCase()));
    const claimCoords = new Set();
    const seenClaimCoords = new Set();
    const counterpartD = new Set();
    const counterpartAuthors = new Set();
    const signerPubkeys = new Set();
    const discSet = Array.isArray(urlCandidates) && urlCandidates.length
        ? new Set(urlCandidates.flatMap((u) => [u, exactWebDiscoveryKey(u), discoveryUrlKey(u)]).filter(Boolean))
        : null;
    const uniqueHop1 = dedupeReplaceableDeterministic((hop1Events || []).filter((e) => e && typeof e.kind === 'number' && e.pubkey));

    for (const ev of uniqueHop1) {
        const pk = ev.pubkey.toLowerCase();
        signerPubkeys.add(pk);
        const tags = Array.isArray(ev.tags) ? ev.tags : [];
        const mayHarvestHash = !!discSet && (ev.kind === 30023
            ? isArticleSnapshotOfUrls(ev, discSet)
            : (HASH_SEED_ATOM_KINDS.has(ev.kind) && eventMatchesPageUrls(ev, discSet)));
        if (mayHarvestHash) {
            const firstX = tags.find((t) => Array.isArray(t) && t[0] === 'x');
            if (firstX && HEX64_RE.test(String(firstX[1] || ''))) hashes.add(firstX[1].toLowerCase());
        }
        if (ev.kind === 30040 && (!discSet || eventMatchesPageUrls(ev, discSet))) {
            const dTag = (tags.find((t) => t[0] === 'd') || [])[1];
            if (dTag) {
                const coord = `30040:${pk}:${dTag}`;
                claimCoords.add(coord);
                seenClaimCoords.add(coord);
            }
        }
        if (ev.kind === 30055) {
            for (const t of tags) {
                if (!Array.isArray(t) || t[0] !== 'a') continue;
                const m = COORD_30040_RE.exec(String(t[1] || ''));
                if (!m) continue;
                const cNorm = `30040:${m[1].toLowerCase()}:${m[2]}`;
                if (!seenClaimCoords.has(cNorm)) {
                    counterpartAuthors.add(m[1].toLowerCase());
                    counterpartD.add(m[2]);
                }
            }
        }
    }

    const authorFilter = Array.isArray(authors) && authors.length
        ? { authors: [...new Set(authors.filter((a) => HEX64_RE.test(String(a || ''))).map((a) => a.toLowerCase()))] }
        : {};
    const filters = [];

    if (hashes.size > 0) {
        filters.push({ kinds: [...HOP2_HASH_KINDS], '#x': [...hashes].slice(0, 20), limit, ...authorFilter });
    }
    if (claimCoords.size > 0) {
        filters.push({ kinds: [...HOP2_CLAIM_KINDS], '#a': [...claimCoords].slice(0, 40), limit, ...authorFilter });
    }
    if (counterpartD.size > 0 && counterpartAuthors.size > 0) {
        // Fetch paired 30040 claims (e.g., prior court testimony linked by a 30055 contradiction).
        filters.push({
            kinds: [30040],
            authors: [...counterpartAuthors].slice(0, 20),
            '#d': [...counterpartD].slice(0, 30),
            limit: 60
        });
    }
    if (signerPubkeys.size > 0) {
        filters.push({ kinds: [0], authors: [...signerPubkeys].slice(0, 50), limit: 60 });
    }
    return filters;
}

/**
 * Execute the full two-hop per-page relay pull for `ring` ('network' | 'everyone').
 */
export async function pullPageFromRelays({
    url,
    urlCandidates = null,
    ring = 'network',
    followEntries = [],
    configuredRelays = [],
    queryRelays,
    knownHashes = [],
    timeoutMs = 8000
} = {}) {
    if (typeof queryRelays !== 'function') {
        return { events: [], profiles: {}, relaysAnswered: 0, relaysFailed: 0, pulledAt: Math.floor(Date.now() / 1000) };
    }
    const candidates = Array.isArray(urlCandidates)
        ? urlCandidates.filter((u) => typeof u === 'string' && u)
        : discoveryUrlCandidates(url);
    if (!candidates.length) {
        return { events: [], profiles: {}, relaysAnswered: 0, relaysFailed: 0, pulledAt: Math.floor(Date.now() / 1000) };
    }

    const followPubkeys = (followEntries || [])
        .map((f) => (typeof f === 'string' ? f : (f && f.pubkey)))
        .filter((pk) => typeof pk === 'string' && HEX64_RE.test(pk))
        .map((pk) => pk.toLowerCase());
    const authors = ring === 'network' ? followPubkeys : null;
    if (ring === 'network' && followPubkeys.length === 0) {
        return { events: [], profiles: {}, relaysAnswered: 0, relaysFailed: 0, pulledAt: Math.floor(Date.now() / 1000) };
    }

    const hintLists = (followEntries || []).map((f) => (f && Array.isArray(f.relayHints) ? f.relayHints : []));
    const relays = widenRelays(configuredRelays, hintLists);
    if (!relays.length) {
        return { events: [], profiles: {}, relaysAnswered: 0, relaysFailed: 0, pulledAt: Math.floor(Date.now() / 1000) };
    }

    const hop1Filters = buildUrlLookupFilters(candidates, { authors });
    const hop1Events = [];
    let relaysAnswered = 0;
    let relaysFailed = 0;
    let filterFailures = 0;

    const runFilter = async (filter) => {
        try {
            const res = await queryRelays(filter, relays, timeoutMs);
            if (res && typeof res.relaysAnswered === 'number') relaysAnswered = Math.max(relaysAnswered, res.relaysAnswered);
            if (res && typeof res.relaysFailed === 'number') relaysFailed = Math.max(relaysFailed, res.relaysFailed);
            return (res && Array.isArray(res.events)) ? res.events : [];
        } catch (_) {
            filterFailures += 1;
            return [];
        }
    };

    const hop1Chunks = await Promise.all(hop1Filters.map(runFilter));
    for (const chunk of hop1Chunks) hop1Events.push(...chunk);

    const hop2Filters = buildGraphJoinFilters(hop1Events, { authors, knownHashes, urlCandidates: candidates });
    const hop2Events = [];
    if (hop2Filters.length) {
        const hop2Chunks = await Promise.all(hop2Filters.map(runFilter));
        for (const chunk of hop2Chunks) hop2Events.push(...chunk);
    }

    // Also resolve any counterpart 30040s discovered inside Hop 2 30055 links
    const extraCounterpartFilters = buildGraphJoinFilters(
        hop2Events.filter((e) => e && e.kind === 30055),
        { authors: null, knownHashes: [] }
    ).filter((f) => Array.isArray(f.kinds) && f.kinds.length === 1 && f.kinds[0] === 30040);
    if (extraCounterpartFilters.length) {
        const extraChunks = await Promise.all(extraCounterpartFilters.map(runFilter));
        for (const chunk of extraChunks) hop2Events.push(...chunk);
    }

    const all = dedupeReplaceableDeterministic([...hop1Events, ...hop2Events]);
    const profiles = {};
    const contentEvents = [];
    for (const ev of all) {
        if (ev.kind === 0) {
            try {
                const parsed = JSON.parse(ev.content || '{}');
                if (parsed && typeof parsed === 'object') {
                    const pk = ev.pubkey.toLowerCase();
                    profiles[pk] = {
                        pubkey: pk,
                        name: typeof parsed.name === 'string' ? parsed.name.slice(0, 80) : '',
                        display_name: typeof parsed.display_name === 'string' ? parsed.display_name.slice(0, 80) : ''
                    };
                }
            } catch (_) { /* ignore malformed kind 0 */ }
        } else {
            contentEvents.push(ev);
        }
    }

    const effectiveFailed = (relaysAnswered === 0 && filterFailures > 0)
        ? Math.max(relaysFailed, relays.length)
        : relaysFailed;
    const relayPoolSize = Math.max(relays.length, relaysAnswered, effectiveFailed);
    const boundedAnswered = Math.min(relayPoolSize, relaysAnswered);
    const boundedFailed = Math.min(Math.max(0, relayPoolSize - boundedAnswered), effectiveFailed);
    return {
        events: contentEvents,
        profiles,
        relaysAnswered: boundedAnswered,
        relaysFailed: boundedFailed,
        filterFailures,
        pulledAt: Math.floor(Date.now() / 1000)
    };
}
