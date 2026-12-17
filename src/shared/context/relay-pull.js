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
import { canonicalUrlCandidates } from './anchor-resolve.js';

export const HOP1_URL_KINDS = Object.freeze([
    30023, 30040, 30054, 30055,
    30056, 30057, 30062, 30063, 30064, 1985
]);
export const HOP2_HASH_KINDS = Object.freeze([30056, 30057, 30058, 30068, 30070]);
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

/**
 * Tier 2 opt-in Live Open-Web Discovery URL safety gate.
 * Strictly admits public `https://` pages without embedded credentials,
 * non-local hosts, and outside the default + user-configured blocklist.
 */
export function isSafeForLiveDiscovery(rawUrl, userBlocklist = []) {
    if (typeof rawUrl !== 'string' || !rawUrl) return false;
    let u;
    try { u = new URL(rawUrl); } catch (_) { return false; }
    if (u.protocol !== 'https:') return false;
    if (u.username || u.password) return false;
    const host = u.hostname.toLowerCase().replace(/\.$/, '');
    if (!host || !host.includes('.')) return false;
    if (isPrivateOrLocalIp(host)) return false;
    if (/\.(?:local|internal|lan|home|arpa|onion)$/i.test(host)) return false;

    const blocked = [...DEFAULT_DISCOVERY_BLOCKLIST, ...(Array.isArray(userBlocklist) ? userBlocklist : [])];
    for (const raw of blocked) {
        const entry = String(raw || '').trim().toLowerCase().replace(/^\*\./, '');
        if (!entry) continue;
        if (host === entry || host.endsWith('.' + entry)) return false;
    }
    return true;
}

// ------------------------------------------------------------------
// Filter builders (pure)
// ------------------------------------------------------------------

/**
 * Hop 1 filters: query by canonical URL candidates across both `#r` (verbatim)
 * and `#i` (NIP-73 normalized URL identifier).
 */
export function buildUrlLookupFilters(urlCandidates, { authors = null, limit = 150 } = {}) {
    const urls = [...new Set((urlCandidates || []).filter((u) => typeof u === 'string' && u))];
    if (!urls.length) return [];
    const authorFilter = Array.isArray(authors) && authors.length
        ? { authors: [...new Set(authors.filter((a) => HEX64_RE.test(String(a || ''))).map((a) => a.toLowerCase()))] }
        : {};
    if (Array.isArray(authors) && (!authorFilter.authors || authorFilter.authors.length === 0)) {
        return [];
    }
    return [
        { kinds: [...HOP1_URL_KINDS], '#r': urls, limit, ...authorFilter },
        { kinds: [30054, 30055, 30056, 30057, 30063, 30064], '#i': urls, limit, ...authorFilter }
    ];
}

/**
 * Hop 2 filters derived from Hop 1 events + any locally known hashes:
 *   - `#x` for CaseBriefs (30068), Audits (30056/30057), Extractions (30070)
 *   - `#a` for judgments/links on discovered 30040 claims
 *   - paired counterpart 30040 claims referenced by 30055 edges (so
 *     cross-document contradictions show the paired quote immediately!)
 *   - kind-0 author profiles for attribution
 */
export function buildGraphJoinFilters(hop1Events, { authors = null, knownHashes = [], limit = 150 } = {}) {
    const hashes = new Set((knownHashes || []).filter((h) => HEX64_RE.test(String(h || ''))).map((h) => h.toLowerCase()));
    const claimCoords = new Set();
    const seenClaimCoords = new Set();
    const counterpartD = new Set();
    const counterpartAuthors = new Set();
    const signerPubkeys = new Set();

    for (const ev of hop1Events || []) {
        if (!ev || typeof ev.kind !== 'number' || !ev.pubkey) continue;
        const pk = ev.pubkey.toLowerCase();
        signerPubkeys.add(pk);
        const tags = Array.isArray(ev.tags) ? ev.tags : [];
        for (const t of tags) {
            if (!Array.isArray(t) || !t[0] || !t[1]) continue;
            if (t[0] === 'x' && HEX64_RE.test(t[1])) hashes.add(t[1].toLowerCase());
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
        : canonicalUrlCandidates(url);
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
        const res = await queryRelays(filter, relays, timeoutMs);
        if (res && typeof res.relaysAnswered === 'number') relaysAnswered = Math.max(relaysAnswered, res.relaysAnswered);
        if (res && typeof res.relaysFailed === 'number') relaysFailed = Math.max(relaysFailed, res.relaysFailed);
        return (res && Array.isArray(res.events)) ? res.events : [];
    };

    const hop1Chunks = await Promise.all(hop1Filters.map(runFilter));
    for (const chunk of hop1Chunks) hop1Events.push(...chunk);

    const hop2Filters = buildGraphJoinFilters(hop1Events, { authors, knownHashes });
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
