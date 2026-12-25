// Derived IndexedDB store for X-Ray Local RAG (`xray-rag-index`).
//
// Listed in `DERIVED_CACHE_DATABASES` (workspace-keys.js): cleared on
// archive reset and NEVER included in `xray-backup/1` backups — the
// entire index is deterministically rebuildable from `xray-archive`,
// `xray-audits`, and `chrome.storage.local` content stores.
//
// Stores:
//   - `docs`    (keyPath: `docId`)     source document fingerprints + metadata
//   - `chunks`  (keyPath: `chunkId`)   tokenized chunks + timestamps + offsets
//               indexes: `byDocId`, `byArticleHash`, `byKind`
//   - `vectors` (keyPath: `vecKey`)    dense unit vectors keyed `${embedModel}:${chunkId}`
//               indexes: `byDocId`, `byModel`, `byChunkId`

import {
    chunkArticleRecord,
    chunkArticleComments,
    chunkClaimRecord,
    chunkQuoteRecord,
    chunkQuestionRecord,
    chunkExtractionRecord,
    chunkPageNoteRecord,
    chunkEntityRecord,
    chunkVerdictRecord,
    chunkIntegrityRecord,
    chunkForensicRecord,
    chunkCaseBriefRecord,
    chunkEnrichmentRecord,
    tokenize,
    countTokens,
    fastFingerprint
} from './chunker.js';
import { Utils } from '../utils.js';
import { normalizeVector, cosineSimilarity } from './retrieval.js';

export const RAG_DB_NAME = 'xray-rag-index';
export const RAG_DB_VERSION = 2;
export const RAG_DOCS_STORE = 'docs';
export const RAG_CHUNKS_STORE = 'chunks';
export const RAG_VECTORS_STORE = 'vectors';
export const RAG_ENRICHMENTS_STORE = 'enrichments';

function idb() {
    const target = globalThis.indexedDB || (typeof self !== 'undefined' && self.indexedDB);
    if (!target) throw new Error('rag-index-store: no indexedDB in this context');
    return target;
}

function req(request) {
    return new Promise((resolve, reject) => {
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
    });
}

function txDone(transaction) {
    return new Promise((resolve, reject) => {
        transaction.oncomplete = () => resolve();
        transaction.onabort = () => reject(transaction.error);
        transaction.onerror = () => reject(transaction.error);
    });
}

let _dbPromise = null;
let _db = null;

export function openRagDb() {
    if (_dbPromise) return _dbPromise;
    _dbPromise = new Promise((resolve, reject) => {
        let open;
        try { open = idb().open(RAG_DB_NAME, RAG_DB_VERSION); }
        catch (err) { _dbPromise = null; reject(err); return; }

        open.onupgradeneeded = (ev) => {
            const db = open.result;
            const oldVersion = ev.oldVersion || 0;
            if (oldVersion < 1) {
                if (!db.objectStoreNames.contains(RAG_DOCS_STORE)) {
                    const docs = db.createObjectStore(RAG_DOCS_STORE, { keyPath: 'docId' });
                    docs.createIndex('byKind', 'kind', { unique: false });
                }
                if (!db.objectStoreNames.contains(RAG_CHUNKS_STORE)) {
                    const chunks = db.createObjectStore(RAG_CHUNKS_STORE, { keyPath: 'chunkId' });
                    chunks.createIndex('byDocId', 'docId', { unique: false });
                    chunks.createIndex('byArticleHash', 'articleHash', { unique: false });
                    chunks.createIndex('byKind', 'kind', { unique: false });
                }
                if (!db.objectStoreNames.contains(RAG_VECTORS_STORE)) {
                    const vecs = db.createObjectStore(RAG_VECTORS_STORE, { keyPath: 'vecKey' });
                    vecs.createIndex('byDocId', 'docId', { unique: false });
                    vecs.createIndex('byModel', 'embedModel', { unique: false });
                    vecs.createIndex('byChunkId', 'chunkId', { unique: false });
                }
            }
            if (oldVersion < 2) {
                if (!db.objectStoreNames.contains(RAG_ENRICHMENTS_STORE)) {
                    db.createObjectStore(RAG_ENRICHMENTS_STORE, { keyPath: 'url' });
                }
            }
        };

        open.onsuccess = () => {
            _db = open.result;
            _db.onversionchange = () => {
                try { _db.close(); } catch (_) { /* ignore */ }
                _db = null;
                _dbPromise = null;
            };
            resolve(_db);
        };
        open.onerror = () => {
            _dbPromise = null;
            reject(open.error);
        };
    });
    return _dbPromise;
}

export function _resetRagDbForTests() {
    if (_db) {
        try { _db.close(); } catch (_) { /* ignore */ }
    }
    _db = null;
    _dbPromise = null;
}

export async function listRagDocs() {
    const db = await openRagDb();
    const t = db.transaction([RAG_DOCS_STORE], 'readonly');
    return await req(t.objectStore(RAG_DOCS_STORE).getAll()) || [];
}

export async function listAllRagChunks() {
    const db = await openRagDb();
    const t = db.transaction([RAG_CHUNKS_STORE], 'readonly');
    return await req(t.objectStore(RAG_CHUNKS_STORE).getAll()) || [];
}

/**
 * Load ONLY `{ chunkId -> fingerprint }` for one `embedModel` via cursor,
 * discarding each Float32Array vector immediately so checking which chunks
 * need embedding never materializes the full vector table in RAM.
 *
 * @param {string} embedModel
 * @returns {Promise<Map<string, string>>}
 */
export async function loadVectorFingerprintsForModel(embedModel) {
    const fingerprints = new Map();
    if (!embedModel) return fingerprints;
    const db = await openRagDb();
    await new Promise((resolve, reject) => {
        const t = db.transaction([RAG_VECTORS_STORE], 'readonly');
        const cur = t.objectStore(RAG_VECTORS_STORE).index('byModel').openCursor(embedModel);
        cur.onsuccess = () => {
            const c = cur.result;
            if (!c) return resolve();
            const r = c.value;
            if (r && r.chunkId && r.fingerprint) fingerprints.set(r.chunkId, r.fingerprint);
            c.continue();
        };
        cur.onerror = () => reject(cur.error || new Error('loadVectorFingerprintsForModel cursor failed'));
    });
    return fingerprints;
}

/**
 * Load cached vectors for a specific chunk-kind prefix (e.g., `'question'` or
 * `'claim'`) for one `embedModel` via bounded key-range query — avoids loading
 * every article/transcript vector when only one record family is needed.
 *
 * @param {string} embedModel
 * @param {string} chunkPrefix  e.g. 'question'
 * @returns {Promise<Map<string, Float32Array>>}
 */
export async function loadVectorsForPrefix(embedModel, chunkPrefix) {
    const vectors = new Map();
    if (!embedModel || !chunkPrefix) return vectors;
    const db = await openRagDb();
    const prefix = `${embedModel}:${chunkPrefix}`;
    const range = IDBKeyRange.bound(prefix + ':', prefix + ';', false, true);
    const t = db.transaction([RAG_VECTORS_STORE], 'readonly');
    const rows = await req(t.objectStore(RAG_VECTORS_STORE).getAll(range)) || [];
    for (const r of rows) {
        if (!r || !r.chunkId || !r.vector) continue;
        vectors.set(r.chunkId, r.vector instanceof Float32Array ? r.vector : new Float32Array(r.vector));
    }
    return vectors;
}

/**
 * Stream vectors for `embedModel` via IDB cursor, scoring cosine similarity
 * against `queryVector` on the fly and retaining only the top `limit` hits.
 * Peak vector heap is O(limit) instead of O(all chunks × dims).
 *
 * @param {ArrayLike<number>} queryVector
 * @param {string} embedModel
 * @param {Map<string, object>} chunksById
 * @param {{ minScore?: number, limit?: number }} [opts]
 * @returns {Promise<{ hits: Array<{ chunk: object, score: number }>, vectorCount: number }>}
 */
export async function rankVectorsFromStore(queryVector, embedModel, chunksById, {
    minScore = 0.18,
    limit = 200
} = {}) {
    const qNorm = normalizeVector(queryVector);
    if (!qNorm || !embedModel || !chunksById || chunksById.size === 0) {
        return { hits: [], vectorCount: 0 };
    }
    const db = await openRagDb();
    const hits = [];
    let vectorCount = 0;
    let minKept = minScore;

    await new Promise((resolve, reject) => {
        const t = db.transaction([RAG_VECTORS_STORE], 'readonly');
        const cur = t.objectStore(RAG_VECTORS_STORE).index('byModel').openCursor(embedModel);
        cur.onsuccess = () => {
            const c = cur.result;
            if (!c) return resolve();
            const r = c.value;
            if (r && r.chunkId && r.vector) {
                vectorCount += 1;
                const chunk = chunksById.get(r.chunkId);
                if (chunk) {
                    const vec = r.vector instanceof Float32Array ? r.vector : new Float32Array(r.vector);
                    if (vec.length === qNorm.length) {
                        const sim = cosineSimilarity(qNorm, vec);
                        if (sim >= minKept) {
                            hits.push({ chunk, score: sim });
                            if (hits.length > limit * 2) {
                                hits.sort((a, b) => b.score - a.score);
                                hits.length = limit;
                                minKept = Math.max(minScore, hits[hits.length - 1].score);
                            }
                        }
                    }
                }
            }
            c.continue();
        };
        cur.onerror = () => reject(cur.error || new Error('rankVectorsFromStore cursor failed'));
    });

    hits.sort((a, b) => b.score - a.score);
    if (hits.length > limit) hits.length = limit;
    return { hits, vectorCount };
}

/**
 * Load all cached vectors for one `embedModel` key as a Map<chunkId, Float32Array>.
 *
 * @param {string} embedModel
 * @returns {Promise<{ vectors: Map<string, Float32Array>, fingerprints: Map<string, string> }>}
 */
export async function loadVectorsForModel(embedModel) {
    const vectors = new Map();
    const fingerprints = new Map();
    if (!embedModel) return { vectors, fingerprints };
    const db = await openRagDb();
    const t = db.transaction([RAG_VECTORS_STORE], 'readonly');
    const rows = await req(t.objectStore(RAG_VECTORS_STORE).index('byModel').getAll(embedModel)) || [];
    for (const r of rows) {
        if (!r || !r.chunkId || !r.vector) continue;
        const arr = r.vector instanceof Float32Array ? r.vector : new Float32Array(r.vector);
        vectors.set(r.chunkId, arr);
        if (r.fingerprint) fingerprints.set(r.chunkId, r.fingerprint);
    }
    return { vectors, fingerprints };
}

// Compare can reuse a precomputed claim embedding. Never index, contact
// a provider or load the corpus of article paragraphs for this lookup.
export async function cachedClaimVectors(claimId) {
    const db = await openRagDb();
    const tx = db.transaction([RAG_CHUNKS_STORE, RAG_VECTORS_STORE], 'readonly');
    const chunks = tx.objectStore(RAG_CHUNKS_STORE);
    const vectors = tx.objectStore(RAG_VECTORS_STORE);
    const id = 'claim:' + claimId + '#0';
    const [seed, models] = await Promise.all([
        req(chunks.get(id)), req(vectors.index('byChunkId').getAll(id))
    ]);
    const model = models.filter(m => m.fingerprint && m.fingerprint === seed?.fingerprint)
        .sort((a, b) => b.updatedAt - a.updatedAt)[0];
    if (!model) return [];
    const prefix = model.embedModel + ':claim';
    const [claims, cached] = await Promise.all([
        req(chunks.index('byKind').getAll('claim')),
        req(vectors.getAll(IDBKeyRange.bound(prefix + ':', prefix + ';', false, true)))
    ]);
    const byId = new Map(claims.map(c => [c.chunkId, c]));
    return cached.flatMap(v => {
        const chunk = byId.get(v.chunkId);
        return chunk && v.embedModel === model.embedModel && v.fingerprint === chunk.fingerprint
            ? [{ chunk, vector: v.vector }] : [];
    });
}

/**
 * Persist a batch of computed embedding vectors for one `embedModel`.
 *
 * @param {Array<{ chunkId: string, docId: string, embedModel: string, provider: string, dims: number, vector: Float32Array, fingerprint: string }>} rows
 */
export async function putRagVectors(rows) {
    if (!Array.isArray(rows) || rows.length === 0) return 0;
    const db = await openRagDb();
    const t = db.transaction([RAG_VECTORS_STORE], 'readwrite');
    const store = t.objectStore(RAG_VECTORS_STORE);
    let written = 0;
    for (const r of rows) {
        if (!r || !r.chunkId || !r.embedModel || !r.vector) continue;
        store.put({
            vecKey: `${r.embedModel}:${r.chunkId}`,
            chunkId: r.chunkId,
            docId: r.docId || '',
            embedModel: r.embedModel,
            provider: r.provider || '',
            dims: r.dims || r.vector.length,
            vector: r.vector instanceof Float32Array ? r.vector : new Float32Array(r.vector),
            fingerprint: r.fingerprint || '',
            updatedAt: Date.now()
        });
        written += 1;
    }
    await txDone(t);
    return written;
}

async function deleteDocCascade(db, docId) {
    const t = db.transaction([RAG_DOCS_STORE, RAG_CHUNKS_STORE, RAG_VECTORS_STORE], 'readwrite');
    t.objectStore(RAG_DOCS_STORE).delete(docId);
    const chunkKeys = await req(t.objectStore(RAG_CHUNKS_STORE).index('byDocId').getAllKeys(docId)) || [];
    for (const k of chunkKeys) t.objectStore(RAG_CHUNKS_STORE).delete(k);
    const vecKeys = await req(t.objectStore(RAG_VECTORS_STORE).index('byDocId').getAllKeys(docId)) || [];
    for (const k of vecKeys) t.objectStore(RAG_VECTORS_STORE).delete(k);
    await txDone(t);
}

async function writeDocAndChunks(db, doc, chunks) {
    const t = db.transaction([RAG_DOCS_STORE, RAG_CHUNKS_STORE, RAG_VECTORS_STORE], 'readwrite');
    const chunkStore = t.objectStore(RAG_CHUNKS_STORE);
    const vecStore = t.objectStore(RAG_VECTORS_STORE);

    // Clear old chunks + stale vectors for this doc before inserting fresh ones
    const oldChunkKeys = await req(chunkStore.index('byDocId').getAllKeys(doc.docId)) || [];
    const nextChunkIds = new Set(chunks.map((c) => c.chunkId));
    const nextFpByChunk = new Map(chunks.map((c) => [c.chunkId, c.fingerprint]));
    for (const k of oldChunkKeys) {
        if (!nextChunkIds.has(k)) chunkStore.delete(k);
    }

    // Keep cached vectors whose chunkId & text fingerprint did NOT change!
    const oldVecs = await req(vecStore.index('byDocId').getAll(doc.docId)) || [];
    for (const v of oldVecs) {
        if (!nextChunkIds.has(v.chunkId) || nextFpByChunk.get(v.chunkId) !== v.fingerprint) {
            vecStore.delete(v.vecKey);
        }
    }

    t.objectStore(RAG_DOCS_STORE).put(doc);
    for (const c of chunks) chunkStore.put(c);
    await txDone(t);
}

/**
 * Incrementally sync the entire unified archive into `xray-rag-index`.
 * Only re-chunks changed or new docs, preserves valid cached vectors on
 * unchanged chunks, and prunes removed docs.
 *
 * @param {object} sources
 * @param {Array<object>} [sources.articles]
 * @param {Record<string, object>|Array<object>} [sources.claims]
 * @param {Array<object>} [sources.extractions]
 * @param {Record<string, object>|Array<object>} [sources.notes]
 * @param {Record<string, object>} [sources.entitiesById]
 * @param {(p: { done: number, total: number, updated: number, skipped: number }) => void} [sources.onProgress]
 * @returns {Promise<{ totalDocs: number, totalChunks: number, updatedDocs: number, skippedDocs: number, removedDocs: number, byKind: Record<string, number> }>}
 */
export async function syncRagIndex({
    articles = [],
    articleSummaries = null,
    articleKeys = null,
    getArticleByKey = null,
    claims = {},
    quotes = {},
    questions = {},
    extractions = [],
    notes = {},
    entitiesById = {},
    entityPages = [],
    propositions = {},
    verdicts = [],
    integrityFindings = [],
    forensicFindings = [],
    caseBriefs = [],
    onProgress = null
} = {}) {
    const db = await openRagDb();
    const existingDocs = await listRagDocs();
    const existingFp = new Map(existingDocs.map((d) => [d.docId, d.fingerprint]));

    const articleByUrl = {};
    const articleByHash = {};
    const metaSources = Array.isArray(articleSummaries) ? articleSummaries : (articles || []);
    for (const rec of metaSources) {
        if (!rec) continue;
        if (rec.url) articleByUrl[Utils.normalizeUrl(rec.url)] = rec;
        if (rec.articleHash) articleByHash[rec.articleHash] = rec;
    }

    const claimsById = Array.isArray(claims)
        ? Object.fromEntries(claims.filter((c) => c && c.id).map((c) => [c.id, c]))
        : (claims || {});
    const propositionsById = Array.isArray(propositions)
        ? Object.fromEntries(propositions.filter((p) => p && p.id).map((p) => [p.id, p]))
        : (propositions || {});

    const entityPageById = {};
    for (const ep of entityPages || []) {
        if (ep && ep.entityId) entityPageById[ep.entityId] = ep;
    }
    const aliasesByCanonical = {};
    for (const ent of Object.values(entitiesById || {})) {
        if (ent && ent.canonical_id && ent.canonical_id !== ent.id && ent.name) {
            if (!aliasesByCanonical[ent.canonical_id]) aliasesByCanonical[ent.canonical_id] = [];
            aliasesByCanonical[ent.canonical_id].push(ent.name);
        }
    }

    // Stream-ingest one doc at a time so unchanged docs release their chunks
    // immediately instead of building an array of the entire chunked corpus.
    const seenIds = new Set();
    let totalDocs = 0;
    let updatedDocs = 0;
    let skippedDocs = 0;
    let totalChunks = 0;
    const byKind = {
        article: 0, transcript: 0, claim: 0, quote: 0, question: 0,
        datapoint: 0, definition: 0, extraction: 0, note: 0,
        entity: 0, verdict: 0, integrity: 0, forensic: 0, brief: 0, comment: 0
    };

    const ingest = async (res) => {
        if (!res || !res.doc) return;
        const { doc, chunks } = res;
        seenIds.add(doc.docId);
        totalDocs += 1;
        totalChunks += chunks.length;
        byKind[doc.kind] = (byKind[doc.kind] || 0) + 1;

        if (existingFp.get(doc.docId) === doc.fingerprint) {
            skippedDocs += 1;
        } else {
            await writeDocAndChunks(db, doc, chunks);
            updatedDocs += 1;
        }
        if (onProgress && (totalDocs % 10 === 0)) {
            onProgress({ done: totalDocs, total: totalDocs, updated: updatedDocs, skipped: skippedDocs });
        }
    };

    // 1. Articles + comments: stream by key when caller supplies
    //    `articleKeys` + `getArticleByKey` so only ONE full article body is
    //    live in RAM at a time; otherwise iterate the supplied `articles`.
    if (Array.isArray(articleKeys) && typeof getArticleByKey === 'function') {
        for (const key of articleKeys) {
            const rec = await getArticleByKey(key);
            if (!rec) continue;
            if (rec.url && !articleByUrl[Utils.normalizeUrl(rec.url)]) {
                articleByUrl[Utils.normalizeUrl(rec.url)] = {
                    url: rec.url,
                    articleHash: rec.articleHash,
                    article: { title: rec.article && rec.article.title }
                };
            }
            if (rec.articleHash && !articleByHash[rec.articleHash]) {
                articleByHash[rec.articleHash] = {
                    url: rec.url,
                    articleHash: rec.articleHash,
                    article: { title: rec.article && rec.article.title }
                };
            }
            await ingest(chunkArticleRecord(rec, { entitiesById }));
            await ingest(chunkArticleComments(rec, { entitiesById }));
        }
    } else {
        for (const rec of articles || []) {
            await ingest(chunkArticleRecord(rec, { entitiesById }));
            await ingest(chunkArticleComments(rec, { entitiesById }));
        }
    }

    for (const c of Object.values(claimsById)) {
        await ingest(chunkClaimRecord(c, { entitiesById, articleByUrl }));
    }
    const quoteList = Array.isArray(quotes) ? quotes : Object.values(quotes || {});
    for (const q of quoteList) {
        await ingest(chunkQuoteRecord(q, { entitiesById, articleByUrl }));
    }
    const questionList = Array.isArray(questions) ? questions : Object.values(questions || {});
    for (const qn of questionList) {
        await ingest(chunkQuestionRecord(qn, { entitiesById, articleByUrl }));
    }
    for (const ex of extractions || []) {
        await ingest(chunkExtractionRecord(ex, { articleByHash }));
    }
    const noteList = Array.isArray(notes) ? notes : Object.values(notes || {});
    for (const n of noteList) {
        await ingest(chunkPageNoteRecord(n));
    }
    for (const ent of Object.values(entitiesById || {})) {
        await ingest(chunkEntityRecord(ent, {
            entityPage: entityPageById[ent.id] || null,
            aliasNames: aliasesByCanonical[ent.id] || []
        }));
    }
    const verdictList = Array.isArray(verdicts) ? verdicts : Object.values(verdicts || {});
    for (const v of verdictList) {
        await ingest(chunkVerdictRecord(v, { propositionsById, claimsById, entitiesById }));
    }
    const integrityList = Array.isArray(integrityFindings) ? integrityFindings : Object.values(integrityFindings || {});
    for (const f of integrityList) {
        await ingest(chunkIntegrityRecord(f, { propositionsById, claimsById, entitiesById }));
    }
    const forensicList = Array.isArray(forensicFindings) ? forensicFindings : Object.values(forensicFindings || {});
    for (const f of forensicList) {
        await ingest(chunkForensicRecord(f, { entitiesById }));
    }
    for (const cb of caseBriefs || []) {
        await ingest(chunkCaseBriefRecord(cb, { entitiesById }));
    }
    const storedEnrichments = await listRagEnrichments().catch(() => []);
    for (const enr of storedEnrichments) {
        for (const item of chunkEnrichmentRecord(enr, { articleByUrl })) {
            await ingest(item);
        }
    }

    if (onProgress && totalDocs > 0) {
        onProgress({ done: totalDocs, total: totalDocs, updated: updatedDocs, skipped: skippedDocs });
    }

    let removedDocs = 0;
    for (const oldDoc of existingDocs) {
        if (!seenIds.has(oldDoc.docId)) {
            await deleteDocCascade(db, oldDoc.docId);
            removedDocs += 1;
        }
    }

    return {
        totalDocs,
        totalChunks,
        updatedDocs,
        skippedDocs,
        removedDocs,
        byKind
    };
}

/**
 * Compute lightweight summary statistics for the Portal status strip.
 */
export async function getRagIndexStats(embedModel = '') {
    const db = await openRagDb();
    const [docs, chunkCount] = await Promise.all([
        listRagDocs(),
        req(db.transaction([RAG_CHUNKS_STORE], 'readonly').objectStore(RAG_CHUNKS_STORE).count())
    ]);
    let vectorCount = 0;
    if (embedModel) {
        vectorCount = await req(
            db.transaction([RAG_VECTORS_STORE], 'readonly')
                .objectStore(RAG_VECTORS_STORE)
                .index('byModel')
                .count(embedModel)
        ) || 0;
    }
    const byKind = { article: 0, transcript: 0, claim: 0, extraction: 0, note: 0 };
    for (const d of docs) {
        if (d && d.kind) byKind[d.kind] = (byKind[d.kind] || 0) + 1;
    }
    return {
        docCount: docs.length,
        chunkCount: chunkCount || 0,
        vectorCount,
        byKind
    };
}

export async function saveRagEnrichment({ url, articleHash = '', title = '', dataPoints = [], definitions = [], model = '' } = {}) {
    const norm = Utils.normalizeUrl(url || '');
    if (!norm) throw new Error('saveRagEnrichment: normalized url required');
    const db = await openRagDb();
    const record = {
        url: norm,
        articleHash: String(articleHash || ''),
        title: String(title || norm).trim(),
        dataPoints: Array.isArray(dataPoints) ? dataPoints : [],
        definitions: Array.isArray(definitions) ? definitions : [],
        model: String(model || ''),
        updatedAt: Date.now()
    };
    const t = db.transaction([RAG_ENRICHMENTS_STORE], 'readwrite');
    t.objectStore(RAG_ENRICHMENTS_STORE).put(record);
    await txDone(t);
    return record;
}

export async function listRagEnrichments() {
    const db = await openRagDb();
    const t = db.transaction([RAG_ENRICHMENTS_STORE], 'readonly');
    return await req(t.objectStore(RAG_ENRICHMENTS_STORE).getAll()) || [];
}

export async function deleteRagEnrichment(url) {
    const norm = Utils.normalizeUrl(url || '');
    if (!norm) return;
    const db = await openRagDb();
    const t = db.transaction([RAG_ENRICHMENTS_STORE], 'readwrite');
    t.objectStore(RAG_ENRICHMENTS_STORE).delete(norm);
    await txDone(t);
}

/**
 * Attach LM Studio 1-sentence coreference context headers onto stored
 * chunks, refreshing their tokenCounts and fingerprint so re-embedding
 * and BM25 immediately incorporate the resolved entities/dates.
 */
export async function updateChunkContextHeaders(headersByChunkId = {}) {
    const entries = Object.entries(headersByChunkId || {}).filter(([, h]) => typeof h === 'string' && h.trim());
    if (entries.length === 0) return 0;
    const db = await openRagDb();
    const t = db.transaction([RAG_CHUNKS_STORE], 'readwrite');
    const store = t.objectStore(RAG_CHUNKS_STORE);
    let updated = 0;
    for (const [chunkId, header] of entries) {
        const chunk = await req(store.get(chunkId));
        if (!chunk) continue;
        const cleanHeader = header.replace(/\s+/g, ' ').trim().slice(0, 280);
        const indexable = [
            chunk.title, chunk.heading, chunk.speaker, chunk.sourceType,
            ...(chunk.beats || []), ...(chunk.entityNames || []),
            cleanHeader, chunk.text
        ].filter(Boolean).join('\n');
        const { tokenCounts, tokenLen } = countTokens(tokenize(indexable));
        chunk.contextHeader = cleanHeader;
        chunk.tokenCounts = tokenCounts;
        chunk.tokenLen = tokenLen;
        chunk.fingerprint = fastFingerprint(
            `${chunk.kind}|${chunk.title}|${chunk.heading}|${chunk.speaker}|${chunk.sourceType || ''}|${(chunk.beats || []).join(',')}|${cleanHeader}|${chunk.text}`
        );
        store.put(chunk);
        updated += 1;
    }
    await txDone(t);
    return updated;
}

export async function clearRagIndex() {
    const db = await openRagDb();
    const t = db.transaction([RAG_DOCS_STORE, RAG_CHUNKS_STORE, RAG_VECTORS_STORE, RAG_ENRICHMENTS_STORE], 'readwrite');
    t.objectStore(RAG_DOCS_STORE).clear();
    t.objectStore(RAG_CHUNKS_STORE).clear();
    t.objectStore(RAG_VECTORS_STORE).clear();
    t.objectStore(RAG_ENRICHMENTS_STORE).clear();
    await txDone(t);
}
