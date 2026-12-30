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
import { deriveAuditDisputeDTag } from '../audit/builders.js';
import { parseRelationshipEvent } from '../evidence-linker.js';
import { widenRelays } from '../network-feed.js';
import { extractRawMirrorTarget, decodeEmbeddedMirrorTarget, stripMirrorDirective, mirrorDiscoverySource, matchesDiscoverySource, articleAnswersTo } from '../url-identity.js';
import { CASE_BRIEF_MARKER } from '../corpus-publish.js';
import { ENTITY_PAGE_MARKER } from '../entity-page-publish.js';
import { bridgeMarker } from './bridges.js';
import { exactWebDiscoveryKey, discoveryUrlKey, discoveryUrlCandidates, eventMatchesPageUrls } from './anchor-resolve.js';

export const HOP1_URL_KINDS = Object.freeze([
    30023, 30040, 30054, 30055,
    30056, 30057, 30062, 30063, 30064, 30072, 30073, 1985
]);
export const HOP1_NIP73_KINDS = Object.freeze([30023, 30040, 30054, 30055, 30056, 30057, 30062, 30063, 30064, 30072, 30073]);
export const HOP2_HASH_KINDS = Object.freeze([30056, 30057, 30058, 30059, 30061, 30068, 30070, 30072, 30073]);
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

function normalizeBlocklistHost(raw) {
    const t = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
    if (!t || !BLOCKLIST_HOST_RE.test(t)) return '';
    try {
        const u = new URL(`https://${t.replace(/^\*\./, '')}`), h = u.hostname.toLowerCase().replace(/\.$/, '');
        return (u.pathname !== '/' || u.port || u.username || u.password || !h || h.includes('*') || h.startsWith('.') || h.endsWith('.') || h.includes('..')) ? '' : h;
    } catch (_) { return ''; }
}

export const isValidDiscoveryBlocklist = (list) => Array.isArray(list) && list.every((e) => !!normalizeBlocklistHost(e));

export function dedupeReplaceableDeterministic(events) {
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
        if (key === null) out.push(ev); else if (!emitted.has(key) && best.get(key) === ev) { out.push(ev); emitted.add(key); }
    }
    return out;
}

/**
 * Tier 2 opt-in Live Open-Web Discovery URL safety gate.
 * Strictly admits public `https://` pages without embedded credentials,
 * non-local hosts, and outside the default + user-configured blocklist.
 */
export function isSafeForLiveDiscovery(rawUrl, userBlocklist = [], _depth = 0) {
    if (typeof rawUrl !== 'string' || !rawUrl || !isValidDiscoveryBlocklist(userBlocklist)) return false;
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
        if (entry && (host === entry || host.endsWith('.' + entry))) return false;
    }
    const mirrorInfo = extractRawMirrorTarget(rawUrl);
    if (mirrorInfo?.hasWrapperPath) {
        const innerUrl = (_depth < MAX_WRAPPER_DEPTH && mirrorInfo.target) ? decodeEmbeddedMirrorTarget(mirrorInfo.target) : '';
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
    const out = new Set(), urlIsMirror = extractRawMirrorTarget(url) !== null;
    const collect = (raw, expand = false, canonical = null) => {
        if (!raw || !isSafeForLiveDiscovery(raw, userBlocklist)) return;
        const source = mirrorDiscoverySource(raw);
        if (source !== raw) return collect(source, true);
        if (expand) for (const cand of discoveryUrlCandidates(raw, { canonicalHref: canonical, includeWwwToggle })) collect(cand); else out.add(raw);
    };
    collect(url, true, safeCanonical);
    if (cleanedCanonical) collect(cleanedCanonical, true);
    for (const entry of Array.isArray(rawAliases) ? rawAliases : []) {
        const persisted = !!(entry && typeof entry === 'object'), raw = persisted ? entry.raw : entry;
        if (typeof raw !== 'string' || !isSafeForLiveDiscovery(raw, userBlocklist)) continue;
        if (persisted && entry.clean !== null) {
            if (entry.literal && !urlIsMirror && !extractRawMirrorTarget(raw) && entry.clean === raw) {
                collect(raw, true);
            } else if (extractRawMirrorTarget(raw) || (extractRawMirrorTarget(entry.via) && isSafeForLiveDiscovery(entry.via, userBlocklist))) {
                if (matchesDiscoverySource(raw, entry.clean)) collect(entry.clean, true);
            }
            continue;
        }
        const src = mirrorDiscoverySource(raw, persisted);
        if (!src) continue;
        if (src !== raw) { collect(src, true); continue; }
        // A flattened mirror may now sit behind a non-mirror page. Without
        // evidence of a literal, never forward a directive-shaped terminal.
        const stripped = (persisted || urlIsMirror) ? stripMirrorDirective(raw, persisted) : null;
        if (stripped !== null) { if (stripped) collect(stripped, true); continue; }
        collect(raw, true);
    }
    for (const extra of Array.isArray(extraCandidates) ? extraCandidates : []) {
        if (!isSafeForLiveDiscovery(extra, userBlocklist)) continue;
        const src = mirrorDiscoverySource(extra);
        collect(exactWebDiscoveryKey(src)); collect(discoveryUrlKey(src));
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
        if (key) { if (!rUrls.includes(key)) rUrls.push(key); if (!iUrls.includes(key)) iUrls.push(key); }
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

export const isBriefOrEntityPage = (ev) => Array.isArray(ev?.tags) && ev.tags.some((t) => Array.isArray(t) && t[0] === 't' && (t[1] === CASE_BRIEF_MARKER || t[1] === ENTITY_PAGE_MARKER));
export const isSyntheticArticleEvent = ev => isBriefOrEntityPage(ev) || !!bridgeMarker(ev);
export const isArticleSnapshotOfUrls = (ev, urlSet) => !!(ev?.kind === 30023 && !isSyntheticArticleEvent(ev) && urlSet?.size && eventMatchesPageUrls(ev, urlSet));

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
    const discSet = Array.isArray(urlCandidates) && urlCandidates.length ? new Set(urlCandidates.flatMap((u) => [u, exactWebDiscoveryKey(u), discoveryUrlKey(u)]).filter(Boolean)) : null;
    for (const ev of dedupeReplaceableDeterministic((hop1Events || []).filter((e) => e && typeof e.kind === 'number' && e.pubkey))) {
        const pk = ev.pubkey.toLowerCase();
        signerPubkeys.add(pk);
        const tags = Array.isArray(ev.tags) ? ev.tags : [];
        if (discSet && (ev.kind === 30023 ? isArticleSnapshotOfUrls(ev, discSet) : (HASH_SEED_ATOM_KINDS.has(ev.kind) && eventMatchesPageUrls(ev, discSet)))) {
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
            if (tags.some(t => t[0] === 'relationship' && t[1] === 'duplicates')) {
                const edge = parseRelationshipEvent(ev);
                if (!edge || (authors && ![pk, edge.source.coord.split(':')[1], edge.target.coord.split(':')[1]]
                    .every(key => authors.includes(key)))) continue;
            }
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

// Follow only a signed, direct edge from an actual page claim. Never seed a
// lookup just because someone tagged the page URL on an unrelated edge.
export function linkedRefs(events, roots, relationship, authors) {
    const refs = new Set();
    for (const ev of events) {
        if (ev.kind !== 30055 || (authors && !authors.includes(ev.pubkey))) continue;
        const link = parseRelationshipEvent(ev);
        if (link?.relationship !== relationship) continue;
        const a = link.source.coord, b = link.target.coord;
        const ref = roots.has(a) ? b : roots.has(b) ? a : null;
        const match = COORD_30040_RE.exec(ref);
        if (match && !roots.has(ref) && (!authors || authors.includes(match[1]))) refs.add(ref);
        if (refs.size === 40) break;
    }
    return refs;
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
    queryIndex,
    knownHashes = [],
    timeoutMs = 8000
} = {}) {
    // A caller-supplied index can answer the same NIP-01 filters offline.
    const indexed = typeof queryIndex === 'function';
    if (!indexed && typeof queryRelays !== 'function') {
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
    if (!indexed && !relays.length) {
        return { events: [], profiles: {}, relaysAnswered: 0, relaysFailed: 0, pulledAt: Math.floor(Date.now() / 1000) };
    }

    const hop1Filters = buildUrlLookupFilters(candidates, { authors });
    const hop1Events = [];
    let relaysAnswered = 0;
    let relaysFailed = 0;
    let filterFailures = 0;

    const runFilter = async (filter) => {
        try {
            const res = indexed ? await queryIndex(filter, timeoutMs) : await queryRelays(filter, relays, timeoutMs);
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
        { authors, knownHashes: [] }
    ).filter((f) => Array.isArray(f.kinds) && f.kinds.length === 1 && f.kinds[0] === 30040);
    if (extraCounterpartFilters.length) {
        const extraChunks = await Promise.all(extraCounterpartFilters.map(runFilter));
        for (const chunk of extraChunks) hop2Events.push(...chunk);
    }

    const joined = dedupeReplaceableDeterministic([...hop1Events, ...hop2Events]);
    const roots = new Set(hop2Filters.flatMap(f => f['#a'] || []).filter(ref =>
        !authors || authors.includes(ref.split(':')[1])));
    const equivalents = linkedRefs(joined, roots, 'duplicates', authors);
    const related = [];
    if (equivalents.size) {
        const kinds = [30054, 30055, 30063];
        const matches = await runFilter({ kinds, '#a': [...equivalents], ...(authors && { authors }), limit: 150 });
        related.push(...matches.filter(e => kinds.includes(e.kind) && (!authors || authors.includes(e.pubkey))
            && e.tags?.some(t => t[0] === 'a' && equivalents.has(t[1]))).slice(0, 150));
        // Resolve the cited source for a contradiction, never its judgments.
        const refs = linkedRefs(related, equivalents, 'contradicts', authors);
        if (refs.size) {
            const parts = [...refs].map(ref => COORD_30040_RE.exec(ref));
            const claims = await runFilter({ kinds: [30040], authors: [...new Set(parts.map(m => m[1]))],
                '#d': [...new Set(parts.map(m => m[2]))], limit: 40 });
            related.push(...claims.filter(e => e.kind === 30040 && refs.has(replaceableKey(e))));
        }
    }
    const all = dedupeReplaceableDeterministic([...joined, ...related]);
    const disputeIds = new Map();
    const profiles = {};
    const contentEvents = [];
    for (const ev of all) {
        // A filer cannot evade replacement by choosing another d tag.
        if (ev.kind === 30061) {
            const coord = ev.tags?.find(t => t[0] === 'a' && t[3] === 'target')?.[1];
            if (!coord) continue;
            if (!disputeIds.has(coord)) disputeIds.set(coord, await deriveAuditDisputeDTag(coord));
            if (ev.tags.find(t => t[0] === 'd')?.[1] !== disputeIds.get(coord)) continue;
        }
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

    const effectiveFailed = (relaysAnswered === 0 && filterFailures > 0) ? Math.max(relaysFailed, relays.length) : relaysFailed;
    const pool = Math.max(relays.length, relaysAnswered, effectiveFailed), boundedAnswered = Math.min(pool, relaysAnswered);
    return {
        events: contentEvents,
        profiles,
        relaysAnswered: boundedAnswered,
        relaysFailed: Math.min(Math.max(0, pool - boundedAnswered), effectiveFailed),
        filterFailures,
        pulledAt: Math.floor(Date.now() / 1000)
    };
}

// ------------------------------------------------------------------
// Caller helpers: Archive reconstruction (30023) & Reader claims (30040)
// ------------------------------------------------------------------

// X-Ray's bounded synthetic identities for local PDFs, URL-less transcripts, and EPUB chapters.
// eslint-disable-next-line no-control-regex
const IMPORTED_DOC_URL_RE = /^file:\/\/\/imported\/(?:epub\/)?[0-9a-f]{16}\/(?!(?:\.|%2[eE]){1,2}$)[^/\\?#\s\x00-\x1f\x7f]+$/;

/** True iff `url` matches X-Ray's synthetic local-import identity format (never arbitrary `file://` paths). */
export function isImportedDocumentUrl(url) {
    return typeof url === 'string' && IMPORTED_DOC_URL_RE.test(url);
}

function firstRTag(ev) {
    // A malformed primary must never promote a later citation to the document identity.
    return Array.isArray(ev?.tags) ? ev.tags.find((t) => Array.isArray(t) && t[0] === 'r') : undefined;
}

function cleanCallerWebSource(url) {
    if (typeof url !== 'string' || !url || !exactWebDiscoveryKey(url)) return '';
    const cleaned = mirrorDiscoverySource(url);
    // A flattened query may already have sorted the directive's fields ahead of its marker.
    if (!cleaned || (cleaned === url && stripMirrorDirective(url, true) === '')) return '';
    const noHash = cleaned.split('#', 1)[0];
    const key = exactWebDiscoveryKey(noHash);
    if (!key || (cleaned !== url && /[?&]text=/i.test(key))) return '';
    return noHash;
}

function buildSingleKindUrlFilters(url, kind, limit) {
    if (isImportedDocumentUrl(url)) return [{ kinds: [kind], '#r': [url], limit }];
    const src = cleanCallerWebSource(url);
    if (!src) return [];
    // Candidates are already fragment-free web keys. Only legacy r also needs the raw spelling.
    const keys = [...new Set([exactWebDiscoveryKey(src), discoveryUrlKey(src), ...discoveryUrlCandidates(src)])];
    return [
        { kinds: [kind], '#r': [...new Set([src, ...keys])], limit },
        { kinds: [kind], '#i': keys, limit }
    ];
}

/** Build `#r` + fragment-free `#i` filters for `kind 30023` archive reconstruction. */
export function buildArchiveReconstructFilters(url, { limit = 50 } = {}) {
    return buildSingleKindUrlFilters(url, 30023, limit);
}

/** Build `#r` + fragment-free `#i` filters for Reader "View others' claims" (`kind 30040`). */
export function buildClaimLookupFilters(url, { limit = 200 } = {}) {
    return buildSingleKindUrlFilters(url, 30040, limit);
}

function pageUrlMatchSets(url) {
    const src = cleanCallerWebSource(url);
    if (!src) return null;
    const exactSet = new Set([exactWebDiscoveryKey(src), discoveryUrlKey(src), ...discoveryUrlCandidates(src, { includeWwwToggle: false })].filter(Boolean));
    const pageSet = new Set([...exactSet, ...discoveryUrlCandidates(src, { includeWwwToggle: true })].filter(Boolean));
    return exactSet.size ? { exactSet, pageSet } : null;
}

function articleMatchesUrlSet(article, urlSet) {
    if (!article || !urlSet?.size) return false;
    for (const raw of [article.url, article.capture_url]) {
        if (typeof raw !== 'string' || !raw) continue;
        const exact = exactWebDiscoveryKey(raw), disc = discoveryUrlKey(raw);
        if ((exact && urlSet.has(exact)) || (disc && urlSet.has(disc))) return true;
    }
    return [...urlSet].some((cand) => articleAnswersTo(article, cand));
}

function compareEventIdAsc(a, b) {
    const aId = String(a?.id || '').toLowerCase(), bId = String(b?.id || '').toLowerCase();
    return aId < bId ? -1 : (aId > bId ? 1 : 0);
}

/**
 * Select the canonical reconstructed `kind 30023` capture for `url`.
 * Enforces both event-level and post-reconstruction address agreement,
 * prefers exact-host captures over guessed `www.` fallbacks, preserves
 * exact `r` matches for synthetic imported documents, deduplicates
 * replaceable coordinates before counting alternatives, and breaks equal
 * `created_at` ties deterministically by lowest code-unit event `id` (NIP-01).
 */
export function pickReconstructedArticle(events, url, reconstructFn) {
    if (!Array.isArray(events) || !events.length || typeof reconstructFn !== 'function' || typeof url !== 'string' || !url) {
        return null;
    }
    const imported = isImportedDocumentUrl(url);
    const sets = imported ? null : pageUrlMatchSets(url);
    if (!imported && !sets) return null;
    const unique = dedupeReplaceableDeterministic(events.filter((ev) => ev && ev.kind === 30023));
    const candidates = [];
    for (const ev of unique) {
        if (imported) {
            if (isSyntheticArticleEvent(ev) || firstRTag(ev)?.[1] !== url) continue;
            const rebuilt = reconstructFn(ev);
            if (!rebuilt || rebuilt.url !== url) continue;
            candidates.push({ ev, article: rebuilt, isExact: true });
            continue;
        }
        if (!isArticleSnapshotOfUrls(ev, sets.pageSet)) continue;
        const rebuilt = reconstructFn(ev);
        if (!rebuilt || !articleMatchesUrlSet(rebuilt, sets.pageSet)) continue;
        const isExact = isArticleSnapshotOfUrls(ev, sets.exactSet) && articleMatchesUrlSet(rebuilt, sets.exactSet);
        candidates.push({ ev, article: rebuilt, isExact });
    }
    if (!candidates.length) return null;
    const exact = candidates.filter((c) => c.isExact);
    const pool = exact.length ? exact : candidates;
    pool.sort((a, b) => {
        const dt = (b.ev.created_at || 0) - (a.ev.created_at || 0);
        return dt !== 0 ? dt : compareEventIdAsc(a.ev, b.ev);
    });
    return { pick: pool[0].ev, article: pool[0].article, altCount: pool.length - 1 };
}

/** Deduplicate `kind 30040` claims and keep only those whose own identity matches `url`. */
export function filterClaimsForPage(events, url) {
    if (!Array.isArray(events) || !events.length || typeof url !== 'string' || !url) return [];
    events = events.filter(ev => !bridgeMarker(ev));
    if (isImportedDocumentUrl(url)) {
        return dedupeReplaceableDeterministic(events.filter((ev) => ev && ev.kind === 30040 && firstRTag(ev)?.[1] === url));
    }
    const sets = pageUrlMatchSets(url);
    if (!sets) return [];
    return dedupeReplaceableDeterministic(events.filter((ev) => {
        if (ev?.kind !== 30040) return false;
        const r = firstRTag(ev);
        if (r && (typeof r[1] !== 'string' || !r[1].trim() || /^\s*file:/i.test(r[1]))) return false;
        return eventMatchesPageUrls(ev, sets.pageSet);
    }));
}

/**
 * Merge multiple relay-query responses (or settled results) while tracking
 * per-relay `failed` flags cleanly (Phase 12.7: a failed connect sets BOTH
 * `eose: true` and `failed: true`, so `!stat.failed` must be checked first).
 */
export function mergeRelayQueryResponses(responses) {
    const list = Array.isArray(responses) ? responses : [];
    const okResps = [];
    let firstError = '';
    for (const r of list) {
        if (r && r.ok !== false && Array.isArray(r.events)) okResps.push(r);
        else if (!firstError && r && r.error) firstError = String(r.error);
    }
    const events = dedupeReplaceableDeterministic(okResps.flatMap((r) => r.events));
    const byRelay = {};
    // Coverage is per filter and relay. A sibling's EOSE cannot complete a timed-out query.
    let incomplete = false;
    for (const r of okResps) {
        for (const [relayUrl, stat] of Object.entries(r.byRelay || {})) {
            if (!stat?.eose || stat.failed) incomplete = true;
            const prev = byRelay[relayUrl] || { received: 0, eose: false, answered: false, failed: false };
            const answeredNow = !!(stat && !stat.failed && (stat.eose || stat.received > 0));
            const answered = prev.answered || answeredNow;
            const failed = !answered && (prev.failed || !!(stat && stat.failed));
            byRelay[relayUrl] = {
                received: prev.received + (Number(stat && stat.received) || 0),
                eose: prev.eose || (answeredNow && !!(stat && stat.eose)),
                answered,
                failed
            };
        }
    }
    let relaysAnswered = 0;
    let relaysFailed = 0;
    for (const stat of Object.values(byRelay)) {
        if (stat.answered) relaysAnswered += 1;
        else relaysFailed += 1;
    }
    const failedFilters = list.length - okResps.length;
    const allUnreachable = okResps.length === 0 || (relaysAnswered === 0 && events.length === 0);
    const relayCount = relaysAnswered + relaysFailed;
    const missingStats = okResps.some((r) => !relayCount || Object.keys(r.byRelay || {}).length < relayCount);
    const partialFailure = !allUnreachable && (failedFilters > 0 || incomplete || missingStats);
    return {
        events,
        byRelay,
        okCount: okResps.length,
        failedFilters,
        relaysAnswered,
        relaysFailed,
        partialFailure,
        allUnreachable,
        error: allUnreachable ? (firstError || (okResps.length > 0 && relaysFailed === 0 ? 'no relay responses' : 'All relays unreachable')) : null
    };
}
