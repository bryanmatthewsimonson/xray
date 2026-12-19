// Unit tests for background RAG handlers (src/background/rag-handlers.js)
// and grounded RAG synthesis pass (runRagAnswerPass in src/shared/llm-client.js).
//
// Tripwires global fetch so no test can ever touch the real network.

import { test } from 'node:test';
import assert from 'node:assert/strict';

const TRIPWIRE_FETCH = () => {
    throw new Error('TRIPWIRE: rag-handlers test reached live network');
};
globalThis.fetch = TRIPWIRE_FETCH;

let _store = {};
const EXT_ORIGIN = 'chrome-extension://xray-test-id/';
globalThis.chrome = {
    runtime: {
        getURL: (p = '') => `${EXT_ORIGIN}${p}`
    },
    storage: {
        local: {
            get(keys, cb) {
                const out = {};
                const list = Array.isArray(keys) ? keys : [keys];
                for (const k of list) if (k in _store) out[k] = _store[k];
                cb(out);
            },
            set(obj, cb) { Object.assign(_store, obj); if (cb) cb(); },
            remove(keys, cb) {
                for (const k of [].concat(keys)) delete _store[k];
                if (cb) cb();
            }
        },
        session: {
            get(_k, cb) { cb({}); },
            set(_o, cb) { if (cb) cb(); }
        }
    }
};

const {
    LLM_KEY_STORAGE,
    LLM_OPENAI_KEY_STORAGE,
    LLM_GEMINI_KEY_STORAGE,
    LLM_MODEL_STORAGE
} = await import('../src/shared/llm-prompts.js');
const { LMSTUDIO_URL_STORAGE, LMSTUDIO_MODEL_STORAGE } = await import('../src/shared/transcriber-client.js');
const { JEV_KEY_STORAGE } = await import('../src/shared/jev-config.js');
const { getRagConfig, runRagEmbed, runRagRerank, respondRag } = await import('../src/background/rag-handlers.js');
const { runRagAnswerPass } = await import('../src/shared/llm-client.js');
const { RAG_ANSWER_TOOL_NAME } = await import('../src/shared/rag/prompts.js');
const { EMBED_BATCH_LIMIT } = await import('../src/shared/rag/embeddings.js');

function resetStorage(seed = {}) {
    _store = { ...seed };
}

test('respondRag refuses non-extension senders and unknown ops synchronously', () => {
    resetStorage();
    const badSenders = [
        { url: 'https://example.com/article' },
        { url: 'chrome-extension://other-extension/page.html' },
        {},
        null
    ];
    for (const op of ['config', 'embed', 'rerank']) {
        for (const sender of badSenders) {
            let reply = null;
            const keepOpen = respondRag(op, {}, (r) => { reply = r; }, sender);
            assert.equal(keepOpen, false, `${op} must refuse synchronously`);
            assert.equal(reply.ok, false);
            assert.match(reply.error, /extension pages only/i);
        }
    }

    let unknownReply = null;
    const keepOpen = respondRag('nope', {}, (r) => { unknownReply = r; }, { url: `${EXT_ORIGIN}src/portal/index.html` });
    assert.equal(keepOpen, false);
    assert.equal(unknownReply.ok, false);
});

test('getRagConfig reports provider readiness accurately and never leaks API keys', async () => {
    resetStorage({
        'xray:flags': { llmAssist: true, jevAssist: true },
        [LLM_KEY_STORAGE]: 'sk-ant-secret-123',
        [LLM_OPENAI_KEY_STORAGE]: 'sk-openai-secret-456',
        [LLM_GEMINI_KEY_STORAGE]: 'AIza-gemini-secret-789',
        [LMSTUDIO_URL_STORAGE]: 'http://127.0.0.1:1234/v1',
        [LMSTUDIO_MODEL_STORAGE]: 'nomic-embed-text',
        [JEV_KEY_STORAGE]: 'jv_secret_000'
    });

    const cfg = await getRagConfig();
    assert.equal(cfg.ok, true);
    assert.equal(cfg.defaultEmbeddingProvider, 'openai');
    assert.equal(cfg.jevReady, true);
    assert.equal(cfg.llmReady, true);

    const oai = cfg.embeddingProviders.find((p) => p.id === 'openai');
    const gem = cfg.embeddingProviders.find((p) => p.id === 'gemini');
    const lm = cfg.embeddingProviders.find((p) => p.id === 'lmstudio');
    assert.equal(oai.available, true);
    assert.equal(gem.available, true);
    assert.equal(lm.available, true);
    assert.equal(lm.embedModel, 'lmstudio:nomic-embed-text');

    const serialized = JSON.stringify(cfg);
    assert.ok(!serialized.includes('sk-ant-secret'));
    assert.ok(!serialized.includes('sk-openai-secret'));
    assert.ok(!serialized.includes('AIza-gemini-secret'));
    assert.ok(!serialized.includes('jv_secret'));
});

test('runRagEmbed executes OpenAI, Gemini, and loopback LM Studio requests and enforces security/batch bounds', async () => {
    resetStorage({
        [LLM_OPENAI_KEY_STORAGE]: 'sk-openai-unit-key',
        [LLM_GEMINI_KEY_STORAGE]: 'AIza-gemini-unit-key',
        [LMSTUDIO_URL_STORAGE]: 'http://127.0.0.1:1234',
        [LMSTUDIO_MODEL_STORAGE]: 'bge-small'
    });

    const calls = [];
    const mockFetch = async (url, init) => {
        calls.push({ url, headers: init.headers, body: JSON.parse(init.body) });
        if (url.includes('openai.com')) {
            return {
                ok: true,
                status: 200,
                json: async () => ({
                    data: [
                        { index: 1, embedding: [0, 5] },
                        { index: 0, embedding: [3, 4] }
                    ]
                })
            };
        }
        if (url.includes('generativelanguage.googleapis.com')) {
            return {
                ok: true,
                status: 200,
                json: async () => ({
                    embeddings: [{ values: [0, 4, 3] }]
                })
            };
        }
        return {
            ok: true,
            status: 200,
            json: async () => ({
                data: [{ index: 0, embedding: [1, 0, 0] }]
            })
        };
    };

    const oai = await runRagEmbed({ provider: 'openai', texts: ['doc one', 'doc two'] }, { fetchFn: mockFetch });
    assert.equal(oai.ok, true);
    assert.equal(oai.dims, 2);
    assert.equal(oai.vectors.length, 2);
    assert.ok(Math.abs(oai.vectors[0][0] - 0.6) < 1e-5);
    assert.equal(calls[0].headers.authorization, 'Bearer sk-openai-unit-key');

    const gem = await runRagEmbed({ provider: 'gemini', task: 'query', texts: ['search query'] }, { fetchFn: mockFetch });
    assert.equal(gem.ok, true);
    assert.equal(gem.dims, 3);
    assert.equal(calls[1].headers['x-goog-api-key'], 'AIza-gemini-unit-key');
    assert.equal(calls[1].body.requests[0].taskType, 'RETRIEVAL_QUERY');

    const lm = await runRagEmbed({ provider: 'lmstudio', texts: ['local doc'] }, { fetchFn: mockFetch });
    assert.equal(lm.ok, true);
    assert.equal(calls[2].url, 'http://127.0.0.1:1234/v1/embeddings');

    // Batch limit guard
    const tooMany = await runRagEmbed({
        provider: 'openai',
        texts: Array.from({ length: EMBED_BATCH_LIMIT + 1 }, (_, i) => `t${i}`)
    }, { fetchFn: mockFetch });
    assert.equal(tooMany.ok, false);
    assert.match(tooMany.error, /exceeds limit/i);

    // Non-loopback LM Studio URL must be refused before fetch
    resetStorage({ [LMSTUDIO_URL_STORAGE]: 'https://attacker.example/v1' });
    const badLm = await runRagEmbed({ provider: 'lmstudio', texts: ['x'] }, { fetchFn: TRIPWIRE_FETCH });
    assert.equal(badLm.ok, false);
    assert.match(badLm.error, /loopback/i);

    // HTTP error returns concise status without leaking API key
    resetStorage({ [LLM_OPENAI_KEY_STORAGE]: 'sk-never-leak-this' });
    const errRes = await runRagEmbed({ provider: 'openai', texts: ['x'] }, {
        fetchFn: async () => ({
            ok: false,
            status: 429,
            text: async () => JSON.stringify({ error: { message: 'Rate limit exceeded' } })
        })
    });
    assert.equal(errRes.ok, false);
    assert.equal(errRes.status, 429);
    assert.match(errRes.error, /Rate limit exceeded/);
    assert.ok(!errRes.error.includes('sk-never-leak-this'));
});

test('runRagRerank respects jevAssist flag and returns parsed J.7 judgments', async () => {
    resetStorage({ 'xray:flags': { jevAssist: false }, [JEV_KEY_STORAGE]: 'jv_test' });
    const offRes = await runRagRerank({
        query: 'test',
        candidates: [{ chunkId: 'c1', text: 'sample text' }]
    }, { fetchFn: TRIPWIRE_FETCH });
    assert.equal(offRes.ok, false);

    resetStorage({ 'xray:flags': { jevAssist: true }, [JEV_KEY_STORAGE]: 'jv_test' });
    const okRes = await runRagRerank({
        query: 'tariff impact',
        candidates: [
            { chunkId: 'c1', title: 'Doc 1', text: 'Tariffs rose 15% on steel imports.' },
            { chunkId: 'c2', title: 'Doc 2', text: 'Recipe for sourdough bread.' }
        ]
    }, {
        fetchFn: async () => ({
            ok: true,
            status: 200,
            json: async () => ({
                model: 'jev-1.14',
                answers: {
                    p1: { choice: 'direct', confidence: 0.95 },
                    p2: { choice: 'unrelated', confidence: 0.99 }
                }
            })
        })
    });
    assert.equal(okRes.ok, true);
    assert.equal(okRes.model, 'jev-1.14');
    assert.equal(okRes.judgments.c1.relevance, 'direct');
    assert.equal(okRes.judgments.c2.relevance, 'unrelated');
});

test('runRagAnswerPass enforces llmAssist/key gates and returns structured submit_rag_answer payload', async () => {
    resetStorage({ 'xray:flags': { llmAssist: false }, [LLM_KEY_STORAGE]: 'sk-ant-key' });
    const disabled = await runRagAnswerPass({ query: 'Q?', passages: [{ text: 'P1' }] });
    assert.equal(disabled.ok, false);
    assert.match(disabled.error, /LLM assist is off/i);

    resetStorage({
        'xray:flags': { llmAssist: true },
        [LLM_KEY_STORAGE]: 'sk-ant-test',
        [LLM_MODEL_STORAGE]: 'claude-sonnet-4-6'
    });
    const noPassages = await runRagAnswerPass({ query: 'Q?', passages: [] });
    assert.equal(noPassages.ok, false);

    const sseBody = (events) => {
        const text = events.map(([ev, data]) => `event: ${ev}\ndata: ${JSON.stringify(data)}\n\n`).join('');
        const bytes = new TextEncoder().encode(text);
        return new ReadableStream({
            start(controller) {
                controller.enqueue(bytes);
                controller.close();
            }
        });
    };

    const prevFetch = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
        assert.ok(url.includes('api.anthropic.com'));
        const body = JSON.parse(init.body);
        assert.equal(body.tools[0].name, RAG_ANSWER_TOOL_NAME);
        const toolInput = {
            answer_markdown: 'Based on [1], output declined.',
            key_findings: [{ statement: 'Output declined.', citations: [1], quote: 'output declined' }],
            contradictions_or_tensions: [],
            gaps_and_followups: []
        };
        return {
            ok: true,
            status: 200,
            body: sseBody([
                ['message_start', { type: 'message_start', message: { id: 'msg_1', model: 'claude-sonnet-4-6', usage: { input_tokens: 42 } } }],
                ['content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'tu_1', name: RAG_ANSWER_TOOL_NAME, input: {} } }],
                ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify(toolInput) } }],
                ['content_block_stop', { type: 'content_block_stop', index: 0 }],
                ['message_delta', { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 30 } }],
                ['message_stop', { type: 'message_stop' }]
            ])
        };
    };
    try {
        const res = await runRagAnswerPass({
            query: 'What happened to output?',
            passages: [{ kind: 'article', title: 'Report', text: 'Quarterly output declined sharply.' }]
        });
        assert.equal(res.ok, true);
        assert.equal(res.model, 'claude-sonnet-4-6');
        assert.equal(res.answerInput.key_findings.length, 1);
    } finally {
        globalThis.fetch = prevFetch;
    }
});
