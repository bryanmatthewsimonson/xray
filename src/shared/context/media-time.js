// Media timestamp resolver for inline & YouTube overlays.
//
// BACKGROUND-ONLY module: deliberately kept out of `anchor-resolve.js`
// because `diarized-transcript.js` pulls in transcript/event chains that
// must never reach the content bundle (THREAT_MODEL G10).
//
// Priority order (works for BOTH local captures AND foreign NOSTR events
// with ZERO local capture required!):
//   1. W3C Media-Fragments FragmentSelector (`t=<start>,<end>` or `t=<start>`)
//      carried directly on kind-30040 claim anchors (diarized-transcript.js).
//   2. Explicit numeric timestamp (`seconds` / `timestamp`) on forensic
//      maneuver-steps (30062) or local page_notes.
//   3. Local or NOSTR archived article `timeMap` via `timeRangeOfSpan`.
//   4. Preceding `[m:ss](...&t=Ns)` or `#t=N` timestamp link in archived
//      markdown/content.
//   5. null (honestly surfaces in the video's unlocated / page-context list).
//
// Performance invariant:
//   `quoteToMediaRange` is called for EVERY item during `buildPageContext`.
//   - Articles with neither `timeMap` nor `[?&]t=` / `#t=` links exit in O(1)
//     without ever normalizing the body.
//   - Media transcripts cache their normalized index AND sorted timestamp-link
//     positions per article object in a WeakMap, so N items resolve in O(N log K)
//     instead of O(N * |transcript|).

import { buildTextIndex, resolve, locate } from './anchor-resolve.js';
import { timeRangeOfSpan } from '../diarized-transcript.js';

const FRAG_RANGE_RE = /^t=(\d+(?:\.\d+)?)(?:,(\d+(?:\.\d+)?))?$/;
const HAS_TIME_LINK_RE = /(?:[?&]t=|#t=)\d+/;
const TIME_LINK_GLOBAL_RE = /(?:[?&]t=|#t=)(\d+)s?/g;
const MAX_INDEX_CHARS = 500000;

const articleCache = new WeakMap();

function buildSourceEntry(raw) {
    if (typeof raw !== 'string' || !raw) return null;
    const capped = raw.length > MAX_INDEX_CHARS ? raw.slice(0, MAX_INDEX_CHARS) : raw;
    const idx = buildTextIndex([{ ref: 'src', text: capped }]);
    const links = [];
    TIME_LINK_GLOBAL_RE.lastIndex = 0;
    let m;
    while ((m = TIME_LINK_GLOBAL_RE.exec(capped)) !== null) {
        const sec = Number(m[1]);
        if (Number.isFinite(sec) && sec >= 0) {
            links.push({ pos: m.index, sec });
        }
    }
    return { idx, links };
}

function getArticleIndex(article) {
    if (!article || typeof article !== 'object') return null;
    const hit = articleCache.get(article);
    if (hit !== undefined) return hit;

    const hasTimeMap = Array.isArray(article.timeMap) && article.timeMap.length > 0;
    const md = typeof article.markdown === 'string' ? article.markdown : '';
    const ct = typeof article.content === 'string' && article.content !== md ? article.content : '';
    const hasLink = HAS_TIME_LINK_RE.test(md) || HAS_TIME_LINK_RE.test(ct);

    if (!hasTimeMap && !hasLink) {
        articleCache.set(article, null);
        return null;
    }

    const sources = [];
    if (md && (hasTimeMap || HAS_TIME_LINK_RE.test(md))) {
        const entry = buildSourceEntry(md);
        if (entry) sources.push(entry);
    }
    if (ct && (hasTimeMap || HAS_TIME_LINK_RE.test(ct))) {
        const entry = buildSourceEntry(ct);
        if (entry) sources.push(entry);
    }
    const built = sources.length ? { hasTimeMap, timeMap: hasTimeMap ? article.timeMap : null, sources } : null;
    articleCache.set(article, built);
    return built;
}

function lastTimestampBefore(links, offset) {
    if (!links || !links.length) return null;
    let lo = 0;
    let hi = links.length - 1;
    let ans = -1;
    while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (links[mid].pos < offset) {
            ans = mid;
            lo = mid + 1;
        } else {
            hi = mid - 1;
        }
    }
    return ans >= 0 ? links[ans].sec : null;
}

/**
 * Extract `{ startSec, endSec }` from a W3C Media-Fragments FragmentSelector
 * inside an anchor array or object, or null when absent/malformed.
 */
export function timeRangeFromSelectors(anchor) {
    const list = Array.isArray(anchor) ? anchor : (anchor ? [anchor] : []);
    for (const sel of list) {
        if (!sel || sel.type !== 'FragmentSelector') continue;
        const m = FRAG_RANGE_RE.exec(String(sel.value || '').trim());
        if (!m) continue;
        const startSec = Number(m[1]);
        const endSec = m[2] !== undefined ? Number(m[2]) : null;
        if (!Number.isFinite(startSec) || startSec < 0) continue;
        return {
            startSec,
            endSec: (endSec !== null && Number.isFinite(endSec) && endSec > startSec) ? endSec : null
        };
    }
    return null;
}

/**
 * Resolve a quote against a captured article's `timeMap` or timestamp links.
 *
 * @param {string} quote
 * @param {{timeMap?: Array, markdown?: string, content?: string}|null} article
 * @returns {{startSec: number, endSec: number|null}|null}
 */
export function quoteToMediaRange(quote, article) {
    if (!quote || !article) return null;
    const cached = getArticleIndex(article);
    if (!cached) return null;

    for (const entry of cached.sources) {
        const r = resolve(entry.idx, { quote }, { allowFuzzy: false });
        if (!r.range) continue;
        const loc = locate(entry.idx, r.range.start, r.range.end);
        if (!loc) continue;
        if (cached.hasTimeMap) {
            const t = timeRangeOfSpan(cached.timeMap, loc.startOffset, loc.endOffset);
            if (t && Number.isFinite(t.startSec)) {
                return {
                    startSec: t.startSec,
                    endSec: (Number.isFinite(t.endSec) && t.endSec > t.startSec) ? t.endSec : null
                };
            }
        }
        const startSec = lastTimestampBefore(entry.links, loc.startOffset);
        if (startSec !== null) {
            return { startSec, endSec: null };
        }
    }
    return null;
}

/**
 * Resolve `{ startSec, endSec }` for any overlay item using the full
 * priority ladder.
 *
 * @param {{anchor?: Array|object|null, quote?: string, seconds?: number|null, endSeconds?: number|null}} item
 * @param {object|null} [article]
 * @returns {{startSec: number, endSec: number|null}|null}
 */
export function resolveItemMediaTime(item, article = null) {
    if (!item || typeof item !== 'object') return null;

    // 1. Direct W3C FragmentSelector on the event (works with zero local capture)
    const fromFrag = timeRangeFromSelectors(item.anchor);
    if (fromFrag) return fromFrag;

    // 2. Explicit numeric timestamp (30062 maneuver-step or page_notes)
    if (typeof item.seconds === 'number' && Number.isFinite(item.seconds) && item.seconds >= 0) {
        const endSec = (typeof item.endSeconds === 'number' && Number.isFinite(item.endSeconds) && item.endSeconds > item.seconds)
            ? item.endSeconds : null;
        return { startSec: item.seconds, endSec };
    }

    // 3 & 4. Local or NOSTR 30023 transcript timeMap / timestamp links
    if (item.quote && article) {
        return quoteToMediaRange(item.quote, article);
    }

    return null;
}
