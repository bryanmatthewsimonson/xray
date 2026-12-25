// Local RAG chunker & tokenizer — splits unified-archive articles,
// diarized transcripts, claims, extracted assertions, and page notes
// into grounded, timestamp-preserving retrieval chunks.
//
// PURE module: zero DOM, zero chrome.*, zero network.
//
// Design choices:
//   - SponsorBlock / Jev flagged sponsor segments are masked via
//     `maskSponsorTextForAnalysis` BEFORE chunking so ad reads never
//     pollute retrieval, while stored `article.markdown` and hashes
//     remain completely untouched.
//   - Every article/transcript chunk preserves exact `[charStart, charEnd)`
//     offsets into the original markdown body AND `[startSec, endSec]`
//     media offsets (from `article.timeMap` or inline `[MM:SS]`/`&t=Ns`
//     anchors), so retrieved passages jump straight to the Reader
//     passage or Blossom/YouTube timestamp.

import { Utils } from '../utils.js';
import { matchingSponsorSegment } from '../jev-sponsors.js';
import { suggestSourceType } from '../truth-taxonomy.js';
import { normalizeBeat } from '../audit/beats.js';
import { buildDeterministicContextHeader } from './context-enrich.js';

export const CHUNK_TARGET_CHARS = 900;
export const CHUNK_MAX_CHARS = 1400;
export const CHUNK_MIN_CHARS = 120;
export const CHUNK_OVERLAP_CHARS = 150;
export const MAX_CHUNKS_PER_ARTICLE = 400;

const STOPWORDS = new Set([
    'a', 'an', 'and', 'are', 'as', 'at', 'be', 'been', 'being', 'but', 'by',
    'can', 'could', 'did', 'do', 'does', 'doing', 'done', 'for', 'from', 'had',
    'has', 'have', 'having', 'he', 'her', 'here', 'hers', 'him', 'his', 'how',
    'i', 'if', 'in', 'into', 'is', 'it', 'its', 'just', 'me', 'more', 'most',
    'my', 'no', 'nor', 'not', 'now', 'of', 'on', 'or', 'other', 'our', 'out',
    'over', 'own', 'same', 'she', 'should', 'so', 'some', 'such', 'than',
    'that', 'the', 'their', 'them', 'then', 'there', 'these', 'they', 'this',
    'those', 'through', 'to', 'too', 'under', 'until', 'up', 'very', 'was',
    'we', 'were', 'what', 'when', 'where', 'which', 'while', 'who', 'whom',
    'why', 'will', 'with', 'would', 'you', 'your'
]);

const HEADING_RE = /^(#{1,6})\s+(.+)$/;
const SPEAKER_LINE_RE = /^\*\*([^*]{1,80}):\*\*\s*/;
const INLINE_TIME_LINK_RE = /\[(\d{1,2}):(\d{2})(?::(\d{2}))?\]\([^)]*\)/;
const INLINE_TIME_BRACKET_RE = /\[(\d{1,2}):(\d{2})(?::(\d{2}))?\]/;
const QUERY_TIME_RE = /[?&#]t=(\d+(?:\.\d+)?)s?\b/i;

/**
 * Light suffix normalization for English lexical recall without external
 * stemmer dependencies. Preserves acronyms, numbers, and short tokens.
 */
export function normalizeTerm(raw) {
    const t = String(raw || '').toLowerCase().trim();
    if (!t || t.length < 2) return '';
    if (/^\d+$/.test(t)) return t;
    if (t.length <= 3) return t;
    if (t.endsWith('ies') && t.length > 5) return t.slice(0, -3) + 'y';
    if (t.endsWith('ing') && t.length > 6) return t.slice(0, -3);
    if (t.endsWith('ed') && t.length > 5) return t.slice(0, -2);
    if (t.endsWith('es') && t.length > 5 && !t.endsWith('ses')) return t.slice(0, -2);
    if (t.endsWith('s') && !t.endsWith('ss') && !t.endsWith('us') && t.length > 4) return t.slice(0, -1);
    return t;
}

/**
 * Tokenize text into normalized indexable terms. Keeps hyphenated
 * technical tokens (both whole and split parts) so e.g. `SARS-CoV-2`
 * matches both `sars-cov-2` and `sars` / `cov`.
 *
 * @param {string} text
 * @returns {string[]}
 */
export function tokenize(text) {
    const src = String(text || '');
    if (!src) return [];
    const matches = src.toLowerCase().match(/[a-z0-9]+(?:[-'][a-z0-9]+)*/g);
    if (!matches) return [];
    const out = [];
    for (const raw of matches) {
        if (raw.includes('-')) {
            if (raw.length >= 2 && !STOPWORDS.has(raw)) out.push(raw);
            for (const part of raw.split('-')) {
                const n = normalizeTerm(part);
                if (n && !STOPWORDS.has(n)) out.push(n);
            }
            continue;
        }
        const cleaned = raw.replace(/'s$/, '').replace(/'/g, '');
        if (!cleaned || STOPWORDS.has(cleaned)) continue;
        const norm = normalizeTerm(cleaned);
        if (norm && !STOPWORDS.has(norm)) out.push(norm);
    }
    return out;
}

/**
 * Count term frequencies in a token list.
 * @param {string[]} tokens
 * @returns {{ tokenCounts: Record<string, number>, tokenLen: number }}
 */
export function countTokens(tokens) {
    const tokenCounts = Object.create(null);
    let tokenLen = 0;
    for (const t of tokens || []) {
        if (!t) continue;
        tokenCounts[t] = (tokenCounts[t] || 0) + 1;
        tokenLen += 1;
    }
    return { tokenCounts, tokenLen };
}

/** Fast deterministic FNV-1a 64-bit-ish (two 32-bit halves) hex fingerprint. */
export function fastFingerprint(input) {
    const str = String(input || '');
    let h1 = 0x811c9dc5;
    let h2 = 0x811c9dc5 ^ 0x9e3779b9;
    for (let i = 0; i < str.length; i++) {
        const c = str.charCodeAt(i);
        h1 ^= c;
        h1 = Math.imul(h1, 0x01000193);
        h2 ^= (c + i) & 0xffff;
        h2 = Math.imul(h2, 0x01000193);
    }
    return (h1 >>> 0).toString(16).padStart(8, '0') + (h2 >>> 0).toString(16).padStart(8, '0');
}

/** Parse first timestamp in seconds from a paragraph, or null. */
export function parseInlineTimestampSec(text) {
    const s = String(text || '');
    const mLink = INLINE_TIME_LINK_RE.exec(s) || INLINE_TIME_BRACKET_RE.exec(s);
    if (mLink) {
        const a = Number(mLink[1]);
        const b = Number(mLink[2]);
        const c = mLink[3] !== undefined ? Number(mLink[3]) : null;
        if (Number.isFinite(a) && Number.isFinite(b)) {
            return c !== null && Number.isFinite(c) ? (a * 3600 + b * 60 + c) : (a * 60 + b);
        }
    }
    const mQ = QUERY_TIME_RE.exec(s);
    if (mQ) {
        const sec = Number(mQ[1]);
        if (Number.isFinite(sec)) return sec;
    }
    return null;
}

/** Strip markdown link URLs/formatting noise from display snippet while keeping words. */
export function cleanChunkForEmbedding(text, {
    title = '', heading = '', speaker = '',
    sourceType = '', beats = [], publishedYear = '',
    entityNames = [], contextHeader = ''
} = {}) {
    const parts = [];
    if (title) parts.push(`Title: ${title}`);
    const meta = [];
    if (sourceType) meta.push(`Type: ${sourceType}`);
    if (publishedYear) meta.push(`Year: ${publishedYear}`);
    if (Array.isArray(beats) && beats.length) meta.push(`Topics: ${beats.slice(0, 4).join(', ')}`);
    if (meta.length) parts.push(meta.join(' | '));
    if (heading) parts.push(`Section: ${heading}`);
    if (speaker) parts.push(`Speaker: ${speaker}`);
    if (Array.isArray(entityNames) && entityNames.length) {
        parts.push(`Entities: ${entityNames.slice(0, 8).join(', ')}`);
    }
    const effContext = String(contextHeader || '').trim()
        || buildDeterministicContextHeader({
            title, heading, speaker, sourceType, beats,
            publishedAt: publishedYear ? Date.UTC(Number(publishedYear), 0, 1) : 0,
            entityNames
        });
    if (effContext) parts.push(`Context: ${effContext}`);
    const body = String(text || '')
        .replace(/!\[([^\]]*)\]\([^)]+\)/g, '$1')
        .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
        .replace(/\s+/g, ' ')
        .trim();
    if (body) parts.push(body);
    return parts.join('\n').slice(0, 2200);
}

function extractCanonicalBeats(keywords) {
    if (!Array.isArray(keywords) || keywords.length === 0) return [];
    const seen = new Set();
    for (const raw of keywords) {
        const b = normalizeBeat(raw);
        if (b) seen.add(b);
    }
    return [...seen];
}

function extractOutboundUrls(article, rawBody, selfUrl) {
    const seen = new Set();
    const selfNorm = Utils.normalizeUrl(selfUrl || '');
    const add = (u) => {
        if (!u || typeof u !== 'string') return;
        const trimmed = u.trim();
        if (!/^https?:\/\//i.test(trimmed)) return;
        const norm = Utils.normalizeUrl(trimmed);
        if (!norm || norm === selfNorm) return;
        seen.add(norm);
    };
    for (const l of (Array.isArray(article && article.links) ? article.links : [])) {
        if (l && !l.internal) add(typeof l === 'string' ? l : l.url);
    }
    for (const l of (Array.isArray(article && article.outboundLinks) ? article.outboundLinks : [])) {
        if (l) add(typeof l === 'string' ? l : l.url);
    }
    const mdRe = /\]\((https?:\/\/[^)\s]+)\)/g;
    let m;
    while ((m = mdRe.exec(String(rawBody || ''))) !== null && seen.size < 40) {
        add(m[1]);
    }
    return [...seen].slice(0, 40);
}

// Check once per article. Binary search needs monotone ends, and stopping
// at the right edge needs monotone starts. Imported maps may lack either.
function isOrderedTimeMap(timeMap) {
    let prev = null;
    for (const entry of timeMap) {
        if (!entry || !Number.isFinite(entry.start) || !Number.isFinite(entry.end)) return false;
        if (prev && (entry.start < prev.start || entry.end < prev.end)) return false;
        prev = entry;
    }
    return true;
}

function resolveTimeRangeForSpan(timeMap, ordered, charStart, charEnd, fallbackText) {
    if (timeMap && timeMap.length && Number.isFinite(charStart)) {
        const end = Math.max(charEnd, charStart + 1);
        let lo = 0;
        if (ordered) {
            // First entry whose exclusive end is past the span's start.
            let hi = timeMap.length;
            while (lo < hi) {
                const mid = Math.floor((lo + hi) / 2);
                if (timeMap[mid].end <= charStart) lo = mid + 1;
                else hi = mid;
            }
        }
        let first = null;
        let last = null;
        for (let i = lo; i < timeMap.length; i++) {
            const entry = timeMap[i];
            if (ordered) {
                if (entry.start >= end) break;
            } else {
                // Keep the original first/last match order even on irregular maps.
                if (!entry || !Number.isFinite(entry.start) || !Number.isFinite(entry.end)
                    || entry.end <= charStart || entry.start >= end) continue;
            }
            first ||= entry;
            last = entry;
        }
        if (first) {
            const startSec = Number.isFinite(first.startSec) ? first.startSec : null;
            const endSec = Number.isFinite(last.endSec) ? last.endSec : startSec;
            if (startSec !== null) return { startSec, endSec };
        }
    }
    const inline = parseInlineTimestampSec(fallbackText);
    if (inline !== null) return { startSec: inline, endSec: inline };
    return { startSec: null, endSec: null };
}

function resolveEntitiesForRefs(refs, entitiesById) {
    const ids = [];
    const names = [];
    const seen = new Set();
    for (const ref of refs || []) {
        const eid = typeof ref === 'string' ? ref : (ref && ref.entity_id);
        if (!eid || seen.has(eid)) continue;
        seen.add(eid);
        ids.push(eid);
        const ent = entitiesById && entitiesById[eid];
        const name = (ent && ent.name) || (ref && ref.name) || '';
        if (name) names.push(name);
    }
    return { entityIds: ids, entityNames: names };
}

/**
 * Split a markdown body into paragraphs with exact `[start, end)` offsets
 * and active section heading tracking.
 */
function parseMarkdownBlocks(markdown) {
    const text = String(markdown || '');
    if (!text.trim()) return [];
    const blocks = [];
    let currentHeading = '';
    const re = /[^\n]+(?:\n(?!\s*\n)[^\n]+)*/g;
    let m;
    while ((m = re.exec(text)) !== null) {
        const raw = m[0];
        const trimmed = raw.trim();
        if (!trimmed) continue;
        const start = m.index;
        const end = m.index + raw.length;
        const hMatch = HEADING_RE.exec(trimmed);
        if (hMatch && !trimmed.includes('\n')) {
            currentHeading = hMatch[2].trim();
            continue;
        }
        // Skip boilerplate capture metadata fences / bare horizontal rules
        if (/^[-*_]{3,}$/.test(trimmed)) continue;
        const spMatch = SPEAKER_LINE_RE.exec(trimmed);
        blocks.push({
            text: trimmed,
            start,
            end,
            heading: currentHeading,
            speaker: spMatch ? spMatch[1].trim() : ''
        });
    }
    return blocks;
}

/**
 * Split one overly long paragraph along sentence boundaries with overlap.
 */
function splitLongBlock(block) {
    if (block.text.length <= CHUNK_MAX_CHARS) return [block];
    const pieces = [];
    const text = block.text;
    let cursor = 0;
    while (cursor < text.length && pieces.length < 40) {
        let end = Math.min(text.length, cursor + CHUNK_TARGET_CHARS);
        if (end < text.length) {
            // Prefer breaking at sentence boundary within window
            const slice = text.slice(cursor, Math.min(text.length, cursor + CHUNK_MAX_CHARS));
            const sentBreak = slice.lastIndexOf('. ', CHUNK_MAX_CHARS - 20);
            const qBreak = slice.lastIndexOf('? ', CHUNK_MAX_CHARS - 20);
            const nlBreak = slice.lastIndexOf('\n', CHUNK_MAX_CHARS - 20);
            const best = Math.max(sentBreak, qBreak, nlBreak);
            if (best >= CHUNK_MIN_CHARS) {
                end = cursor + best + 1;
            } else {
                const space = text.lastIndexOf(' ', end);
                if (space > cursor + CHUNK_MIN_CHARS) end = space;
            }
        }
        const sub = text.slice(cursor, end).trim();
        if (sub) {
            pieces.push({
                text: sub,
                start: block.start + cursor,
                end: block.start + end,
                heading: block.heading,
                speaker: block.speaker
            });
        }
        if (end >= text.length) break;
        const nextCursor = Math.max(cursor + CHUNK_MIN_CHARS, end - CHUNK_OVERLAP_CHARS);
        cursor = nextCursor;
    }
    return pieces;
}

function buildChunkPayload({
    chunkId, docId, kind, url, articleHash, title, author, publication,
    platform, publishedAt, text, heading, charStart, charEnd,
    startSec, endSec, speaker, entityIds, entityNames, claimId, hasMedia, blossomUrl,
    sourceType = '', beats = [], outboundUrls = [], contextHeader = ''
}) {
    const indexable = [title, heading, speaker, sourceType, ...(beats || []), ...(entityNames || []), contextHeader, text]
        .filter(Boolean).join('\n');
    const { tokenCounts, tokenLen } = countTokens(tokenize(indexable));
    return {
        chunkId,
        docId,
        kind,
        url: url || '',
        articleHash: articleHash || '',
        title: title || '',
        author: author || '',
        publication: publication || '',
        platform: platform || '',
        publishedAt: publishedAt || 0,
        sourceType: sourceType || '',
        beats: Array.isArray(beats) ? beats : [],
        outboundUrls: Array.isArray(outboundUrls) ? outboundUrls : [],
        contextHeader: contextHeader || '',
        text,
        heading: heading || '',
        charStart: Number.isFinite(charStart) ? charStart : null,
        charEnd: Number.isFinite(charEnd) ? charEnd : null,
        startSec: Number.isFinite(startSec) ? startSec : null,
        endSec: Number.isFinite(endSec) ? endSec : null,
        speaker: speaker || '',
        entityIds: entityIds || [],
        entityNames: entityNames || [],
        claimId: claimId || '',
        hasMedia: !!hasMedia,
        blossomUrl: blossomUrl || '',
        tokenCounts,
        tokenLen,
        fingerprint: fastFingerprint(`${kind}|${title}|${heading}|${speaker}|${sourceType}|${(beats || []).join(',')}|${contextHeader}|${text}`)
    };
}

/**
 * Chunk a cached archive article/transcript record into retrieval chunks.
 * Returns `{ doc, chunks }` or `null` when the record has no indexable text.
 *
 * @param {object} rec - row from `xray-archive` `articles` store
 * @param {object} [opts]
 * @param {Record<string, object>} [opts.entitiesById]
 * @param {Array} [opts.sponsorSegments]
 */
export function chunkArticleRecord(rec, { entitiesById = {}, sponsorSegments = null } = {}) {
    if (!rec || !rec.article) return null;
    const art = rec.article;
    const url = Utils.normalizeUrl(rec.url || art.url || '');
    if (!url) return null;

    const rawBody = String(art.markdown || art.textContent || art.content || '').trim();
    const title = String(art.title || url).trim();
    if (!rawBody && !title) return null;

    const sponsors = Array.isArray(sponsorSegments)
        ? sponsorSegments
        : (Array.isArray(art.sponsorSegments) ? art.sponsorSegments : null);

    const docId = `article:${rec.urlHash || fastFingerprint(url)}`;
    const articleHash = String(rec.articleHash || art._articleHash || '');
    const author = String(art.author || art.byline || '').trim();
    const publication = String(art.siteName || art.publication || '').trim();
    const platform = String(art.platform || '').trim();
    const publishedAt = Number(art.publishedTimestamp || rec.cachedAt || 0) || 0;
    const sourceType = String(art.source_type || suggestSourceType(art) || '').trim();
    const beats = extractCanonicalBeats(art.keywords);
    const outboundUrls = extractOutboundUrls(art, rawBody, url);
    const timeMap = Array.isArray(art.timeMap) ? art.timeMap : null;
    const ordered = timeMap && isOrderedTimeMap(timeMap);
    const mediaArchive = Array.isArray(art.mediaArchive) ? art.mediaArchive : [];
    const playableMedia = mediaArchive.find((m) => m && (m.url || m.sha256) && /^(video|audio)\//.test(m.mime || m.type || ''));
    const hasMedia = mediaArchive.length > 0;
    const blossomUrl = playableMedia ? (playableMedia.url || '') : '';
    const { entityIds, entityNames } = resolveEntitiesForRefs(art.entities, entitiesById);

    // Filter out SponsorBlock / Jev sponsor blocks AFTER parsing rawBody so
    // non-sponsor chunks keep exact [charStart, charEnd) offsets into raw
    // `article.markdown` and align byte-for-byte with `article.timeMap`.
    const parsedBlocks = parseMarkdownBlocks(rawBody);
    const rawBlocks = (sponsors && sponsors.length > 0)
        ? parsedBlocks.filter((b) => {
            const { startSec } = resolveTimeRangeForSpan(timeMap, ordered, b.start, b.end, b.text);
            return startSec === null || !matchingSponsorSegment(startSec, sponsors);
        })
        : parsedBlocks;
    const expanded = [];
    for (const b of rawBlocks) {
        for (const p of splitLongBlock(b)) expanded.push(p);
    }

    // Coalesce short adjacent blocks under the same heading up to CHUNK_TARGET_CHARS
    const groups = [];
    let current = null;
    for (const block of expanded) {
        if (!current) {
            current = {
                texts: [block.text],
                len: block.text.length,
                start: block.start,
                end: block.end,
                heading: block.heading,
                speaker: block.speaker
            };
            continue;
        }
        const sameHeading = current.heading === block.heading;
        const wouldLen = current.len + 2 + block.text.length;
        if (sameHeading && wouldLen <= CHUNK_TARGET_CHARS) {
            current.texts.push(block.text);
            current.len = wouldLen;
            current.end = block.end;
            if (!current.speaker && block.speaker) current.speaker = block.speaker;
        } else {
            groups.push(current);
            current = {
                texts: [block.text],
                len: block.text.length,
                start: block.start,
                end: block.end,
                heading: block.heading,
                speaker: block.speaker
            };
        }
    }
    if (current) groups.push(current);

    if (groups.length === 0 && title) {
        groups.push({ texts: [title], len: title.length, start: 0, end: title.length, heading: '', speaker: '' });
    }

    const capped = groups.slice(0, MAX_CHUNKS_PER_ARTICLE);
    const isTranscript = !!(timeMap && timeMap.length > 0)
        || platform === 'youtube' || platform === 'media'
        || /##\s+Transcript\b/i.test(rawBody);
    const kind = isTranscript ? 'transcript' : 'article';

    const chunks = capped.map((g, idx) => {
        const text = g.texts.join('\n\n');
        const { startSec, endSec } = resolveTimeRangeForSpan(timeMap, ordered, g.start, g.end, text);
        return buildChunkPayload({
            chunkId: `${docId}#${idx}`,
            docId,
            kind,
            url,
            articleHash,
            title,
            author,
            publication,
            platform,
            publishedAt,
            text,
            heading: g.heading,
            charStart: g.start,
            charEnd: g.end,
            startSec,
            endSec,
            speaker: g.speaker,
            entityIds,
            entityNames,
            hasMedia,
            blossomUrl,
            sourceType,
            beats,
            outboundUrls
        });
    });

    const fingerprint = fastFingerprint([
        title, author, publication, articleHash, sourceType, beats.join(','),
        entityIds.join(','),
        String(rawBody.length),
        sponsors ? String(sponsors.length) : '0',
        chunks.map((c) => c.fingerprint).join('|')
    ].join('::'));

    const doc = {
        docId,
        kind,
        url,
        articleHash,
        title,
        author,
        publication,
        platform,
        publishedAt,
        sourceType,
        beats,
        entityIds,
        hasMedia,
        blossomUrl,
        chunkCount: chunks.length,
        fingerprint,
        updatedAt: Date.now()
    };

    return { doc, chunks };
}

export function claimChunkText(claim) {
    const textParts = [];
    if (claim.text) textParts.push(String(claim.text).trim());
    if (claim.quote && String(claim.quote).trim() !== String(claim.text || '').trim()) {
        textParts.push(`Quote: "${String(claim.quote).trim()}"`);
    }
    return textParts.join('\n').trim();
}

/**
 * Index an authored `kind 30040` claim record as a single high-signal chunk.
 */
export function chunkClaimRecord(claim, { entitiesById = {}, articleByUrl = {} } = {}) {
    if (!claim || !claim.id) return null;
    const text = claimChunkText(claim);
    if (!text) return null;

    const url = Utils.normalizeUrl(claim.source_url || '');
    const artRec = url ? articleByUrl[url] : null;
    const title = String(claim.source_title || (artRec && artRec.article && artRec.article.title) || url || 'Claim').trim();
    const articleHash = String(claim.article_hash || (artRec && artRec.articleHash) || '');
    const docId = `claim:${claim.id}`;
    const { entityIds, entityNames } = resolveEntitiesForRefs(claim.about, entitiesById);

    // Extract timestamp from W3C FragmentSelector if present on claim anchor
    let startSec = null;
    let endSec = null;
    const selectors = (claim.anchor && Array.isArray(claim.anchor.selector))
        ? claim.anchor.selector
        : (claim.anchor && claim.anchor.selector ? [claim.anchor.selector] : []);
    for (const sel of selectors) {
        if (sel && sel.type === 'FragmentSelector' && typeof sel.value === 'string') {
            const m = /^t=(\d+(?:\.\d+)?)(?:,(\d+(?:\.\d+)?))?$/.exec(sel.value.trim());
            if (m) {
                startSec = Number(m[1]);
                endSec = m[2] !== undefined ? Number(m[2]) : startSec;
                break;
            }
        }
    }

    const chunk = buildChunkPayload({
        chunkId: `${docId}#0`,
        docId,
        kind: 'claim',
        url,
        articleHash,
        title,
        author: String(claim.speaker || '').trim(),
        publication: '',
        platform: (artRec && artRec.article && artRec.article.platform) || '',
        publishedAt: Number(claim.created_at || 0) || 0,
        text,
        heading: claim.is_key ? 'Key claim' : 'Claim',
        charStart: claim.anchor && Number.isFinite(claim.anchor.start) ? claim.anchor.start : null,
        charEnd: claim.anchor && Number.isFinite(claim.anchor.end) ? claim.anchor.end : null,
        startSec,
        endSec,
        speaker: String(claim.speaker || '').trim(),
        entityIds,
        entityNames,
        claimId: claim.id,
        hasMedia: !!(artRec && artRec.article && Array.isArray(artRec.article.mediaArchive) && artRec.article.mediaArchive.length)
    });

    const doc = {
        docId,
        kind: 'claim',
        url,
        articleHash,
        title,
        author: chunk.author,
        publication: '',
        platform: chunk.platform,
        publishedAt: chunk.publishedAt,
        entityIds,
        hasMedia: chunk.hasMedia,
        blossomUrl: '',
        chunkCount: 1,
        fingerprint: fastFingerprint(`${claim.id}|${text}|${entityIds.join(',')}|${claim.is_key ? 1 : 0}`),
        updatedAt: Date.now()
    };

    return { doc, chunks: [chunk] };
}

/**
 * Index un-accepted load-bearing assertions from an `article-extractions`
 * record (skipping dismissed rows and rows already minted as claims).
 */
export function chunkExtractionRecord(rec, { articleByHash = {} } = {}) {
    if (!rec || !rec.articleHash || !Array.isArray(rec.assertions)) return null;
    const rows = rec.assertions.filter((a) => a
        && a.status !== 'dismissed'
        && !a.accepted_claim_id
        && (a.quote || a.text));
    if (rows.length === 0) return null;

    const artRec = articleByHash[rec.articleHash] || null;
    const url = Utils.normalizeUrl(rec.url || (artRec && artRec.url) || '');
    const title = String(rec.title || (artRec && artRec.article && artRec.article.title) || url || 'Extraction').trim();
    const docId = `extraction:${rec.articleHash}`;

    const chunks = rows.slice(0, 120).map((a, idx) => {
        const parts = [];
        if (a.text) parts.push(String(a.text).trim());
        if (a.quote && String(a.quote).trim() !== String(a.text || '').trim()) {
            parts.push(`Quote: "${String(a.quote).trim()}"`);
        }
        return buildChunkPayload({
            chunkId: `${docId}#${idx}`,
            docId,
            kind: 'extraction',
            url,
            articleHash: rec.articleHash,
            title,
            author: '',
            publication: '',
            platform: (artRec && artRec.article && artRec.article.platform) || '',
            publishedAt: Number(rec.updatedAt || 0) || 0,
            text: parts.join('\n'),
            heading: a.load_bearing ? 'Load-bearing assertion' : 'Extracted assertion',
            charStart: Number.isFinite(a.start) ? a.start : null,
            charEnd: Number.isFinite(a.end) ? a.end : null,
            startSec: null,
            endSec: null,
            speaker: '',
            entityIds: [],
            entityNames: Array.isArray(a.about_names) ? a.about_names : []
        });
    });

    const doc = {
        docId,
        kind: 'extraction',
        url,
        articleHash: rec.articleHash,
        title,
        author: '',
        publication: '',
        platform: (artRec && artRec.article && artRec.article.platform) || '',
        publishedAt: Number(rec.updatedAt || 0) || 0,
        entityIds: [],
        hasMedia: false,
        blossomUrl: '',
        chunkCount: chunks.length,
        fingerprint: fastFingerprint(`${rec.articleHash}|${chunks.map((c) => c.fingerprint).join('|')}`),
        updatedAt: Date.now()
    };

    return { doc, chunks };
}

/**
 * Index a local personal overlay note (`page_notes`).
 */
export function chunkPageNoteRecord(note) {
    if (!note || !note.id) return null;
    const parts = [];
    if (note.body || note.text) parts.push(String(note.body || note.text).trim());
    if (note.quote) parts.push(`Quote: "${String(note.quote).trim()}"`);
    const text = parts.join('\n').trim();
    if (!text) return null;

    const url = Utils.normalizeUrl(note.url || '');
    const title = String(note.title || url || 'Personal note').trim();
    const docId = `note:${note.id}`;
    const startSec = Number.isFinite(note.seconds) ? note.seconds
        : (Number.isFinite(note.startSec) ? note.startSec : null);
    const endSec = Number.isFinite(note.endSeconds) ? note.endSeconds
        : (Number.isFinite(note.endSec) ? note.endSec : startSec);
    const updatedAt = Number(note.updated || note.updatedAt || note.created || 0) || 0;

    const chunk = buildChunkPayload({
        chunkId: `${docId}#0`,
        docId,
        kind: 'note',
        url,
        articleHash: String(note.articleHash || ''),
        title,
        author: '',
        publication: '',
        platform: '',
        publishedAt: updatedAt,
        text,
        heading: 'Personal note',
        charStart: null,
        charEnd: null,
        startSec,
        endSec,
        speaker: ''
    });

    const doc = {
        docId,
        kind: 'note',
        url,
        articleHash: chunk.articleHash,
        title,
        author: '',
        publication: '',
        platform: '',
        publishedAt: updatedAt,
        entityIds: [],
        hasMedia: false,
        blossomUrl: '',
        chunkCount: 1,
        fingerprint: fastFingerprint(`${note.id}|${text}|${chunk.startSec}|${chunk.endSec}`),
        updatedAt: Date.now()
    };

    return { doc, chunks: [chunk] };
}

// ------------------------------------------------------------------
// Phase 1 Rich Archive Chunkers (Entities, Verdicts, Integrity,
// Forensic Findings, Case Briefs, and Captured Comments)
// ------------------------------------------------------------------

/**
 * Index a canonical Entity record plus any stored synthesized Entity Page
 * (`entity-pages` store). Skips alias pointer rows (`canonical_id` pointing
 * to a different id) and folds alias names onto the canonical entity.
 */
export function chunkEntityRecord(entity, { entityPage = null, aliasNames = [] } = {}) {
    if (!entity || !entity.id || !entity.name) return null;
    if (entity.canonical_id && entity.canonical_id !== entity.id) return null;

    const docId = `entity:${entity.id}`;
    const allAliases = [...new Set([
        ...(Array.isArray(entity.aliases) ? entity.aliases : []),
        ...(Array.isArray(aliasNames) ? aliasNames : [])
    ].map((s) => String(s || '').trim()).filter((s) => s && s !== entity.name))];

    const introParts = [`${entity.name} (${entity.type || 'entity'})`];
    if (allAliases.length) introParts.push(`Aliases: ${allAliases.join(', ')}`);
    if (entity.description) introParts.push(String(entity.description).trim());
    const fields = entity.fields && typeof entity.fields === 'object' ? entity.fields : {};
    for (const [k, v] of Object.entries(fields)) {
        if (typeof v === 'string' && v.trim()) {
            introParts.push(`${k.replace(/_/g, ' ')}: ${v.trim()}`);
        }
    }

    const chunks = [];
    const introText = introParts.join('\n').trim();
    if (introText) {
        chunks.push(buildChunkPayload({
            chunkId: `${docId}#0`,
            docId,
            kind: 'entity',
            url: '',
            title: entity.name,
            heading: `Entity (${entity.type || 'entity'})`,
            publishedAt: Number(entity.updated || entity.created || 0) || 0,
            text: introText,
            entityIds: [entity.id],
            entityNames: [entity.name, ...allAliases]
        }));
    }

    const page = entityPage && entityPage.page;
    if (page) {
        if (page.lead && String(page.lead).trim()) {
            chunks.push(buildChunkPayload({
                chunkId: `${docId}#lead`,
                docId,
                kind: 'entity',
                url: '',
                title: `${entity.name} — Entity Page`,
                heading: 'Entity page lead',
                publishedAt: Number(entityPage.createdAt || entity.updated || 0) || 0,
                text: String(page.lead).trim(),
                entityIds: [entity.id],
                entityNames: [entity.name, ...allAliases]
            }));
        }
        const sections = Array.isArray(page.sections) ? page.sections : [];
        sections.forEach((sec, idx) => {
            const body = String((sec && (sec.body || sec.text || sec.markdown)) || '').trim();
            if (!body) return;
            chunks.push(buildChunkPayload({
                chunkId: `${docId}#s${idx}`,
                docId,
                kind: 'entity',
                url: '',
                title: `${entity.name} — Entity Page`,
                heading: String((sec && (sec.heading || sec.title)) || `Section ${idx + 1}`).trim(),
                publishedAt: Number(entityPage.createdAt || entity.updated || 0) || 0,
                text: body.slice(0, CHUNK_MAX_CHARS),
                entityIds: [entity.id],
                entityNames: [entity.name, ...allAliases]
            }));
        });
    }

    if (chunks.length === 0) return null;
    const fingerprint = fastFingerprint(`${entity.id}|${chunks.map((c) => c.fingerprint).join('|')}`);
    return {
        doc: {
            docId,
            kind: 'entity',
            url: '',
            articleHash: '',
            title: entity.name,
            author: '',
            publication: '',
            platform: '',
            publishedAt: Number(entity.updated || entity.created || 0) || 0,
            sourceType: '',
            beats: [],
            entityIds: [entity.id],
            hasMedia: false,
            blossomUrl: '',
            chunkCount: chunks.length,
            fingerprint,
            updatedAt: Date.now()
        },
        chunks
    };
}

/**
 * Index an active (un-superseded) Adjudicated Verdict (`kind 30063`).
 * Strictly keeps `kind: 'verdict'` (Art. 6 never-merge firewall).
 */
export function chunkVerdictRecord(verdict, { propositionsById = {}, claimsById = {}, entitiesById = {} } = {}) {
    if (!verdict || !verdict.id || verdict.superseded_by) return null;
    const prop = propositionsById[verdict.proposition_id] || null;
    const claim = prop && prop.claim_id ? (claimsById[prop.claim_id] || null) : null;
    const url = Utils.normalizeUrl((claim && claim.source_url) || '');
    const { entityIds, entityNames } = resolveEntitiesForRefs(claim && claim.about, entitiesById);

    const parts = [
        `Verdict: ${verdict.verdict || 'unruled'} (standard: ${verdict.standard_of_proof || 'unspecified'})`
    ];
    if (claim && claim.text) parts.push(`Proposition: ${claim.text}`);
    if (verdict.rationale) parts.push(`Rationale: ${String(verdict.rationale).trim()}`);
    for (const ev of (Array.isArray(verdict.evidence_for) ? verdict.evidence_for : []).slice(0, 4)) {
        if (ev && ev.quote) parts.push(`Evidence for: "${ev.quote}"`);
    }
    for (const ev of (Array.isArray(verdict.evidence_against) ? verdict.evidence_against : []).slice(0, 4)) {
        if (ev && ev.quote) parts.push(`Evidence against: "${ev.quote}"`);
    }
    const caveats = Array.isArray(verdict.caveats) ? verdict.caveats.filter(Boolean) : [];
    if (caveats.length) parts.push(`Caveats: ${caveats.join('; ')}`);

    const text = parts.join('\n').trim();
    if (!text) return null;
    const docId = `verdict:${verdict.id}`;
    const title = (claim && (claim.source_title || claim.text.slice(0, 90))) || `Verdict ${verdict.id}`;

    const chunk = buildChunkPayload({
        chunkId: `${docId}#0`,
        docId,
        kind: 'verdict',
        url,
        articleHash: (claim && claim.article_hash) || '',
        title,
        heading: `Verdict · ${verdict.verdict || ''}`,
        publishedAt: Number(verdict.updated || verdict.created || 0) || 0,
        text,
        entityIds,
        entityNames,
        claimId: (claim && claim.id) || ''
    });

    return {
        doc: {
            docId,
            kind: 'verdict',
            url,
            articleHash: chunk.articleHash,
            title,
            author: '',
            publication: '',
            platform: '',
            publishedAt: chunk.publishedAt,
            sourceType: '',
            beats: [],
            entityIds,
            hasMedia: false,
            blossomUrl: '',
            chunkCount: 1,
            fingerprint: fastFingerprint(`${verdict.id}|${text}`),
            updatedAt: Date.now()
        },
        chunks: [chunk]
    };
}

/**
 * Index an active (un-superseded) Integrity Finding (`kind 30064`, words-vs-deeds).
 */
export function chunkIntegrityRecord(finding, { propositionsById = {}, claimsById = {}, entitiesById = {} } = {}) {
    if (!finding || !finding.id || finding.superseded_by) return null;
    const wordProp = propositionsById[finding.word_proposition_id] || null;
    const wordClaim = wordProp && wordProp.claim_id ? (claimsById[wordProp.claim_id] || null) : null;
    const deedClaims = (Array.isArray(finding.deed_proposition_ids) ? finding.deed_proposition_ids : [])
        .map((pid) => propositionsById[pid])
        .map((p) => (p && p.claim_id ? claimsById[p.claim_id] : null))
        .filter(Boolean);

    const { entityIds, entityNames } = resolveEntitiesForRefs(finding.entity_ids, entitiesById);
    const parts = [
        `Words-vs-Deeds match: ${finding.match || 'recorded'} (standard: ${finding.standard_of_proof || 'unspecified'})`
    ];
    if (wordClaim && wordClaim.text) parts.push(`Stated word: ${wordClaim.text}`);
    for (const dc of deedClaims.slice(0, 4)) {
        parts.push(`Enacted deed: ${dc.text}`);
    }
    if (finding.gap && finding.gap.cause) {
        parts.push(`Gap cause: ${finding.gap.cause}${finding.gap.note ? ` — ${finding.gap.note}` : ''}`);
    }
    if (finding.rationale) parts.push(`Rationale: ${String(finding.rationale).trim()}`);
    const caveats = Array.isArray(finding.caveats) ? finding.caveats.filter(Boolean) : [];
    if (caveats.length) parts.push(`Caveats: ${caveats.join('; ')}`);

    const text = parts.join('\n').trim();
    if (!text) return null;
    const docId = `integrity:${finding.id}`;
    const url = Utils.normalizeUrl((wordClaim && wordClaim.source_url) || '');
    const title = entityNames.length
        ? `${entityNames[0]} — Integrity (${finding.match || ''})`
        : `Integrity finding (${finding.match || ''})`;

    const chunk = buildChunkPayload({
        chunkId: `${docId}#0`,
        docId,
        kind: 'integrity',
        url,
        articleHash: (wordClaim && wordClaim.article_hash) || '',
        title,
        heading: `Integrity · ${finding.match || ''}`,
        publishedAt: Number(finding.updated || finding.created || 0) || 0,
        text,
        entityIds,
        entityNames,
        claimId: (wordClaim && wordClaim.id) || ''
    });

    return {
        doc: {
            docId,
            kind: 'integrity',
            url,
            articleHash: chunk.articleHash,
            title,
            author: '',
            publication: '',
            platform: '',
            publishedAt: chunk.publishedAt,
            sourceType: '',
            beats: [],
            entityIds,
            hasMedia: false,
            blossomUrl: '',
            chunkCount: 1,
            fingerprint: fastFingerprint(`${finding.id}|${text}`),
            updatedAt: Date.now()
        },
        chunks: [chunk]
    };
}

/**
 * Index a Forensic Behavioral Finding (`kind 30062`) — always keeps its
 * mandatory `counter_note` (alternative reading) right in the chunk text.
 */
export function chunkForensicRecord(finding, { entitiesById = {} } = {}) {
    if (!finding || !finding.id || !finding.maneuver) return null;
    const subjId = finding.subject_ref && finding.subject_ref.entity_id ? finding.subject_ref.entity_id : '';
    const { entityIds, entityNames } = resolveEntitiesForRefs(subjId ? [subjId] : [], entitiesById);
    const subjName = entityNames[0] || (finding.subject_ref && finding.subject_ref.name) || '';

    const parts = [
        `Forensic maneuver: ${finding.maneuver}${subjName ? ` (${subjName})` : ''}${finding.basis ? ` · basis: ${finding.basis}` : ''}`
    ];
    if (finding.note) parts.push(String(finding.note).trim());
    let firstUrl = '';
    let firstTs = null;
    for (const a of (Array.isArray(finding.anchors) ? finding.anchors : []).slice(0, 4)) {
        if (a && a.quote) parts.push(`Evidence quote: "${a.quote}"`);
        if (!firstUrl && a && a.source_ref && a.source_ref.url) firstUrl = Utils.normalizeUrl(a.source_ref.url);
        if (firstTs === null && a && Number.isFinite(a.timestamp)) firstTs = a.timestamp;
    }
    if (finding.counter_note) parts.push(`Counter-read: ${String(finding.counter_note).trim()}`);

    const text = parts.join('\n').trim();
    const docId = `forensic:${finding.id}`;
    const title = subjName ? `${subjName} — ${finding.maneuver}` : `Forensic: ${finding.maneuver}`;

    const chunk = buildChunkPayload({
        chunkId: `${docId}#0`,
        docId,
        kind: 'forensic',
        url: firstUrl,
        title,
        heading: `Forensic · ${finding.maneuver}`,
        publishedAt: Number(finding.updated || finding.created || 0) || 0,
        startSec: firstTs,
        endSec: firstTs,
        text,
        entityIds,
        entityNames
    });

    return {
        doc: {
            docId,
            kind: 'forensic',
            url: firstUrl,
            articleHash: '',
            title,
            author: '',
            publication: '',
            platform: '',
            publishedAt: chunk.publishedAt,
            sourceType: '',
            beats: [],
            entityIds,
            hasMedia: false,
            blossomUrl: '',
            chunkCount: 1,
            fingerprint: fastFingerprint(`${finding.id}|${text}`),
            updatedAt: Date.now()
        },
        chunks: [chunk]
    };
}

/**
 * Index a stored Case Synthesis Brief (`case-briefs` store / `kind 30068`).
 */
export function chunkCaseBriefRecord(record, { entitiesById = {} } = {}) {
    if (!record || !record.caseId || !record.brief) return null;
    const brief = record.brief;
    const caseEnt = entitiesById[record.caseId] || null;
    const title = (caseEnt && caseEnt.name) ? `${caseEnt.name} — Case Brief` : `Case Brief (${record.caseId})`;
    const docId = `brief:${record.caseId}`;
    const entityIds = caseEnt ? [caseEnt.id] : [];
    const entityNames = caseEnt ? [caseEnt.name] : [];
    const chunks = [];

    if (brief.summary && String(brief.summary).trim()) {
        chunks.push(buildChunkPayload({
            chunkId: `${docId}#summary`,
            docId,
            kind: 'brief',
            title,
            heading: 'Case brief summary',
            text: String(brief.summary).trim(),
            entityIds,
            entityNames
        }));
    }

    (Array.isArray(brief.positions) ? brief.positions : []).forEach((pos, idx) => {
        if (!pos) return;
        const lines = [pos.label || pos.side_label || `Position ${idx + 1}`, pos.summary || pos.thesis || ''].filter(Boolean);
        const text = lines.join('\n').trim();
        if (!text) return;
        chunks.push(buildChunkPayload({
            chunkId: `${docId}#pos${idx}`,
            docId,
            kind: 'brief',
            title,
            heading: `Position · ${pos.label || pos.side_label || idx + 1}`,
            text: text.slice(0, CHUNK_MAX_CHARS),
            entityIds,
            entityNames
        }));
    });

    (Array.isArray(brief.cruxes) ? brief.cruxes : []).forEach((cx, idx) => {
        if (!cx) return;
        const text = [cx.question || cx.title || cx.crux || '', cx.summary || cx.explanation || ''].filter(Boolean).join('\n').trim();
        if (!text) return;
        chunks.push(buildChunkPayload({
            chunkId: `${docId}#crux${idx}`,
            docId,
            kind: 'brief',
            title,
            heading: 'Crux of disagreement',
            text: text.slice(0, CHUNK_MAX_CHARS),
            entityIds,
            entityNames
        }));
    });

    const gaps = (Array.isArray(brief.coverage_gaps) ? brief.coverage_gaps : [])
        .map((g) => (typeof g === 'string' ? g : (g && (g.gap || g.description || g.summary)) || ''))
        .filter(Boolean);
    if (gaps.length) {
        chunks.push(buildChunkPayload({
            chunkId: `${docId}#gaps`,
            docId,
            kind: 'brief',
            title,
            heading: 'Coverage gaps',
            text: gaps.join('\n'),
            entityIds,
            entityNames
        }));
    }

    if (chunks.length === 0) return null;
    return {
        doc: {
            docId,
            kind: 'brief',
            url: '',
            articleHash: '',
            title,
            author: '',
            publication: '',
            platform: '',
            publishedAt: 0,
            sourceType: '',
            beats: [],
            entityIds,
            hasMedia: false,
            blossomUrl: '',
            chunkCount: chunks.length,
            fingerprint: fastFingerprint(`${record.caseId}|${record.inputHash || ''}|${chunks.map((c) => c.fingerprint).join('|')}`),
            updatedAt: Date.now()
        },
        chunks
    };
}

function flattenCommentTree(tree, out = [], limit = 120) {
    if (!Array.isArray(tree)) return out;
    for (const node of tree) {
        if (out.length >= limit) break;
        if (!node || typeof node !== 'object') continue;
        const text = String(node.text || node.body || node.content || '').replace(/\s+/g, ' ').trim();
        if (text.length >= 25) {
            out.push({
                id: String(node.commentId || node.id || out.length),
                author: String(node.author || node.authorName || node.handle || '').trim(),
                text
            });
        }
        if (Array.isArray(node.replies) && node.replies.length) {
            flattenCommentTree(node.replies, out, limit);
        }
    }
    return out;
}

/**
 * Index substantive captured comments (YouTube / Substack) attached to an
 * archived article record so reader questions and counter-evidence surface
 * cleanly in RAG retrieval.
 */
export function chunkArticleComments(rec, { entitiesById = {} } = {}) {
    if (!rec || !rec.article) return null;
    const art = rec.article;
    const tree = (art.youtube && art.youtube.comments && art.youtube.comments.tree)
        || (art.comments && (art.comments.tree || art.comments))
        || null;
    if (!Array.isArray(tree) || tree.length === 0) return null;

    const flat = flattenCommentTree(tree, [], 120);
    if (flat.length === 0) return null;

    const url = Utils.normalizeUrl(rec.url || art.url || '');
    if (!url) return null;
    const title = String(art.title || url).trim();
    const docId = `comments:${rec.urlHash || fastFingerprint(url)}`;
    const { entityIds, entityNames } = resolveEntitiesForRefs(art.entities, entitiesById);
    const beats = extractCanonicalBeats(art.keywords);

    const chunks = flat.map((c, idx) => {
        const ts = parseInlineTimestampSec(c.text);
        return buildChunkPayload({
            chunkId: `${docId}#${idx}`,
            docId,
            kind: 'comment',
            url,
            articleHash: String(rec.articleHash || ''),
            title: `${title} (Comments)`,
            author: c.author,
            publication: String(art.siteName || art.platform || '').trim(),
            platform: String(art.platform || '').trim(),
            publishedAt: Number(art.publishedTimestamp || rec.cachedAt || 0) || 0,
            text: c.text.slice(0, CHUNK_MAX_CHARS),
            heading: c.author ? `Comment by ${c.author}` : 'Reader comment',
            startSec: ts,
            endSec: ts,
            speaker: c.author,
            entityIds,
            entityNames,
            beats
        });
    });

    return {
        doc: {
            docId,
            kind: 'comment',
            url,
            articleHash: String(rec.articleHash || ''),
            title: `${title} (Comments)`,
            author: '',
            publication: String(art.siteName || '').trim(),
            platform: String(art.platform || '').trim(),
            publishedAt: Number(art.publishedTimestamp || rec.cachedAt || 0) || 0,
            sourceType: '',
            beats,
            entityIds,
            hasMedia: false,
            blossomUrl: '',
            chunkCount: chunks.length,
            fingerprint: fastFingerprint(`${docId}|${chunks.map((c) => c.fingerprint).join('|')}`),
            updatedAt: Date.now()
        },
        chunks
    };
}

/**
 * Index a standalone Attributed Quote (`kind 30073`, `article_quotes`).
 * Indexes verbatim text, normalized_summary, context_note, speaker,
 * cited_by, attribution_chain, quote_function, and media timestamps.
 */
export function chunkQuoteRecord(quote, { entitiesById = {}, articleByUrl = {} } = {}) {
    if (!quote || !quote.id || !quote.verbatim) return null;
    const url = Utils.normalizeUrl(quote.source_url || '');
    const artRec = url ? articleByUrl[url] : null;
    const title = String(quote.source_title || (artRec && artRec.article && artRec.article.title) || url || 'Attributed Quote').trim();
    const docId = `quote:${quote.id}`;

    const refIds = [
        ...(Array.isArray(quote.about) ? quote.about : []),
        ...(quote.speaker_entity_id ? [quote.speaker_entity_id] : []),
        ...(quote.cited_by_entity_id ? [quote.cited_by_entity_id] : [])
    ];
    const { entityIds, entityNames } = resolveEntitiesForRefs(refIds, entitiesById);

    let startSec = null;
    let endSec = null;
    const selectors = (quote.anchor && Array.isArray(quote.anchor.selector))
        ? quote.anchor.selector
        : (quote.anchor && quote.anchor.selector ? [quote.anchor.selector] : []);
    for (const sel of selectors) {
        if (sel && sel.type === 'FragmentSelector' && typeof sel.value === 'string') {
            const m = /^t=(\d+(?:\.\d+)?)(?:,(\d+(?:\.\d+)?))?$/.exec(sel.value.trim());
            if (m) {
                startSec = Number(m[1]);
                endSec = m[2] !== undefined ? Number(m[2]) : startSec;
                break;
            }
        }
    }

    const lines = [`"${String(quote.verbatim).trim()}"`];
    const attrBits = [];
    if (quote.speaker) attrBits.push(`Speaker: ${quote.speaker}`);
    if (quote.cited_by) attrBits.push(`Cited by: ${quote.cited_by}`);
    if (quote.attribution_chain) attrBits.push(`Chain: ${quote.attribution_chain}`);
    if (quote.quote_function) attrBits.push(`Function: ${quote.quote_function}`);
    if (quote.spoken_at) attrBits.push(`Spoken: ${quote.spoken_at}`);
    if (attrBits.length) lines.push(attrBits.join(' · '));
    if (quote.context_note) lines.push(`Context: ${String(quote.context_note).trim()}`);
    if (quote.normalized_summary) lines.push(`Summary: ${String(quote.normalized_summary).trim()}`);

    const text = lines.join('\n').trim();
    const hasMedia = !!quote.blossom_sha256
        || !!(artRec && artRec.article && Array.isArray(artRec.article.mediaArchive) && artRec.article.mediaArchive.length);

    const chunk = buildChunkPayload({
        chunkId: `${docId}#0`,
        docId,
        kind: 'quote',
        url,
        articleHash: String(quote.article_hash || (artRec && artRec.articleHash) || ''),
        title,
        author: String(quote.cited_by || quote.speaker || '').trim(),
        publication: String((artRec && artRec.article && artRec.article.siteName) || '').trim(),
        platform: String((artRec && artRec.article && artRec.article.platform) || '').trim(),
        publishedAt: Number(quote.created || 0) || 0,
        sourceType: (artRec && artRec.article && artRec.article.source_type) || '',
        text,
        heading: `Quote · ${quote.quote_function || 'aphorism'} (${quote.attribution_chain || 'firsthand_direct'})`,
        charStart: quote.anchor && Number.isFinite(quote.anchor.start) ? quote.anchor.start : null,
        charEnd: quote.anchor && Number.isFinite(quote.anchor.end) ? quote.anchor.end : null,
        startSec,
        endSec,
        speaker: String(quote.speaker || '').trim(),
        entityIds,
        entityNames,
        hasMedia
    });

    return {
        doc: {
            docId,
            kind: 'quote',
            url,
            articleHash: chunk.articleHash,
            title,
            author: chunk.author,
            publication: chunk.publication,
            platform: chunk.platform,
            publishedAt: chunk.publishedAt,
            sourceType: chunk.sourceType,
            beats: [],
            entityIds,
            hasMedia,
            blossomUrl: '',
            chunkCount: 1,
            fingerprint: fastFingerprint(`${quote.id}|${text}|${entityIds.join(',')}`),
            updatedAt: Date.now()
        },
        chunks: [chunk]
    };
}

/**
 * Index a Captured & Normalized Question (`kind 30072`, `article_questions`).
 * Indexes BOTH `canonical_question` and `verbatim` wording plus optional
 * `in_source_answer`, asker attribution, beats, and media timestamps so
 * RAG matches both literal and generalized FAQ queries.
 */
export function chunkQuestionRecord(question, { entitiesById = {}, articleByUrl = {} } = {}) {
    if (!question || !question.id || !question.verbatim) return null;
    const url = Utils.normalizeUrl(question.source_url || '');
    const artRec = url ? articleByUrl[url] : null;
    const title = String(question.source_title || (artRec && artRec.article && artRec.article.title) || url || 'Captured Question').trim();
    const docId = `question:${question.id}`;

    const refIds = [
        ...(Array.isArray(question.about) ? question.about : []),
        ...(question.asked_by_entity_id ? [question.asked_by_entity_id] : []),
        ...(question.directed_to_entity_id ? [question.directed_to_entity_id] : [])
    ];
    const { entityIds, entityNames } = resolveEntitiesForRefs(refIds, entitiesById);

    let startSec = null;
    let endSec = null;
    const selectors = (question.anchor && Array.isArray(question.anchor.selector))
        ? question.anchor.selector
        : (question.anchor && question.anchor.selector ? [question.anchor.selector] : []);
    for (const sel of selectors) {
        if (sel && sel.type === 'FragmentSelector' && typeof sel.value === 'string') {
            const m = /^t=(\d+(?:\.\d+)?)(?:,(\d+(?:\.\d+)?))?$/.exec(sel.value.trim());
            if (m) {
                startSec = Number(m[1]);
                endSec = m[2] !== undefined ? Number(m[2]) : startSec;
                break;
            }
        }
    }

    const lines = [];
    const canonical = String(question.canonical_question || '').trim();
    const verbatim = String(question.verbatim || '').trim();
    if (canonical) lines.push(`FAQ Question: ${canonical}`);
    if (verbatim && verbatim.toLowerCase() !== canonical.toLowerCase()) {
        lines.push(`Verbatim: "${verbatim}"`);
    }
    const metaBits = [];
    if (question.asked_by) metaBits.push(`Asked by: ${question.asked_by}`);
    if (question.directed_to) metaBits.push(`Directed to: ${question.directed_to}`);
    if (question.asker_role) metaBits.push(`Role: ${question.asker_role}`);
    if (question.question_type) metaBits.push(`Type: ${question.question_type}`);
    if (question.answer_status) metaBits.push(`Status: ${question.answer_status}`);
    if (metaBits.length) lines.push(metaBits.join(' · '));
    if (question.in_source_answer) lines.push(`In-source answer: "${String(question.in_source_answer).trim()}"`);

    const text = lines.join('\n').trim();
    const beats = extractCanonicalBeats(question.beats);
    const hasMedia = !!question.blossom_sha256
        || !!(artRec && artRec.article && Array.isArray(artRec.article.mediaArchive) && artRec.article.mediaArchive.length);

    const chunk = buildChunkPayload({
        chunkId: `${docId}#0`,
        docId,
        kind: 'question',
        url,
        articleHash: String(question.article_hash || (artRec && artRec.articleHash) || ''),
        title,
        author: String(question.asked_by || '').trim(),
        publication: String((artRec && artRec.article && artRec.article.siteName) || '').trim(),
        platform: String((artRec && artRec.article && artRec.article.platform) || '').trim(),
        publishedAt: Number(question.created || 0) || 0,
        sourceType: (artRec && artRec.article && artRec.article.source_type) || '',
        beats,
        text,
        heading: `Question · ${question.question_type || 'factual'} (${question.answer_status || 'open'})`,
        charStart: question.anchor && Number.isFinite(question.anchor.start) ? question.anchor.start : null,
        charEnd: question.anchor && Number.isFinite(question.anchor.end) ? question.anchor.end : null,
        startSec,
        endSec,
        speaker: String(question.asked_by || '').trim(),
        entityIds,
        entityNames,
        hasMedia
    });

    return {
        doc: {
            docId,
            kind: 'question',
            url,
            articleHash: chunk.articleHash,
            title,
            author: chunk.author,
            publication: chunk.publication,
            platform: chunk.platform,
            publishedAt: chunk.publishedAt,
            sourceType: chunk.sourceType,
            beats,
            entityIds,
            hasMedia,
            blossomUrl: '',
            chunkCount: 1,
            fingerprint: fastFingerprint(`${question.id}|${text}|${beats.join(',')}|${entityIds.join(',')}`),
            updatedAt: Date.now()
        },
        chunks: [chunk]
    };
}

/**
 * Index derived Phase-4 structured quantitative data points (`kind: 'datapoint'`)
 * and contested term definitions (`kind: 'definition'`) stored per source URL
 * in `xray-rag-index`'s `enrichments` store. Returns an array of `{ doc, chunks }`.
 */
export function chunkEnrichmentRecord(rec, { articleByUrl = {} } = {}) {
    if (!rec || !rec.url) return [];
    const url = Utils.normalizeUrl(rec.url);
    if (!url) return [];
    const artRec = articleByUrl[url] || null;
    const title = String(rec.title || (artRec && artRec.article && artRec.article.title) || url).trim();
    const hash = String(rec.articleHash || (artRec && artRec.articleHash) || '');
    const out = [];

    const dps = Array.isArray(rec.dataPoints) ? rec.dataPoints : [];
    if (dps.length > 0) {
        const docId = `datapoint:${fastFingerprint(url)}`;
        const chunks = dps.slice(0, 60).map((dp, idx) => {
            const valStr = [dp.value, dp.unit].filter(Boolean).join(' ');
            const lines = [`Data point: ${dp.metric} = ${valStr}`];
            const scopeBits = [
                dp.time_period ? `Period: ${dp.time_period}` : '',
                dp.denominator_scope ? `Scope: ${dp.denominator_scope}` : '',
                dp.source_dataset ? `Dataset: ${dp.source_dataset}` : '',
                dp.speaker ? `Speaker: ${dp.speaker}` : ''
            ].filter(Boolean);
            if (scopeBits.length) lines.push(scopeBits.join(' · '));
            if (dp.verbatim_quote) lines.push(`Quote: "${dp.verbatim_quote}"`);
            return buildChunkPayload({
                chunkId: `${docId}#${idx}`,
                docId,
                kind: 'datapoint',
                url,
                articleHash: hash,
                title,
                author: dp.speaker || '',
                publishedAt: Number(rec.updatedAt || 0) || 0,
                text: lines.join('\n'),
                heading: `Data point · ${dp.time_period || 'figure'}`,
                charStart: dp.anchor && Number.isFinite(dp.anchor.start) ? dp.anchor.start : null,
                charEnd: dp.anchor && Number.isFinite(dp.anchor.end) ? dp.anchor.end : null,
                startSec: Number.isFinite(dp.startSec) ? dp.startSec : null,
                endSec: Number.isFinite(dp.endSec) ? dp.endSec : null,
                speaker: dp.speaker || ''
            });
        });
        out.push({
            doc: {
                docId,
                kind: 'datapoint',
                url,
                articleHash: hash,
                title: `${title} (Data points)`,
                author: '',
                publication: '',
                platform: '',
                publishedAt: Number(rec.updatedAt || 0) || 0,
                sourceType: '',
                beats: [],
                entityIds: [],
                hasMedia: false,
                blossomUrl: '',
                chunkCount: chunks.length,
                fingerprint: fastFingerprint(`${docId}|${chunks.map((c) => c.fingerprint).join('|')}`),
                updatedAt: Date.now()
            },
            chunks
        });
    }

    const defs = Array.isArray(rec.definitions) ? rec.definitions : [];
    if (defs.length > 0) {
        const docId = `definition:${fastFingerprint(url)}`;
        const chunks = defs.slice(0, 40).map((df, idx) => {
            const lines = [`Definition of "${df.term}": ${df.definition_summary}`];
            if (df.speaker) lines.push(`Defined by: ${df.speaker}`);
            if (df.verbatim_quote) lines.push(`Quote: "${df.verbatim_quote}"`);
            return buildChunkPayload({
                chunkId: `${docId}#${idx}`,
                docId,
                kind: 'definition',
                url,
                articleHash: hash,
                title,
                author: df.speaker || '',
                publishedAt: Number(rec.updatedAt || 0) || 0,
                text: lines.join('\n'),
                heading: `Definition · ${df.term}`,
                charStart: df.anchor && Number.isFinite(df.anchor.start) ? df.anchor.start : null,
                charEnd: df.anchor && Number.isFinite(df.anchor.end) ? df.anchor.end : null,
                startSec: Number.isFinite(df.startSec) ? df.startSec : null,
                endSec: Number.isFinite(df.endSec) ? df.endSec : null,
                speaker: df.speaker || ''
            });
        });
        out.push({
            doc: {
                docId,
                kind: 'definition',
                url,
                articleHash: hash,
                title: `${title} (Definitions)`,
                author: '',
                publication: '',
                platform: '',
                publishedAt: Number(rec.updatedAt || 0) || 0,
                sourceType: '',
                beats: [],
                entityIds: [],
                hasMedia: false,
                blossomUrl: '',
                chunkCount: chunks.length,
                fingerprint: fastFingerprint(`${docId}|${chunks.map((c) => c.fingerprint).join('|')}`),
                updatedAt: Date.now()
            },
            chunks
        });
    }

    return out;
}
