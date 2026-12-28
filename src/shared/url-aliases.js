// url-aliases.js — the general URL alias layer.
//
// Lots of addresses serve the SAME document as its canonical URL:
// archive mirrors, cache proxies, AMP caches, paywall strippers — and
// sites the structural resolver (url-identity.js) has never heard of.
// Every URL-keyed join in X-Ray (claims, archive rows, audits) forks
// when the same piece is reached through two addresses. This module is
// the healing map: normalized-alias → normalized-original, persisted
// under the `url_aliases` storage key.
//
// Aliases are OBSERVATIONS, recorded whenever an original is actually
// learned: a successful structural recovery at capture, a relay
// read-back whose event carries a capture-url tag, or the user's
// manual "Set original URL…" in the reader. Resolution is one hop by
// construction — recording flattens chains and refuses cycles — and
// resolving a URL nobody aliased returns it unchanged (idempotent),
// so callers can resolve unconditionally.
//
// Both ends go through the unified normalizer (Utils.normalizeUrl →
// metadata/url-normalizer.js), the same keying every join uses.

import { Storage } from './storage.js';
import { Utils } from './utils.js';
import { extractRawMirrorTarget, matchesDiscoverySource, mirrorDiscoverySource, resolveUrlIdentityFromUrl, stripMirrorDirective } from './url-identity.js';

const KEY = 'url_aliases';
const DISCOVERY_KEY = 'url_discovery_aliases';
const MAX_HOPS = 5;   // defensive bound; writes keep the map flat anyway

function norm(url) {
    try { return Utils.normalizeUrl(String(url || '')) || ''; }
    catch (_) { return ''; }
}

// A direct literal path and a mirror-derived URL can normalize to identical
// strings. Keep the distinction at observation time. Never infer "literal"
// from the absence of the derived store (merge, old install, failed read).
function discoveryEntry(aliasUrl, originalUrl, terminal, disc, hint, previous) {
    const original = norm(originalUrl);
    if (original !== terminal) {
        if (disc[original]?.for === terminal) return disc[original];
        const stripped = stripMirrorDirective(terminal, true);
        return stripped === null ? null : { for: terminal, url: '' };
    }
    const source = mirrorDiscoverySource(originalUrl);
    if (source !== originalUrl) {
        if (mirrorDiscoverySource(original, true) === original) return null;
        return { for: terminal, url: norm(source) };
    }
    if (stripMirrorDirective(terminal, true) === null) return null;
    const mirror = extractRawMirrorTarget(aliasUrl);
    if (mirror) {
        // A structural tab is authoritative. A short code needs a verified
        // long canonical, which Reader may no longer have on a later open.
        const raw = mirror.target ? aliasUrl : hint;
        if (raw && resolveUrlIdentityFromUrl(raw)?.original === terminal) {
            const clean = mirrorDiscoverySource(raw);
            if (clean !== raw) return { for: terminal, url: norm(clean), via: new URL(aliasUrl).origin };
        }
        if (previous?.via) return previous;
        const stripped = stripMirrorDirective(terminal, true);
        return { for: terminal, url: norm(stripped), via: new URL(aliasUrl).origin };
    }
    if (previous) return previous;
    return { for: terminal, url: terminal, literal: true };
}

/**
 * Pure resolution over an already-loaded map. Normalizes the input;
 * returns the terminal original, or the (normalized) input itself when
 * nothing aliases it. Cycle-safe via a visited set + hop bound.
 */
export function resolveWithMap(map, url) {
    let cur = norm(url);
    if (!cur || !map) return cur;
    const seen = new Set([cur]);
    for (let i = 0; i < MAX_HOPS; i++) {
        const next = map[cur];
        if (!next || seen.has(next)) break;
        seen.add(next);
        cur = next;
    }
    return cur;
}

/** The raw map — load once when resolving in a loop. */
export async function loadAliasMap() {
    const map = await Storage.get(KEY, {});
    return (map && typeof map === 'object') ? map : {};
}

export async function loadDiscoveryAliasMap() {
    const m = await Storage.get(DISCOVERY_KEY, {});
    return m && typeof m === 'object' && !Array.isArray(m) ? m : {};
}

/** Reader relay lookups only. Keep the stored identity for cache, joins and publication. */
export async function readerDiscoveryUrl({ url, capture_url: captureUrl }) {
    if (!extractRawMirrorTarget(captureUrl) || typeof url !== 'string') return url;
    const original = norm(url);
    const stripped = stripMirrorDirective(url, true);
    // A retained text field could be the tail of a sorted or dropped directive.
    const unambiguous = (normalized) => /[?&]text=/i.test(normalized) ? '' : normalized;
    // Read the wrapper first. Dropping a tracking field can erase the marker entirely.
    if (resolveUrlIdentityFromUrl(captureUrl)?.original === original) {
        const clean = mirrorDiscoverySource(captureUrl);
        if (clean !== captureUrl) return unambiguous(norm(clean));
        if (stripped === null) return url;
    }
    if (stripped === null) return unambiguous(original) ? url : '';
    // Short snapshot URLs need the hint saved from the long canonical at capture.
    const hints = await loadDiscoveryAliasMap().catch(() => ({}));
    const hint = hints[norm(captureUrl)];
    if (hint?.for === original && hint.via === new URL(captureUrl).origin &&
        matchesDiscoverySource(original, hint.url)) return unambiguous(hint.url);
    return unambiguous(norm(stripped)); // Empty when the original query order cannot be recovered.
}

/**
 * Resolve one URL through the alias map. Idempotent: a URL with no
 * alias entry comes back as itself (normalized).
 */
export async function resolveAlias(url) {
    return resolveWithMap(await loadAliasMap(), url);
}

/**
 * Record that `aliasUrl` is an address of `originalUrl`. Both ends are
 * normalized; self-aliases and invalid URLs are no-ops; a record that
 * would create a cycle is refused (returns false). Writes flatten:
 * the stored value is always the TERMINAL original, and any existing
 * entries pointing at the new alias are re-pointed, so lookups stay
 * one hop and cycles cannot form incrementally.
 */
let writes = Promise.resolve();
export function recordAlias(aliasUrl, originalUrl, mirrorHint = null) {
    // Reader can observe multiple aliases without awaiting the first write.
    const update = () => updateAliases(aliasUrl, originalUrl, mirrorHint);
    // Readers and extension pages share an origin and storage. Content
    // scripts must never contend for a lock controlled by the visited site.
    const protocol = globalThis.location?.protocol;
    if ((protocol === 'chrome-extension:' || protocol === 'moz-extension:') && globalThis.navigator?.locks?.request) {
        return globalThis.navigator.locks.request('xray.url_aliases', update);
    }
    const run = writes.then(update);
    writes = run.catch(() => false);
    return run;
}

async function updateAliases(aliasUrl, originalUrl, mirrorHint) {
    const alias = norm(aliasUrl);
    const original = norm(originalUrl);
    if (!alias || !original || alias === original) return false;

    const [map, disc] = await Promise.all([Storage.getStrict(KEY, {}), Storage.getStrict(DISCOVERY_KEY, {})]);
    if (![map, disc].every((m) => m && typeof m === 'object' && !Array.isArray(m))) return false;
    const terminal = resolveWithMap(map, original);
    if (typeof terminal !== 'string' || terminal === alias) return false;
    const same = map[alias] === terminal;
    // A Reader replay of a normalized pair adds no ordering or provenance.
    // In particular, never promote a restored, flattened alias to a literal.
    if (same && !mirrorHint && originalUrl === terminal) return true;
    const previous = same && disc[alias]?.for === terminal ? disc[alias] : null;
    const entry = discoveryEntry(aliasUrl, originalUrl, terminal, disc, mirrorHint, previous);
    let changed = false;
    function point(k) {
        map[k] = terminal;
        if (entry) {
            if (JSON.stringify(disc[k]) === JSON.stringify(entry)) return;
            disc[k] = entry;
        } else if (Object.hasOwn(disc, k)) delete disc[k];
        else return;
        changed = true;
    }
    point(alias);
    for (const [k, v] of Object.entries(map)) {
        if (v === alias) point(k);
    }
    for (const k of Object.keys(disc)) {
        if (map[k] !== disc[k]?.for) { delete disc[k]; changed = true; }
    }
    if (!changed && same) return true;
    return Storage.setMany(changed ? { [KEY]: map, [DISCOVERY_KEY]: disc } : { [KEY]: map });
}
