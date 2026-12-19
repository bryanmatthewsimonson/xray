// Unit tests for Phase 4 — Contextual Chunk Enrichment + Structured
// Quantitative Data Points & Contested Definitions:
//   - src/shared/rag/context-enrich.js
//   - src/shared/rag/facts-definitions.js
//   - src/shared/rag/index-store.js (v2 enrichments store + updateChunkContextHeaders)
//   - src/background/rag-handlers.js (`xray:rag:detect` mode='context-enrich')

import { test } from 'node:test';
import assert from 'node:assert/strict';

await import('fake-indexeddb/auto');

let _store = {};
const EXT_ORIGIN = 'chrome-extension://xray-test-id/';
globalThis.fetch = () => { throw new Error('TRIPWIRE: rag-context-facts test reached live network'); };
globalThis.chrome = {
    runtime: { getURL: (p = '') => `${EXT_ORIGIN}${p}` },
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
        session: { get(_k, cb) { cb({}); }, set(_o, cb) { if (cb) cb(); } }
    }
};

const {
    normalizeLmStudioChatUrl,
    buildDeterministicContextHeader,
    buildContextEnrichChatRequest,
    parseContextEnrichChatResponse
} = await import('../src/shared/rag/context-enrich.js');
const {
    FACTS_DEFS_TOOL_NAME,
    buildFactsDefinitionsTool,
    buildFactsDefinitionsSystemPrompt,
    validateAndGroundFactsDefinitions
} = await import('../src/shared/rag/facts-definitions.js');
const { cleanChunkForEmbedding } = await import('../src/shared/rag/chunker.js');
const { rankByBm25 } = await import('../src/shared/rag/retrieval.js');
const { buildRagAnswerSystemPrompt } = await import('../src/shared/rag/prompts.js');
const {
    saveRagEnrichment,
    listRagEnrichments,
    deleteRagEnrichment,
    updateChunkContextHeaders,
    syncRagIndex,
    listAllRagChunks,
    clearRagIndex,
    _resetRagDbForTests
} = await import('../src/shared/rag/index-store.js');
const { LMSTUDIO_URL_STORAGE, LMSTUDIO_MODEL_STORAGE } = await import('../src/shared/transcriber-client.js');
const { runRagDetect } = await import('../src/background/rag-handlers.js');

test('normalizeLmStudioChatUrl enforces loopback pin and deterministic context headers enrich embeddings', () => {
    assert.equal(normalizeLmStudioChatUrl('http://127.0.0.1:1234/v1'), 'http://127.0.0.1:1234/v1/chat/completions');
    assert.equal(normalizeLmStudioChatUrl('http://localhost:1234'), 'http://localhost:1234/v1/chat/completions');
    assert.equal(normalizeLmStudioChatUrl('https://remote.evil.example/v1'), null);
    assert.equal(normalizeLmStudioChatUrl('http://user:pw@127.0.0.1:1234'), null);

    const hdr = buildDeterministicContextHeader({
        sourceType: 'primary-record',
        title: 'Senate Energy Hearing',
        author: 'Committee Transcript',
        publishedAt: Date.UTC(2025, 4, 10),
        heading: 'Q&A',
        speaker: 'Dr. Vance',
        entityNames: ['Acme Corp'],
        beats: ['monetary-policy']
    });
    assert.ok(hdr.includes('primary record'));
    assert.ok(hdr.includes('(2025)'));
    assert.ok(hdr.includes('speaker: Dr. Vance'));

    const emb = cleanChunkForEmbedding('He reversed the policy in March.', {
        title: 'Hearing', sourceType: 'primary-record', publishedYear: '2025', speaker: 'Dr. Vance'
    });
    assert.ok(emb.includes('Context:'));
    assert.ok(emb.includes('Dr. Vance'));
});

test('LM Studio contextualizer parses JSON headers and runRagDetect enforces loopback safety', async () => {
    const req = buildContextEnrichChatRequest({
        lmStudioUrl: 'http://127.0.0.1:1234',
        lmStudioModel: 'qwen2.5-7b',
        docTitle: 'Hearing',
        docSummary: 'Dr. Vance testifies on Acme smelter.',
        chunks: [{ chunkId: 'doc#0', text: 'He reversed that decision in March.' }]
    });
    assert.equal(req.ok, true);
    assert.equal(req.url, 'http://127.0.0.1:1234/v1/chat/completions');

    const parsed = parseContextEnrichChatResponse({
        choices: [{
            message: {
                content: '```json\n{"doc#0": "Dr. Vance explains Acme CEO reversed the March 2025 permit decision.", "stray#9": "ignored"}\n```'
            }
        }]
    }, ['doc#0']);
    assert.equal(parsed.ok, true);
    assert.deepEqual(Object.keys(parsed.headers), ['doc#0']);
    assert.ok(parsed.headers['doc#0'].includes('Acme CEO'));

    // Non-loopback LM Studio URL must be refused before fetch
    _store = { [LMSTUDIO_URL_STORAGE]: 'https://attacker.example/v1' };
    const bad = await runRagDetect({ mode: 'context-enrich', chunks: [{ chunkId: 'doc#0', text: 'Hi' }] });
    assert.equal(bad.ok, false);
    assert.match(bad.error, /loopback/i);

    // Valid loopback LM Studio call
    _store = { [LMSTUDIO_URL_STORAGE]: 'http://127.0.0.1:1234/v1', [LMSTUDIO_MODEL_STORAGE]: 'qwen2.5-7b' };
    const ok = await runRagDetect({
        mode: 'context-enrich',
        docTitle: 'Hearing',
        chunks: [{ chunkId: 'doc#0', text: 'He reversed that decision.' }]
    }, {
        fetchFn: async (url) => {
            assert.equal(url, 'http://127.0.0.1:1234/v1/chat/completions');
            return {
                ok: true,
                status: 200,
                json: async () => ({
                    choices: [{ message: { content: JSON.stringify({ 'doc#0': 'Dr. Vance discussing CEO reversal in March 2025.' }) } }]
                })
            };
        }
    });
    assert.equal(ok.ok, true);
    assert.equal(ok.headers['doc#0'], 'Dr. Vance discussing CEO reversal in March 2025.');
});

test('validateAndGroundFactsDefinitions grounds data points and definitions verbatim, drops fabrications, and integrates with xray-rag-index v2', async () => {
    assert.equal(buildFactsDefinitionsTool().name, FACTS_DEFS_TOOL_NAME);
    assert.ok(buildFactsDefinitionsSystemPrompt().includes('precision data archivist'));
    const ragSys = buildRagAnswerSystemPrompt();
    assert.ok(ragSys.includes('Never conflate quantitative figures'));
    assert.ok(ragSys.includes('definitional divergence'));

    const body = [
        '[01:15](https://youtu.be/econ?t=75) According to the H.4.1 release, emergency lending rose $300 billion in March 2023 across US-chartered banks.',
        '',
        'Dr. Vance stated: "We define inflation strictly as expansion of the broad money supply, not merely CPI price changes."'
    ].join('\n');

    const grounded = validateAndGroundFactsDefinitions({
        data_points: [
            {
                metric: 'Emergency lending expansion',
                value: '300 billion',
                unit: 'USD',
                time_period: 'March 2023',
                denominator_scope: 'US-chartered banks, nominal',
                source_dataset: 'H.4.1 release',
                speaker: 'Dr. Vance',
                verbatim_quote: 'emergency lending rose $300 billion in March 2023 across US-chartered banks'
            },
            {
                metric: 'Fabricated metric',
                value: '999%',
                verbatim_quote: 'this figure never appeared in the article'
            }
        ],
        definitions: [
            {
                term: 'inflation',
                definition_summary: 'Defined as expansion of broad money supply rather than CPI price rises.',
                speaker: 'Dr. Vance',
                verbatim_quote: 'We define inflation strictly as expansion of the broad money supply, not merely CPI price changes.'
            },
            {
                term: 'bogus',
                definition_summary: 'Fake',
                verbatim_quote: 'not in text'
            }
        ]
    }, body, { model: 'claude-sonnet-4-6' });

    assert.equal(grounded.ok, true);
    assert.equal(grounded.dataPoints.length, 1);
    assert.equal(grounded.definitions.length, 1);
    assert.equal(grounded.dropped, 2);
    assert.equal(grounded.dataPoints[0].startSec, 75);

    _resetRagDbForTests();
    await clearRagIndex();

    const url = 'https://youtu.be/econ';
    await saveRagEnrichment({
        url,
        title: 'Monetary Briefing',
        dataPoints: grounded.dataPoints,
        definitions: grounded.definitions,
        model: 'claude-sonnet-4-6'
    });
    assert.equal((await listRagEnrichments()).length, 1);

    const artRec = {
        url,
        urlHash: 'eeee4444eeee4444',
        article: { title: 'Monetary Briefing', markdown: 'He reversed that decision in March after the vote.' }
    };
    const sync = await syncRagIndex({ articles: [artRec] });
    assert.equal(sync.byKind.datapoint, 1);
    assert.equal(sync.byKind.definition, 1);

    // Search hits both datapoint & definition chunks
    const chunksBefore = await listAllRagChunks();
    const dpHits = rankByBm25('H.4.1 March 2023 emergency lending', chunksBefore);
    assert.ok(dpHits.some((h) => h.chunk.kind === 'datapoint'));
    const defHits = rankByBm25('broad money supply inflation definition', chunksBefore);
    assert.ok(defHits.some((h) => h.chunk.kind === 'definition'));

    // Updating a chunk's LM Studio context header makes unresolved pronouns searchable!
    const artChunk = chunksBefore.find((c) => c.kind === 'article');
    assert.equal(rankByBm25('Governor Powell tariff reversal', chunksBefore).length, 0);
    const updatedCount = await updateChunkContextHeaders({
        [artChunk.chunkId]: 'Governor Powell explaining the March 2025 tariff reversal after committee vote.'
    });
    assert.equal(updatedCount, 1);
    const chunksAfter = await listAllRagChunks();
    const ctxHits = rankByBm25('Governor Powell tariff reversal', chunksAfter);
    assert.equal(ctxHits.length, 1);
    assert.equal(ctxHits[0].chunk.chunkId, artChunk.chunkId);

    await deleteRagEnrichment(url);
    assert.equal((await listRagEnrichments()).length, 0);
    await clearRagIndex();
});
