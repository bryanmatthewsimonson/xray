// Local Hybrid RAG retrieval engine — BM25 lexical scoring, dense
// vector cosine similarity, entity/alias query expansion, Reciprocal
// Rank Fusion (RRF), and per-document diversification.
//
// PURE module: zero DOM, zero chrome.*, zero network.
// Every returned hit carries transparent per-signal metadata (`bm25Rank`,
// `vectorRank`, `vectorScore`, `jevRelevance`, `matchedTerms`,
// `matchedEntities`) so the user can inspect WHY each passage matched.

import { tokenize } from './chunker.js';

export const DEFAULT_RRF_K = 60;
export const DEFAULT_BM25_K1 = 1.5;
export const DEFAULT_BM25_B = 0.75;

const KIND_WEIGHTS = Object.freeze({
    claim: 1.15,
    note: 1.1,
    transcript: 1.0,
    article: 1.0,
    extraction: 0.95
});

/**
 * L2-normalize a numeric vector into a Float32Array (unit length).
 * Returns null for empty or zero-norm vectors.
 *
 * @param {ArrayLike<number>} vec
 * @returns {Float32Array|null}
 */
export function normalizeVector(vec) {
    if (!vec || !vec.length) return null;
    const out = new Float32Array(vec.length);
    let sumSq = 0;
    for (let i = 0; i < vec.length; i++) {
        const v = Number(vec[i]);
        if (!Number.isFinite(v)) return null;
        out[i] = v;
        sumSq += v * v;
    }
    const norm = Math.sqrt(sumSq);
    if (!(norm > 0)) return null;
    for (let i = 0; i < out.length; i++) out[i] /= norm;
    return out;
}

/**
 * Cosine similarity between two vectors (handles both normalized and
 * unnormalized inputs safely; returns 0 on mismatched length or zero norm).
 *
 * @param {ArrayLike<number>} a
 * @param {ArrayLike<number>} b
 * @returns {number}
 */
export function cosineSimilarity(a, b) {
    if (!a || !b || !a.length || a.length !== b.length) return 0;
    let dot = 0;
    let na = 0;
    let nb = 0;
    for (let i = 0; i < a.length; i++) {
        const av = a[i];
        const bv = b[i];
        dot += av * bv;
        na += av * av;
        nb += bv * bv;
    }
    if (!(na > 0) || !(nb > 0)) return 0;
    return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

/**
 * Match entity names & aliases mentioned in the user's query so searching
 * an alias or acronym boosts chunks linked to that canonical entity family.
 *
 * @param {string} query
 * @param {Record<string, object>|Array<object>} entities
 * @returns {{ matchedEntityIds: Set<string>, matchedNames: string[], extraTerms: string[] }}
 */
export function expandQueryWithEntities(query, entities) {
    const qLower = String(query || '').toLowerCase();
    const list = Array.isArray(entities) ? entities : Object.values(entities || {});
    const matchedEntityIds = new Set();
    const matchedNames = [];
    const extraTerms = new Set();

    if (!qLower.trim() || list.length === 0) {
        return { matchedEntityIds, matchedNames, extraTerms: [] };
    }

    for (const ent of list) {
        if (!ent || !ent.id) continue;
        const candidates = [ent.name, ...(Array.isArray(ent.aliases) ? ent.aliases : [])]
            .map((s) => String(s || '').trim())
            .filter((s) => s.length >= 2);
        let hit = false;
        for (const label of candidates) {
            const escaped = label.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            const rx = new RegExp(`(?:^|[^a-z0-9])${escaped}(?:$|[^a-z0-9])`, 'i');
            if (rx.test(qLower)) {
                hit = true;
                break;
            }
        }
        if (hit) {
            matchedEntityIds.add(ent.id);
            if (ent.canonical_id) matchedEntityIds.add(ent.canonical_id);
            if (ent.name) matchedNames.push(ent.name);
            for (const label of candidates) {
                for (const tok of tokenize(label)) extraTerms.add(tok);
            }
        }
    }

    // Expand across alias links pointing to any matched canonical id
    if (matchedEntityIds.size > 0) {
        for (const ent of list) {
            if (!ent || !ent.id) continue;
            if (ent.canonical_id && matchedEntityIds.has(ent.canonical_id)) {
                matchedEntityIds.add(ent.id);
            }
        }
    }

    return {
        matchedEntityIds,
        matchedNames,
        extraTerms: [...extraTerms]
    };
}

/**
 * Exact BM25 lexical scoring over pre-tokenized chunks, plus phrase-match,
 * title/heading, and entity-family boosts.
 *
 * @param {string} query
 * @param {Array<object>} chunks
 * @param {object} [opts]
 * @param {Set<string>} [opts.entityBoostIds]
 * @param {string[]} [opts.extraTerms]
 * @param {number} [opts.k1]
 * @param {number} [opts.b]
 * @returns {Array<{ chunk: object, score: number, matchedTerms: string[], matchedEntities: string[], phraseHit: boolean }>}
 */
export function rankByBm25(query, chunks, {
    entityBoostIds = null,
    extraTerms = [],
    k1 = DEFAULT_BM25_K1,
    b = DEFAULT_BM25_B
} = {}) {
    if (!Array.isArray(chunks) || chunks.length === 0) return [];
    const primaryTerms = [...new Set(tokenize(query))];
    const expandedSet = new Set(primaryTerms);
    const secondaryTerms = [];
    for (const t of extraTerms || []) {
        if (t && !expandedSet.has(t)) {
            expandedSet.add(t);
            secondaryTerms.push(t);
        }
    }
    const allTerms = [...primaryTerms, ...secondaryTerms];
    if (allTerms.length === 0 && (!entityBoostIds || entityBoostIds.size === 0)) return [];

    const N = chunks.length;
    let totalLen = 0;
    const df = Object.create(null);
    for (const term of allTerms) df[term] = 0;

    for (const c of chunks) {
        totalLen += (c.tokenLen || 0);
        const tc = c.tokenCounts || {};
        for (const term of allTerms) {
            if (tc[term] > 0) df[term] += 1;
        }
    }
    const avgdl = Math.max(1, totalLen / N);
    const idf = Object.create(null);
    for (const term of allTerms) {
        const n = df[term] || 0;
        idf[term] = Math.log(1 + (N - n + 0.5) / (n + 0.5));
    }

    const qPhrase = String(query || '').trim().toLowerCase().replace(/\s+/g, ' ');
    const checkPhrase = qPhrase.length >= 6 && primaryTerms.length >= 2;
    const primarySet = new Set(primaryTerms);

    const scored = [];
    for (const c of chunks) {
        const tc = c.tokenCounts || {};
        const dl = c.tokenLen || 1;
        let score = 0;
        const matchedTerms = [];

        for (const term of allTerms) {
            const tf = tc[term] || 0;
            if (!tf) continue;
            const weight = primarySet.has(term) ? 1.0 : 0.45;
            const denom = tf + k1 * (1 - b + b * (dl / avgdl));
            score += weight * idf[term] * ((tf * (k1 + 1)) / denom);
            matchedTerms.push(term);
        }

        const matchedEntities = [];
        if (entityBoostIds && entityBoostIds.size > 0 && Array.isArray(c.entityIds)) {
            for (let i = 0; i < c.entityIds.length; i++) {
                if (entityBoostIds.has(c.entityIds[i])) {
                    matchedEntities.push((c.entityNames && c.entityNames[i]) || c.entityIds[i]);
                }
            }
            if (matchedEntities.length > 0) {
                score += 1.25 * Math.min(3, matchedEntities.length);
            }
        }

        if (!(score > 0)) continue;

        let phraseHit = false;
        if (checkPhrase) {
            const haystack = `${c.title || ''}\n${c.text || ''}`.toLowerCase();
            if (haystack.includes(qPhrase)) {
                phraseHit = true;
                score *= 1.35;
            }
        }

        // Coverage bonus when multiple distinct query terms appear together
        if (primaryTerms.length > 1) {
            const primaryHits = matchedTerms.filter((t) => primarySet.has(t)).length;
            score *= (0.85 + 0.30 * (primaryHits / primaryTerms.length));
        }

        const kindWeight = KIND_WEIGHTS[c.kind] || 1.0;
        scored.push({
            chunk: c,
            score: score * kindWeight,
            matchedTerms,
            matchedEntities,
            phraseHit
        });
    }

    scored.sort((a, b2) => b2.score - a.score || (b2.chunk.publishedAt || 0) - (a.chunk.publishedAt || 0));
    return scored;
}

/**
 * Rank chunks by dense vector cosine similarity against a query vector.
 *
 * @param {ArrayLike<number>} queryVector
 * @param {Array<object>} chunks
 * @param {Map<string, ArrayLike<number>>} vectorsByChunkId
 * @param {number} [minScore=0.18]
 * @returns {Array<{ chunk: object, score: number }>}
 */
export function rankByVector(queryVector, chunks, vectorsByChunkId, minScore = 0.18) {
    const qNorm = normalizeVector(queryVector);
    if (!qNorm || !vectorsByChunkId || vectorsByChunkId.size === 0) return [];
    const scored = [];
    for (const c of chunks || []) {
        const v = vectorsByChunkId.get(c.chunkId);
        if (!v || v.length !== qNorm.length) continue;
        const sim = cosineSimilarity(qNorm, v);
        if (sim >= minScore) {
            scored.push({ chunk: c, score: sim });
        }
    }
    scored.sort((a, b) => b.score - a.score);
    return scored;
}

/**
 * Fuse BM25 lexical hits and dense vector hits using Reciprocal Rank Fusion
 * (RRF), preserving transparent per-signal metadata on each candidate.
 *
 * @param {object} opts
 * @param {Array} opts.bm25Hits
 * @param {Array} [opts.vectorHits]
 * @param {number} [opts.k=60]
 * @param {number} [opts.bm25Weight=1.0]
 * @param {number} [opts.vectorWeight=1.1]
 * @returns {Array<object>}
 */
export function fuseHybridResults({
    bm25Hits = [],
    vectorHits = [],
    k = DEFAULT_RRF_K,
    bm25Weight = 1.0,
    vectorWeight = 1.1
} = {}) {
    const byId = new Map();

    const ensure = (chunk) => {
        let entry = byId.get(chunk.chunkId);
        if (!entry) {
            entry = {
                chunk,
                rrfScore: 0,
                bm25Rank: null,
                bm25Score: 0,
                vectorRank: null,
                vectorScore: 0,
                matchedTerms: [],
                matchedEntities: [],
                phraseHit: false,
                jevRelevance: null,
                jevNote: ''
            };
            byId.set(chunk.chunkId, entry);
        }
        return entry;
    };

    bm25Hits.forEach((h, idx) => {
        const e = ensure(h.chunk);
        e.bm25Rank = idx + 1;
        e.bm25Score = h.score;
        e.matchedTerms = h.matchedTerms || [];
        e.matchedEntities = h.matchedEntities || [];
        e.phraseHit = !!h.phraseHit;
        e.rrfScore += bm25Weight / (k + idx + 1);
    });

    vectorHits.forEach((h, idx) => {
        const e = ensure(h.chunk);
        e.vectorRank = idx + 1;
        e.vectorScore = h.score;
        e.rrfScore += vectorWeight / (k + idx + 1);
    });

    const merged = [...byId.values()];
    merged.sort((a, b) => b.rrfScore - a.rrfScore || b.vectorScore - a.vectorScore || b.bm25Score - a.bm25Score);
    return merged;
}

/**
 * Cap passages per document so one long book or transcript does not drown
 * out other relevant sources, while keeping overall order intact.
 *
 * @param {Array<object>} candidates
 * @param {{ limit?: number, maxPerDoc?: number, kinds?: Set<string>|null, entityId?: string|null }} [opts]
 * @returns {Array<object>}
 */
export function selectDiverseHits(candidates, {
    limit = 20,
    maxPerDoc = 4,
    kinds = null,
    entityId = null
} = {}) {
    const out = [];
    const docCounts = new Map();
    for (const item of candidates || []) {
        const c = item && item.chunk;
        if (!c) continue;
        if (kinds && kinds.size > 0 && !kinds.has(c.kind)) continue;
        if (entityId && (!Array.isArray(c.entityIds) || !c.entityIds.includes(entityId))) continue;
        const count = docCounts.get(c.docId) || 0;
        if (maxPerDoc > 0 && count >= maxPerDoc) continue;
        docCounts.set(c.docId, count + 1);
        out.push(item);
        if (out.length >= limit) break;
    }
    return out;
}

/**
 * Format seconds as `MM:SS` or `H:MM:SS` for video/podcast timestamp badges.
 */
export function formatTimestampSec(sec) {
    if (!Number.isFinite(sec) || sec < 0) return '';
    const whole = Math.floor(sec);
    const h = Math.floor(whole / 3600);
    const m = Math.floor((whole % 3600) / 60);
    const s = whole % 60;
    const pad = (n) => String(n).padStart(2, '0');
    return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
}

/**
 * Split a passage text into plain/highlighted segments for safe DOM
 * rendering (zero innerHTML!).
 *
 * @param {string} text
 * @param {string[]} matchedTerms
 * @param {number} [maxChars=420]
 * @returns {Array<{ text: string, hit: boolean }>}
 */
export function buildHighlightSegments(text, matchedTerms = [], maxChars = 420) {
    const clean = String(text || '').replace(/\s+/g, ' ').trim();
    if (!clean) return [];
    const terms = [...new Set((matchedTerms || []).map((t) => String(t || '').trim()).filter((t) => t.length >= 2))]
        .sort((a, b) => b.length - a.length)
        .slice(0, 12);

    let snippet = clean;
    if (clean.length > maxChars) {
        let anchor = 0;
        if (terms.length > 0) {
            const lower = clean.toLowerCase();
            for (const t of terms) {
                const pos = lower.indexOf(t.toLowerCase());
                if (pos > 0) { anchor = Math.max(0, pos - 90); break; }
            }
        }
        const prefix = anchor > 0 ? '…' : '';
        const end = Math.min(clean.length, anchor + maxChars);
        const suffix = end < clean.length ? '…' : '';
        snippet = prefix + clean.slice(anchor, end).trim() + suffix;
    }

    if (terms.length === 0) return [{ text: snippet, hit: false }];
    const rx = new RegExp(`(${terms.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})`, 'gi');
    const parts = snippet.split(rx);
    return parts.filter(Boolean).map((p, i) => ({ text: p, hit: i % 2 === 1 }));
}
