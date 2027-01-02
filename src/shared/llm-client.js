// LLM-assist client — Phase 14.5 (docs/PHASE_14_5_LLM_ASSIST_KICKOFF.md).
//
// The ONLY module that talks to the Anthropic Messages API. It runs in
// the background service worker (page CSP can't open this; the relay
// pool lives here for the same reason), reached via the xray:llm:* /
// xray:audit:* / xray:vision:* messages. Everything downstream consumes
// the validated RAW OUTPUT this returns — it never saves or publishes.
// (The original `xray:llm:suggest` standalone pass retired in UA.3;
// every Suggest surface rides the ONE article pass, runCorpusMapPass.)
//
// Consent gates (both must pass before any network call):
//   1. the `llmAssist` feature flag is on, AND
//   2. a user-supplied API key is present under the dedicated secret
//      key `xray:llm:key` (NEVER `preferences`, NEVER exported, NEVER
//      logged).
//
// The key is read fresh on each pass (MV3 SWs sleep/wake) and is never
// passed to Utils.log / Utils.error.

import { groundSourceChecks } from './audit/corpus-checks.js';
import { Utils } from './utils.js';
import { loadFlags, isEnabled } from './metadata/feature-flags.js';
import { createSseParser, createMessageAssembler } from './llm-stream.js';
import { investigationPayload } from './llm-investigation.js';
import {
    buildOpenAiRequest, createOpenAiAssembler,
    buildGeminiRequest, createGeminiAssembler
} from './llm-providers.js';
import {
    ANTHROPIC_API_URL, ANTHROPIC_MODELS_URL, ANTHROPIC_VERSION,
    OPENAI_API_URL, OPENAI_MODELS_URL, GEMINI_API_BASE_URL,
    LLM_PROVIDER_LABELS, modelProvider, keyStorageForProvider,
    resolveModel, outputBudget as clampToModel,
    newerThanRoster, newerOpenAiModels, newerGeminiModels,
    withToolChoice, toolNudgeText,
    LLM_KEY_STORAGE, LLM_OPENAI_KEY_STORAGE, LLM_GEMINI_KEY_STORAGE,
    LLM_MODEL_STORAGE, LLM_DISCOVERED_MODELS_STORAGE
} from './llm-prompts.js';
import {
    AUDIT_TOOL_NAME, STANDING_SINGLE_SHOT_CAVEAT, opinionStandingCaveat, STANDING_OPINION_CAVEAT,
    buildAuditTool, buildAuditSystemPrompt, buildAuditUserPrompt, assembleAudit,
    buildSingleModuleTool, buildModuleSystemPrompt, buildCorpusSourcesSection
} from './audit/audit-prompt.js';
import {
    EXTRACT_TOOL_NAME, buildExtractTool, buildExtractSystemPrompt, buildExtractUserContent
} from './llm-extract-prompts.js';
import { MAX_AUDIT_INPUT_CHARS } from './audit/assemble.js';
import { MODULE_NAMES, OPINION_MODULE_NAMES } from './audit/findings-schemas.js';
import {
    LENS_PROMPT_VERSION, LENS_TOOL_NAME,
    buildLensTool, buildLensSystemPrompt, buildLensUserPrompt
} from './lens-prompt.js';
import { lensPreflightRefusal, assembleJurisdictionReading } from './lens-engine.js';
import { validateCorpusExtract, repairCorpusExtract } from './case-synthesis.js';
import {
    MAX_ENTITY_AUDIT_OUTPUT_TOKENS,
    buildEntityAuditTool, buildEntityAuditSystemPrompt, buildEntityAuditUserPrompt
} from './llm-entity-audit.js';
import {
    MAX_FORENSIC_OUTPUT_TOKENS,
    buildForensicCorpusTool, buildForensicCorpusSystemPrompt, buildForensicCorpusUserPrompt
} from './forensic-corpus.js';
import { JurisdictionModel, treatAsLiving, admissibleAuthorities } from './jurisdiction-model.js';
import { isValidLensAssertionType, LENS_ASSERTION_TYPES } from './lens-taxonomy.js';
import { articleHash } from './audit/article-hash.js';
import {
    MAP_TOOL_NAME, REDUCE_TOOL_NAME,
    MAX_MEMBER_INPUT_CHARS, MAX_MAP_OUTPUT_TOKENS, MAX_REDUCE_OUTPUT_TOKENS,
    MAX_HYPOTHESIS_EDGE_OUTPUT_TOKENS, MAX_CLAIM_LINKS_OUTPUT_TOKENS,
    buildMapTool, buildMapSystemPrompt, buildMapUserPrompt,
    buildReduceTool, buildReduceSystemPrompt, buildReduceUserPrompt,
    buildHypothesisEdgeTool, buildHypothesisEdgeSystemPrompt, buildHypothesisEdgeUserPrompt,
    buildClaimLinksTool, buildClaimLinksSystemPrompt, buildClaimLinksUserPrompt
} from './corpus-prompts.js';
import {
    MAX_ENTITY_PAGE_OUTPUT_TOKENS,
    buildEntityPageTool, buildEntityPageSystemPrompt, buildEntityPageUserPrompt
} from './entity-page.js';
import {
    VISION_TOOL_NAME, VISION_MEDIA_TYPES, VISION_PROMPT_VERSION,
    buildVisionTool, buildVisionSystemPrompt, buildVisionUserContent
} from './vision-prompts.js';
import {
    RAG_ANSWER_TOOL_NAME, MAX_RAG_OUTPUT_TOKENS,
    buildRagAnswerTool, buildRagAnswerSystemPrompt, buildRagAnswerUserPrompt
} from './rag/prompts.js';
import {
    QUOTE_EXTRACT_TOOL_NAME, MAX_QUOTE_EXTRACT_OUTPUT_TOKENS,
    buildQuoteExtractTool, buildQuoteExtractSystemPrompt, buildQuoteExtractUserPrompt
} from './rag/quote-extract.js';
import {
    QUESTION_EXTRACT_TOOL_NAME, MAX_QUESTION_EXTRACT_OUTPUT_TOKENS,
    buildQuestionExtractTool, buildQuestionExtractSystemPrompt, buildQuestionExtractUserPrompt
} from './rag/question-extract.js';
import {
    FACTS_DEFS_TOOL_NAME, MAX_FACTS_DEFS_OUTPUT_TOKENS,
    buildFactsDefinitionsTool, buildFactsDefinitionsSystemPrompt, buildFactsDefinitionsUserPrompt
} from './rag/facts-definitions.js';

// Re-exported for callers that wrote against the client (the keys are
// defined in the pure prompts module so the Options page can share them).
export { LLM_KEY_STORAGE, LLM_OPENAI_KEY_STORAGE, LLM_GEMINI_KEY_STORAGE, LLM_MODEL_STORAGE };

// Bound the article we send, so a pathologically long capture can't
// balloon the request. Aliases the shared auditable bound — the READER
// slices with auditableSlice before hashing and sending, so this
// SW-side slice is a defensive no-op on the audit path (the hash gate
// covers exactly the text that was scored).
const MAX_ARTICLE_CHARS = MAX_AUDIT_INPUT_CHARS;
// OUTPUT CAPS (raised 2026-08-13). These were each guessed at "how much
// will this pass need", and every guess was a silent quality ceiling: a
// cap that binds does not shorten the analysis, it DISCARDS a fully paid
// call (`stop_reason: 'max_tokens'` → the partial tool JSON is
// unparseable, so the pass reports failure and the spend is gone).
// `max_tokens` is a ceiling, never a target — unproduced tokens are not
// billed — so a cap that is too high costs nothing and a cap that is too
// low costs everything. They now sit high and are clamped per model by
// outputBudget(); the timeouts below own the only real cost of headroom.
const MAX_AUDIT_OUTPUT_TOKENS = 32768;
const MAX_MODULE_OUTPUT_TOKENS = 32768;
const MAX_LENS_OUTPUT_TOKENS = 32768;

// Timeouts DERIVED from the cap they guard, not hand-set beside it.
// Hand-set pairs drift: the map cap moved twice while its 120s timeout
// sat still, which would have traded a token-cap failure for an abort
// (JOURNAL 2026-07-18). ~50 tok/s is the conservative Opus-tier
// generation rate; the floor covers latency on small calls and the slack
// covers a slow first token.
const TOKENS_PER_SEC = 50;
function timeoutForBudget(maxTokens) {
    return Math.max(120000, Math.ceil(maxTokens / TOKENS_PER_SEC) * 1000 + 60000);
}
const AUDIT_TIMEOUT_MS  = timeoutForBudget(MAX_AUDIT_OUTPUT_TOKENS);
const MODULE_TIMEOUT_MS = timeoutForBudget(MAX_MODULE_OUTPUT_TOKENS);
const LENS_TIMEOUT_MS   = timeoutForBudget(MAX_LENS_OUTPUT_TOKENS);
// The entity audit and the forensic corpus pass had no abort at all
// while each rode a held-open message — MV3's 5-minute request kill was
// their de-facto bound. As JOBS (shared/llm-jobs.js) the worker
// heartbeats itself alive, so the pass's own abort is now the only
// thing that ends a hung call (JOURNAL 2026-09-05 and its 2026-09-25 addendum).
const ENTITY_AUDIT_TIMEOUT_MS = timeoutForBudget(MAX_ENTITY_AUDIT_OUTPUT_TOKENS);
const FORENSIC_TIMEOUT_MS     = timeoutForBudget(MAX_FORENSIC_OUTPUT_TOKENS);

// ------------------------------------------------------------------
// Storage helpers (callback → promise; SW-safe)
// ------------------------------------------------------------------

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

function storageSetRaw(obj) {
    return new Promise((resolve) => {
        try {
            const area = (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local)
                || (typeof browser !== 'undefined' && browser.storage && browser.storage.local);
            if (!area) return resolve(false);
            area.set(obj, () => resolve(true));
        } catch (_) { resolve(false); }
    });
}

/** Read the secret key for a provider. Returns '' when unset. Never logged by callers. */
async function readApiKey(provider = 'anthropic') {
    const storageKey = keyStorageForProvider(provider);
    const res = await storageGetRaw([storageKey]);
    const raw = res[storageKey];
    return typeof raw === 'string' ? raw.trim() : '';
}

function missingKeyError(provider) {
    const label = LLM_PROVIDER_LABELS[provider] || 'Anthropic';
    return `No ${label} API key set. Add one in Options → Advanced → LLM assist.`;
}

// The newer models (refreshDiscoveredModels) as the last readModel()
// found them stored: the only models whose output ceiling the roster
// cannot supply. Every pass reads its model, then its budget, with no
// await between, so the two always see the same list.
let discoveredModels = [];

async function readModel() {
    const res = await storageGetRaw([LLM_MODEL_STORAGE, LLM_DISCOVERED_MODELS_STORAGE]);
    const stored = res[LLM_DISCOVERED_MODELS_STORAGE];
    discoveredModels = newerThanRoster(stored && stored.models);
    return resolveModel(res[LLM_MODEL_STORAGE], discoveredModels);
}

/** A pass's `max_tokens`: its cap, clamped to the model's ceiling —
 *  for a discovered model, the ceiling the Models API reported. */
function outputBudget(passCap, modelId) {
    return clampToModel(passCap, modelId, discoveredModels);
}

// One small GET; a hung request must not leave the Options status
// waiting on it.
const MODELS_TIMEOUT_MS = 20000;

async function fetchProviderModels(provider, apiKey) {
    const label = LLM_PROVIDER_LABELS[provider] || 'Anthropic';
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), MODELS_TIMEOUT_MS);
    let url;
    let headers;
    if (provider === 'openai') {
        url = OPENAI_MODELS_URL;
        headers = { authorization: `Bearer ${apiKey}` };
    } else if (provider === 'gemini') {
        url = `${GEMINI_API_BASE_URL}?pageSize=1000`;
        headers = { 'x-goog-api-key': apiKey };
    } else {
        url = `${ANTHROPIC_MODELS_URL}?limit=1000`;
        headers = {
            'x-api-key': apiKey,
            'anthropic-version': ANTHROPIC_VERSION,
            'anthropic-dangerous-direct-browser-access': 'true'
        };
    }

    let json;
    try {
        const resp = await fetch(url, { method: 'GET', headers, signal: controller.signal });
        if (!resp.ok) {
            let bodyText = '';
            try { bodyText = await resp.text(); } catch (_) { /* ignore */ }
            return { ok: false, provider, status: resp.status, error: mapHttpError(resp.status, bodyText, provider) };
        }
        json = await resp.json();
    } catch (err) {
        return {
            ok: false,
            provider,
            error: err && err.name === 'AbortError'
                ? `The ${label} model list timed out.`
                : `Could not read the ${label} model list (network error or unreadable reply).`
        };
    } finally { clearTimeout(timer); }

    if (provider === 'gemini') {
        if (!json || !Array.isArray(json.models)) {
            return { ok: false, provider, error: `The ${label} model list came back in an unexpected shape.` };
        }
        return { ok: true, provider, models: newerGeminiModels(json.models) };
    }
    if (!json || !Array.isArray(json.data)) {
        return { ok: false, provider, error: `The ${label} model list came back in an unexpected shape.` };
    }
    const models = provider === 'openai' ? newerOpenAiModels(json.data) : newerThanRoster(json.data);
    return { ok: true, provider, models };
}

/**
 * List the models the saved API keys can call (Anthropic, OpenAI, and
 * Google Gemini Models APIs) and store the ones newer than the roster
 * (JOURNAL 2026-09-29). Sends only each provider's key, and gives the
 * page the model list, never any key. A failure across all configured
 * providers stores nothing, so a pass keeps resolving a choice already made.
 *
 * @returns {Promise<{ok:true, models:Array, warnings?:Array<string>} | {ok:false, error:string, status?:number}>}
 */
export async function refreshDiscoveredModels() {
    const [anthropicKey, openaiKey, geminiKey] = await Promise.all([
        readApiKey('anthropic'),
        readApiKey('openai'),
        readApiKey('gemini')
    ]);
    const configured = [];
    if (anthropicKey) configured.push(['anthropic', anthropicKey]);
    if (openaiKey) configured.push(['openai', openaiKey]);
    if (geminiKey) configured.push(['gemini', geminiKey]);
    if (configured.length === 0) {
        return { ok: false, error: 'No Anthropic, OpenAI, or Google Gemini API key set.' };
    }

    const prevRaw = await storageGetRaw([LLM_DISCOVERED_MODELS_STORAGE]);
    const prevModels = newerThanRoster(prevRaw[LLM_DISCOVERED_MODELS_STORAGE] && prevRaw[LLM_DISCOVERED_MODELS_STORAGE].models);

    const results = await Promise.all(configured.map(([p, k]) => fetchProviderModels(p, k)));
    const successes = results.filter((r) => r.ok);
    const failures = results.filter((r) => !r.ok);
    if (successes.length === 0) {
        const first = failures[0];
        return { ok: false, ...(first.status ? { status: first.status } : {}), error: first.error };
    }

    const merged = [];
    for (const [p] of configured) {
        const r = results.find((x) => x.provider === p);
        if (r && r.ok) {
            merged.push(...r.models);
        } else {
            merged.push(...prevModels.filter((m) => (m.provider || 'anthropic') === p));
        }
    }
    const models = newerThanRoster(merged);
    await storageSetRaw({ [LLM_DISCOVERED_MODELS_STORAGE]: { fetched_at: new Date().toISOString(), models } });
    Utils.log('[X-Ray LLM] newer models listed:', models.map((m) => m.id));
    const warnings = failures.map((f) => f.error);
    return warnings.length > 0 ? { ok: true, models, warnings } : { ok: true, models };
}

/**
 * Non-secret config snapshot for gating UIs — reports WHETHER a key is
 * present for the active model's provider, never its value, plus the
 * chosen model, provider, and flag state.
 */
export async function getLlmConfig() {
    await loadFlags();
    const model = await readModel();
    const provider = modelProvider(model, discoveredModels);
    const key = await readApiKey(provider);
    return { enabled: isEnabled('llmAssist'), hasKey: key.length > 0, model, provider };
}

// ------------------------------------------------------------------
// Error mapping
// ------------------------------------------------------------------

function mapHttpError(status, bodyText, provider = 'anthropic') {
    const label = LLM_PROVIDER_LABELS[provider] || 'Anthropic';
    if (status === 401 || status === 403) {
        return `The ${label} API key was rejected (401/403). Check the key in Options → Advanced → LLM assist.`;
    }
    if (status === 429) {
        return `${label} rate limit hit (429). Wait a moment and try again.`;
    }
    if (status >= 500) {
        return `${label} service error (${status}). Try again shortly.`;
    }
    // Surface a trimmed message for 400-class issues without dumping the
    // whole body (which echoes the request).
    let detail = '';
    try {
        const parsed = JSON.parse(bodyText);
        detail = parsed && parsed.error && parsed.error.message ? `: ${parsed.error.message}` : '';
    } catch (_) { /* ignore */ }
    return `${label} request failed (${status})${detail}.`;
}

// ------------------------------------------------------------------
// Shared request path
// ------------------------------------------------------------------

/**
 * POST one pass payload to the active model's provider (Anthropic,
 * OpenAI, or Google Gemini) and return the parsed canonical response.
 * Handles network failure, HTTP errors, and unreadable bodies; the
 * caller checks stop_reason and pulls its tool out. NEVER logs the key
 * or request body.
 *
 * ALWAYS STREAMS (SSE), and reassembles the events into the SAME
 * canonical object shape — callers are unchanged by design.
 *
 * @param {object} [opts]
 * @param {AbortSignal} [opts.signal]
 * @param {boolean} [opts.salvage]  recover a truncated tool call to its
 *        last COMPLETE element. Only for list-shaped payloads, and the
 *        caller MUST disclose the loss (`res.salvaged`).
 * @param {function} [opts.onProgress]
 * @returns {Promise<{ok:true, data:object, salvaged:boolean}
 *                  | {ok:false, error:string, status?:number, timeout?:boolean}>}
 */
async function postMessages(payload, apiKey, { signal, salvage = false, onProgress = null } = {}) {
    const provider = modelProvider(payload.model, discoveredModels);
    const label = LLM_PROVIDER_LABELS[provider] || 'Anthropic';

    let url;
    let headers;
    let bodyObj;
    let asm;
    if (provider === 'openai') {
        url = OPENAI_API_URL;
        headers = {
            'content-type': 'application/json',
            authorization: `Bearer ${apiKey}`
        };
        bodyObj = buildOpenAiRequest(payload);
        asm = createOpenAiAssembler({ salvage, onProgress });
    } else if (provider === 'gemini') {
        const built = buildGeminiRequest(payload);
        url = built.url;
        headers = {
            'content-type': 'application/json',
            'x-goog-api-key': apiKey
        };
        bodyObj = built.body;
        asm = createGeminiAssembler({ onProgress });
    } else {
        url = ANTHROPIC_API_URL;
        headers = {
            'content-type': 'application/json',
            'x-api-key': apiKey,
            'anthropic-version': ANTHROPIC_VERSION,
            // Browser-origin calls require this opt-in; CORS is enabled
            // for it. The fetch runs in the SW, not a page with site CSP.
            'anthropic-dangerous-direct-browser-access': 'true'
        };
        bodyObj = { ...payload, stream: true };
        asm = createMessageAssembler({ salvage, onProgress });
    }

    let resp;
    try {
        resp = await fetch(url, {
            method: 'POST',
            headers,
            body: JSON.stringify(bodyObj),
            signal
        });
    } catch (err) {
        if (err && err.name === 'AbortError') {
            return { ok: false, timeout: true, error: `The ${label} call was aborted before completing (timeout).` };
        }
        // Network failure — DO NOT include the key or request body.
        Utils.error('[X-Ray LLM] network error:', err && err.message);
        return { ok: false, error: `Could not reach the ${label} API (network error). Check your connection and host permissions.` };
    }

    // An error response is JSON, not SSE — read it whole, as before.
    if (!resp.ok) {
        let bodyText = '';
        try { bodyText = await resp.text(); } catch (_) { /* ignore */ }
        const error = mapHttpError(resp.status, bodyText, provider);
        Utils.error('[X-Ray LLM] HTTP', resp.status, error);
        return { ok: false, error, status: resp.status };
    }
    if (!resp.body || typeof resp.body.getReader !== 'function') {
        return { ok: false, error: `${label} returned an unreadable response (no stream body).` };
    }

    const parser = createSseParser();
    const reader = resp.body.getReader();
    const decoder = new TextDecoder();
    try {
        for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            // stream:true keeps multi-byte characters whole across chunks.
            for (const ev of parser.push(decoder.decode(value, { stream: true }))) asm.handle(ev);
        }
        for (const ev of parser.push(decoder.decode())) asm.handle(ev);
    } catch (err) {
        // An abort mid-body is a timeout, not a malformed response.
        if (err && err.name === 'AbortError') {
            return { ok: false, timeout: true, error: `The ${label} call was aborted before completing (timeout).` };
        }
        Utils.error('[X-Ray LLM] stream error:', err && err.message);
        return { ok: false, error: `The ${label} response ended early (stream error). Try again.` };
    } finally {
        try { reader.releaseLock(); } catch (_) { /* already released */ }
    }

    const { message, error, salvaged } = asm.result();
    // A mid-stream `error` frame is the API reporting failure AFTER a
    // 200 — surface it as an error, never as an empty success.
    if (error) return { ok: false, error: `${label} stream error: ${error}` };
    return { ok: true, data: message, salvaged };
}

/**
 * POST a one-tool pass. The pass's tool (`payload.tools[0]`) is required
 * the way the model accepts (withToolChoice): forced where the roster
 * allows it, `auto` everywhere else. `auto` does not guarantee the call,
 * so an `auto` reply that ends its turn without the tool gets ONE
 * follow-up turn asking for it — never after a cut-off or a refusal,
 * which the caller reports as they are, and never twice.
 *
 * Returns what postMessages returns; a success also carries `messages`,
 * the conversation the answer replied to, for a caller that continues
 * it (the map pass's repair round). A failure never does: failures are
 * persisted by the job runner and shown to the user, and the messages
 * hold the article.
 */
async function postToolCall(payload, apiKey, opts = {}) {
    const toolName = payload.tools[0].name;
    const req = withToolChoice(payload, toolName);
    const res = await postMessages(req, apiKey, opts);
    if (!res.ok) return res;
    const skipped = req.tool_choice.type === 'auto'
        && res.data.stop_reason === 'end_turn'
        && extractToolInput(res.data, toolName) === null;
    if (!skipped) return { ...res, messages: req.messages };

    Utils.log('[X-Ray LLM] reply skipped the tool; one follow-up turn:', toolName);
    const content = Array.isArray(res.data.content) ? res.data.content : [];
    const messages = [
        ...req.messages,
        // The reply goes back whole: its thinking blocks are tied to
        // the conversation that produced them.
        ...(content.length ? [{ role: 'assistant', content }] : []),
        { role: 'user', content: toolNudgeText(toolName) }
    ];
    const res2 = await postMessages({ ...req, messages }, apiKey, opts);
    return res2.ok ? { ...res2, messages } : res2;
}

/**
 * A model-side safety guardrail declining the request is its OWN state,
 * never the generic "malformed output" error (the lens pass's §6 rule,
 * generalized here). Claude Fable 5 runs classifiers that can decline —
 * bio and cyber topics especially — and returns HTTP 200 with
 * `stop_reason: 'refusal'` and an empty/partial content array. Without
 * this check every caller falls through to extractToolInput() → null →
 * "the model did not return a structured extract", which blames the
 * wrong thing and sends the user hunting a bug that isn't there.
 *
 * Returns an `{ ok: false, refused: true, ... }` result to return as-is,
 * or null when the response was not a refusal.
 *
 * @param {object} data  the parsed Messages response
 * @param {string} what  what was being produced, for the message
 */
export function refusalResult(data, what) {
    if (!data || data.stop_reason !== 'refusal') return null;
    const category = (data.stop_details && data.stop_details.category) || null;
    return {
        ok: false, refused: true, code: 'model-refusal', category,
        error: `The model declined to produce ${what}`
            + (category ? ` (safety category: ${category})` : '')
            + '. This is a model-side guardrail — not a key, network, or X-Ray problem. '
            + 'Some models decline topics others allow; switching model in '
            + 'Options → Advanced → LLM assist is the usual workaround.'
    };
}

/**
 * Pull a pass's tool `input` out of a Messages response, by tool name.
 * Returns the input object, or null if no matching tool_use was found.
 * Exported for unit tests (no network involved).
 */
export function extractToolInput(data, toolName) {
    const blocks = (data && Array.isArray(data.content)) ? data.content : [];
    for (const block of blocks) {
        if (block && block.type === 'tool_use' && block.name === toolName) {
            return block.input || {};
        }
    }
    return null;
}

// ------------------------------------------------------------------
// (runSuggestionPass — the standalone suggestion pass — RETIRED in
// UA.3 with its xray:llm:suggest message: every Suggest surface now
// rides the ONE article pass (runCorpusMapPass via
// shared/article-pass.js). The reader modal, its validators, and the
// kinds preference all survive — they gate what DERIVES from the
// extract, not what is read.)
// ------------------------------------------------------------------

/**
 * Run one user-invoked ENTITY AUDIT pass (Phase 17 E2 —
 * docs/ENTITY_CORPUS_DESIGN.md §3.2). Same two consent gates as
 * Suggest (llmAssist flag + key); never scheduled, never automatic.
 * Returns RAW ops — the caller runs validateEntityOps and gates every
 * mutation behind a human Accept.
 *
 * @param {object} req { digest: string }  buildRegistryDigest output
 * @returns {Promise<{ok:true, model, ops:Array, usage?:object}
 *                  | {ok:false, error:string, status?:number}>}
 */
export async function runEntityAuditPass(req = {}) {
    await loadFlags();
    if (!isEnabled('llmAssist')) {
        return { ok: false, error: 'LLM assist is off. Enable it in Options → Advanced → LLM assist.' };
    }
    const model = await readModel();
    const provider = modelProvider(model, discoveredModels);
    const apiKey = await readApiKey(provider);
    if (!apiKey) {
        return { ok: false, error: missingKeyError(provider) };
    }
    const digest = String(req.digest || '');
    if (!digest.trim()) {
        return { ok: false, error: 'No registry digest to audit.' };
    }

    const tool = buildEntityAuditTool();
    const payload = {
        model,
        max_tokens: outputBudget(MAX_ENTITY_AUDIT_OUTPUT_TOKENS, model),
        system: buildEntityAuditSystemPrompt(),
        tools: [tool],
        messages: [{ role: 'user', content: buildEntityAuditUserPrompt(digest) }]
    };
    Utils.log('[X-Ray LLM] entity audit pass:', { model, chars: digest.length });

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), ENTITY_AUDIT_TIMEOUT_MS);
    let res;
    try { res = await postToolCall(payload, apiKey, { signal: controller.signal }); }
    finally { clearTimeout(timer); }
    if (!res.ok) return res;
    const data = res.data;
    { const r = refusalResult(data, 'an audit of this entity registry'); if (r) return r; }
    if (data && data.stop_reason === 'max_tokens') {
        return { ok: false, error: 'The audit hit its output limit before finishing.' };
    }
    const input = extractToolInput(data, tool.name);
    if (input === null || !Array.isArray(input.ops)) {
        return { ok: false, error: 'The model did not return a structured op list.' };
    }
    return { ok: true, model: (data && data.model) || model, ops: input.ops, usage: data && data.usage };
}

/**
 * Run one per-subject FORENSIC CORPUS pass (FA.1 —
 * docs/CORPUS_AUDIT_KICKOFF.md §4b). Same consent gates as Suggest;
 * raw findings out — the caller runs validateForensicProposals and
 * gates every mutation behind a human Accept (counter-read first).
 *
 * @param {object} req { bundle: string, subjectName?: string }
 */
export async function runForensicCorpusPass(req = {}) {
    await loadFlags();
    if (!isEnabled('llmAssist')) {
        return { ok: false, error: 'LLM assist is off. Enable it in Options → Advanced → LLM assist.' };
    }
    const model = await readModel();
    const provider = modelProvider(model, discoveredModels);
    const apiKey = await readApiKey(provider);
    if (!apiKey) {
        return { ok: false, error: missingKeyError(provider) };
    }
    const bundle = String(req.bundle || '');
    if (!bundle.trim()) return { ok: false, error: 'No subject material to analyze.' };

    const tool = buildForensicCorpusTool();
    const payload = {
        model,
        max_tokens: outputBudget(MAX_FORENSIC_OUTPUT_TOKENS, model),
        system: buildForensicCorpusSystemPrompt(),
        tools: [tool],
        messages: [{ role: 'user', content: buildForensicCorpusUserPrompt(bundle) }]
    };
    Utils.log('[X-Ray LLM] forensic corpus pass:', { model, chars: bundle.length });
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), FORENSIC_TIMEOUT_MS);
    let res;
    try { res = await postToolCall(payload, apiKey, { signal: controller.signal }); }
    finally { clearTimeout(timer); }
    if (!res.ok) return res;
    const data = res.data;
    { const r = refusalResult(data, 'a behavioral analysis of this subject'); if (r) return r; }
    if (data && data.stop_reason === 'max_tokens') {
        return { ok: false, error: 'The pass hit its output limit before finishing.' };
    }
    const input = extractToolInput(data, tool.name);
    if (input === null || !Array.isArray(input.findings)) {
        return { ok: false, error: 'The model did not return a structured finding list.' };
    }
    return { ok: true, model: (data && data.model) || model, findings: input.findings, usage: data && data.usage };
}


/**
 * Run one user-invoked epistemic-audit pass: a single tool call
 * that scores all eight dimensions, assembled into the canonical
 * scorer-export shape the reader feeds to importAuditJson. The aggregate
 * is computed in code, never taken from the model.
 *
 * Same two consent gates as Suggest (llmAssist flag + key). This never
 * persists or publishes — the reader runs importAuditJson (which re-hashes
 * and schema-validates) and publishing stays behind `epistemicAuditing`.
 *
 * @param {object} req
 * @param {string} req.markdown        the article body markdown (the SAME
 *                                     text the reader hashes for the gate)
 * @param {object} [req.metadata]      headline / byline / url / etc.
 * @param {string} [req.articleUrl]
 * @param {string} [req.articleTitle]
 * @returns {Promise<{ok:true, model:string, audit:object, usage?:object}
 *                  | {ok:false, error:string, status?:number}>}
 */
export async function runAuditPass(req = {}) {
    await loadFlags();
    if (!isEnabled('llmAssist')) {
        return { ok: false, error: 'LLM assist is off. Enable it in Options → Advanced → LLM assist.' };
    }

    const model = await readModel();
    const provider = modelProvider(model, discoveredModels);
    const apiKey = await readApiKey(provider);
    if (!apiKey) {
        return { ok: false, error: missingKeyError(provider) };
    }

    const markdown = String(req.markdown || '').slice(0, MAX_ARTICLE_CHARS);
    if (!markdown.trim()) {
        return { ok: false, error: 'No article text to audit.' };
    }

    // Thorough mode moved to reader-orchestrated per-module messages
    // (`xray:audit:module`) — one long-lived response channel behind a
    // single message is exactly what MV3 service-worker eviction kills
    // (JOURNAL 2026-07-09). Keep a clear error for any stale caller.
    if (req.mode === 'per_module') {
        return { ok: false, error: 'Thorough audits now run per module — send xray:audit:module calls (the reader orchestrates them).' };
    }

    const system = buildAuditSystemPrompt({ url: req.articleUrl || '', title: req.articleTitle || '' });
    const userContent = buildAuditUserPrompt({ articleText: markdown });
    const tool = buildAuditTool();

    const payload = {
        model,
        max_tokens: outputBudget(MAX_AUDIT_OUTPUT_TOKENS, model),
        system,
        tools: [tool],
        messages: [{ role: 'user', content: userContent }]
    };

    Utils.log('[X-Ray LLM] audit pass:', { model, chars: markdown.length });

    // Bounded: this runs as the `audit-run` JOB, whose worker heartbeats
    // itself alive, so the abort is what ends a hung request.
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), AUDIT_TIMEOUT_MS);
    let res;
    try {
        res = await postToolCall(payload, apiKey, { signal: controller.signal });
    } finally {
        clearTimeout(timer);
    }
    if (!res.ok) return res;
    const data = res.data;

    { const r = refusalResult(data, 'this audit'); if (r) return r; }
    if (data && data.stop_reason === 'max_tokens') {
        return { ok: false, error: 'The model hit its output limit before finishing the audit. Try a shorter article.' };
    }

    const toolInput = extractToolInput(data, AUDIT_TOOL_NAME);
    if (toolInput === null) {
        return { ok: false, error: 'The model did not return a structured audit. Try again.' };
    }

    const usedModel = (data && data.model) || model;
    let audit;
    try {
        // The opinion caveat joins the single-shot one in two cases:
        // the artifact reads as opinion/analysis, or the OQ.4 forced
        // case — declared reporting overriding an opinion signal
        // (req.suggestedType carries the capture-time suggestion).
        const opinionCaveat = opinionStandingCaveat({ source_type: req.sourceType || null })
            || (req.suggestedType === 'analysis' && req.sourceType !== 'analysis'
                ? STANDING_OPINION_CAVEAT : null);
        groundSourceChecks(toolInput.modules?.source_quality, markdown, []);
        audit = await assembleAudit({
            toolInput, model: usedModel, markdown, metadata: req.metadata || {},
            standingCaveat: opinionCaveat
                ? [STANDING_SINGLE_SHOT_CAVEAT, opinionCaveat]
                : STANDING_SINGLE_SHOT_CAVEAT
        });
    } catch (err) {
        Utils.error('[X-Ray LLM] audit assembly failed:', err && err.message);
        return { ok: false, error: 'Could not assemble the audit from the model output.' };
    }

    Utils.log('[X-Ray LLM] audit modules:', audit.module_results.length);
    return {
        ok: true,
        model: usedModel,
        audit,
        usage: data && data.usage ? data.usage : undefined
    };
}

/**
 * One thorough-audit MODULE call (the reader orchestrates eight of
 * these with bounded concurrency — run-orchestrator.js). Each call is
 * its own runtime message, so every response resets the MV3 idle timer
 * and a lost channel costs one retryable module, never the run (the
 * lens topology, applied to audits). Same consent gates as every LLM
 * pass; returns the RAW module findings — the reader draft-stores,
 * assembles, and imports through the firewall.
 *
 * @param {object} req  { module, markdown, articleUrl?, articleTitle? }
 * @returns {Promise<{ok:true, module:string, findings:object, model:string, usage?:object}
 *                  | {ok:false, module?:string, error:string, status?:number, timeout?:boolean}>}
 */
export async function runAuditModulePass(req = {}) {
    await loadFlags();
    if (!isEnabled('llmAssist')) {
        return { ok: false, error: 'LLM assist is off. Enable it in Options → Advanced → LLM assist.' };
    }
    const model = await readModel();
    const provider = modelProvider(model, discoveredModels);
    const apiKey = await readApiKey(provider);
    if (!apiKey) {
        return { ok: false, error: missingKeyError(provider) };
    }

    const name = String(req.module || '');
    if (!MODULE_NAMES.includes(name) && !OPINION_MODULE_NAMES.includes(name)) {
        return { ok: false, error: `Unknown audit module: ${name || '(none)'}` };
    }
    // Defensive no-op when the reader pre-sliced (the hash-gate contract).
    const markdown = String(req.markdown || '').slice(0, MAX_ARTICLE_CHARS);
    if (!markdown.trim()) {
        return { ok: false, module: name, error: 'No article text to audit.' };
    }

    const tool = buildSingleModuleTool(name);
    const comparesSources = name === 'source_quality' || name === 'premise_accuracy';
    const entries = comparesSources && Array.isArray(req.corpusSources) ? req.corpusSources : [];
    const corpusSection = buildCorpusSourcesSection(entries, markdown);
    const payload = {
        model,
        max_tokens: outputBudget(MAX_MODULE_OUTPUT_TOKENS, model),
        system: buildModuleSystemPrompt(name, { url: req.articleUrl || '', title: req.articleTitle || '' }),
        tools: [tool],
        messages: [{ role: 'user', content: buildAuditUserPrompt({ articleText: markdown }) + corpusSection }]
    };

    Utils.log('[X-Ray LLM] audit module:', {
        module: name, model, chars: markdown.length,
        corpusSources: corpusSection ? (req.corpusSources || []).length : 0
    });

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), MODULE_TIMEOUT_MS);
    let res;
    try {
        res = await postToolCall(payload, apiKey, { signal: controller.signal });
    } finally {
        clearTimeout(timer);
    }
    if (!res.ok) return { ...res, module: name };

    const data = res.data;
    { const r = refusalResult(data, `the ${name} audit module`); if (r) return { ...r, module: name }; }
    if (data && data.stop_reason === 'max_tokens') {
        return { ok: false, module: name, error: `The ${name} module hit its output limit before finishing.` };
    }
    const findings = extractToolInput(data, tool.name);
    if (findings === null) {
        return { ok: false, module: name, error: `The model did not return structured ${name} findings.` };
    }
    if (comparesSources) groundSourceChecks(findings, markdown, entries);
    return {
        ok: true,
        module: name,
        findings,
        model: (data && data.model) || model,
        usage: data && data.usage ? data.usage : undefined
    };
}

// ------------------------------------------------------------------
// Case-corpus synthesis — Phase 20.4
// (docs/CASE_SYNTHESIS_DESIGN.md). Map/reduce over a case's member
// articles. Gated by `caseSynthesis` AND `llmAssist` AND the key: a
// corpus run is N suggest passes' worth of spend. Returns RAW tool
// output — validation, grounding, and the human-accept firewall all
// stay portal-side (the SW stays thin, the lens/audit pattern).
// ------------------------------------------------------------------

// Both derived from the cap they guard (timeoutForBudget) rather than
// hand-set: a full-budget emission must be able to FINISH, or a raised
// cap just converts a token-cap failure into an AbortError — the trade
// JOURNAL 2026-07-18 warned about, and the drift that hand-set pairs
// invite. Neither call — nor the entity-page, hypothesis-edge, and
// claim-link passes that reuse the reduce bound — is bounded by the MV3
// lifetime: all run as JOBS (shared/llm-jobs.js — no held-open message,
// the worker heartbeats itself while a job runs, the result is persisted
// before any response hop), so this AbortController is the sole limiter.
const CORPUS_MAP_TIMEOUT_MS = timeoutForBudget(MAX_MAP_OUTPUT_TOKENS);
const CORPUS_REDUCE_TIMEOUT_MS = timeoutForBudget(MAX_REDUCE_OUTPUT_TOKENS);

/** Gating snapshot for the portal's "Analyze corpus" control. */
export async function getCorpusConfig() {
    await loadFlags();
    const model = await readModel();
    const provider = modelProvider(model, discoveredModels);
    const key = await readApiKey(provider);
    return { enabled: isEnabled('caseSynthesis') && isEnabled('llmAssist'), hasKey: key.length > 0, model, provider };
}

async function corpusGate() {
    await loadFlags();
    if (!isEnabled('caseSynthesis')) {
        return { error: 'Case synthesis is off. Enable it in Options → Advanced → Case synthesis.' };
    }
    return assistGate();
}

// UA.1 — the MAP pass alone gates on llmAssist + key, WITHOUT
// caseSynthesis: since the One Article Pass, the reader's Suggest
// serves its claim half from the article extract, so the map call is
// part of the same llmAssist surface as the suggest call it replaces —
// same article text, same destination, same click consent. The reduce
// and every other corpus pass keep the full corpusGate (they are the
// synthesis feature).
async function assistGate() {
    await loadFlags();
    if (!isEnabled('llmAssist')) {
        return { error: 'LLM assist is off. Enable it in Options → Advanced → LLM assist.' };
    }
    const model = await readModel();
    const provider = modelProvider(model, discoveredModels);
    const apiKey = await readApiKey(provider);
    if (!apiKey) {
        return { error: missingKeyError(provider) };
    }
    return { apiKey, model, provider };
}

/**
 * MAP: one member article → its position + load-bearing assertions.
 * Mirrors runAuditModulePass. Echoes `member_id` for the orchestrator.
 * Case-free since corpus-v7 (MA.5): the request carries no frame — the
 * extract is article-intrinsic and shared across cases/entity pages.
 *
 * @param {object} req { member_id, memberText, memberMeta? }
 */
export async function runCorpusMapPass(req = {}) {
    const gate = await assistGate();   // UA.1 — see assistGate: the map rides the Suggest surface
    if (gate.error) return { ok: false, member_id: req.member_id, error: gate.error };

    const memberText = String(req.memberText || '').slice(0, MAX_MEMBER_INPUT_CHARS);
    if (!memberText.trim()) return { ok: false, member_id: req.member_id, error: 'No article text to analyze.' };

    const model = await readModel();
    const tool = buildMapTool();
    const payload = {
        model,
        max_tokens: outputBudget(MAX_MAP_OUTPUT_TOKENS, model),
        system: buildMapSystemPrompt(),
        tools: [tool],
        messages: [{ role: 'user', content: buildMapUserPrompt({
            memberText, memberMeta: req.memberMeta || {}
        }) }]
    };

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), CORPUS_MAP_TIMEOUT_MS);
    let res;
    // SALVAGE, map only. The extract is a LIST of independent atoms, so
    // "the first N of them" is a true statement about the article — a
    // partial audit or brief would instead read as a complete judgment
    // and those passes keep the honest failure. A cut-off call is
    // otherwise a total loss: fully paid, unparseable, discarded.
    try {
        res = await postToolCall(payload, gate.apiKey, { signal: controller.signal, salvage: true });
    } finally { clearTimeout(timer); }
    if (!res.ok) return { ...res, member_id: req.member_id };

    let data = res.data;
    { const r = refusalResult(data, 'an extract for this article'); if (r) return { ...r, member_id: req.member_id }; }
    let extract = extractToolInput(data, tool.name);
    let cutShort = !!(data && data.stop_reason === 'max_tokens');
    let partial = cutShort || !!res.salvaged;
    if (extract === null) {
        return {
            ok: false, member_id: req.member_id,
            error: cutShort
                // Nothing survived the cut — the caps sit at the model
                // ceiling, so this means the article genuinely outruns
                // one call, not that a number needs nudging.
                ? 'The map call hit its output limit before a single complete assertion. This article is too long to atomize in one pass.'
                : 'The model did not return a structured extract.'
        };
    }

    // ONE shape-repair round — field-found 2026-08-25: six Suggest
    // failures in ~30 minutes ("$.position required field missing",
    // "$.entities expected array, got string"). Tool input schemas are
    // advisory to the model, and taking the first answer made the HUMAN
    // the retry loop — same content, same wrong shape, every click.
    // A complete-but-invalid extract goes back to the model ONCE as an
    // is_error tool_result naming the exact violations. Never on a
    // truncated/salvaged payload (that is the output ceiling — cause 1 —
    // and a retry would pay full price for the same cut), and never
    // more than once. The lossless double-encoding repair stays free:
    // validation probes the REPAIRED view, so only shapes repair cannot
    // fix reach the paid round.
    if (!partial) {
        const probe = validateCorpusExtract(repairCorpusExtract(extract).extract);
        if (!probe.ok) {
            const detail = shapeErrorText(probe.errors);
            Utils.log('Corpus map: invalid extract shape, one repair round:', detail);
            const toolUseBlock = ((data && data.content) || []).find(
                (b) => b && b.type === 'tool_use' && b.name === tool.name);
            // Continue the conversation that produced this answer — after
            // a follow-up turn it is longer than the first request, and
            // the answer's thinking blocks are tied to it.
            const retryPayload = {
                ...payload,
                messages: [
                    ...res.messages,
                    { role: 'assistant', content: data.content },
                    { role: 'user', content: [{
                        type: 'tool_result', tool_use_id: toolUseBlock ? toolUseBlock.id : '',
                        is_error: true,
                        content: `Schema validation failed: ${detail}. Call ${tool.name} again with the SAME `
                            + 'analysis in a valid shape: position is a REQUIRED object ({summary, side_label}); '
                            + 'key_assertions, entities, source_references and open_questions are ARRAYS of '
                            + 'objects per the schema — never strings or prose.'
                    }] }
                ]
            };
            const c2 = new AbortController();
            const t2 = setTimeout(() => c2.abort(), CORPUS_MAP_TIMEOUT_MS);
            let res2;
            try { res2 = await postToolCall(retryPayload, gate.apiKey, { signal: c2.signal, salvage: true }); }
            catch (_) { res2 = { ok: false }; }
            finally { clearTimeout(t2); }
            const data2 = res2 && res2.ok ? res2.data : null;
            const extract2 = data2 ? extractToolInput(data2, tool.name) : null;
            if (extract2 !== null) {
                const cut2 = !!(data2 && data2.stop_reason === 'max_tokens');
                const v2 = validateCorpusExtract(repairCorpusExtract(extract2).extract);
                if (v2.ok || cut2 || res2.salvaged) {
                    // Adopt the repaired answer (a cut-off repair rides
                    // through as partial — article-pass reads that as
                    // cause 1 exactly like a cut-off first answer).
                    data = data2; extract = extract2;
                    cutShort = cut2; partial = cut2 || !!res2.salvaged;
                } else {
                    return {
                        ok: false, member_id: req.member_id,
                        error: 'The model returned an extract X-Ray cannot use: '
                            + `${shapeErrorText(v2.errors)}. A repair round was already attempted.`
                    };
                }
            } else {
                return {
                    ok: false, member_id: req.member_id,
                    error: `The model returned an extract X-Ray cannot use: ${detail}. `
                        + 'A repair round was attempted and did not return a structured extract.'
                };
            }
        }
    }

    // Disclosed, never silent: `partial` rides to the caller so the
    // review surface can say the extract stops early rather than
    // presenting it as the whole article.
    return {
        ok: true, member_id: req.member_id, extract,
        partial,
        model: (data && data.model) || model,
        usage: data && data.usage
    };
}

/** Two violations, tersely — the model (and the toast) need WHICH
 *  fields, not the whole walk. Mirrors article-pass's describer. */
function shapeErrorText(errors) {
    const parts = (Array.isArray(errors) ? errors : []).slice(0, 2).map(
        (e) => (e && e.path && e.message) ? `${e.path} ${e.message}` : String((e && e.message) || e));
    return parts.length ? parts.join('; ') : 'no reason reported';
}

/**
 * REDUCE: the compact map extracts + the dossier digest → a case brief.
 * Single-shot (mirrors runAuditPass); returns the RAW brief tool input.
 *
 * @param {object} req { dossierDigest, extracts, caseName?, scopeQuestion? }
 */
export async function runCorpusReducePass(req = {}) {
    const gate = await corpusGate();
    if (gate.error) return { ok: false, error: gate.error };

    const extracts = Array.isArray(req.extracts) ? req.extracts : [];
    if (extracts.length === 0) return { ok: false, error: 'No article extracts to synthesize.' };

    const model = await readModel();
    const tool = buildReduceTool();
    const payload = {
        model,
        max_tokens: outputBudget(MAX_REDUCE_OUTPUT_TOKENS, model),
        system: buildReduceSystemPrompt({ caseName: req.caseName || '', scopeQuestion: req.scopeQuestion || '' }),
        tools: [tool],
        messages: [{ role: 'user', content: buildReduceUserPrompt({ dossierDigest: req.dossierDigest || '', extracts }) }]
    };

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), CORPUS_REDUCE_TIMEOUT_MS);
    let res;
    try { res = await postToolCall(payload, gate.apiKey, { signal: controller.signal }); }
    finally { clearTimeout(timer); }
    if (!res.ok) return res;

    const data = res.data;
    { const r = refusalResult(data, 'the corpus brief'); if (r) return r; }
    if (data && data.stop_reason === 'max_tokens') {
        return { ok: false, error: 'The synthesis hit its output limit before finishing.' };
    }
    const briefInput = extractToolInput(data, tool.name);
    if (briefInput === null) return { ok: false, error: 'The model did not return a structured brief.' };
    return { ok: true, briefInput, model: (data && data.model) || model, usage: data && data.usage };
}

/**
 * ENTITY PAGE — EP.2 (docs/ENTITY_PAGE_KICKOFF.md): one reduce-shaped
 * call over the entity digest + the member extracts, producing the
 * grounded page tool output. Same triple gate as the corpus passes
 * (the page IS the synthesis engine pointed at a subject — same spend
 * class, same consent). Returns the RAW tool input — validation,
 * key-claim subset filtering, grounding, and the human review all
 * stay portal-side (entity-page.js + the dossier view).
 *
 * @param {object} req { entityDigest, extracts, entityName?, entityType?, caseName?, scopeQuestion? }
 */
export async function runEntityPagePass(req = {}) {
    const gate = await corpusGate();
    if (gate.error) return { ok: false, error: gate.error };

    const extracts = Array.isArray(req.extracts) ? req.extracts : [];
    if (extracts.length === 0) return { ok: false, error: 'No article extracts to synthesize a page from.' };

    const model = await readModel();
    const tool = buildEntityPageTool();
    const payload = {
        model,
        max_tokens: outputBudget(MAX_ENTITY_PAGE_OUTPUT_TOKENS, model),
        system: buildEntityPageSystemPrompt({
            entityName: req.entityName || '', entityType: req.entityType || '',
            caseName: req.caseName || '', scopeQuestion: req.scopeQuestion || ''
        }),
        tools: [tool],
        messages: [{ role: 'user', content: buildEntityPageUserPrompt({
            entityDigest: req.entityDigest || '', extracts
        }) }]
    };

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), CORPUS_REDUCE_TIMEOUT_MS);
    let res;
    try { res = await postToolCall(payload, gate.apiKey, { signal: controller.signal }); }
    finally { clearTimeout(timer); }
    if (!res.ok) return res;

    const data = res.data;
    { const r = refusalResult(data, 'the entity page'); if (r) return r; }
    if (data && data.stop_reason === 'max_tokens') {
        return { ok: false, error: 'The page synthesis hit its output limit before finishing.' };
    }
    const pageInput = extractToolInput(data, tool.name);
    if (pageInput === null) return { ok: false, error: 'The model did not return a structured page.' };
    return { ok: true, pageInput, model: (data && data.model) || model, usage: data && data.usage };
}

/**
 * HYPOTHESIS EDGES — Phase 26 H.4: one reduce-shaped call over the
 * dossier digest + the hypothesis list, proposing claim→hypothesis
 * supports/undermines attachments. Same triple gate as the corpus
 * passes; returns the RAW tool input — validation, grounding, the
 * both-sides post-check, and the human-accept firewall all stay
 * portal-side (hypothesis-suggest.js).
 *
 * @param {object} req { dossierDigest, hypotheses, caseName?, scopeQuestion? }
 */
export async function runHypothesisEdgePass(req = {}) {
    const gate = await corpusGate();
    if (gate.error) return { ok: false, error: gate.error };

    const hypotheses = Array.isArray(req.hypotheses) ? req.hypotheses : [];
    if (hypotheses.length === 0) return { ok: false, error: 'No hypotheses to map edges onto.' };

    const model = await readModel();
    const tool = buildHypothesisEdgeTool();
    const payload = {
        model,
        max_tokens: outputBudget(MAX_HYPOTHESIS_EDGE_OUTPUT_TOKENS, model),
        system: buildHypothesisEdgeSystemPrompt({ caseName: req.caseName || '', scopeQuestion: req.scopeQuestion || '' }),
        tools: [tool],
        messages: [{ role: 'user', content: buildHypothesisEdgeUserPrompt({
            dossierDigest: req.dossierDigest || '', hypotheses
        }) }]
    };

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), CORPUS_REDUCE_TIMEOUT_MS);
    let res;
    try { res = await postToolCall(payload, gate.apiKey, { signal: controller.signal }); }
    finally { clearTimeout(timer); }
    if (!res.ok) return res;

    const data = res.data;
    { const r = refusalResult(data, 'hypothesis edge proposals'); if (r) return r; }
    if (data && data.stop_reason === 'max_tokens') {
        return { ok: false, error: 'The edge-suggestion call hit its output limit before finishing.' };
    }
    const edgesInput = extractToolInput(data, tool.name);
    if (edgesInput === null) return { ok: false, error: 'The model did not return structured edge proposals.' };
    return { ok: true, edgesInput, model: (data && data.model) || model, usage: data && data.usage };
}

/**
 * CLAIM LINKS — Phase 28.3: standalone cross-article relationship
 * suggestion, decoupled from the full synthesis. One reduce-shaped
 * call over the case's claims index (+ the already-linked list) — no
 * member texts, no map pass. Same triple gate; returns the RAW tool
 * input — validation, existing-pair filtering, and the human-accept
 * firewall all stay portal-side (links-block.js).
 *
 * @param {object} req { claims, existing, caseName?, scopeQuestion? }
 */
export async function runClaimLinksPass(req = {}) {
    const gate = await corpusGate();
    if (gate.error) return { ok: false, error: gate.error };

    const claims = Array.isArray(req.claims) ? req.claims : [];
    if (claims.length < 2) return { ok: false, error: 'Fewer than two claims — nothing to link.' };

    const model = gate.model;
    let body;
    if (req.investigation === true) {
        try { body = investigationPayload(req, gate); }
        catch (error) { return { ok: false, error: error.message }; }
    } else body = {
        system: buildClaimLinksSystemPrompt({ caseName: req.caseName || '', scopeQuestion: req.scopeQuestion || '' }),
        tools: [buildClaimLinksTool()],
        messages: [{ role: 'user', content: buildClaimLinksUserPrompt({
            claims, existing: Array.isArray(req.existing) ? req.existing : []
        }) }]
    };
    const [tool] = body.tools;
    const payload = { model, max_tokens: outputBudget(MAX_CLAIM_LINKS_OUTPUT_TOKENS, model), ...body };

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), CORPUS_REDUCE_TIMEOUT_MS);
    let res;
    try { res = await postToolCall(payload, gate.apiKey, { signal: controller.signal }); }
    finally { clearTimeout(timer); }
    if (!res.ok) return res;

    const data = res.data;
    { const r = refusalResult(data, 'claim relationship proposals'); if (r) return r; }
    if (data && data.stop_reason === 'max_tokens') {
        return { ok: false, error: 'The link-suggestion call hit its output limit before finishing.' };
    }
    const linksInput = extractToolInput(data, tool.name);
    if (linksInput === null) return { ok: false, error: 'The model did not return structured link proposals.' };
    return { ok: true, linksInput, model: (data && data.model) || model, usage: data && data.usage };
}

// ------------------------------------------------------------------
// AI vision pass — the "Describe images" surface
// ------------------------------------------------------------------

// One image, one caption, at most one page of transcription — a dense
// scanned magazine page runs ~3k output tokens, so the cap is pure
// headroom (unproduced tokens are never billed) and only exists so a
// full-page transcription can never be the thing that truncates.
const MAX_VISION_OUTPUT_TOKENS = 32768;
const VISION_TIMEOUT_MS = timeoutForBudget(MAX_VISION_OUTPUT_TOKENS);

/**
 * Non-secret gating snapshot for the reader's "Describe images"
 * control. NOT `getLlmConfig` — its `enabled` bit means `llmAssist`,
 * a different consent (the article TEXT leaving the device); this one
 * is `aiVision` (the article's IMAGES leaving the device). Same key.
 */
export async function getVisionConfig() {
    await loadFlags();
    const model = await readModel();
    const provider = modelProvider(model, discoveredModels);
    const key = await readApiKey(provider);
    return { enabled: isEnabled('aiVision'), hasKey: key.length > 0, model, provider };
}

/**
 * Describe ONE image: a factual caption always, a verbatim
 * transcription when the image carries legible text (the scanned-page
 * case). One image per call — the lens/audit-module topology: each
 * runtime message resets the MV3 idle timer, and a lost channel costs
 * one retryable image, never the run.
 *
 * Returns the RAW validated-shape result — the reader renders it for
 * per-image human Accept and owns the body merge (vision-notes.js);
 * nothing is saved or published here.
 *
 * @param {object} req
 * @param {string} req.imageBase64   API-ready bytes (vision-image.js)
 * @param {string} req.mediaType     one of VISION_MEDIA_TYPES
 * @param {string} [req.alt]
 * @param {string} [req.captionText]
 * @param {string} [req.articleTitle]
 * @param {string} [req.articleUrl]
 * @returns {Promise<{ok:true, model:string, result:object, usage?:object}
 *                  | {ok:false, error:string, status?:number, timeout?:boolean}>}
 */
export async function runVisionPass(req = {}) {
    await loadFlags();
    if (!isEnabled('aiVision')) {
        return { ok: false, error: 'AI vision is off. Enable it in Options → Advanced → AI vision.' };
    }
    const model = await readModel();
    const provider = modelProvider(model, discoveredModels);
    const apiKey = await readApiKey(provider);
    if (!apiKey) {
        return { ok: false, error: missingKeyError(provider) };
    }

    const imageBase64 = typeof req.imageBase64 === 'string' ? req.imageBase64 : '';
    if (!imageBase64) {
        return { ok: false, error: 'No image bytes to describe.' };
    }
    if (!VISION_MEDIA_TYPES.includes(req.mediaType)) {
        return { ok: false, error: `Unsupported image type: ${req.mediaType || '(none)'}.` };
    }

    const tool = buildVisionTool();
    const payload = {
        model,
        max_tokens: outputBudget(MAX_VISION_OUTPUT_TOKENS, model),
        system: buildVisionSystemPrompt(),
        tools: [tool],
        messages: [{ role: 'user', content: buildVisionUserContent({
            imageBase64, mediaType: req.mediaType,
            alt: req.alt || '', captionText: req.captionText || '',
            articleTitle: req.articleTitle || '', articleUrl: req.articleUrl || ''
        }) }]
    };

    // Size only — never the payload (it embeds the image).
    Utils.log('[X-Ray LLM] vision pass:', { model, mediaType: req.mediaType, b64chars: imageBase64.length });

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), VISION_TIMEOUT_MS);
    let res;
    try {
        res = await postToolCall(payload, apiKey, { signal: controller.signal });
    } finally {
        clearTimeout(timer);
    }
    if (!res.ok) return res;
    const data = res.data;

    { const r = refusalResult(data, 'a description of this image'); if (r) return r; }
    if (data && data.stop_reason === 'max_tokens') {
        return { ok: false, error: 'The model hit its output limit before finishing this image.' };
    }
    const input = extractToolInput(data, VISION_TOOL_NAME);
    if (input === null || typeof input.caption !== 'string' || !input.caption.trim()) {
        return { ok: false, error: 'The model did not return a structured image description. Try again.' };
    }

    const usedModel = (data && data.model) || model;
    return {
        ok: true,
        model: usedModel,
        prompt_version: VISION_PROMPT_VERSION,
        result: {
            content_kind: typeof input.content_kind === 'string' ? input.content_kind : 'other',
            caption: input.caption.trim(),
            transcription: typeof input.transcription === 'string' ? input.transcription.trim() : '',
            transcription_complete: input.transcription_complete !== false
        },
        usage: data && data.usage ? data.usage : undefined
    };
}

// ------------------------------------------------------------------
// Lens-reading pass — Phase 16.2
// (docs/MORAL_LENS_JURISDICTION_DESIGN.md §6, §7)
// ------------------------------------------------------------------

/**
 * Non-secret gating snapshot for the reader's lens control. NOT
 * `getLlmConfig` — its `enabled` bit means `llmAssist`, which is a
 * different consent gate; the lens is gated by `moralLens` (and the
 * same key).
 */
export async function getLensConfig() {
    await loadFlags();
    const model = await readModel();
    const provider = modelProvider(model, discoveredModels);
    const key = await readApiKey(provider);
    return { enabled: isEnabled('moralLens'), hasKey: key.length > 0, model, provider };
}

/** Coerce the reader-supplied claim set into the §7 target shape. */
function normalizeLensClaims(value) {
    if (!Array.isArray(value)) return { error: 'No claims selected for the lens pass.' };
    const claims = [];
    for (const c of value) {
        const id = c && typeof c.id === 'string' ? c.id.trim() : '';
        const text = c && typeof c.text === 'string' ? c.text.trim() : '';
        const type = c && c.type;
        if (!id || !text) return { error: 'Every lens claim needs an id and its verbatim text.' };
        if (!isValidLensAssertionType(type)) {
            return { error: `Invalid lens assertion type "${type}" for claim ${id} (expected one of ${LENS_ASSERTION_TYPES.join(', ')}).` };
        }
        claims.push({ id, text, type });
    }
    if (claims.length === 0) return { error: 'No claims selected for the lens pass.' };
    return { claims };
}

/**
 * Run ONE jurisdiction's lens reading (§6 call topology: the reader
 * sends one xray:lens:read message per empaneled jurisdiction, so
 * partial results render incrementally and each message resets the
 * MV3 idle timer).
 *
 * Gate order is load-bearing:
 *   1. the `moralLens` flag (independent of `llmAssist`),
 *   2. input shape,
 *   3. the PRE-FLIGHT REFUSALS (ungrounded jurisdiction, living-person
 *      guardrail) — before the key gate, so they are testable without
 *      a key and no network is reachable past them,
 *   4. the API key,
 *   5. the bounded network call.
 *
 * Never persists anything: the result is a derived view the reader
 * session-caches (lens-engine.js). Input truncation is surfaced in the
 * grounding report's truncation_flags — never silent (§6).
 *
 * @param {object} req
 * @param {string} req.jurisdictionId   registry id of the jurisdiction
 * @param {string} req.articleText      the target text (hashed as sent)
 * @param {string} [req.articleTitle]
 * @param {string} [req.articleUrl]
 * @param {Array<{id, text, type}>} req.claims  the code-side target set
 * @returns {Promise<{ok:true, model, reading, provenance, target, usage?}
 *                  | {ok:false, error, refused?:boolean, code?:string, status?:number}>}
 */
export async function runLensPass(req = {}) {
    await loadFlags();
    if (!isEnabled('moralLens')) {
        return { ok: false, error: 'Moral lens is off. Enable it in Options → Advanced → Moral lens.' };
    }

    const norm = normalizeLensClaims(req.claims);
    if (norm.error) return { ok: false, error: norm.error };
    const claims = norm.claims;

    const rawText = String(req.articleText || '');
    if (!rawText.trim()) {
        return { ok: false, error: 'No article text to read.' };
    }

    const jurisdictionId = String(req.jurisdictionId || '').trim();
    const jurisdiction = await JurisdictionModel.get(jurisdictionId);
    if (!jurisdiction) {
        return { ok: false, error: `Unknown jurisdiction: ${jurisdictionId || '(none)'} — author it in the registry first.` };
    }

    // Pre-flight hard stops — code, pre-call, BEFORE the key gate (§7).
    const refusal = lensPreflightRefusal(jurisdiction);
    if (refusal) {
        return { ok: false, refused: true, code: refusal.code, error: refusal.message };
    }

    const model = await readModel();
    const provider = modelProvider(model, discoveredModels);
    const apiKey = await readApiKey(provider);
    if (!apiKey) {
        return { ok: false, error: missingKeyError(provider) };
    }

    // The pinned input: the text actually sent, hashed as sent. A slice
    // is surfaced in the grounding report — never silent (§6).
    const sentText = rawText.slice(0, MAX_ARTICLE_CHARS);
    const truncationFlags = rawText.length > sentText.length
        ? [`article text truncated to ${MAX_ARTICLE_CHARS} of ${rawText.length} characters — readings cover the truncated text only`]
        : [];
    const contentHash = await articleHash(sentText);

    const tool = buildLensTool();
    const payload = {
        model,
        max_tokens: outputBudget(MAX_LENS_OUTPUT_TOKENS, model),
        system: buildLensSystemPrompt({
            jurisdiction,
            authorities: admissibleAuthorities(jurisdiction),
            living: treatAsLiving(jurisdiction)
        }),
        tools: [tool],
        messages: [{
            role: 'user',
            content: buildLensUserPrompt({
                articleText: sentText,
                articleTitle: req.articleTitle || '',
                articleUrl: req.articleUrl || '',
                claims
            })
        }]
    };

    Utils.log('[X-Ray LLM] lens pass:', { jurisdiction: jurisdictionId, model, claims: claims.length, chars: sentText.length });

    // Bounded call — a hung request must not disable the lens control.
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), LENS_TIMEOUT_MS);
    let res;
    try {
        res = await postToolCall(payload, apiKey, { signal: controller.signal });
    } finally {
        clearTimeout(timer);
    }
    if (!res.ok) {
        if (res.timeout) {
            return { ok: false, error: `The lens call for "${jurisdiction.display_name}" timed out. Try again, or select fewer claims.` };
        }
        return res;
    }
    const data = res.data;

    // A guardrail firing is its own state — never the generic
    // "Try again" (§6).
    if (data && data.stop_reason === 'refusal') {
        return {
            ok: false, refused: true, code: 'model-refusal',
            error: 'The model declined to produce this reading (a model-side safety guardrail, not a key or network problem). Try different claims or a different jurisdiction.'
        };
    }
    if (data && data.stop_reason === 'max_tokens') {
        return { ok: false, error: 'The model hit its output limit before finishing this reading. Select fewer claims and try again.' };
    }

    const toolInput = extractToolInput(data, LENS_TOOL_NAME);
    if (toolInput === null) {
        return { ok: false, error: 'The model did not return a structured reading for this jurisdiction. Run the pass again.' };
    }

    const usedModel = (data && data.model) || model;
    const { reading } = assembleJurisdictionReading({ jurisdiction, toolInput, claims, truncationFlags });

    Utils.log('[X-Ray LLM] lens readings:', reading.readings.length, 'valid,',
        reading.grounding.rejected_readings.length, 'rejected/absent');

    return {
        ok: true,
        model: usedModel,
        reading,
        provenance: { model: usedModel, prompt_version: LENS_PROMPT_VERSION, run_at: new Date().toISOString() },
        target: { content_hash: contentHash, truncated: truncationFlags.length > 0 },
        usage: data && data.usage ? data.usage : undefined
    };
}

// ------------------------------------------------------------------
// LLM extraction assist (Phase 18 C5 — COMPLEX_CONTENT_DESIGN.md §6)
// ------------------------------------------------------------------

// PDF vision over up to 100 pages is the slowest pass this client runs,
// and a 100-page transcription is genuinely large output — this is the
// pass most likely to want the whole budget.
const MAX_EXTRACT_OUTPUT_TOKENS = 64000;
const EXTRACT_TIMEOUT_MS = timeoutForBudget(MAX_EXTRACT_OUTPUT_TOKENS);

/**
 * One extraction pass over an archived PDF's bytes. RETURNS RAW SPANS —
 * the caller (the reader) runs the dual-substrate re-grounding in
 * shared/llm-extract.js, so the honesty mechanism is testable at the
 * seam that applies it and the SW stays a dumb pipe. Same consent gates
 * as every LLM pass; always an explicit user action upstream (the
 * "Reconstruct with LLM…" button — never automatic).
 *
 * @param {object} req
 * @param {string} req.pdfBase64            the document bytes, base64
 * @param {'structure'|'transcription'} req.mode
 * @returns {Promise<{ok:true, model:string, spans:Array, usage?:object}
 *                  | {ok:false, error:string, status?:number, timeout?:boolean}>}
 */
export async function runExtractPass(req = {}) {
    await loadFlags();
    if (!isEnabled('llmAssist')) {
        return { ok: false, error: 'LLM assist is off. Enable it in Options → Advanced → LLM assist.' };
    }
    const model = await readModel();
    const provider = modelProvider(model, discoveredModels);
    const apiKey = await readApiKey(provider);
    if (!apiKey) {
        return { ok: false, error: missingKeyError(provider) };
    }

    const pdfBase64 = typeof req.pdfBase64 === 'string' ? req.pdfBase64 : '';
    if (!pdfBase64) {
        return { ok: false, error: 'No document bytes to extract.' };
    }
    const mode = req.mode === 'transcription' ? 'transcription' : 'structure';

    const payload = {
        model,
        max_tokens: outputBudget(MAX_EXTRACT_OUTPUT_TOKENS, model),
        system: buildExtractSystemPrompt(mode),
        tools: [buildExtractTool()],
        messages: [{ role: 'user', content: buildExtractUserContent(pdfBase64) }]
    };

    // Size only — never the payload (it embeds the whole document).
    Utils.log('[X-Ray LLM] extract pass:', { model, mode, b64chars: pdfBase64.length });

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), EXTRACT_TIMEOUT_MS);
    let res;
    try {
        res = await postToolCall(payload, apiKey, { signal: controller.signal });
    } finally {
        clearTimeout(timer);
    }
    if (!res.ok) return res;
    const data = res.data;

    if (data && data.stop_reason === 'max_tokens') {
        return { ok: false, error: 'The model hit its output limit before finishing the document. This document is too long for a single extraction pass.' };
    }
    const toolInput = extractToolInput(data, EXTRACT_TOOL_NAME);
    if (toolInput === null || !Array.isArray(toolInput.spans)) {
        return { ok: false, error: 'The model did not return structured spans. Try again.' };
    }

    const usedModel = (data && data.model) || model;
    Utils.log('[X-Ray LLM] extract spans:', toolInput.spans.length);
    return {
        ok: true,
        model: usedModel,
        spans: toolInput.spans,
        usage: data && data.usage ? data.usage : undefined
    };
}

// ------------------------------------------------------------------
// Grounded Local RAG synthesis pass (runs via xray:llm:job:* `rag-answer`)
// ------------------------------------------------------------------

const RAG_ANSWER_TIMEOUT_MS = timeoutForBudget(MAX_RAG_OUTPUT_TOKENS);

/**
 * Synthesize a grounded, cited answer strictly from user-selected
 * retrieved passages. Works identically across Anthropic, OpenAI
 * (/v1/responses), and Google Gemini via `postToolCall`. Returns the
 * RAW tool input; validation and quote re-grounding run page-side.
 *
 * @param {object} req  { query, passages }
 */
export async function runRagAnswerPass(req = {}) {
    await loadFlags();
    if (!isEnabled('llmAssist')) {
        return { ok: false, error: 'LLM assist is off. Enable it in Options → Advanced → LLM assist.' };
    }
    const model = await readModel();
    const provider = modelProvider(model, discoveredModels);
    const apiKey = await readApiKey(provider);
    if (!apiKey) {
        return { ok: false, error: missingKeyError(provider) };
    }

    const query = typeof req.query === 'string' ? req.query.trim() : '';
    const passages = Array.isArray(req.passages) ? req.passages : [];
    if (!query) return { ok: false, error: 'Enter a question to synthesize.' };
    if (passages.length === 0) return { ok: false, error: 'Select at least one retrieved passage to synthesize.' };

    const tool = buildRagAnswerTool();
    const payload = {
        model,
        max_tokens: outputBudget(MAX_RAG_OUTPUT_TOKENS, model),
        system: buildRagAnswerSystemPrompt(),
        tools: [tool],
        messages: [{ role: 'user', content: buildRagAnswerUserPrompt({ query, passages }) }]
    };

    Utils.log('[X-Ray LLM] rag-answer pass:', { model, passages: passages.length });

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), RAG_ANSWER_TIMEOUT_MS);
    let res;
    try { res = await postToolCall(payload, apiKey, { signal: controller.signal }); }
    finally { clearTimeout(timer); }
    if (!res.ok) return res;

    const data = res.data;
    { const r = refusalResult(data, 'the RAG synthesis'); if (r) return r; }
    if (data && data.stop_reason === 'max_tokens') {
        return { ok: false, error: 'The RAG synthesis hit its output limit before finishing. Select fewer passages and try again.' };
    }
    const answerInput = extractToolInput(data, RAG_ANSWER_TOOL_NAME);
    if (answerInput === null) {
        return { ok: false, error: 'The model did not return a structured RAG answer. Try again.' };
    }
    return {
        ok: true,
        answerInput,
        model: (data && data.model) || model,
        usage: data && data.usage ? data.usage : undefined
    };
}

const QUOTE_EXTRACT_TIMEOUT_MS = timeoutForBudget(MAX_QUOTE_EXTRACT_OUTPUT_TOKENS);

/**
 * Extract standalone attributed quotes (`kind 30073`) from a captured
 * article or transcript. Returns RAW tool input; page validates and
 * re-grounds every verbatim span via `validateAndGroundExtractedQuotes`.
 */
export async function runQuoteExtractPass(req = {}) {
    await loadFlags();
    if (!isEnabled('llmAssist')) {
        return { ok: false, error: 'LLM assist is off. Enable it in Options → Advanced → LLM assist.' };
    }
    const model = await readModel();
    const provider = modelProvider(model, discoveredModels);
    const apiKey = await readApiKey(provider);
    if (!apiKey) {
        return { ok: false, error: missingKeyError(provider) };
    }

    const bodyText = typeof req.bodyText === 'string' ? req.bodyText.trim() : '';
    if (!bodyText) return { ok: false, error: 'No capture text available for quote extraction.' };

    const tool = buildQuoteExtractTool();
    const payload = {
        model,
        max_tokens: outputBudget(MAX_QUOTE_EXTRACT_OUTPUT_TOKENS, model),
        system: buildQuoteExtractSystemPrompt(),
        tools: [tool],
        messages: [{
            role: 'user',
            content: buildQuoteExtractUserPrompt({
                title: req.title || '',
                author: req.author || '',
                url: req.url || '',
                bodyText,
                jevCandidates: Array.isArray(req.jevCandidates) ? req.jevCandidates : []
            })
        }]
    };

    Utils.log('[X-Ray LLM] quote-extract pass:', { model, chars: bodyText.length });

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), QUOTE_EXTRACT_TIMEOUT_MS);
    let res;
    try { res = await postToolCall(payload, apiKey, { signal: controller.signal }); }
    finally { clearTimeout(timer); }
    if (!res.ok) return res;

    const data = res.data;
    { const r = refusalResult(data, 'the attributed quotes'); if (r) return r; }
    if (data && data.stop_reason === 'max_tokens') {
        return { ok: false, error: 'Quote extraction hit its output limit before completing. Try a shorter capture.' };
    }
    const quotesInput = extractToolInput(data, QUOTE_EXTRACT_TOOL_NAME);
    if (quotesInput === null) {
        return { ok: false, error: 'The model did not return structured quotes. Try again.' };
    }
    return {
        ok: true,
        quotesInput,
        model: (data && data.model) || model,
        usage: data && data.usage ? data.usage : undefined
    };
}

const QUESTION_EXTRACT_TIMEOUT_MS = timeoutForBudget(MAX_QUESTION_EXTRACT_OUTPUT_TOKENS);

/**
 * Extract substantive captured questions (`kind 30072`) preserving both
 * verbatim wording and generalized canonical FAQ phrasing.
 */
export async function runQuestionExtractPass(req = {}) {
    await loadFlags();
    if (!isEnabled('llmAssist')) {
        return { ok: false, error: 'LLM assist is off. Enable it in Options → Advanced → LLM assist.' };
    }
    const model = await readModel();
    const provider = modelProvider(model, discoveredModels);
    const apiKey = await readApiKey(provider);
    if (!apiKey) {
        return { ok: false, error: missingKeyError(provider) };
    }

    const bodyText = typeof req.bodyText === 'string' ? req.bodyText.trim() : '';
    const commentsText = typeof req.commentsText === 'string' ? req.commentsText.trim() : '';
    if (!bodyText && !commentsText) return { ok: false, error: 'No capture text or comments available for question extraction.' };

    const tool = buildQuestionExtractTool();
    const payload = {
        model,
        max_tokens: outputBudget(MAX_QUESTION_EXTRACT_OUTPUT_TOKENS, model),
        system: buildQuestionExtractSystemPrompt(),
        tools: [tool],
        messages: [{
            role: 'user',
            content: buildQuestionExtractUserPrompt({
                title: req.title || '',
                author: req.author || '',
                url: req.url || '',
                bodyText,
                commentsText,
                jevCandidates: Array.isArray(req.jevCandidates) ? req.jevCandidates : []
            })
        }]
    };

    Utils.log('[X-Ray LLM] question-extract pass:', { model, chars: bodyText.length + commentsText.length });

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), QUESTION_EXTRACT_TIMEOUT_MS);
    let res;
    try { res = await postToolCall(payload, apiKey, { signal: controller.signal }); }
    finally { clearTimeout(timer); }
    if (!res.ok) return res;

    const data = res.data;
    { const r = refusalResult(data, 'the captured questions'); if (r) return r; }
    if (data && data.stop_reason === 'max_tokens') {
        return { ok: false, error: 'Question extraction hit its output limit before completing. Try a shorter capture.' };
    }
    const questionsInput = extractToolInput(data, QUESTION_EXTRACT_TOOL_NAME);
    if (questionsInput === null) {
        return { ok: false, error: 'The model did not return structured questions. Try again.' };
    }
    return {
        ok: true,
        questionsInput,
        model: (data && data.model) || model,
        usage: data && data.usage ? data.usage : undefined
    };
}

const FACTS_DEFS_TIMEOUT_MS = timeoutForBudget(MAX_FACTS_DEFS_OUTPUT_TOKENS);

/**
 * Extract structured quantitative data points and explicit term definitions
 * from a captured article or transcript. Returns RAW tool input; page
 * validates and grounds every quote via `validateAndGroundFactsDefinitions`.
 */
export async function runFactsDefinitionsPass(req = {}) {
    await loadFlags();
    if (!isEnabled('llmAssist')) {
        return { ok: false, error: 'LLM assist is off. Enable it in Options → Advanced → LLM assist.' };
    }
    const model = await readModel();
    const provider = modelProvider(model, discoveredModels);
    const apiKey = await readApiKey(provider);
    if (!apiKey) {
        return { ok: false, error: missingKeyError(provider) };
    }

    const bodyText = typeof req.bodyText === 'string' ? req.bodyText.trim() : '';
    if (!bodyText) return { ok: false, error: 'No capture text available for facts & definitions extraction.' };

    const tool = buildFactsDefinitionsTool();
    const payload = {
        model,
        max_tokens: outputBudget(MAX_FACTS_DEFS_OUTPUT_TOKENS, model),
        system: buildFactsDefinitionsSystemPrompt(),
        tools: [tool],
        messages: [{
            role: 'user',
            content: buildFactsDefinitionsUserPrompt({
                title: req.title || '',
                author: req.author || '',
                url: req.url || '',
                bodyText
            })
        }]
    };

    Utils.log('[X-Ray LLM] facts-definitions pass:', { model, chars: bodyText.length });

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), FACTS_DEFS_TIMEOUT_MS);
    let res;
    try { res = await postToolCall(payload, apiKey, { signal: controller.signal }); }
    finally { clearTimeout(timer); }
    if (!res.ok) return res;

    const data = res.data;
    { const r = refusalResult(data, 'the structured data points and definitions'); if (r) return r; }
    if (data && data.stop_reason === 'max_tokens') {
        return { ok: false, error: 'Facts & definitions extraction hit its output limit before completing. Try a shorter capture.' };
    }
    const factsInput = extractToolInput(data, FACTS_DEFS_TOOL_NAME);
    if (factsInput === null) {
        return { ok: false, error: 'The model did not return structured data points and definitions. Try again.' };
    }
    return {
        ok: true,
        factsInput,
        model: (data && data.model) || model,
        usage: data && data.usage ? data.usage : undefined
    };
}
