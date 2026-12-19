// Pure embedding provider adapters for X-Ray Local RAG:
//   1. OpenAI      — POST https://api.openai.com/v1/embeddings (`text-embedding-3-small`, 512 dims)
//   2. Google Gemini — POST https://generativelanguage.googleapis.com/v1beta/models/gemini-embedding-001:batchEmbedContents (512 dims)
//   3. LM Studio   — POST http://<loopback>/v1/embeddings (local, free, loopback-pinned)
//
// PURE module: zero DOM, zero chrome.*, zero network. The background
// service worker (`src/background/rag-handlers.js`) reads API keys and
// executes the HTTP requests built here.

import { normalizeVector } from './retrieval.js';

export const OPENAI_EMBEDDINGS_URL = 'https://api.openai.com/v1/embeddings';
export const OPENAI_EMBED_MODEL = 'text-embedding-3-small';
export const GEMINI_EMBED_MODEL = 'gemini-embedding-001';
export const GEMINI_EMBED_URL = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_EMBED_MODEL}:batchEmbedContents`;

export const EMBED_DIMENSIONS = 512;
export const EMBED_BATCH_LIMIT = 48;
export const EMBED_MAX_CHARS = 2400;

export const EMBED_PROVIDERS = Object.freeze([
    {
        id: 'openai',
        label: 'OpenAI (text-embedding-3-small)',
        model: OPENAI_EMBED_MODEL,
        dims: EMBED_DIMENSIONS,
        batchSize: 48
    },
    {
        id: 'gemini',
        label: 'Google Gemini (gemini-embedding-001)',
        model: GEMINI_EMBED_MODEL,
        dims: EMBED_DIMENSIONS,
        batchSize: 48
    },
    {
        id: 'lmstudio',
        label: 'LM Studio (local embeddings)',
        model: 'lmstudio-local',
        dims: null,
        batchSize: 16
    }
]);

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

/**
 * Validate and normalize an LM Studio base URL to its loopback-pinned
 * `/v1/embeddings` endpoint. Returns null if the URL is not loopback.
 *
 * @param {string} rawUrl
 * @returns {string|null}
 */
export function normalizeLmStudioEmbeddingsUrl(rawUrl) {
    const raw = String(rawUrl || '').trim();
    if (!raw) return null;
    let parsed;
    try { parsed = new URL(raw); } catch (_) { return null; }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    if (!LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) return null;
    if (parsed.username || parsed.password) return null;
    const base = `${parsed.protocol}//${parsed.host}`;
    return `${base}/v1/embeddings`;
}

/**
 * Canonical model key used to namespace vectors in IndexedDB so vectors
 * from different embedding spaces are never mixed.
 */
export function embedModelKey(provider, modelOverride = '') {
    if (provider === 'openai') return `openai:${OPENAI_EMBED_MODEL}:${EMBED_DIMENSIONS}`;
    if (provider === 'gemini') return `gemini:${GEMINI_EMBED_MODEL}:${EMBED_DIMENSIONS}`;
    if (provider === 'lmstudio') {
        const m = String(modelOverride || 'default').trim().slice(0, 80) || 'default';
        return `lmstudio:${m}`;
    }
    return '';
}

function clampInputs(texts) {
    if (!Array.isArray(texts)) return [];
    return texts
        .slice(0, EMBED_BATCH_LIMIT)
        .map((t) => String(t || '').replace(/\s+/g, ' ').trim().slice(0, EMBED_MAX_CHARS));
}

/**
 * Build an HTTP request specification `{ url, headers, body }` for the
 * chosen embedding provider. Never logs or embeds keys in error strings.
 *
 * @param {object} opts
 * @param {'openai'|'gemini'|'lmstudio'} opts.provider
 * @param {string[]} opts.texts
 * @param {'document'|'query'} [opts.task='document']
 * @param {string} [opts.apiKey]
 * @param {string} [opts.lmStudioUrl]
 * @param {string} [opts.lmStudioModel]
 * @returns {{ ok: true, url: string, headers: object, body: object, embedModel: string } | { ok: false, error: string }}
 */
export function buildEmbedRequest({
    provider,
    texts,
    task = 'document',
    apiKey = '',
    lmStudioUrl = '',
    lmStudioModel = ''
} = {}) {
    const clean = clampInputs(texts);
    if (clean.length === 0 || clean.every((t) => !t)) {
        return { ok: false, error: 'No non-empty texts to embed.' };
    }
    const safeInputs = clean.map((t) => t || ' ');

    if (provider === 'openai') {
        const key = String(apiKey || '').trim();
        if (!key) return { ok: false, error: 'No OpenAI API key configured.' };
        return {
            ok: true,
            url: OPENAI_EMBEDDINGS_URL,
            headers: {
                'content-type': 'application/json',
                authorization: `Bearer ${key}`
            },
            body: {
                model: OPENAI_EMBED_MODEL,
                input: safeInputs,
                dimensions: EMBED_DIMENSIONS
            },
            embedModel: embedModelKey('openai')
        };
    }

    if (provider === 'gemini') {
        const key = String(apiKey || '').trim();
        if (!key) return { ok: false, error: 'No Google Gemini API key configured.' };
        const taskType = task === 'query' ? 'RETRIEVAL_QUERY' : 'RETRIEVAL_DOCUMENT';
        return {
            ok: true,
            url: GEMINI_EMBED_URL,
            headers: {
                'content-type': 'application/json',
                'x-goog-api-key': key
            },
            body: {
                requests: safeInputs.map((text) => ({
                    model: `models/${GEMINI_EMBED_MODEL}`,
                    content: { parts: [{ text }] },
                    taskType,
                    outputDimensionality: EMBED_DIMENSIONS
                }))
            },
            embedModel: embedModelKey('gemini')
        };
    }

    if (provider === 'lmstudio') {
        const url = normalizeLmStudioEmbeddingsUrl(lmStudioUrl || 'http://127.0.0.1:1234/v1');
        if (!url) {
            return { ok: false, error: 'LM Studio URL must be a loopback address (127.0.0.1 or localhost).' };
        }
        const body = { input: safeInputs };
        const model = String(lmStudioModel || '').trim();
        if (model) body.model = model;
        return {
            ok: true,
            url,
            headers: { 'content-type': 'application/json' },
            body,
            embedModel: embedModelKey('lmstudio', model)
        };
    }

    return { ok: false, error: `Unsupported embedding provider: ${String(provider || '')}` };
}

/**
 * Parse a provider embedding response into L2-normalized Float32Array
 * vectors aligned 1:1 with the input array.
 *
 * @param {'openai'|'gemini'|'lmstudio'} provider
 * @param {object} data - parsed JSON response body
 * @param {number} expectedCount
 * @returns {{ ok: true, vectors: Float32Array[], dims: number } | { ok: false, error: string }}
 */
export function parseEmbedResponse(provider, data, expectedCount) {
    if (!data || typeof data !== 'object') {
        return { ok: false, error: 'Empty embedding response.' };
    }

    let rawVectors = null;
    if (provider === 'openai' || provider === 'lmstudio') {
        if (!Array.isArray(data.data)) {
            return { ok: false, error: 'Embedding response missing data array.' };
        }
        const ordered = data.data.slice().sort((a, b) => (a.index || 0) - (b.index || 0));
        rawVectors = ordered.map((row) => row && row.embedding);
    } else if (provider === 'gemini') {
        if (Array.isArray(data.embeddings)) {
            rawVectors = data.embeddings.map((row) => row && row.values);
        } else if (data.embedding && Array.isArray(data.embedding.values)) {
            rawVectors = [data.embedding.values];
        } else {
            return { ok: false, error: 'Gemini embedding response missing embeddings array.' };
        }
    } else {
        return { ok: false, error: `Unsupported embedding provider: ${String(provider || '')}` };
    }

    if (rawVectors.length !== expectedCount) {
        return {
            ok: false,
            error: `Embedding count mismatch: expected ${expectedCount}, received ${rawVectors.length}.`
        };
    }

    const vectors = [];
    let dims = 0;
    for (let i = 0; i < rawVectors.length; i++) {
        const norm = normalizeVector(rawVectors[i]);
        if (!norm) {
            return { ok: false, error: `Invalid or zero-norm embedding vector at index ${i}.` };
        }
        if (dims === 0) dims = norm.length;
        else if (norm.length !== dims) {
            return { ok: false, error: `Inconsistent vector dimensions at index ${i}.` };
        }
        vectors.push(norm);
    }

    return { ok: true, vectors, dims };
}
