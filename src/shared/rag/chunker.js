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
export function cleanChunkForEmbedding(text, { title = '', heading = '', speaker = '' } = {}) {
    const parts = [];
    if (title) parts.push(`Title: ${title}`);
    if (heading) parts.push(`Section: ${heading}`);
    if (speaker) parts.push(`Speaker: ${speaker}`);
    const body = String(text || '')
        .replace(/!\[([^\]]*)\]\([^)]+\)/g, '$1')
        .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
        .replace(/\s+/g, ' ')
        .trim();
    if (body) parts.push(body);
    return parts.join('\n').slice(0, 2000);
}

function resolveTimeRangeForSpan(timeMap, charStart, charEnd, fallbackText) {
    if (Array.isArray(timeMap) && timeMap.length > 0 && Number.isFinite(charStart)) {
        const hits = timeMap.filter((e) => e && Number.isFinite(e.start) && Number.isFinite(e.end)
            && e.end > charStart && e.start < Math.max(charEnd, charStart + 1));
        if (hits.length > 0) {
            const first = hits[0];
            const last = hits[hits.length - 1];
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
    startSec, endSec, speaker, entityIds, entityNames, claimId, hasMedia, blossomUrl
}) {
    const indexable = [title, heading, speaker, ...(entityNames || []), text].filter(Boolean).join('\n');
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
        fingerprint: fastFingerprint(`${kind}|${title}|${heading}|${speaker}|${text}`)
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
    const timeMap = Array.isArray(art.timeMap) ? art.timeMap : null;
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
            const { startSec } = resolveTimeRangeForSpan(timeMap, b.start, b.end, b.text);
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
        const { startSec, endSec } = resolveTimeRangeForSpan(timeMap, g.start, g.end, text);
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
            blossomUrl
        });
    });

    const fingerprint = fastFingerprint([
        title, author, publication, articleHash,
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
        entityIds,
        hasMedia,
        blossomUrl,
        chunkCount: chunks.length,
        fingerprint,
        updatedAt: Date.now()
    };

    return { doc, chunks };
}

/**
 * Index an authored `kind 30040` claim record as a single high-signal chunk.
 */
export function chunkClaimRecord(claim, { entitiesById = {}, articleByUrl = {} } = {}) {
    if (!claim || !claim.id) return null;
    const textParts = [];
    if (claim.text) textParts.push(String(claim.text).trim());
    if (claim.quote && String(claim.quote).trim() !== String(claim.text || '').trim()) {
        textParts.push(`Quote: "${String(claim.quote).trim()}"`);
    }
    const text = textParts.join('\n').trim();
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
