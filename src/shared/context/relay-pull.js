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

import { dedupeReplaceable } from '../nostr-events.js';
import { widenRelays } from '../network-feed.js';
import { articleAnswersTo, resolveUrlIdentityFromUrl } from '../url-identity.js';
import { CASE_BRIEF_MARKER } from '../corpus-publish.js';
import { ENTITY_PAGE_MARKER } from '../entity-page-publish.js';
import { discoveryUrlKey, discoveryUrlCandidates } from './anchor-resolve.js';

export const HOP1_URL_KINDS = Object.freeze([
    30023, 30040, 30054, 30055,
    30056, 30057, 30062, 30063, 30064, 30072, 30073, 1985
]);
export const HOP1_NIP73_KINDS = Object.freeze([
    30023, 30040, 30054, 30055,
    30056, 30057, 30062, 30063, 30064, 30072, 30073
]);
export const HOP2_HASH_KINDS = Object.freeze([30056, 30057, 30058, 30068, 30070, 30072, 30073]);
export const HOP2_CLAIM_KINDS = Object.freeze([30054, 30055, 30061, 30063, 30064, 1985]);

const HEX64_RE = /^[0-9a-f]{64}$/i;
const COORD_30040_RE = /^30040:([0-9a-f]{64}):(.+)$/i;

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

function normalizeBlocklistHost(raw) {
    const cleaned = String(raw || '').trim().toLowerCase().replace(/^\*\./, '').replace(/\.+$/, '');
    if (!cleaned) return '';
    try {
        return new URL(`https://${cleaned}`).hostname.toLowerCase().replace(/\.+$/, '');
    } catch (_) {
        return cleaned;
    }
}

const ARCHIVE_WRAPPER_RE = /^https?:\/\/(?:web\.archive\.org\/web\/\d{4,14}(?:[a-z]{2}_)?\/|(?:www\.)?archive\.(?:today|ph|is|md|li|vn|fo)\/(?:newest|oldest|\d{4}\.\d{2}\.\d{2}-\d{6}|\d{14})\/)(.+)$/i;

/**
 * Tier 2 opt-in Live Open-Web Discovery URL safety gate.
 * Strictly admits public `https://` pages without embedded credentials,
 * non-local hosts, outside the default + user-configured blocklist (IDN and
 * trailing-dot normalized), and rejects archive/mirror wrappers whose
 * embedded original URL fails the same gate.
 */
export function isSafeForLiveDiscovery(rawUrl, userBlocklist = [], _depth = 0) {
    if (typeof rawUrl !== 'string' || !rawUrl) return false;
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

    // Reject archive/mirror wrappers (e.g. Wayback/archive.today wrapping Google Docs,
    // localhost, IPv6, or http://) so transmitting the wrapper never leaks the embedded target.
    if (_depth < 3) {
        const mirror = resolveUrlIdentityFromUrl(rawUrl);
        if (mirror && mirror.original && mirror.original !== rawUrl) {
            if (!isSafeForLiveDiscovery(mirror.original, userBlocklist, _depth + 1)) return false;
        }
        const wrapMatch = ARCHIVE_WRAPPER_RE.exec(rawUrl);
        if (wrapMatch && wrapMatch[1]) {
            const rawInner = wrapMatch[1].trim();
            const innerUrl = /^[a-z][a-z0-9+.-]*:/i.test(rawInner) ? rawInner : `https://${rawInner}`;
            if (innerUrl !== rawUrl && !isSafeForLiveDiscovery(innerUrl, userBlocklist, _depth + 1)) return false;
        }
    }
    return true;
}

/**
 * Build Tier 2 Live Discovery candidates where BOTH the base tab URL and EVERY
 * derived/extra candidate (e.g. aliases or `www.` toggles) pass
 * `isSafeForLiveDiscovery`. Never transmits an unchecked URL to a relay.
 */
export function safeLiveDiscoveryCandidates(url, userBlocklist = [], {
    canonicalHref = null,
    includeWwwToggle = true,
    extraCandidates = []
} = {}) {
    if (!isSafeForLiveDiscovery(url, userBlocklist)) return [];
    const raw = [
        ...discoveryUrlCandidates(url, { canonicalHref, includeWwwToggle }),
        ...(Array.isArray(extraCandidates) ? extraCandidates : []).map((u) => discoveryUrlKey(u)).filter(Boolean)
    ];
    const out = [];
    for (const c of raw) {
        if (!c || out.includes(c)) continue;
        if (isSafeForLiveDiscovery(c, userBlocklist)) out.push(c);
    }
    return out;
}

// ------------------------------------------------------------------
// Filter builders (pure)
// ------------------------------------------------------------------

/**
 * Hop 1 filters: query by URL candidates across both `#r` (legacy verbatim +
 * fragment-free) and `#i` (strictly fragment-free NIP-73 web identifiers).
 */
export function buildUrlLookupFilters(urlCandidates, { authors = null, limit = 150 } = {}) {
    const rUrls = [];
    const iUrls = [];
    for (const raw of urlCandidates || []) {
        if (typeof raw !== 'string' || !raw) continue;
        if (!rUrls.includes(raw)) rUrls.push(raw);
        const key = discoveryUrlKey(raw);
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
    const filters = [
        { kinds: [...HOP1_URL_KINDS], '#r': rUrls, limit, ...authorFilter }
    ];
    if (iUrls.length) {
        filters.push({ kinds: [...HOP1_NIP73_KINDS], '#i': iUrls, limit, ...authorFilter });
    }
    return filters;
}

/**
 * Pure archive-reconstruction filters for `xray:archive:reconstruct` (`kind 30023`):
 * queries both `#r` (raw + discovery variants) and `#i` (fragment-free NIP-73).
 */
export function buildArchiveReconstructFilters(url, { limit = 20 } = {}) {
    if (typeof url !== 'string' || !url) return [];
    const disc = discoveryUrlCandidates(url);
    const rUrls = [...new Set([url, ...disc])];
    const filters = [];
    if (rUrls.length) filters.push({ kinds: [30023], '#r': rUrls, limit });
    if (disc.length) filters.push({ kinds: [30023], '#i': disc, limit });
    return filters;
}

export function isSyntheticArticleEvent(ev) {
    return Array.isArray(ev && ev.tags) && ev.tags.some(
        (t) => Array.isArray(t) && t[0] === 't' && (t[1] === CASE_BRIEF_MARKER || t[1] === ENTITY_PAGE_MARKER)
    );
}

/**
 * Return true iff `ev` is an authentic (non-synthetic) `kind 30023` capture
 * whose OWN address (primary `r`, `capture-url`, or artifact-native HTTP(S) `i`)
 * matches one of `urlSet`. Strictly excludes outbound-link `r` citations and
 * `responds-to` rebuttals so their `x` hashes never pollute Hop-2 joins.
 */
export function isArticleSnapshotOfUrls(ev, urlSet) {
    if (!ev || ev.kind !== 30023 || isSyntheticArticleEvent(ev) || !urlSet || urlSet.size === 0) return false;
    const tags = Array.isArray(ev.tags) ? ev.tags : [];
    const firstOf = (name) => {
        const hit = tags.find((t) => Array.isArray(t) && t[0] === name && typeof t[1] === 'string' && t[1]);
        return hit ? hit[1] : '';
    };
    const rUrl = firstOf('r');
    const capUrl = firstOf('capture-url');
    const normSet = new Set();
    for (const u of urlSet) {
        if (!u) continue;
        normSet.add(u);
        const k = discoveryUrlKey(u);
        if (k) normSet.add(k);
    }
    const matches = (raw) => {
        if (!raw) return false;
        const k = discoveryUrlKey(raw);
        return normSet.has(raw) || (!!k && normSet.has(k));
    };
    if (matches(rUrl) || matches(capUrl)) return true;
    const pseudo = { url: rUrl, capture_url: capUrl || null };
    for (const cand of normSet) {
        if (articleAnswersTo(pseudo, cand)) return true;
    }
    return tags.some(
        (t) => Array.isArray(t) && t[0] === 'i' && typeof t[1] === 'string' && /^https?:\/\//i.test(t[1])
            && matches(t[1])
    );
}

function compareRecencyThenId(a, b) {
    const dt = (b.created_at || 0) - (a.created_at || 0);
    if (dt !== 0) return dt;
    const idA = String(a.id || '');
    const idB = String(b.id || '');
    return idA < idB ? -1 : (idA > idB ? 1 : 0);
}

/**
 * Select the newest authentic `kind 30023` capture matching `url`, strictly
 * rejecting synthetic briefs/entity pages and outbound-link `#r` collisions,
 * with deterministic NIP-01 lexical event-ID tie-breaking.
 */
export function pickReconstructedArticle(events, url, reconstructFn) {
    if (!url || typeof reconstructFn !== 'function') return null;
    // Deduplicate replaceable kind-30023 coordinates deterministically (newest
    // created_at wins; equal-timestamp ties break by lowest lexical event id).
    const byCoord = new Map();
    for (const ev of events || []) {
        if (!ev || ev.kind !== 30023) continue;
        const dTag = (Array.isArray(ev.tags) && (ev.tags.find((t) => Array.isArray(t) && t[0] === 'd') || [])[1]) || '';
        const key = ev.pubkey && dTag ? `30023:${String(ev.pubkey).toLowerCase()}:${dTag}` : (ev.id || null);
        if (!key) continue;
        const prev = byCoord.get(key);
        if (!prev || compareRecencyThenId(ev, prev) < 0) byCoord.set(key, ev);
    }
    const discSet = new Set(discoveryUrlCandidates(url));
    const candidates = [];

    for (const ev of byCoord.values()) {
        if (isSyntheticArticleEvent(ev)) continue;
        const rebuilt = reconstructFn(ev);
        if (!rebuilt) continue;
        const ownWebIMatch = Array.isArray(ev.tags) && ev.tags.some(
            (t) => Array.isArray(t) && t[0] === 'i' && typeof t[1] === 'string' && /^https?:\/\//i.test(t[1])
                && discSet.has(discoveryUrlKey(t[1]))
        );
        const matchesOwn = articleAnswersTo(rebuilt, url)
            || discSet.has(discoveryUrlKey(rebuilt.url))
            || (rebuilt.capture_url && discSet.has(discoveryUrlKey(rebuilt.capture_url)))
            || ownWebIMatch;
        if (!matchesOwn) continue;
        candidates.push({ ev, article: rebuilt });
    }
    if (!candidates.length) return null;
    candidates.sort((a, b) => compareRecencyThenId(a.ev, b.ev));
    return {
        pick: candidates[0].ev,
        article: candidates[0].article,
        altCount: candidates.length - 1
    };
}

/**
 * Pure relay filter pair for Reader "View others' claims" (`kind 30040`):
 * queries both legacy `#r` and fragment-free NIP-73 `#i`.
 */
export function buildClaimLookupFilters(url, { limit = 200 } = {}) {
    if (typeof url !== 'string' || !url) return [];
    const disc = discoveryUrlCandidates(url);
    const rUrls = [...new Set([url, ...disc])];
    const filters = [];
    if (rUrls.length) filters.push({ kinds: [30040], '#r': rUrls, limit });
    if (disc.length) filters.push({ kinds: [30040], '#i': disc, limit });
    return filters;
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
        ? new Set(urlCandidates.flatMap((u) => [u, discoveryUrlKey(u)]).filter(Boolean))
        : null;

    for (const ev of hop1Events || []) {
        if (!ev || typeof ev.kind !== 'number' || !ev.pubkey) continue;
        const pk = ev.pubkey.toLowerCase();
        signerPubkeys.add(pk);
        const tags = Array.isArray(ev.tags) ? ev.tags : [];
        // Never harvest `#x` from synthetic `30023`s, citation-only `30023`s, or
        // `responds-to` rebuttals — only verified snapshots of the queried page.
        const mayHarvestHash = ev.kind !== 30023
            || (!isSyntheticArticleEvent(ev) && (!discSet || isArticleSnapshotOfUrls(ev, discSet)));
        if (mayHarvestHash) {
            for (const t of tags) {
                if (!Array.isArray(t) || !t[0] || !t[1]) continue;
                if (t[0] === 'x' && HEX64_RE.test(t[1])) hashes.add(t[1].toLowerCase());
            }
        }
        if (ev.kind === 30040) {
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
    const candidates = Array.isArray(urlCandidates) && urlCandidates.length
        ? urlCandidates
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

    const runFilter = async (filter) => {
        try {
            const res = await queryRelays(filter, relays, timeoutMs);
            if (res && typeof res.relaysAnswered === 'number') relaysAnswered = Math.max(relaysAnswered, res.relaysAnswered);
            if (res && typeof res.relaysFailed === 'number') relaysFailed = Math.max(relaysFailed, res.relaysFailed);
            return (res && Array.isArray(res.events)) ? res.events : [];
        } catch (_) {
            relaysFailed = Math.max(relaysFailed, relays.length);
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

    const all = dedupeReplaceable([...hop1Events, ...hop2Events]);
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

    return {
        events: contentEvents,
        profiles,
        relaysAnswered,
        relaysFailed,
        pulledAt: Math.floor(Date.now() / 1000)
    };
}
