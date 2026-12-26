// Anchor resolution & canonical URL helpers — pure, DOM-free matching
// core for the inline overlay and Reader Margin.
//
// Builds a normalized text index over opaque segments (the content script
// supplies DOM text nodes as `ref`s), resolves W3C TextQuoteSelector /
// bare quotes to a range in that index, and maps ranges back to
// `(startRef, startOffset, endRef, endOffset)`.
//
// Grounding doctrine (MARGIN_DESIGN.md §5.2):
//   - Own records (`allowFuzzy: true`): exact+context (1.0) → unique
//     exact (0.9) → bounded fuzzy for quotes ≤ FUZZY_MAX_QUOTE chars
//     (threshold ≥ ACCEPT_CONFIDENCE).
//   - Foreign NOSTR records (`allowFuzzy: false`): exact+context or
//     unique bare exact ONLY; fuzzy is refused by policy.
//   - Repeated phrases without disambiguating prefix/suffix NEVER guess
//     first occurrence — they return `{ range: null, reason: 'ambiguous' }`.
//
// Content-bundle safe: imports only url-normalizer.js and url-identity.js
// (zero storage, zero crypto, zero keystore, zero DOM globals).

import { normalize as normalizeUrl } from '../metadata/url-normalizer.js';
import { resolveUrlIdentityFromUrl, articleAnswersTo } from '../url-identity.js';

export const ACCEPT_CONFIDENCE = 0.7;
export const FUZZY_MAX_QUOTE = 200;
export const MAX_PAGE_CHARS = 2 * 1024 * 1024;

const MAX_FUZZY_REGIONS = 50;
const CHUNK_SIZE = 8;

// ------------------------------------------------------------------
// Canonical YouTube & archive URL equivalence (pure)
// ------------------------------------------------------------------

const YT_ID_RE = /^[A-Za-z0-9_-]{6,20}$/;

/**
 * Extract a YouTube video ID from any standard YouTube URL shape:
 *   youtube.com/watch?v=<id>
 *   m.youtube.com/watch?v=<id>
 *   youtu.be/<id>
 *   youtube.com/shorts/<id>
 *   youtube.com/embed/<id>
 *   youtube-nocookie.com/embed/<id>
 *   youtube.com/live/<id>
 * Returns null for non-video URLs.
 */
export function extractYouTubeVideoId(url) {
    if (typeof url !== 'string' || !url) return null;
    let u;
    try { u = new URL(url); } catch (_) { return null; }
    const host = u.hostname.toLowerCase().replace(/^www\./, '');
    if (host === 'youtu.be') {
        const seg = u.pathname.replace(/^\/+/, '').split('/')[0];
        return YT_ID_RE.test(seg) ? seg : null;
    }
    if (host === 'youtube.com' || host === 'm.youtube.com' || host === 'youtube-nocookie.com') {
        if (u.pathname === '/watch') {
            const v = u.searchParams.get('v') || '';
            return YT_ID_RE.test(v) ? v : null;
        }
        const m = /^\/(?:shorts|embed|live)\/([A-Za-z0-9_-]{6,20})(?:\/|$)/.exec(u.pathname);
        if (m && YT_ID_RE.test(m[1])) return m[1];
    }
    return null;
}

/**
 * Canonical watch URL for a YouTube video URL, or null if not YouTube.
 */
export function canonicalYouTubeUrl(url) {
    const id = extractYouTubeVideoId(url);
    return id ? `https://www.youtube.com/watch?v=${id}` : null;
}

/**
 * Every normalized URL address a live page may answer to:
 *   - canonical YouTube watch URL (first when on YouTube)
 *   - recovered original URL for archive/mirror pages (Wayback, archive.today, arXiv, AMP, ghostarchive)
 *   - normalized tab URL
 * Deduplicated, preserving canonical-first order.
 */
export function canonicalUrlCandidates(url) {
    if (typeof url !== 'string' || !url) return [];
    const out = [];
    const add = (raw) => {
        if (typeof raw !== 'string' || !raw) return;
        let norm = '';
        try { norm = normalizeUrl(raw); } catch (_) { return; }
        if (norm && !out.includes(norm)) out.push(norm);
    };
    const yt = canonicalYouTubeUrl(url);
    if (yt) add(yt);
    const mirror = resolveUrlIdentityFromUrl(url);
    if (mirror && mirror.original) {
        const mirrorYt = canonicalYouTubeUrl(mirror.original);
        if (mirrorYt) add(mirrorYt);
        add(mirror.original);
    }
    add(url);
    return out;
}

// eslint-disable-next-line no-control-regex
const DISCOVERY_CTRL_RE = /[\x00-\x1f\x7f]/;
const YOUTUBE_HOSTS = new Set(['youtube.com', 'm.youtube.com', 'youtu.be', 'youtube-nocookie.com']);
const COMMON_CC_SLDS = new Set(['co', 'com', 'org', 'net', 'gov', 'edu', 'ac', 'mil', 'ne', 'or', 'go']);
const MAX_DISCOVERY_CANDIDATES = 8;

function isBareIpOrLocalHost(host) {
    const h = String(host || '').toLowerCase().replace(/^\[|\]$/g, '');
    if (!h || h === 'localhost' || !h.includes('.') || h.includes(':')) return true;
    return /^\d{1,3}(?:\.\d{1,3}){3}$/.test(h);
}

/** Fragment-free normalized HTTP(S) URL matching `event-builder.js` `nip73WebId` without collapsing YouTube variants. */
export function exactWebDiscoveryKey(rawUrl) {
    if (typeof rawUrl !== 'string' || !rawUrl || DISCOVERY_CTRL_RE.test(rawUrl)) return '';
    let parsed;
    try { parsed = new URL(rawUrl); } catch (_) { return ''; }
    if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !parsed.hostname || parsed.username || parsed.password) return '';
    parsed.hash = '';
    const norm = normalizeUrl(parsed.href);
    if (typeof norm !== 'string' || !/^https?:\/\//i.test(norm)) return '';
    const hashIdx = norm.indexOf('#');
    return hashIdx === -1 ? norm : norm.slice(0, hashIdx);
}

/** Canonical discovery key (collapses YouTube variants to canonical watch URL; read-side only). */
export function discoveryUrlKey(rawUrl) {
    const exact = exactWebDiscoveryKey(rawUrl);
    if (!exact) return '';
    const yt = canonicalYouTubeUrl(exact);
    return yt ? exactWebDiscoveryKey(yt) : exact;
}

/** Fragment-free read-side URL discovery candidates (strictly separate from `canonicalUrlCandidates`). */
export function discoveryUrlCandidates(url, {
    canonicalHref = null,
    includeWwwToggle = true,
    maxCandidates = MAX_DISCOVERY_CANDIDATES
} = {}) {
    if (typeof url !== 'string' || !url) return [];
    const cap = Math.max(1, Math.min(MAX_DISCOVERY_CANDIDATES, Number(maxCandidates) || MAX_DISCOVERY_CANDIDATES));
    const out = [];
    const pushKey = (key) => { if (out.length < cap && key && !out.includes(key)) out.push(key); };
    const pushUrl = (raw) => { pushKey(discoveryUrlKey(raw)); pushKey(exactWebDiscoveryKey(raw)); };

    for (const c of canonicalUrlCandidates(url)) pushUrl(c);
    pushUrl(url);

    if (typeof canonicalHref === 'string' && canonicalHref) {
        try {
            const base = new URL(url);
            const rel = new URL(canonicalHref, base.href);
            const baseApex = base.hostname.toLowerCase().replace(/^www\./, '');
            const relApex = rel.hostname.toLowerCase().replace(/^www\./, '');
            const baseHasPath = base.pathname && base.pathname !== '/';
            const relIsRootOnly = (!rel.pathname || rel.pathname === '/') && !rel.search;
            if (baseApex && baseApex === relApex && !(baseHasPath && relIsRootOnly)) pushUrl(rel.href);
        } catch (_) { /* ignore invalid canonicalHref */ }
    }

    if (includeWwwToggle && out.length < cap) {
        for (const cand of [...out]) {
            if (out.length >= cap) break;
            try {
                const u = new URL(cand);
                const host = u.hostname.toLowerCase();
                const apex = host.replace(/^www\./, '');
                if (isBareIpOrLocalHost(apex) || YOUTUBE_HOSTS.has(apex)) continue;
                if (host.startsWith('www.')) {
                    u.hostname = apex;
                    pushKey(exactWebDiscoveryKey(u.href));
                } else {
                    const labels = apex.split('.');
                    const isApex = labels.length === 2 || (labels.length === 3 && labels[2].length === 2 && COMMON_CC_SLDS.has(labels[1]));
                    if (isApex) { u.hostname = `www.${apex}`; pushKey(exactWebDiscoveryKey(u.href)); }
                }
            } catch (_) { /* ignore */ }
        }
    }
    return out;
}

/**
 * Single-source event web identity resolver (B2/B3/D3): honors first `r` tag
 * and `kind 30023` `capture-url`; falls back to first HTTP(S) `i` tag only when
 * primary is absent; secondary conflicting web `i` tags never hijack `ownUrls`.
 */
export function resolveEventWebIdentity(ev) {
    const tags = Array.isArray(ev && ev.tags) ? ev.tags : [];
    const firstRTag = tags.find((t) => Array.isArray(t) && t[0] === 'r');
    const primaryR = (firstRTag && typeof firstRTag[1] === 'string' && exactWebDiscoveryKey(firstRTag[1])) ? firstRTag[1] : '';
    let captureUrl = '';
    const webIs = [];
    for (const t of tags) {
        if (!Array.isArray(t) || typeof t[1] !== 'string' || !t[1]) continue;
        if (t[0] === 'capture-url' && ev && ev.kind === 30023 && !captureUrl && exactWebDiscoveryKey(t[1])) captureUrl = t[1];
        else if (t[0] === 'i' && /^https?:\/\//i.test(t[1]) && exactWebDiscoveryKey(t[1])) webIs.push(t[1]);
    }
    const primaryUrl = primaryR || captureUrl || webIs[0] || '';
    const ownUrls = [];
    if (primaryUrl) ownUrls.push(primaryUrl);
    if (ev && ev.kind === 30023 && captureUrl && !ownUrls.includes(captureUrl)) ownUrls.push(captureUrl);
    return { primaryUrl, captureUrl, ownUrls, webIs, fromFallbackI: !primaryR && !captureUrl && webIs.length > 0 };
}

/** True iff a single-source event's resolved OWN web identity agrees with `pageUrlSet`. */
export function eventMatchesPageUrls(ev, pageUrlSet) {
    if (!ev || !pageUrlSet || pageUrlSet.size === 0) return false;
    const { primaryUrl, captureUrl, ownUrls } = resolveEventWebIdentity(ev);
    if (!ownUrls.length) return false;
    const normSet = new Set();
    for (const u of pageUrlSet) {
        if (typeof u !== 'string' || !u) continue;
        normSet.add(u);
        const ek = exactWebDiscoveryKey(u);
        const dk = discoveryUrlKey(u);
        if (ek) normSet.add(ek);
        if (dk) normSet.add(dk);
    }
    for (const own of ownUrls) {
        if (normSet.has(own)) return true;
        const ek = exactWebDiscoveryKey(own);
        const dk = discoveryUrlKey(own);
        if ((ek && normSet.has(ek)) || (dk && normSet.has(dk))) return true;
    }
    if (ev.kind === 30023) {
        const pseudo = { url: primaryUrl, capture_url: captureUrl || null };
        for (const cand of normSet) { if (articleAnswersTo(pseudo, cand)) return true; }
    }
    return false;
}

// ------------------------------------------------------------------
// Normalization (with a normalized-index -> raw-index map)
// ------------------------------------------------------------------

function foldChar(ch) {
    if (/\s/.test(ch)) return ' ';
    if ('‘’‚‛`´'.includes(ch)) return "'";
    if ('“”„‟«»'.includes(ch)) return '"';
    if ('–—―‒‐‑−'.includes(ch)) return '-';
    return ch;
}

/**
 * Normalize `raw` and keep, for every output char, the index of the raw
 * char it came from. Returns `{ text, idx }`.
 */
function normalizeWithMap(raw, trim = true) {
    const chars = [];
    const idx = [];
    const src = String(raw == null ? '' : raw);
    for (let i = 0; i < src.length;) {
        const cp = src.codePointAt(i);
        const ch = String.fromCodePoint(cp);
        const rawIndex = i;
        i += ch.length;
        for (const c of ch.normalize('NFKC')) {
            for (const f of foldChar(c)) {
                chars.push(f);
                idx.push(rawIndex);
            }
        }
    }
    // Strip Markdown `[text](url)` link wrappers and emphasis markers (`*`, `_`).
    const s = chars.join('');
    const drop = new Uint8Array(chars.length);
    const linkRe = /\[([^\]]*)\]\([^)]*\)/g;
    let m;
    while ((m = linkRe.exec(s)) !== null) {
        drop[m.index] = 1;
        const textEnd = m.index + 1 + m[1].length;
        for (let k = textEnd; k < m.index + m[0].length; k++) drop[k] = 1;
    }
    for (let k = 0; k < chars.length; k++) {
        if (chars[k] === '*' || chars[k] === '_') drop[k] = 1;
    }
    const outChars = [];
    const outIdx = [];
    for (let k = 0; k < chars.length; k++) {
        if (drop[k]) continue;
        if (chars[k] === ' ') {
            const prev = outChars[outChars.length - 1];
            if (prev === ' ') continue;
            if (prev === undefined && trim) continue;
        }
        outChars.push(chars[k]);
        outIdx.push(idx[k]);
    }
    if (trim && outChars[outChars.length - 1] === ' ') {
        outChars.pop();
        outIdx.pop();
    }
    return { text: outChars.join(''), idx: outIdx };
}

export function normalizeForMatch(s) {
    return normalizeWithMap(s, true).text;
}

// ------------------------------------------------------------------
// Index
// ------------------------------------------------------------------

/**
 * Build a flattened normalized text index over opaque `{ ref, text }` segments.
 */
export function buildTextIndex(segments) {
    let text = '';
    const map = [];
    let oversize = false;
    for (const seg of segments || []) {
        if (!seg) continue;
        const n = normalizeWithMap(seg.text, true);
        if (!n.text) continue;
        const sep = text.length > 0 ? 1 : 0;
        if (text.length + sep + n.text.length > MAX_PAGE_CHARS) {
            oversize = true;
            break;
        }
        if (sep) text += ' ';
        const start = text.length;
        text += n.text;
        map.push({
            start,
            end: text.length,
            ref: seg.ref,
            rawStart: n.idx[0],
            rawIdx: n.idx
        });
    }
    return { text, map, oversize };
}

/**
 * Map a normalized `[start, end)` range back to `(startRef, startOffset, endRef, endOffset)`.
 */
export function locate(index, start, end) {
    const map = index && index.map;
    if (!Array.isArray(map) || map.length === 0) return null;
    let si = map.findIndex((e) => start < e.end);
    if (si < 0) si = map.length - 1;
    const sEntry = map[si];
    const sLocal = Math.max(start, sEntry.start) - sEntry.start;
    const lastChar = Math.max(end, start + 1) - 1;
    let ei = si;
    for (let i = si; i < map.length; i++) {
        if (lastChar >= map[i].start) ei = i;
        else break;
    }
    const eEntry = map[ei];
    const eLocal = Math.min(lastChar, eEntry.end - 1) - eEntry.start;
    return {
        startRef: sEntry.ref,
        startOffset: sEntry.rawIdx[Math.min(sLocal, sEntry.rawIdx.length - 1)],
        endRef: eEntry.ref,
        endOffset: eEntry.rawIdx[Math.max(eLocal, 0)] + 1
    };
}

// ------------------------------------------------------------------
// Matching helpers
// ------------------------------------------------------------------

function findAllOccurrences(haystack, needle, cap = 4) {
    if (!needle) return [];
    const hits = [];
    let pos = 0;
    while (pos <= haystack.length - needle.length) {
        const at = haystack.indexOf(needle, pos);
        if (at < 0) break;
        hits.push(at);
        if (hits.length >= cap) break;
        pos = at + 1;
    }
    return hits;
}

function selectorQuote(anchor) {
    const list = Array.isArray(anchor) ? anchor : (anchor ? [anchor] : []);
    return list.find((s) => s && s.type === 'TextQuoteSelector' && typeof s.exact === 'string' && s.exact.trim()) || null;
}

function editDistance(a, b, maxDist) {
    const la = a.length;
    const lb = b.length;
    if (Math.abs(la - lb) > maxDist) return maxDist + 1;
    let prev = new Uint16Array(lb + 1);
    let curr = new Uint16Array(lb + 1);
    for (let j = 0; j <= lb; j++) prev[j] = j;
    for (let i = 1; i <= la; i++) {
        curr[0] = i;
        let rowMin = curr[0];
        const ca = a.charCodeAt(i - 1);
        for (let j = 1; j <= lb; j++) {
            const cost = ca === b.charCodeAt(j - 1) ? 0 : 1;
            const v = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
            curr[j] = v;
            if (v < rowMin) rowMin = v;
        }
        if (rowMin > maxDist) return maxDist + 1;
        const tmp = prev;
        prev = curr;
        curr = tmp;
    }
    return prev[lb];
}

function fuzzyMatch(haystack, needle) {
    if (!needle || needle.length < 12 || needle.length > FUZZY_MAX_QUOTE) return null;
    const maxDist = Math.floor(needle.length * (1 - ACCEPT_CONFIDENCE));
    if (maxDist <= 0) return null;

    // Seed candidate regions with non-overlapping chunks of the needle.
    const step = Math.max(CHUNK_SIZE, Math.floor(needle.length / 6));
    const starts = new Set();
    for (let off = 0; off + CHUNK_SIZE <= needle.length; off += step) {
        const chunk = needle.slice(off, off + CHUNK_SIZE);
        let pos = 0;
        let found = 0;
        while (found < 8 && starts.size < MAX_FUZZY_REGIONS) {
            const at = haystack.indexOf(chunk, pos);
            if (at < 0) break;
            const est = Math.max(0, at - off);
            starts.add(est);
            pos = at + 1;
            found += 1;
        }
        if (starts.size >= MAX_FUZZY_REGIONS) break;
    }

    let best = null;
    for (const est of starts) {
        const lo = Math.max(0, est - maxDist);
        const hi = Math.min(haystack.length, est + needle.length + maxDist);
        const win = haystack.slice(lo, hi);
        if (win.length < needle.length - maxDist) continue;
        // Slide exact-length window inside the small candidate region.
        const maxShift = Math.max(0, win.length - needle.length);
        for (let s = 0; s <= maxShift; s++) {
            const slice = win.slice(s, s + needle.length);
            const dist = editDistance(needle, slice, maxDist);
            if (dist > maxDist) continue;
            const score = 1 - dist / needle.length;
            if (!best || score > best.score) {
                best = { start: lo + s, end: lo + s + needle.length, score };
            }
        }
    }
    if (!best || best.score < ACCEPT_CONFIDENCE) return null;
    return best;
}

/**
 * Resolve an item's anchor/quote against `index`.
 *
 * Returns `{ range: {start, end} | null, confidence: number, method: string, reason?: string }`.
 * Reasons on failure: `'oversize'`, `'empty'`, `'ambiguous'`, `'not-found'`.
 *
 * @param {{text: string, map: Array, oversize?: boolean}} index
 * @param {{anchor?: Array|object|null, quote?: string, allowFuzzy?: boolean}} item
 * @param {{allowFuzzy?: boolean}} [opts]
 */
export function resolve(index, item, opts = {}) {
    if (!index || index.oversize) {
        return { range: null, confidence: 0, method: 'none', reason: 'oversize' };
    }
    const text = index.text || '';
    if (!text || !item) {
        return { range: null, confidence: 0, method: 'none', reason: 'empty' };
    }

    const allowFuzzy = opts.allowFuzzy !== undefined
        ? !!opts.allowFuzzy
        : (item.allowFuzzy !== false);

    const tqs = selectorQuote(item.anchor);
    const rawExact = (tqs && tqs.exact) || item.quote || '';
    const exact = normalizeForMatch(rawExact);
    if (!exact) {
        return { range: null, confidence: 0, method: 'none', reason: 'empty' };
    }

    const prefix = tqs && tqs.prefix ? normalizeForMatch(tqs.prefix) : '';
    const suffix = tqs && tqs.suffix ? normalizeForMatch(tqs.suffix) : '';

    // 1. TextQuoteSelector with prefix + suffix (exact context disambiguation)
    if (prefix || suffix) {
        const hits = findAllOccurrences(text, exact, 32);
        if (hits.length > 0) {
            const preMatches = (at) => !prefix
                || text.slice(Math.max(0, at - prefix.length - 6), at).trimEnd().endsWith(prefix);
            const sufMatches = (at) => !suffix
                || text.slice(at + exact.length, at + exact.length + suffix.length + 6).trimStart().startsWith(suffix);

            const ctxMatches = hits.filter((at) => preMatches(at) && sufMatches(at));
            if (ctxMatches.length === 1) {
                const s = ctxMatches[0];
                return { range: { start: s, end: s + exact.length }, confidence: 1.0, method: 'quote-context' };
            }
            // Partial context fallback: prefix-only or suffix-only unique hit
            if (prefix && suffix && ctxMatches.length === 0) {
                const preOnly = hits.filter(preMatches);
                if (preOnly.length === 1) {
                    const s = preOnly[0];
                    return { range: { start: s, end: s + exact.length }, confidence: 0.95, method: 'quote-prefix' };
                }
                const sufOnly = hits.filter(sufMatches);
                if (sufOnly.length === 1) {
                    const s = sufOnly[0];
                    return { range: { start: s, end: s + exact.length }, confidence: 0.92, method: 'quote-suffix' };
                }
            }
            if (hits.length > 1) {
                return { range: null, confidence: 0, method: 'none', reason: 'ambiguous' };
            }
        }
    }

    // 2. Bare exact — MUST be unique on the page (never guess first occurrence!)
    const exactHits = findAllOccurrences(text, exact, 2);
    if (exactHits.length === 1) {
        const s = exactHits[0];
        return { range: { start: s, end: s + exact.length }, confidence: 0.9, method: 'exact-unique' };
    }
    if (exactHits.length > 1) {
        return { range: null, confidence: 0, method: 'none', reason: 'ambiguous' };
    }

    // Case-insensitive exact fallback (still unique-only; absorbs headline/CSS casing shifts)
    const lowerText = text.toLowerCase();
    const lowerExact = exact.toLowerCase();
    const ciHits = findAllOccurrences(lowerText, lowerExact, 2);
    if (ciHits.length === 1) {
        const s = ciHits[0];
        return { range: { start: s, end: s + exact.length }, confidence: 0.88, method: 'exact-ci-unique' };
    }
    if (ciHits.length > 1) {
        return { range: null, confidence: 0, method: 'none', reason: 'ambiguous' };
    }

    // 3. Bounded fuzzy match (OWN records ONLY — foreign records refuse fuzzy per MARGIN_DESIGN §5.2)
    if (allowFuzzy) {
        const fz = fuzzyMatch(lowerText, lowerExact);
        if (fz && fz.score >= ACCEPT_CONFIDENCE) {
            return { range: { start: fz.start, end: fz.end }, confidence: fz.score, method: 'fuzzy' };
        }
    }

    return { range: null, confidence: 0, method: 'none', reason: 'not-found' };
}
