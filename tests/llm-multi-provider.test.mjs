// Multi-provider LLM tests: OpenAI Chat Completions + Google Gemini API.
// Verifies request translation, SSE reassembly (including salvage and
// refusals), schema sanitization, provider routing in llm-client.js,
// and multi-provider model discovery.

import { test } from 'node:test';
import assert from 'node:assert/strict';

await import('fake-indexeddb/auto');
const _store = {};
globalThis.chrome = globalThis.chrome || {
    storage: {
        local: {
            get(keys, cb) {
                const out = {};
                const list = Array.isArray(keys) ? keys : (typeof keys === 'string' ? [keys] : Object.keys(_store));
                for (const k of list) { if (k in _store) out[k] = _store[k]; }
                cb(out);
            },
            set(obj, cb) { Object.assign(_store, obj); cb && cb(); },
            remove(keys, cb) { for (const k of (Array.isArray(keys) ? keys : [keys])) delete _store[k]; cb && cb(); }
        },
        session: {
            get(_keys, cb) { cb({}); },
            set(_obj, cb) { cb && cb(); }
        }
    },
    runtime: { getURL: (p = '') => `chrome-extension://xray-test/${p}` }
};

const {
    LLM_KEY_STORAGE, LLM_OPENAI_KEY_STORAGE, LLM_GEMINI_KEY_STORAGE,
    LLM_MODEL_STORAGE, LLM_DISCOVERED_MODELS_STORAGE, ROSTER_AS_OF,
    modelProvider, keyStorageForProvider, newerOpenAiModels, newerGeminiModels,
    newerThanRoster, resolveModel
} = await import('../src/shared/llm-prompts.js');

const {
    buildOpenAiRequest, createOpenAiAssembler,
    sanitizeGeminiSchema, buildGeminiRequest, createGeminiAssembler
} = await import('../src/shared/llm-providers.js');

const client = await import('../src/shared/llm-client.js');

function sseChunksResponse(chunks) {
    const encoder = new TextEncoder();
    const lines = chunks.map((c) => `data: ${typeof c === 'string' ? c : JSON.stringify(c)}\n\n`);
    lines.push('data: [DONE]\n\n');
    const stream = new ReadableStream({
        start(controller) {
            for (const line of lines) controller.enqueue(encoder.encode(line));
            controller.close();
        }
    });
    return new Response(stream, {
        status: 200,
        headers: { 'content-type': 'text/event-stream' }
    });
}

// ---- Provider resolution & key mapping -------------------------------------

test('modelProvider resolves built-in, discovered, and prefix-inferred models', () => {
    assert.equal(modelProvider('claude-sonnet-5'), 'anthropic');
    assert.equal(modelProvider('gpt-5'), 'openai');
    assert.equal(modelProvider('o3'), 'openai');
    assert.equal(modelProvider('gemini-2.5-pro'), 'gemini');
    assert.equal(modelProvider('gpt-6-preview'), 'openai');
    assert.equal(modelProvider('gemini-3-flash'), 'gemini');
    assert.equal(modelProvider('claude-opus-6'), 'anthropic');

    assert.equal(keyStorageForProvider('anthropic'), LLM_KEY_STORAGE);
    assert.equal(keyStorageForProvider('openai'), LLM_OPENAI_KEY_STORAGE);
    assert.equal(keyStorageForProvider('gemini'), LLM_GEMINI_KEY_STORAGE);
});

// ---- OpenAI request translation & SSE reassembly ---------------------------

test('buildOpenAiRequest translates instructions, tools (strict:false), forced tool_choice, vision, PDF, and repair turns for /v1/responses', () => {
    const req = buildOpenAiRequest({
        model: 'gpt-6-luna',
        max_tokens: 16384,
        system: 'Be exact.',
        tools: [{ name: 'emit_x', description: 'Emit X', input_schema: { type: 'object', properties: { a: { type: 'string' } } } }],
        tool_choice: { type: 'tool', name: 'emit_x' },
        messages: [
            {
                role: 'user',
                content: [
                    { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'QUJD' } },
                    { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: 'UERG' } },
                    { type: 'text', text: 'Analyze this.' }
                ]
            },
            {
                role: 'assistant',
                content: [
                    { type: 'tool_use', id: 'call_1', name: 'emit_x', input: { a: 'bad' } }
                ]
            },
            {
                role: 'user',
                content: [
                    { type: 'tool_result', tool_use_id: 'call_1', is_error: true, content: 'Fix field a' }
                ]
            }
        ]
    });

    assert.equal(req.model, 'gpt-6-luna');
    assert.equal(req.max_output_tokens, 16384);
    assert.equal(req.stream, true);
    assert.equal(req.instructions, 'Be exact.');
    assert.equal(req.tools[0].type, 'function');
    assert.equal(req.tools[0].name, 'emit_x');
    assert.equal(req.tools[0].strict, false);
    assert.deepEqual(req.tool_choice, { type: 'function', name: 'emit_x' });
    assert.equal(req.input[0].role, 'user');
    assert.deepEqual(req.input[0].content[0], { type: 'input_image', image_url: 'data:image/png;base64,QUJD' });
    assert.deepEqual(req.input[0].content[1], { type: 'input_file', filename: 'document.pdf', file_data: 'data:application/pdf;base64,UERG' });
    assert.deepEqual(req.input[0].content[2], { type: 'input_text', text: 'Analyze this.' });
    assert.deepEqual(req.input[1], { type: 'function_call', call_id: 'call_1', name: 'emit_x', arguments: '{"a":"bad"}' });
    assert.deepEqual(req.input[2], { type: 'function_call_output', call_id: 'call_1', output: 'Fix field a' });
});

test('createOpenAiAssembler reassembles Responses API SSE function_call deltas, usage, refusals, and salvages truncated JSON', () => {
    const asm = createOpenAiAssembler();
    asm.handle({ type: 'response.created', response: { id: 'resp_1', model: 'gpt-6.2-sol' } });
    asm.handle({ type: 'response.output_item.added', output_index: 0, item: { id: 'fc_1', type: 'function_call', call_id: 'call_a', name: 'emit', arguments: '' } });
    asm.handle({ type: 'response.function_call_arguments.delta', item_id: 'fc_1', output_index: 0, delta: '{"items":[' });
    asm.handle({ type: 'response.function_call_arguments.delta', item_id: 'fc_1', output_index: 0, delta: '{"k":1}]}' });
    asm.handle({ type: 'response.function_call_arguments.done', item_id: 'fc_1', output_index: 0, arguments: '{"items":[{"k":1}]}' });
    asm.handle({ type: 'response.completed', response: { id: 'resp_1', model: 'gpt-6.2-sol', status: 'completed', usage: { input_tokens: 120, output_tokens: 45 } } });
    const out = asm.result();
    assert.equal(out.error, null);
    assert.equal(out.salvaged, false);
    assert.equal(out.message.stop_reason, 'tool_use');
    assert.deepEqual(out.message.usage, { input_tokens: 120, output_tokens: 45 });
    assert.deepEqual(out.message.content, [{ type: 'tool_use', id: 'call_a', name: 'emit', input: { items: [{ k: 1 }] } }]);

    // Salvage truncated tool arguments when enabled
    const asmSalv = createOpenAiAssembler({ salvage: true });
    asmSalv.handle({ type: 'response.output_item.added', output_index: 0, item: { id: 'fc_2', type: 'function_call', call_id: 'call_b', name: 'emit', arguments: '' } });
    asmSalv.handle({ type: 'response.function_call_arguments.delta', item_id: 'fc_2', output_index: 0, delta: '{"items":[{"k":1},{"k":' });
    asmSalv.handle({ type: 'response.incomplete', response: { status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' } } });
    const outSalv = asmSalv.result();
    assert.equal(outSalv.salvaged, true);
    assert.equal(outSalv.message.stop_reason, 'max_tokens');
    assert.deepEqual(outSalv.message.content[0].input, { items: [{ k: 1 }] });

    // Refusal via response.refusal.delta
    const asmRef = createOpenAiAssembler();
    asmRef.handle({ type: 'response.refusal.delta', delta: 'Cannot comply.' });
    asmRef.handle({ type: 'response.completed', response: { status: 'completed', output: [] } });
    assert.equal(asmRef.result().message.stop_reason, 'refusal');
});

// ---- Gemini schema sanitization, request translation & SSE reassembly ------

test('sanitizeGeminiSchema converts nullable types, const, and drops unsupported keywords', () => {
    const clean = sanitizeGeminiSchema({
        $schema: 'https://json-schema.org/draft/2020-12/schema',
        type: 'object',
        additionalProperties: false,
        required: ['status', 'missing_key'],
        properties: {
            status: { type: ['string', 'null'], enum: ['ok', 'fail'], default: 'ok' },
            kind: { const: 'report' },
            emptyObj: { type: 'object', properties: {} }
        }
    });
    assert.equal('$schema' in clean, false);
    assert.equal('additionalProperties' in clean, false);
    assert.deepEqual(clean.required, ['status']);
    assert.deepEqual(clean.properties.status, { type: 'string', nullable: true, enum: ['ok', 'fail'] });
    assert.deepEqual(clean.properties.kind, { type: 'string', enum: ['report'] });
    assert.deepEqual(clean.properties.emptyObj, { type: 'object' });
});

test('buildGeminiRequest translates systemInstruction, inlineData, functionDeclarations, toolConfig, and repair turns', () => {
    const { url, body } = buildGeminiRequest({
        model: 'gemini-2.5-pro',
        max_tokens: 32768,
        system: 'System rules.',
        tools: [{ name: 'emit_y', description: 'Emit Y', input_schema: { type: 'object', properties: { x: { type: 'integer' } } } }],
        tool_choice: { type: 'tool', name: 'emit_y' },
        messages: [
            {
                role: 'user',
                content: [
                    { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: 'SlBHRw==' } },
                    { type: 'text', text: 'Describe.' }
                ]
            },
            {
                role: 'assistant',
                content: [
                    { type: 'tool_use', id: 'gemini_call_0', name: 'emit_y', input: { x: 1 }, thoughtSignature: 'sig_abc' }
                ]
            },
            {
                role: 'user',
                content: [
                    { type: 'tool_result', tool_use_id: 'gemini_call_0', is_error: true, content: 'Bad x' }
                ]
            }
        ]
    });

    assert.equal(url, 'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse');
    assert.deepEqual(body.systemInstruction, { parts: [{ text: 'System rules.' }] });
    assert.equal(body.generationConfig.maxOutputTokens, 32768);
    assert.deepEqual(body.toolConfig, {
        functionCallingConfig: { mode: 'ANY', allowedFunctionNames: ['emit_y'] }
    });
    assert.equal(body.contents[0].role, 'user');
    assert.deepEqual(body.contents[0].parts[0], { inlineData: { mimeType: 'image/jpeg', data: 'SlBHRw==' } });
    assert.equal(body.contents[1].role, 'model');
    assert.equal(body.contents[1].parts[0].thoughtSignature, 'sig_abc');
    assert.equal(body.contents[2].role, 'user');
    assert.deepEqual(body.contents[2].parts[0], {
        functionResponse: { name: 'emit_y', response: { error: 'Bad x' } }
    });
});

test('createGeminiAssembler reassembles functionCall, thoughtSignature, usageMetadata, and safety refusals', () => {
    const asm = createGeminiAssembler();
    asm.handle({
        responseId: 'resp_1',
        modelVersion: 'gemini-2.5-pro-001',
        candidates: [{
            content: {
                role: 'model',
                parts: [
                    { text: 'thinking...', thought: true },
                    { functionCall: { name: 'emit_y', args: { x: 42 } }, thoughtSignature: 'sig_xyz' }
                ]
            },
            finishReason: 'STOP'
        }],
        usageMetadata: { promptTokenCount: 200, candidatesTokenCount: 30, thoughtsTokenCount: 70 }
    });
    const out = asm.result();
    assert.equal(out.error, null);
    assert.equal(out.message.model, 'gemini-2.5-pro-001');
    assert.equal(out.message.stop_reason, 'tool_use');
    assert.deepEqual(out.message.usage, { input_tokens: 200, output_tokens: 100 });
    assert.deepEqual(out.message.content, [
        { type: 'tool_use', id: 'gemini_call_0', name: 'emit_y', input: { x: 42 }, thoughtSignature: 'sig_xyz' }
    ]);

    const asmSafe = createGeminiAssembler();
    asmSafe.handle({ candidates: [{ content: { parts: [] }, finishReason: 'SAFETY' }] });
    assert.equal(asmSafe.result().message.stop_reason, 'refusal');
    assert.equal(asmSafe.result().message.stop_details.category, 'SAFETY');
});

// ---- End-to-end llm-client routing & multi-provider discovery --------------

let fetchCalls = [];
let mockHandler = null;
globalThis.fetch = async (url, init = {}) => {
    fetchCalls.push({ url: String(url), init });
    return mockHandler(String(url), init);
};

function resetStore(entries = {}) {
    for (const k of Object.keys(_store)) delete _store[k];
    Object.assign(_store, { 'xray:flags': { llmAssist: true, aiVision: true }, ...entries });
    fetchCalls = [];
}

test('runEntityAuditPass routes to OpenAI /v1/responses with Bearer auth when an OpenAI model is selected', async () => {
    resetStore({
        [LLM_MODEL_STORAGE]: 'gpt-6-luna',
        [LLM_OPENAI_KEY_STORAGE]: 'sk-openai-test'
    });
    mockHandler = async () => sseChunksResponse([
        { type: 'response.created', response: { id: 'resp_1', model: 'gpt-6-luna' } },
        { type: 'response.output_item.added', output_index: 0, item: { id: 'fc_1', type: 'function_call', call_id: 'call_1', name: 'propose_entity_ops', arguments: '' } },
        { type: 'response.function_call_arguments.delta', item_id: 'fc_1', output_index: 0, delta: '{"ops":[]}' },
        { type: 'response.completed', response: { id: 'resp_1', model: 'gpt-6-luna', status: 'completed', usage: { input_tokens: 10, output_tokens: 5 } } }
    ]);

    const cfg = await client.getLlmConfig();
    assert.equal(cfg.hasKey, true);
    assert.equal(cfg.provider, 'openai');
    assert.equal(cfg.model, 'gpt-6-luna');

    const res = await client.runEntityAuditPass({ digest: 'ENTITY DIGEST' });
    assert.equal(res.ok, true, res.error);
    assert.equal(res.model, 'gpt-6-luna');
    assert.deepEqual(res.ops, []);
    assert.equal(fetchCalls.length, 1);
    assert.equal(fetchCalls[0].url, 'https://api.openai.com/v1/responses');
    assert.equal(fetchCalls[0].init.headers.authorization, 'Bearer sk-openai-test');
});

test('runEntityAuditPass routes to Gemini with x-goog-api-key header (never in URL) when a Gemini model is selected', async () => {
    resetStore({
        [LLM_MODEL_STORAGE]: 'gemini-2.5-flash',
        [LLM_GEMINI_KEY_STORAGE]: 'AIza-gemini-test'
    });
    mockHandler = async () => sseChunksResponse([
        {
            modelVersion: 'gemini-2.5-flash',
            candidates: [{
                content: { role: 'model', parts: [{ functionCall: { name: 'propose_entity_ops', args: { ops: [] } } }] },
                finishReason: 'STOP'
            }],
            usageMetadata: { promptTokenCount: 15, candidatesTokenCount: 8 }
        }
    ]);

    const cfg = await client.getLlmConfig();
    assert.equal(cfg.hasKey, true);
    assert.equal(cfg.provider, 'gemini');

    const res = await client.runEntityAuditPass({ digest: 'ENTITY DIGEST' });
    assert.equal(res.ok, true, res.error);
    assert.deepEqual(res.ops, []);
    assert.equal(fetchCalls.length, 1);
    assert.equal(fetchCalls[0].url, 'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse');
    assert.equal(fetchCalls[0].init.headers['x-goog-api-key'], 'AIza-gemini-test');
    assert.ok(!fetchCalls[0].url.includes('AIza-gemini-test'), 'API key must never appear in the URL');
});

test('missing key error names the active model provider (OpenAI / Google Gemini)', async () => {
    resetStore({ [LLM_MODEL_STORAGE]: 'gpt-5', [LLM_KEY_STORAGE]: 'sk-ant-only' });
    let res = await client.runEntityAuditPass({ digest: 'DIGEST' });
    assert.equal(res.ok, false);
    assert.match(res.error, /No OpenAI API key set/);
    assert.equal(fetchCalls.length, 0);

    resetStore({ [LLM_MODEL_STORAGE]: 'gemini-2.5-pro', [LLM_KEY_STORAGE]: 'sk-ant-only' });
    res = await client.runEntityAuditPass({ digest: 'DIGEST' });
    assert.equal(res.ok, false);
    assert.match(res.error, /No Google Gemini API key set/);
    assert.equal(fetchCalls.length, 0);
});

test('multi-provider model discovery filters OpenAI & Gemini listings and tolerates partial failures', async () => {
    const futureSec = Math.floor((Date.parse(ROSTER_AS_OF) + 30 * 86400000) / 1000);
    const oa = newerOpenAiModels([
        { id: 'gpt-5.9', created: futureSec },
        { id: 'gpt-5', created: futureSec },            // already in roster
        { id: 'gpt-5-realtime', created: futureSec },   // excluded modality
        { id: 'gpt-4o', created: 1700000000 }           // older than ROSTER_AS_OF
    ]);
    assert.deepEqual(oa.map((m) => m.id), ['gpt-5.9']);
    assert.equal(oa[0].provider, 'openai');

    const gem = newerGeminiModels([
        { name: 'models/gemini-3-pro', displayName: 'Gemini 3 Pro', supportedGenerationMethods: ['generateContent'], outputTokenLimit: 65536 },
        { name: 'models/gemini-2.5-pro', displayName: 'Gemini 2.5 Pro', supportedGenerationMethods: ['generateContent'], outputTokenLimit: 65536 }, // in roster
        { name: 'models/gemini-3-tts', displayName: 'Gemini 3 TTS', supportedGenerationMethods: ['generateContent'], outputTokenLimit: 8192 }       // excluded
    ]);
    assert.deepEqual(gem.map((m) => m.id), ['gemini-3-pro']);
    assert.equal(gem[0].provider, 'gemini');
    assert.equal(gem[0].max_output, 65536);

    // Idempotent re-read through newerThanRoster
    const combined = newerThanRoster([...oa, ...gem]);
    assert.deepEqual(combined.map((m) => m.id), ['gpt-5.9', 'gemini-3-pro']);
    assert.equal(resolveModel('gemini-3-pro', combined), 'gemini-3-pro');

    // End-to-end refreshDiscoveredModels with OpenAI succeeding and Gemini failing
    resetStore({
        [LLM_OPENAI_KEY_STORAGE]: 'sk-openai-key',
        [LLM_GEMINI_KEY_STORAGE]: 'AIza-gemini-key'
    });
    mockHandler = async (url) => {
        if (url.startsWith('https://api.openai.com/v1/models')) {
            return new Response(JSON.stringify({ data: [{ id: 'gpt-5.9', created: futureSec }] }), { status: 200 });
        }
        return new Response(JSON.stringify({ error: { message: 'bad key' } }), { status: 403 });
    };
    const res = await client.refreshDiscoveredModels();
    assert.equal(res.ok, true);
    assert.deepEqual(res.models.map((m) => m.id), ['gpt-5.9']);
    assert.equal(res.warnings.length, 1);
    assert.match(res.warnings[0], /Google Gemini API key was rejected/);
    assert.ok(_store[LLM_DISCOVERED_MODELS_STORAGE]);
});
