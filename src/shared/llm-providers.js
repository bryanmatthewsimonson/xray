// Multi-provider wire adapters (OpenAI Chat Completions + Google Gemini).
//
// PURE module: no chrome, no network, no DOM. Every LLM pass in
// llm-client.js builds the canonical Anthropic-shaped payload and
// consumes the canonical Anthropic-shaped response (`{ id, model,
// content, stop_reason, stop_details, usage }`). This module translates
// requests out and reassembles SSE streams back into that exact shape
// so all 12 passes (map, reduce, audit, lens, vision, extract, etc.)
// work identically across Anthropic, OpenAI, and Gemini.

import { salvagePartialJson } from './llm-stream.js';
import { GEMINI_API_BASE_URL } from './llm-prompts.js';

function systemToString(system) {
    if (typeof system === 'string') return system;
    if (Array.isArray(system)) {
        return system
            .filter((b) => b && typeof b.text === 'string')
            .map((b) => b.text)
            .join('\n\n');
    }
    return '';
}

// ------------------------------------------------------------------
// OpenAI Chat Completions (streaming SSE)
// ------------------------------------------------------------------

/**
 * Translate a canonical (Anthropic-shaped) pass payload into an OpenAI
 * Chat Completions request body with streaming enabled.
 */
export function buildOpenAiRequest(payload) {
    const messages = [];
    const sys = systemToString(payload.system);
    if (sys) messages.push({ role: 'system', content: sys });

    for (const msg of (payload.messages || [])) {
        if (!msg) continue;
        if (msg.role === 'user') {
            if (typeof msg.content === 'string') {
                messages.push({ role: 'user', content: msg.content });
                continue;
            }
            if (!Array.isArray(msg.content)) continue;
            const toolResults = msg.content.filter((b) => b && b.type === 'tool_result');
            if (toolResults.length > 0) {
                for (const tr of toolResults) {
                    const text = typeof tr.content === 'string'
                        ? tr.content
                        : JSON.stringify(tr.content || '');
                    messages.push({
                        role: 'tool',
                        tool_call_id: tr.tool_use_id || 'call_0',
                        content: text
                    });
                }
                const others = msg.content.filter((b) => b && b.type !== 'tool_result');
                if (others.length === 0) continue;
            }
            const parts = [];
            for (const b of msg.content) {
                if (!b || b.type === 'tool_result') continue;
                if (b.type === 'text') {
                    parts.push({ type: 'text', text: b.text || '' });
                } else if (b.type === 'image' && b.source && b.source.type === 'base64') {
                    parts.push({
                        type: 'image_url',
                        image_url: { url: `data:${b.source.media_type};base64,${b.source.data}` }
                    });
                } else if (b.type === 'document' && b.source && b.source.type === 'base64') {
                    parts.push({
                        type: 'file',
                        file: {
                            filename: 'document.pdf',
                            file_data: `data:${b.source.media_type};base64,${b.source.data}`
                        }
                    });
                }
            }
            if (parts.length === 1 && parts[0].type === 'text') {
                messages.push({ role: 'user', content: parts[0].text });
            } else if (parts.length > 0) {
                messages.push({ role: 'user', content: parts });
            }
        } else if (msg.role === 'assistant') {
            if (typeof msg.content === 'string') {
                messages.push({ role: 'assistant', content: msg.content });
                continue;
            }
            if (!Array.isArray(msg.content)) continue;
            const text = msg.content
                .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
                .map((b) => b.text)
                .join('');
            const toolCalls = msg.content
                .filter((b) => b && b.type === 'tool_use')
                .map((b, i) => ({
                    id: b.id || `call_${i}`,
                    type: 'function',
                    function: {
                        name: b.name,
                        arguments: JSON.stringify(b.input || {})
                    }
                }));
            const out = { role: 'assistant', content: text || null };
            if (toolCalls.length > 0) out.tool_calls = toolCalls;
            messages.push(out);
        }
    }

    const body = {
        model: payload.model,
        max_completion_tokens: payload.max_tokens,
        messages,
        stream: true,
        stream_options: { include_usage: true }
    };

    if (Array.isArray(payload.tools) && payload.tools.length > 0) {
        body.tools = payload.tools.map((t) => ({
            type: 'function',
            function: {
                name: t.name,
                description: t.description || '',
                parameters: t.input_schema || { type: 'object', properties: {} }
            }
        }));
        if (payload.tool_choice) {
            if (payload.tool_choice.type === 'tool' && payload.tool_choice.name) {
                body.tool_choice = { type: 'function', function: { name: payload.tool_choice.name } };
            } else if (payload.tool_choice.type === 'auto') {
                body.tool_choice = 'auto';
            }
        }
    }

    return body;
}

/**
 * Reassemble OpenAI Chat Completions SSE chunks into the canonical
 * Anthropic-shaped message object.
 */
export function createOpenAiAssembler({ salvage = false, onProgress = null } = {}) {
    const msg = {
        id: '', type: 'message', role: 'assistant', model: '',
        content: [], stop_reason: null, stop_details: null, usage: null
    };
    let textBuf = '';
    let refusalBuf = '';
    const calls = new Map(); // index -> { id, name, rawArgs }
    let error = null;
    let salvaged = false;
    let chars = 0;

    const note = (type) => {
        if (onProgress) {
            try { onProgress({ type, blocks: (textBuf ? 1 : 0) + calls.size, chars }); }
            catch (_) { /* never break the stream */ }
        }
    };

    return {
        handle(chunk) {
            if (!chunk || typeof chunk !== 'object') return;
            if (chunk.error) {
                error = (chunk.error && chunk.error.message) || 'The OpenAI stream reported an error.';
                return;
            }
            if (chunk.id && !msg.id) msg.id = chunk.id;
            if (chunk.model && !msg.model) msg.model = chunk.model;
            if (chunk.usage && typeof chunk.usage === 'object') {
                msg.usage = {
                    input_tokens: chunk.usage.prompt_tokens || 0,
                    output_tokens: chunk.usage.completion_tokens || 0
                };
            }
            const choice = Array.isArray(chunk.choices) ? chunk.choices[0] : null;
            if (!choice) return;

            const delta = choice.delta || {};
            if (typeof delta.content === 'string' && delta.content.length > 0) {
                textBuf += delta.content;
                chars += delta.content.length;
                note('delta');
            }
            if (typeof delta.refusal === 'string' && delta.refusal.length > 0) {
                refusalBuf += delta.refusal;
                chars += delta.refusal.length;
                note('delta');
            }
            if (Array.isArray(delta.tool_calls)) {
                for (const tc of delta.tool_calls) {
                    const idx = Number.isInteger(tc.index) ? tc.index : 0;
                    let entry = calls.get(idx);
                    if (!entry) {
                        entry = { id: tc.id || `call_${idx}`, name: '', rawArgs: '' };
                        calls.set(idx, entry);
                        note('block');
                    }
                    if (tc.id) entry.id = tc.id;
                    if (tc.function) {
                        if (tc.function.name) entry.name += tc.function.name;
                        if (typeof tc.function.arguments === 'string' && tc.function.arguments.length > 0) {
                            entry.rawArgs += tc.function.arguments;
                            chars += tc.function.arguments.length;
                            note('delta');
                        }
                    }
                }
            }

            if (choice.finish_reason) {
                switch (choice.finish_reason) {
                    case 'tool_calls':
                        msg.stop_reason = 'tool_use';
                        break;
                    case 'stop':
                        msg.stop_reason = 'end_turn';
                        break;
                    case 'length':
                        msg.stop_reason = 'max_tokens';
                        break;
                    case 'content_filter':
                        msg.stop_reason = 'refusal';
                        msg.stop_details = { type: 'refusal', category: 'content_filter' };
                        break;
                    default:
                        msg.stop_reason = choice.finish_reason;
                        break;
                }
            }
        },

        result() {
            if (textBuf) msg.content.push({ type: 'text', text: textBuf });
            const indices = [...calls.keys()].sort((a, b) => a - b);
            for (const idx of indices) {
                const entry = calls.get(idx);
                if (!entry || !entry.name) continue;
                let parsed = null;
                try {
                    parsed = entry.rawArgs ? JSON.parse(entry.rawArgs) : {};
                } catch (_) {
                    const s = salvage ? salvagePartialJson(entry.rawArgs) : { ok: false };
                    if (s.ok) { parsed = s.value; salvaged = true; }
                }
                if (parsed !== null) {
                    msg.content.push({ type: 'tool_use', id: entry.id, name: entry.name, input: parsed });
                }
            }
            if (refusalBuf && !msg.content.some((b) => b.type === 'tool_use')) {
                msg.stop_reason = 'refusal';
                msg.stop_details = msg.stop_details || { type: 'refusal', category: 'refusal' };
            }
            return { message: msg, error, salvaged };
        }
    };
}

// ------------------------------------------------------------------
// Google Gemini GenerateContent (streaming SSE)
// ------------------------------------------------------------------

const GEMINI_ALLOWED_TYPES = new Set(['string', 'number', 'integer', 'boolean', 'array', 'object']);

/**
 * Convert a standard JSON Schema object into Gemini's OpenAPI 3.0
 * schema subset for `functionDeclarations[].parameters`.
 */
export function sanitizeGeminiSchema(schema) {
    if (!schema || typeof schema !== 'object') return { type: 'object' };
    const out = {};

    if (Array.isArray(schema.type)) {
        const nonNull = schema.type.filter((t) => t !== 'null');
        if (nonNull.length > 0 && GEMINI_ALLOWED_TYPES.has(nonNull[0])) {
            out.type = nonNull[0];
        }
        if (schema.type.includes('null')) out.nullable = true;
    } else if (typeof schema.type === 'string' && GEMINI_ALLOWED_TYPES.has(schema.type)) {
        out.type = schema.type;
    }

    if (typeof schema.description === 'string' && schema.description) {
        out.description = schema.description;
    }
    if (schema.nullable === true) out.nullable = true;

    if (Array.isArray(schema.enum) && schema.enum.length > 0) {
        // Gemini enum requires string values.
        out.enum = schema.enum.map((v) => String(v));
        if (!out.type) out.type = 'string';
    } else if (schema.const !== undefined) {
        out.enum = [String(schema.const)];
        if (!out.type) out.type = 'string';
    }

    if (typeof schema.minimum === 'number') out.minimum = schema.minimum;
    if (typeof schema.maximum === 'number') out.maximum = schema.maximum;
    if (typeof schema.minItems === 'number') out.minItems = schema.minItems;
    if (typeof schema.maxItems === 'number') out.maxItems = schema.maxItems;

    if (schema.items && typeof schema.items === 'object') {
        out.items = sanitizeGeminiSchema(schema.items);
    }

    if (schema.properties && typeof schema.properties === 'object') {
        const entries = Object.entries(schema.properties);
        if (entries.length > 0) {
            out.properties = {};
            for (const [k, v] of entries) {
                out.properties[k] = sanitizeGeminiSchema(v);
            }
        }
    }

    if (Array.isArray(schema.required) && schema.required.length > 0 && out.properties) {
        const validReq = schema.required.filter((k) => k in out.properties);
        if (validReq.length > 0) out.required = validReq;
    }

    return out;
}

/**
 * Translate a canonical (Anthropic-shaped) pass payload into a Gemini
 * `streamGenerateContent?alt=sse` URL and JSON request body.
 */
export function buildGeminiRequest(payload) {
    const url = `${GEMINI_API_BASE_URL}/${encodeURIComponent(payload.model)}:streamGenerateContent?alt=sse`;
    const body = {
        contents: [],
        generationConfig: {
            maxOutputTokens: payload.max_tokens
        }
    };

    const sys = systemToString(payload.system);
    if (sys) {
        body.systemInstruction = { parts: [{ text: sys }] };
    }

    // Track tool_use_id -> function name so tool_result blocks carry the
    // required functionResponse.name.
    const idToName = new Map();
    const fallbackToolName = (Array.isArray(payload.tools) && payload.tools[0] && payload.tools[0].name) || 'tool';

    for (const msg of (payload.messages || [])) {
        if (!msg) continue;
        const role = msg.role === 'assistant' ? 'model' : 'user';
        const parts = [];

        if (typeof msg.content === 'string') {
            if (msg.content) parts.push({ text: msg.content });
        } else if (Array.isArray(msg.content)) {
            for (const b of msg.content) {
                if (!b) continue;
                if (b.type === 'text' && typeof b.text === 'string') {
                    parts.push({ text: b.text });
                } else if ((b.type === 'image' || b.type === 'document') && b.source && b.source.type === 'base64') {
                    parts.push({
                        inlineData: {
                            mimeType: b.source.media_type,
                            data: b.source.data
                        }
                    });
                } else if (b.type === 'tool_use') {
                    if (b.id && b.name) idToName.set(b.id, b.name);
                    const part = {
                        functionCall: {
                            name: b.name,
                            args: b.input || {}
                        }
                    };
                    if (b.thoughtSignature) part.thoughtSignature = b.thoughtSignature;
                    parts.push(part);
                } else if (b.type === 'tool_result') {
                    const name = (b.tool_use_id && idToName.get(b.tool_use_id)) || fallbackToolName;
                    const text = typeof b.content === 'string'
                        ? b.content
                        : JSON.stringify(b.content || '');
                    parts.push({
                        functionResponse: {
                            name,
                            response: b.is_error ? { error: text } : { result: text }
                        }
                    });
                }
            }
        }

        if (parts.length > 0) {
            body.contents.push({ role, parts });
        }
    }

    if (Array.isArray(payload.tools) && payload.tools.length > 0) {
        body.tools = [{
            functionDeclarations: payload.tools.map((t) => ({
                name: t.name,
                description: t.description || '',
                parameters: sanitizeGeminiSchema(t.input_schema)
            }))
        }];
        if (payload.tool_choice) {
            if (payload.tool_choice.type === 'tool' && payload.tool_choice.name) {
                body.toolConfig = {
                    functionCallingConfig: {
                        mode: 'ANY',
                        allowedFunctionNames: [payload.tool_choice.name]
                    }
                };
            } else if (payload.tool_choice.type === 'auto') {
                body.toolConfig = {
                    functionCallingConfig: { mode: 'AUTO' }
                };
            }
        }
    }

    return { url, body };
}

const GEMINI_REFUSAL_REASONS = new Set([
    'SAFETY', 'RECITATION', 'PROHIBITED_CONTENT', 'BLOCKLIST', 'SPII', 'IMAGE_SAFETY'
]);

/**
 * Reassemble Google Gemini SSE chunks into the canonical
 * Anthropic-shaped message object.
 */
export function createGeminiAssembler({ onProgress = null } = {}) {
    const msg = {
        id: '', type: 'message', role: 'assistant', model: '',
        content: [], stop_reason: null, stop_details: null, usage: null
    };
    let textBuf = '';
    const toolCalls = [];
    let error = null;
    let chars = 0;

    const note = (type) => {
        if (onProgress) {
            try { onProgress({ type, blocks: (textBuf ? 1 : 0) + toolCalls.length, chars }); }
            catch (_) { /* never break the stream */ }
        }
    };

    return {
        handle(chunk) {
            if (!chunk || typeof chunk !== 'object') return;
            if (chunk.error) {
                error = (chunk.error && chunk.error.message) || 'The Gemini stream reported an error.';
                return;
            }
            if (chunk.responseId && !msg.id) msg.id = chunk.responseId;
            if (chunk.modelVersion && !msg.model) msg.model = chunk.modelVersion;
            if (chunk.usageMetadata && typeof chunk.usageMetadata === 'object') {
                const u = chunk.usageMetadata;
                msg.usage = {
                    input_tokens: u.promptTokenCount || 0,
                    output_tokens: (u.candidatesTokenCount || 0) + (u.thoughtsTokenCount || 0)
                };
            }
            if (chunk.promptFeedback && chunk.promptFeedback.blockReason) {
                msg.stop_reason = 'refusal';
                msg.stop_details = { type: 'refusal', category: chunk.promptFeedback.blockReason };
                return;
            }

            const cand = Array.isArray(chunk.candidates) ? chunk.candidates[0] : null;
            if (!cand) return;

            const parts = cand.content && Array.isArray(cand.content.parts) ? cand.content.parts : [];
            for (const part of parts) {
                if (!part) continue;
                if (part.thought === true) continue;
                if (typeof part.text === 'string' && part.text.length > 0) {
                    textBuf += part.text;
                    chars += part.text.length;
                    note('delta');
                } else if (part.functionCall && part.functionCall.name) {
                    const fc = part.functionCall;
                    const block = {
                        type: 'tool_use',
                        id: `gemini_call_${toolCalls.length}`,
                        name: fc.name,
                        input: (fc.args && typeof fc.args === 'object') ? fc.args : {}
                    };
                    if (part.thoughtSignature) block.thoughtSignature = part.thoughtSignature;
                    toolCalls.push(block);
                    chars += JSON.stringify(block.input).length;
                    note('block');
                }
            }

            if (cand.finishReason) {
                if (cand.finishReason === 'MAX_TOKENS') {
                    msg.stop_reason = 'max_tokens';
                } else if (GEMINI_REFUSAL_REASONS.has(cand.finishReason)) {
                    msg.stop_reason = 'refusal';
                    msg.stop_details = { type: 'refusal', category: cand.finishReason };
                } else if (cand.finishReason === 'STOP') {
                    msg.stop_reason = toolCalls.length > 0 ? 'tool_use' : 'end_turn';
                } else {
                    msg.stop_reason = 'end_turn';
                }
            }
        },

        result() {
            if (textBuf) msg.content.push({ type: 'text', text: textBuf });
            for (const tc of toolCalls) msg.content.push(tc);
            if (toolCalls.length > 0 && msg.stop_reason === 'end_turn') {
                msg.stop_reason = 'tool_use';
            }
            return { message: msg, error, salvaged: false };
        }
    };
}
