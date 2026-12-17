// Standards: archival — docs/DISCIPLINES.md §12.
// LLM-assist configuration — Phase 14.5, slimmed by UA.3
// (docs/PHASE_14_5_LLM_ASSIST_KICKOFF.md,
// docs/UNIFIED_ARTICLE_PASS_KICKOFF.md).
//
// PURE module: no network, no chrome, no DOM. What remains after the
// UA.3 retirement of the standalone suggest pass: the model roster the
// Options picker offers, the LLM storage keys, the Anthropic API
// surface constants, the suggestable entity-type subset, and the
// per-kind Suggest preference (which now gates what the reader DERIVES
// from the article extract, not a prompt). The extraction prompt
// surface lives in corpus-prompts.js (the one article pass).

import { ENTITY_TYPES } from './entity-model.js';

// The entity types the MODEL may propose. A `case` is the RESEARCHER's
// investigation workspace — authored fields only (entity-field-schemas.js),
// never a thing named inside an article — so the model is structurally
// unable to mint one; humans create cases in the side panel, which
// remains the only path. Papers, lawsuits, books, products type as
// `thing`. (ENTITY_TYPES itself is untouched: it is wire-visible via
// the kind-0 `about` parse in adopt-entity.js and must keep `case`.)
export const SUGGESTABLE_ENTITY_TYPES = Object.freeze(
    ENTITY_TYPES.filter((t) => t !== 'case'));

// ------------------------------------------------------------------
// Model roster — exact ids only (no date suffixes). Default to the
// latest capable Claude; the Options picker renders these.
// ------------------------------------------------------------------

// Ordered most-capable-first; the Options picker renders this verbatim.
// Adding a model is this line, with its `force_tool` answer — every
// caller resolves through resolveModel(), and the corpus/lens/audit
// passes all read the user's stored choice. Cost note (per MTok in/out,
// Anthropic's list as of 2026-09-25): Fable 5.1 and Fable 5 $10/$50 ·
// Opus 5 and Opus 4.8 $5/$25 · Opus 5.5 $4/$20 · Sonnet 5.5 and
// Sonnet 5 $2/$10 · Sonnet 4.6 $3/$15 · Haiku 4.5 $1/$5.
//
// THINKING BUDGET (2026-08-12): every pass omits the `thinking` param,
// and what that means now varies by model — on Opus 4.8/4.7 it means
// no thinking, but on Opus 5, Sonnet 5, and Fable 5 adaptive thinking
// is ON and its tokens share the pass's `max_tokens`. That is why
// MAX_REDUCE_OUTPUT_TOKENS is 32768 (JOURNAL 2026-07-18); the 8192-cap
// passes (map, lens, audit module, vision, forensic, links) have not
// been re-measured against a thinking-on default. Fable 5.1, Opus 5.5
// and Sonnet 5.5 have adaptive thinking on by default too (on Fable
// 5.1 and Opus 5.5 it cannot be turned off), and no pass sets
// `effort`: Opus 5.5's default is `medium`, one step below Opus 5's
// `high` (JOURNAL 2026-09-29).
//
// `max_output` is the model's HARD per-response ceiling — sending a
// larger `max_tokens` is a 400, so every pass clamps to it
// (modelOutputCeiling). It is not a spend estimate: `max_tokens` is a
// ceiling, never a target, and unproduced tokens are never billed. That
// asymmetry is why the pass caps should sit HIGH — the only real cost of
// headroom is how long a call may run, which the timeouts own.
//
// `force_tool` says whether a pass may FORCE its one tool on the model
// (`tool_choice: {type: 'tool'}`, what every pass sent before 2026-09).
// Fable 5.1, Opus 5.5 and Sonnet 5.5 reject that with a 400; they, and
// any id missing from this list, get `auto` plus a system line naming
// the tool instead (withToolChoice below; JOURNAL 2026-09-29).
export const LLM_PROVIDER_LABELS = Object.freeze({
    anthropic: 'Anthropic',
    openai: 'OpenAI',
    gemini: 'Google Gemini'
});

export const LLM_MODELS = Object.freeze([
    // Anthropic (Claude)
    { id: 'claude-fable-5-2',  provider: 'anthropic', latest: true,  max_output: 128000, force_tool: false, label: 'Claude Fable 5.2 (most capable — highest cost)' },
    { id: 'claude-fable-5-1',  provider: 'anthropic', latest: false, max_output: 128000, force_tool: false, label: 'Claude Fable 5.1' },
    { id: 'claude-fable-5',    provider: 'anthropic', latest: false, max_output: 128000, force_tool: true,  label: 'Claude Fable 5' },
    { id: 'claude-opus-5-5',   provider: 'anthropic', latest: true,  max_output: 128000, force_tool: false, label: 'Claude Opus 5.5' },
    { id: 'claude-opus-5',     provider: 'anthropic', latest: false, max_output: 128000, force_tool: true,  label: 'Claude Opus 5' },
    { id: 'claude-opus-4-8',   provider: 'anthropic', latest: false, max_output: 128000, force_tool: true,  label: 'Claude Opus 4.8' },
    { id: 'claude-opus-4-7',   provider: 'anthropic', latest: false, max_output: 128000, force_tool: true,  label: 'Claude Opus 4.7' },
    { id: 'claude-sonnet-5-5', provider: 'anthropic', latest: true,  max_output: 128000, force_tool: false, label: 'Claude Sonnet 5.5' },
    { id: 'claude-sonnet-5',   provider: 'anthropic', latest: false, max_output: 128000, force_tool: true,  label: 'Claude Sonnet 5 (near-Opus quality, Sonnet cost)' },
    { id: 'claude-sonnet-4-6', provider: 'anthropic', latest: false, max_output: 128000, force_tool: true,  label: 'Claude Sonnet 4.6 (balanced)' },
    { id: 'claude-haiku-5-5',  provider: 'anthropic', latest: true,  max_output: 128000, force_tool: false, label: 'Claude Haiku 5.5 (fastest / cheapest)' },
    { id: 'claude-haiku-4-5',  provider: 'anthropic', latest: false, max_output:  64000, force_tool: true,  label: 'Claude Haiku 4.5' },
    // OpenAI
    { id: 'gpt-6.3-astra',     provider: 'openai',    latest: true,  max_output: 128000, force_tool: true,  label: 'GPT-6.3 Astra (OpenAI flagship)' },
    { id: 'gpt-6.2-sol',       provider: 'openai',    latest: true,  max_output: 128000, force_tool: true,  label: 'GPT-6.2 Sol (balanced)' },
    { id: 'gpt-6.1-sol',       provider: 'openai',    latest: false, max_output: 128000, force_tool: true,  label: 'GPT-6.1 Sol' },
    { id: 'gpt-6.1-terra',     provider: 'openai',    latest: true,  max_output: 128000, force_tool: true,  label: 'GPT-6.1 Terra (visual reasoning)' },
    { id: 'gpt-6-luna',        provider: 'openai',    latest: true,  max_output: 128000, force_tool: true,  label: 'GPT-6 Luna (fast / cost-efficient)' },
    { id: 'gpt-5.4',           provider: 'openai',    latest: false, max_output: 128000, force_tool: true,  label: 'GPT-5.4' },
    { id: 'gpt-5.4-mini',      provider: 'openai',    latest: false, max_output: 128000, force_tool: true,  label: 'GPT-5.4 mini' },
    { id: 'gpt-5.4-nano',      provider: 'openai',    latest: false, max_output: 128000, force_tool: true,  label: 'GPT-5.4 nano' },
    { id: 'gpt-5.2',           provider: 'openai',    latest: false, max_output: 128000, force_tool: true,  label: 'GPT-5.2' },
    { id: 'gpt-5',             provider: 'openai',    latest: false, max_output: 128000, force_tool: true,  label: 'GPT-5' },
    { id: 'gpt-5-mini',        provider: 'openai',    latest: false, max_output: 128000, force_tool: true,  label: 'GPT-5 mini' },
    { id: 'gpt-5-nano',        provider: 'openai',    latest: false, max_output: 128000, force_tool: true,  label: 'GPT-5 nano' },
    { id: 'o3',                provider: 'openai',    latest: false, max_output: 100000, force_tool: true,  label: 'OpenAI o3 (deep reasoning)' },
    { id: 'o4-mini',           provider: 'openai',    latest: false, max_output: 100000, force_tool: true,  label: 'OpenAI o4-mini (fast reasoning)' },
    // Google Gemini
    { id: 'gemini-4-carbon',       provider: 'gemini', latest: true,  max_output: 65536, force_tool: true,  label: 'Gemini 4 Carbon (most capable)' },
    { id: 'gemini-4-neon',         provider: 'gemini', latest: true,  max_output: 65536, force_tool: true,  label: 'Gemini 4 Neon (flagship reasoning)' },
    { id: 'gemini-4-hydrogen',     provider: 'gemini', latest: true,  max_output: 65536, force_tool: true,  label: 'Gemini 4 Hydrogen (fast / cost-efficient)' },
    { id: 'gemini-2.5-pro',        provider: 'gemini', latest: false, max_output: 65536, force_tool: true,  label: 'Gemini 2.5 Pro' },
    { id: 'gemini-2.5-flash',      provider: 'gemini', latest: false, max_output: 65536, force_tool: true,  label: 'Gemini 2.5 Flash' },
    { id: 'gemini-2.5-flash-lite', provider: 'gemini', latest: false, max_output: 65536, force_tool: true,  label: 'Gemini 2.5 Flash-Lite' }
]);

// The lowest ceiling in the roster — the largest `max_tokens` that is
// valid on EVERY offered model. A pass cap at or below this can never
// 400 on a model switch.
export const SAFE_OUTPUT_CEILING = 64000;

/**
 * The model's hard output ceiling, for clamping a pass's `max_tokens`.
 * A model found through the Models API (`discovered`, newerThanRoster
 * below) answers with the ceiling the API reported for it. Unknown ids
 * fall back to the safe floor rather than the optimistic 128k:
 * over-asking is a 400 that kills the call, under-asking only risks a
 * truncation the caller already reports honestly.
 */
export function modelOutputCeiling(id, discovered = []) {
    const m = LLM_MODELS.find((x) => x.id === id) || discovered.find((x) => x.id === id);
    return (m && m.max_output) || SAFE_OUTPUT_CEILING;
}

/** A pass's `max_tokens`: what it asks for, clamped to what the model allows. */
export function outputBudget(passCap, modelId, discovered = []) {
    return Math.min(passCap, modelOutputCeiling(modelId, discovered));
}

// Sonnet 5, not the top of the roster — a deliberate departure from
// "the latest capable Claude". The default has to be right for the
// DOMINANT workload, and that is now long-form: at the 400k map bound a
// four-hour transcript is ~63k INPUT tokens against ~20k output, so
// input price dominates the pass and Sonnet 5's $3/MTok against Opus
// 5's $5 (2026-08 prices) is where the saving actually lands (~$0.50
// vs ~$0.80 per episode). Sonnet 5 is near-Opus on exactly this shape of work —
// extraction against a supplied text, not open-ended reasoning. Opus 5
// and Fable 5 stay one click away for the passes that earn them
// (corpus reduce, forensic, lens). Only unset/unknown stored values
// land here; a user who has already picked a model keeps it.
export const DEFAULT_LLM_MODEL = 'claude-sonnet-5';

// Dedicated chrome.storage.local keys. The API key is a SECRET (its own
// key, never `preferences`, never exported, never logged); the model is
// a plain preference. Defined here (pure module) so the Options page and
// the SW client share them without the page importing the fetch client.
export const LLM_KEY_STORAGE        = 'xray:llm:key';
export const LLM_OPENAI_KEY_STORAGE = 'xray:llm:openai_key';
export const LLM_GEMINI_KEY_STORAGE = 'xray:llm:gemini_key';
export const LLM_MODEL_STORAGE      = 'xray:llm:model';

/** Resolve which API provider owns a model id ('anthropic' | 'openai' | 'gemini'). */
export function modelProvider(id, discovered = []) {
    const m = LLM_MODELS.find((x) => x.id === id)
        || (Array.isArray(discovered) ? discovered.find((x) => x.id === id) : null);
    if (m && m.provider) return m.provider;
    if (typeof id === 'string') {
        if (/^(?:gpt-|o[134](?:-|$)|chatgpt-)/.test(id)) return 'openai';
        if (/^gemini-/.test(id)) return 'gemini';
    }
    return 'anthropic';
}

/** Storage key holding the API secret for a given provider. */
export function keyStorageForProvider(provider) {
    if (provider === 'openai') return LLM_OPENAI_KEY_STORAGE;
    if (provider === 'gemini') return LLM_GEMINI_KEY_STORAGE;
    return LLM_KEY_STORAGE;
}

export function isKnownModel(id) {
    return LLM_MODELS.some((m) => m.id === id);
}

/**
 * Map an arbitrary stored value to a real model id (defaulting). A
 * discovered model counts only while the account still lists it.
 */
export function resolveModel(id, discovered = []) {
    return (isKnownModel(id) || discovered.some((m) => m.id === id)) ? id : DEFAULT_LLM_MODEL;
}

// ------------------------------------------------------------------
// Newer models from the user's own Anthropic account (JOURNAL
// 2026-09-29). The Models API lists what the saved key can call; a
// model the roster has not caught up with is offered in the picker
// under "Newer — not yet verified with X-Ray", and every pass can run
// on it — on `auto` tool choice, since modelForcesTool answers false
// for any id the roster does not list.
// ------------------------------------------------------------------

// The date the roster was last brought up to date. Only a listed model
// CREATED AFTER it counts as newer, so the older models the roster
// leaves out on purpose stay out. Bump it with the roster; forgetting
// only means a model the roster skipped keeps showing as newer.
export const ROSTER_AS_OF = '2026-09-25';

// Raw chrome.storage.local, like the model preference: the worker
// writes it after each refresh and resolves the stored choice against
// it. Derived from ONE key's account, so no backup carries it.
export const LLM_DISCOVERED_MODELS_STORAGE = 'xray:llm:discovered_models';

const MAX_DISCOVERED_MODELS = 10;
const MAX_MODEL_LABEL = 80;
// The id goes back to the provider as `model` and the label into the
// Options page, so both are checked, never trusted.
const MODEL_ID_RX = /^claude-[a-z0-9]+(?:-[a-z0-9]+)*$/;
const OPENAI_MODEL_ID_RX = /^(?:gpt-[4-9](?:[.-][a-z0-9]+)*|o[3-9](?:-[a-z0-9]+)*)$/;
const OPENAI_SKIP_RX = /(?:realtime|audio|transcribe|tts|search|image|embedding|moderation|instruct|codex)/;
const GEMINI_MODEL_ID_RX = /^gemini-(?:2\.5|[3-9])(?:[.-][a-z0-9]+)*$/;
const GEMINI_SKIP_RX = /(?:tts|image|embedding|robotics|computer-use|live|aqa|vision)/;

/**
 * A Models API listing (its `data` array) → the models newer than the
 * roster, newest first, at most ten, in the roster's shape:
 * `{ id, label, created_at, max_output?, provider? }`. It also accepts
 * its own output (including OpenAI / Gemini entries) and returns it
 * unchanged, so the stored list re-reads through it as itself.
 */
export function newerThanRoster(listed) {
    if (!Array.isArray(listed)) return [];
    const asOf = Date.parse(ROSTER_AS_OF);
    const byId = new Map();
    for (const m of listed) {
        const id = m && typeof m.id === 'string' ? m.id : '';
        if (!id || isKnownModel(id) || byId.has(id)) continue;
        const prov = (m && (m.provider === 'openai' || m.provider === 'gemini')) ? m.provider : 'anthropic';
        if (prov === 'anthropic') {
            if (!MODEL_ID_RX.test(id)) continue;
            const created = Date.parse(m.created_at);
            if (!(created > asOf)) continue;
            const name = typeof m.label === 'string' ? m.label : m.display_name;
            const max = m.max_output !== undefined ? m.max_output : m.max_tokens;
            byId.set(id, {
                id,
                label: typeof name === 'string' && name.trim() ? name.trim().slice(0, MAX_MODEL_LABEL) : id,
                created_at: new Date(created).toISOString(),
                ...(Number.isInteger(max) && max > 0 ? { max_output: max } : {})
            });
        } else if (prov === 'openai') {
            if (!OPENAI_MODEL_ID_RX.test(id) || OPENAI_SKIP_RX.test(id)) continue;
            const created = Date.parse(m.created_at);
            if (!(created > asOf)) continue;
            const name = typeof m.label === 'string' && m.label.trim() ? m.label.trim().slice(0, MAX_MODEL_LABEL) : id;
            const max = m.max_output;
            byId.set(id, {
                id,
                provider: 'openai',
                label: name,
                created_at: new Date(created).toISOString(),
                ...(Number.isInteger(max) && max > 0 ? { max_output: max } : {})
            });
        } else if (prov === 'gemini') {
            if (!GEMINI_MODEL_ID_RX.test(id) || GEMINI_SKIP_RX.test(id)) continue;
            const name = typeof m.label === 'string' && m.label.trim() ? m.label.trim().slice(0, MAX_MODEL_LABEL) : id;
            const max = m.max_output;
            byId.set(id, {
                id,
                provider: 'gemini',
                label: name,
                ...(Number.isInteger(max) && max > 0 ? { max_output: max } : {})
            });
        }
    }
    const anthropic = [...byId.values()].filter((m) => !m.provider)
        .sort((a, b) => b.created_at.localeCompare(a.created_at))
        .slice(0, MAX_DISCOVERED_MODELS);
    const openai = [...byId.values()].filter((m) => m.provider === 'openai')
        .sort((a, b) => b.created_at.localeCompare(a.created_at))
        .slice(0, MAX_DISCOVERED_MODELS);
    const gemini = [...byId.values()].filter((m) => m.provider === 'gemini')
        .sort((a, b) => b.id.localeCompare(a.id))
        .slice(0, MAX_DISCOVERED_MODELS);
    return [...anthropic, ...openai, ...gemini];
}

/**
 * Filter an OpenAI GET /v1/models `data` array to chat/reasoning models
 * newer than ROSTER_AS_OF and not already in the built-in roster.
 */
export function newerOpenAiModels(listed) {
    if (!Array.isArray(listed)) return [];
    const asOf = Date.parse(ROSTER_AS_OF);
    const byId = new Map();
    for (const m of listed) {
        const id = m && typeof m.id === 'string' ? m.id : '';
        if (!OPENAI_MODEL_ID_RX.test(id) || OPENAI_SKIP_RX.test(id) || isKnownModel(id) || byId.has(id)) continue;
        const createdMs = typeof m.created === 'number' ? m.created * 1000 : Date.parse(m.created_at);
        if (!(createdMs > asOf)) continue;
        byId.set(id, {
            id,
            provider: 'openai',
            label: id.slice(0, MAX_MODEL_LABEL),
            created_at: new Date(createdMs).toISOString()
        });
    }
    return [...byId.values()]
        .sort((a, b) => b.created_at.localeCompare(a.created_at))
        .slice(0, MAX_DISCOVERED_MODELS);
}

/**
 * Filter a Gemini GET /v1beta/models `models` array to generateContent
 * models (Gemini 2.5+) not already in the built-in roster.
 */
export function newerGeminiModels(listed) {
    if (!Array.isArray(listed)) return [];
    const byId = new Map();
    for (const m of listed) {
        const rawName = m && typeof m.name === 'string' ? m.name : '';
        const id = rawName.startsWith('models/') ? rawName.slice(7) : rawName;
        if (!GEMINI_MODEL_ID_RX.test(id) || GEMINI_SKIP_RX.test(id) || isKnownModel(id) || byId.has(id)) continue;
        const methods = Array.isArray(m.supportedGenerationMethods) ? m.supportedGenerationMethods : [];
        if (!methods.includes('generateContent')) continue;
        const name = typeof m.displayName === 'string' && m.displayName.trim()
            ? m.displayName.trim().slice(0, MAX_MODEL_LABEL)
            : id;
        const max = m.outputTokenLimit;
        byId.set(id, {
            id,
            provider: 'gemini',
            label: name,
            ...(Number.isInteger(max) && max > 0 ? { max_output: max } : {})
        });
    }
    return [...byId.values()]
        .sort((a, b) => b.id.localeCompare(a.id))
        .slice(0, MAX_DISCOVERED_MODELS);
}

/**
 * Whether a pass may force its tool on this model. Only a roster line
 * that says so: an id the roster does not list gets `auto`, which every
 * model accepts, rather than a forced tool the newest models reject.
 */
export function modelForcesTool(id) {
    const m = LLM_MODELS.find((x) => x.id === id);
    return !!(m && m.force_tool === true);
}

/**
 * Require a one-tool pass's tool in the way `payload.model` accepts.
 * A model that takes a forced tool gets exactly what every pass sent
 * before 2026-09. Any other model gets `auto`, at most one call (so a
 * second call can never carry half the answer past extractToolInput),
 * and one system line naming the tool. Pure — returns a new payload.
 */
export function withToolChoice(payload, toolName) {
    if (modelForcesTool(payload.model)) {
        return { ...payload, tool_choice: { type: 'tool', name: toolName } };
    }
    // "In the tool call, not a text reply" — not "not in prose": most
    // tool fields ARE prose (summaries, captions, transcriptions).
    const line = `Answer by calling the ${toolName} tool. X-Ray reads only that tool's input, `
        + 'so put your whole answer in the tool call, not in a text reply.';
    const system = Array.isArray(payload.system)
        ? [...payload.system, { type: 'text', text: line }]
        : (payload.system ? `${payload.system}\n\n${line}` : line);
    return { ...payload, system, tool_choice: { type: 'auto', disable_parallel_tool_use: true } };
}

/** The one follow-up turn for an `auto` reply that ended without the tool. */
export function toolNudgeText(toolName) {
    return `That reply did not call the ${toolName} tool, and X-Ray reads only the tool's input. `
        + `Call ${toolName} now with your complete answer.`;
}

// API surface constants. The client (src/shared/llm-client.js) and
// provider adapters (src/shared/llm-providers.js) are the only modules
// that read these.
export const ANTHROPIC_API_URL = 'https://api.anthropic.com/v1/messages';
export const ANTHROPIC_MODELS_URL = 'https://api.anthropic.com/v1/models';
export const ANTHROPIC_VERSION = '2023-06-01';
export const OPENAI_API_URL = 'https://api.openai.com/v1/responses';
export const OPENAI_MODELS_URL = 'https://api.openai.com/v1/models';
export const GEMINI_API_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta/models';

// The set of artifact kinds a pass can request. 'all' covers them all.
//
// 2026-07-20 — Suggest IS the extraction pass. The judgment kinds are
// RETIRED from the per-capture Suggest because each has a strictly
// better corpus-level home where its evidence actually lives:
//   relationships → the cross-article links pass (28.3, case dashboard)
//   findings      → the per-subject forensic corpus pass (FA.1)
//   assessments   → the assess modal (a stance is the human's to own)
//   facts         → RETIRED OUTRIGHT (2026-07-20, with the whole Phase
//                   19 fact layer — the typed-field data model was too
//                   stringent to be useful; entity knowledge artifacts
//                   are being rebuilt claims-first)
// normalizeSuggestKinds drops retired values from stored settings, so
// existing installs migrate silently. The mental model: per capture,
// EXTRACT (atoms from this text); per corpus, CONNECT AND JUDGE.
export const SUGGEST_TASKS = Object.freeze([
    'all', 'entities', 'claims'
]);
export const RETIRED_SUGGEST_KINDS = Object.freeze(['assessments', 'relationships', 'findings', 'facts']);

// The selectable suggestion categories (SUGGEST_TASKS without the 'all'
// convenience). Each maps to an Options checkbox and gates which
// proposals the reader DERIVES from the article extract (UA.3 — the
// extract always carries both; the preference is consumer-side). Both
// are EXTRACTION kinds — a false-positive extraction is a one-click
// reject; judgment never rides this pass.
export const SUGGEST_KINDS = Object.freeze(SUGGEST_TASKS.filter((t) => t !== 'all'));
export const SUGGEST_DEFAULT_KINDS = Object.freeze(['entities', 'claims']);
export const LLM_SUGGEST_KINDS_STORAGE = 'xray:llm:suggest_kinds';

// Category metadata for the Options checkboxes (rendered in this order).
export const SUGGEST_KIND_LABELS = Object.freeze([
    { kind: 'entities', label: 'Entities',
        hint: 'people, organizations, places, and things named in the text' },
    { kind: 'claims', label: 'Claims',
        hint: 'atomized assertions the article makes, each anchored to a verbatim quote' },
]);

/**
 * Coerce a stored value into a valid enabled-kinds array. An ABSENT
 * value (not an array) falls back to the defaults; an explicit array is
 * filtered to known categories (and may be empty — the user turned
 * everything off, which the caller treats as "nothing to suggest").
 */
export function normalizeSuggestKinds(value) {
    if (!Array.isArray(value)) return SUGGEST_DEFAULT_KINDS.slice();
    return value.filter((k) => SUGGEST_KINDS.includes(k));
}

// (The Phase-28 vocabulary injection — SUGGEST_VOCAB_MAX /
// vocabularyFromRegistry, the registry riding the prompt as naming
// vocabulary — was RETIRED in UA.2: prompt-time vocabulary would
// poison the article pass's content-only cache key, so naming
// consistency now lives in the accept-time resolution ladder,
// shared/entity-resolution.js. Git-recoverable if UA.2 is killed.)

// (Everything below this point — the propose_capture tool schema with
// its is_key field, the suggest system/user prompt builders, the
// taxonomy rule blocks, and the UA.1 supplied-claim-index machinery —
// was RETIRED in UA.3 with the standalone xray:llm:suggest pass. The
// ONE article pass (corpus-prompts.js buildMapTool) is the extraction
// prompt surface now; the review modal, its validators
// (llm-proposals.js), and the kinds preference above all survive.
// Git-recoverable; Art. 3.)
