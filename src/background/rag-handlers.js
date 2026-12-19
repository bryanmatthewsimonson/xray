// Local Hybrid RAG dispatch for the background service worker.
//
// Owns network-facing RAG operations so API keys stay strictly in the
// service worker and never cross to extension pages:
//   - `xray:rag:config` — reports configured embedding providers, Jev
//     reranker readiness, and active LLM readiness (never returns keys).
//   - `xray:rag:embed`  — embeds a batch of texts via OpenAI, Google
//     Gemini, or loopback-pinned LM Studio, returning unit Float32 vectors.
//   - `xray:rag:rerank` — Slice J.7 semantic reranking via TypeSafe Jev.
//
// Security contract:
//   - Extension pages only (`fromExtensionPage(sender)` checked synchronously).
//   - Credentials read fresh per call (MV3 wake safety), never returned or logged.

import { fromExtensionPage } from './llm-jobs.js';
import { getLlmConfig } from '../shared/llm-client.js';
import {
    LLM_OPENAI_KEY_STORAGE,
    LLM_GEMINI_KEY_STORAGE
} from '../shared/llm-prompts.js';
import {
    LMSTUDIO_URL_STORAGE,
    LMSTUDIO_MODEL_STORAGE
} from '../shared/transcriber-client.js';
import { getJevConfig, runJevDecision } from '../shared/jev-client.js';
import {
    EMBED_PROVIDERS,
    EMBED_BATCH_LIMIT,
    embedModelKey,
    normalizeLmStudioEmbeddingsUrl,
    buildEmbedRequest,
    parseEmbedResponse
} from '../shared/rag/embeddings.js';
import {
    buildRagRerankRequest,
    interpretRagRerank
} from '../shared/rag/jev-rerank.js';
import {
    extractQuoteCandidates,
    buildJevQuoteDetectRequest,
    interpretJevQuoteDetect
} from '../shared/rag/quote-extract.js';
import {
    extractQuestionCandidates,
    buildJevQuestionDetectRequest,
    interpretJevQuestionDetect
} from '../shared/rag/question-extract.js';
import {
    buildContextEnrichChatRequest,
    parseContextEnrichChatResponse
} from '../shared/rag/context-enrich.js';

const EMBED_TIMEOUT_MS = 30000;

function storageGetRaw(keys) {
    return new Promise((resolve) => {
        try {
            const area = (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local)
                || (typeof browser !== 'undefined' && browser.storage && browser.storage.local);
            if (!area) return resolve({});
            area.get(keys, (res) => resolve(res || {}));
        } catch (_) { resolve({}); }
    });
}

async function readEmbeddingCredentials() {
    const res = await storageGetRaw([
        LLM_OPENAI_KEY_STORAGE,
        LLM_GEMINI_KEY_STORAGE,
        LMSTUDIO_URL_STORAGE,
        LMSTUDIO_MODEL_STORAGE
    ]);
    return {
        openaiKey: typeof res[LLM_OPENAI_KEY_STORAGE] === 'string' ? res[LLM_OPENAI_KEY_STORAGE].trim() : '',
        geminiKey: typeof res[LLM_GEMINI_KEY_STORAGE] === 'string' ? res[LLM_GEMINI_KEY_STORAGE].trim() : '',
        lmStudioUrl: typeof res[LMSTUDIO_URL_STORAGE] === 'string' ? res[LMSTUDIO_URL_STORAGE].trim() : '',
        lmStudioModel: typeof res[LMSTUDIO_MODEL_STORAGE] === 'string' ? res[LMSTUDIO_MODEL_STORAGE].trim() : ''
    };
}

export async function getRagConfig() {
    const [creds, jev, llm] = await Promise.all([
        readEmbeddingCredentials(),
        getJevConfig(),
        getLlmConfig()
    ]);

    const embeddingProviders = EMBED_PROVIDERS.map((p) => {
        if (p.id === 'openai') {
            return {
                ...p,
                available: creds.openaiKey.length > 0,
                embedModel: embedModelKey('openai'),
                hint: creds.openaiKey ? 'Ready (uses your saved OpenAI API key)' : 'Add an OpenAI API key in Settings → Advanced'
            };
        }
        if (p.id === 'gemini') {
            return {
                ...p,
                available: creds.geminiKey.length > 0,
                embedModel: embedModelKey('gemini'),
                hint: creds.geminiKey ? 'Ready (uses your saved Gemini API key)' : 'Add a Gemini API key in Settings → Advanced'
            };
        }
        const validLoopback = !creds.lmStudioUrl || !!normalizeLmStudioEmbeddingsUrl(creds.lmStudioUrl);
        return {
            ...p,
            available: validLoopback && creds.lmStudioUrl.length > 0,
            embedModel: embedModelKey('lmstudio', creds.lmStudioModel),
            hint: creds.lmStudioUrl
                ? 'Uses your loopback LM Studio server (load an embedding model)'
                : 'Set an LM Studio loopback URL in Settings → Advanced to use local embeddings'
        };
    });

    const firstReady = embeddingProviders.find((p) => p.available) || null;
    return {
        ok: true,
        embeddingProviders,
        defaultEmbeddingProvider: firstReady ? firstReady.id : null,
        jevReady: !!(jev && jev.ready),
        jevEnabled: !!(jev && jev.enabled),
        jevModel: (jev && jev.model) || '',
        llmReady: !!(llm && llm.enabled && llm.hasKey),
        llmEnabled: !!(llm && llm.enabled),
        llmHasKey: !!(llm && llm.hasKey),
        llmModel: (llm && llm.model) || '',
        llmProvider: (llm && llm.provider) || ''
    };
}

export async function runRagEmbed(message = {}, { fetchFn = globalThis.fetch } = {}) {
    const provider = String(message.provider || '').trim().toLowerCase();
    const texts = Array.isArray(message.texts) ? message.texts : [];
    const task = message.task === 'query' ? 'query' : 'document';
    if (!provider) return { ok: false, error: 'Missing embedding provider.' };
    if (texts.length === 0) return { ok: false, error: 'No texts provided for embedding.' };
    if (texts.length > EMBED_BATCH_LIMIT) {
        return { ok: false, error: `Embedding batch exceeds limit of ${EMBED_BATCH_LIMIT} texts.` };
    }

    const creds = await readEmbeddingCredentials();
    const built = buildEmbedRequest({
        provider,
        texts,
        task,
        apiKey: provider === 'openai' ? creds.openaiKey : (provider === 'gemini' ? creds.geminiKey : ''),
        lmStudioUrl: creds.lmStudioUrl,
        lmStudioModel: creds.lmStudioModel
    });
    if (!built.ok) return built;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), EMBED_TIMEOUT_MS);
    let resp;
    try {
        resp = await fetchFn(built.url, {
            method: 'POST',
            headers: built.headers,
            body: JSON.stringify(built.body),
            signal: controller.signal
        });
    } catch (err) {
        if (err && err.name === 'AbortError') {
            return { ok: false, error: `Embedding request timed out (${provider}).` };
        }
        return { ok: false, error: `Could not reach ${provider} embeddings endpoint.` };
    } finally {
        clearTimeout(timer);
    }

    if (!resp || !resp.ok) {
        const status = resp ? resp.status : 0;
        let detail = '';
        try {
            const raw = await resp.text();
            const parsed = JSON.parse(raw || '{}');
            detail = String((parsed.error && (parsed.error.message || parsed.error)) || parsed.message || '').trim().slice(0, 180);
        } catch (_) { /* ignore */ }
        return {
            ok: false,
            status,
            error: detail
                ? `${provider} embeddings failed (HTTP ${status}): ${detail}`
                : `${provider} embeddings failed (HTTP ${status}).`
        };
    }

    let data;
    try { data = await resp.json(); }
    catch (_) { return { ok: false, error: `Invalid JSON from ${provider} embeddings.` }; }

    const parsed = parseEmbedResponse(provider, data, texts.length);
    if (!parsed.ok) return parsed;

    return {
        ok: true,
        provider,
        embedModel: built.embedModel,
        dims: parsed.dims,
        vectors: parsed.vectors.map((v) => Array.from(v))
    };
}

export async function runRagRerank(message = {}, { fetchFn } = {}) {
    const query = typeof message.query === 'string' ? message.query.trim() : '';
    const candidates = Array.isArray(message.candidates) ? message.candidates : [];
    const built = buildRagRerankRequest(query, candidates);
    if (!built) {
        return { ok: false, error: 'Missing query or candidate passages for Jev rerank.' };
    }
    const res = await runJevDecision({
        state: built.state,
        questions: built.questions,
        ...(fetchFn ? { fetchFn } : {})
    });
    if (!res.ok) return res;
    return {
        ok: true,
        model: res.model,
        judgments: interpretRagRerank(res.answers, built.candidateIds),
        usage: res.usage || null
    };
}

export async function runRagDetect(message = {}, { fetchFn } = {}) {
    const mode = String(message.mode || '').trim().toLowerCase();
    const article = message.article || {};
    const bodyText = typeof message.bodyText === 'string' ? message.bodyText : '';

    if (mode === 'quotes') {
        const candidates = Array.isArray(message.candidates) && message.candidates.length > 0
            ? message.candidates
            : extractQuoteCandidates(article, bodyText);
        if (candidates.length === 0) {
            return { ok: true, mode, model: '', detected: [], totalCandidates: 0 };
        }
        const built = buildJevQuoteDetectRequest(article, candidates);
        if (!built) {
            return { ok: true, mode, model: '', detected: [], totalCandidates: candidates.length };
        }
        const res = await runJevDecision({
            state: built.state,
            questions: built.questions,
            ...(fetchFn ? { fetchFn } : {})
        });
        if (!res.ok) return res;
        return {
            ok: true,
            mode,
            model: res.model,
            detected: interpretJevQuoteDetect(res.answers, built.candidates),
            totalCandidates: built.candidates.length,
            usage: res.usage || null
        };
    }

    if (mode === 'questions') {
        const candidates = Array.isArray(message.candidates) && message.candidates.length > 0
            ? message.candidates
            : extractQuestionCandidates(article, bodyText);
        if (candidates.length === 0) {
            return { ok: true, mode, model: '', detected: [], totalCandidates: 0 };
        }
        const built = buildJevQuestionDetectRequest(article, candidates);
        if (!built) {
            return { ok: true, mode, model: '', detected: [], totalCandidates: candidates.length };
        }
        const res = await runJevDecision({
            state: built.state,
            questions: built.questions,
            ...(fetchFn ? { fetchFn } : {})
        });
        if (!res.ok) return res;
        return {
            ok: true,
            mode,
            model: res.model,
            detected: interpretJevQuestionDetect(res.answers, built.candidates),
            totalCandidates: built.candidates.length,
            usage: res.usage || null
        };
    }

    if (mode === 'context-enrich') {
        const creds = await readEmbeddingCredentials();
        const built = buildContextEnrichChatRequest({
            lmStudioUrl: creds.lmStudioUrl,
            lmStudioModel: creds.lmStudioModel,
            docTitle: message.docTitle || '',
            docSummary: message.docSummary || '',
            chunks: Array.isArray(message.chunks) ? message.chunks : []
        });
        if (!built.ok) return built;
        const execFetch = fetchFn || globalThis.fetch;
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), EMBED_TIMEOUT_MS);
        let resp;
        try {
            resp = await execFetch(built.url, {
                method: 'POST',
                headers: built.headers,
                body: JSON.stringify(built.body),
                signal: controller.signal
            });
        } catch (err) {
            if (err && err.name === 'AbortError') {
                return { ok: false, error: 'LM Studio contextual enrichment timed out.' };
            }
            return { ok: false, error: 'Could not reach loopback LM Studio server for contextual enrichment.' };
        } finally {
            clearTimeout(timer);
        }
        if (!resp || !resp.ok) {
            return { ok: false, error: `LM Studio contextual enrichment failed (HTTP ${resp ? resp.status : 0}).` };
        }
        let data;
        try { data = await resp.json(); }
        catch (_) { return { ok: false, error: 'Invalid JSON from LM Studio contextualizer.' }; }
        const parsed = parseContextEnrichChatResponse(data, built.chunkIds);
        if (!parsed.ok) return parsed;
        return { ok: true, mode, headers: parsed.headers };
    }

    return { ok: false, error: `Unsupported RAG detect mode: ${mode || '(empty)'}` };
}

const OPS = Object.freeze({
    config: () => getRagConfig(),
    embed: (message) => runRagEmbed(message),
    rerank: (message) => runRagRerank(message),
    detect: (message) => runRagDetect(message)
});

/**
 * Answer one `xray:rag:<op>` message. Refuses non-extension senders
 * synchronously before touching storage or network.
 */
export function respondRag(op, message, sendResponse, sender) {
    if (!Object.hasOwn(OPS, op)) {
        sendResponse({ ok: false, error: `Unknown RAG op: ${String(op)}` });
        return false;
    }
    if (!fromExtensionPage(sender)) {
        sendResponse({ ok: false, error: 'RAG operations answer extension pages only.' });
        return false;
    }
    OPS[op](message).then(
        (result) => sendResponse(result),
        (err) => sendResponse({ ok: false, error: (err && err.message) || 'RAG handler error' })
    );
    return true;
}
