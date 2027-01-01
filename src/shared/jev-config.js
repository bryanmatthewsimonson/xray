// TypeSafe Jev configuration & pure schema guards (Slice J.1).
//
// PURE module: no chrome.*, no network, no DOM. Shared safely by the
// service worker (`jev-client.js`), Options UI (`jev-section.js`),
// backup exclusions (`backup.js`), and pure triage/classification
// builders (`jev-triage.js`).
//
// Host pin contract (mirrors direct-transcribe.js / provider-host-pin):
// `JEV_ORIGIN` and `JEV_API_URL` are plain HTTPS string literals —
// never constructed from stored preferences or response fields.

export const JEV_ORIGIN = 'https://api.typesafe.ai';
export const JEV_API_URL = 'https://api.typesafe.ai/v1/systemone';

// Dedicated chrome.storage.local keys.
// `JEV_KEY_STORAGE` is a SECRET (never `preferences`, never exported
// in backups, never logged, never echoed back into extension DOM).
export const JEV_KEY_STORAGE         = 'xray:jev:key';
export const JEV_MODEL_STORAGE       = 'xray:jev:model';
export const JEV_AUTO_TRIAGE_STORAGE = 'xray:jev:auto_triage';
export const JEV_TRIAGE_CACHE_PREFIX = 'xray:jev:triage-cache:';
// Device-local review of this archive. Cleared on archive reset or replacement.
export const JEV_HYGIENE_REVIEW_STORAGE = 'entity_jev_review';

export const JEV_MODELS = Object.freeze([
    { id: 'jev-latest', label: 'Jev Latest (recommended)' },
    { id: 'jev-1.14',   label: 'Jev 1.14 (multilingual + vision box)' },
    { id: 'jev-1.13',   label: 'Jev 1.13' }
]);

export const DEFAULT_JEV_MODEL = 'jev-latest';

export const JEV_QUESTION_TYPES = Object.freeze(['noul', 'choice', 'score', 'box']);
export const JEV_MAX_CHOICE_OPTIONS = 255;
export const JEV_MIN_SCORE_LEVELS = 2;
export const JEV_MAX_SCORE_LEVELS = 10;
export const JEV_DEFAULT_TIMEOUT_MS = 25000;
export const JEV_MAX_STATE_CHARS = 96000;

/**
 * Map a stored or requested model id to a known Jev model id,
 * falling back to `DEFAULT_JEV_MODEL` when unknown or blank.
 */
export function resolveJevModel(id) {
    const raw = typeof id === 'string' ? id.trim() : '';
    return JEV_MODELS.some((m) => m.id === raw) ? raw : DEFAULT_JEV_MODEL;
}

/**
 * Validate a Jev `questions` map before hitting the network.
 * Returns `{ ok: true }` or `{ ok: false, error: string }`.
 */
export function validateJevQuestions(questions) {
    if (!questions || typeof questions !== 'object' || Array.isArray(questions)) {
        return { ok: false, error: 'Jev questions must be a non-empty object map.' };
    }
    const entries = Object.entries(questions);
    if (entries.length === 0) {
        return { ok: false, error: 'Jev request must include at least one question.' };
    }
    for (const [key, q] of entries) {
        if (!key || typeof key !== 'string') {
            return { ok: false, error: 'Every Jev question must have a non-empty string key.' };
        }
        if (!q || typeof q !== 'object' || Array.isArray(q)) {
            return { ok: false, error: `Jev question "${key}" must be an object.` };
        }
        if (!JEV_QUESTION_TYPES.includes(q.type)) {
            return { ok: false, error: `Jev question "${key}" has unsupported type "${String(q.type)}".` };
        }
        if (typeof q.instructions !== 'string' || !q.instructions.trim()) {
            return { ok: false, error: `Jev question "${key}" requires non-empty instructions.` };
        }
        if (q.type === 'choice') {
            if (!q.criteria || typeof q.criteria !== 'object' || Array.isArray(q.criteria)) {
                return { ok: false, error: `Jev choice question "${key}" requires a criteria map.` };
            }
            const optCount = Object.keys(q.criteria).length;
            if (optCount < 2 || optCount > JEV_MAX_CHOICE_OPTIONS) {
                return {
                    ok: false,
                    error: `Jev choice question "${key}" must have 2–${JEV_MAX_CHOICE_OPTIONS} criteria options (got ${optCount}).`
                };
            }
        }
        if (q.type === 'score') {
            if (!q.legend || typeof q.legend !== 'object' || Array.isArray(q.legend)) {
                return { ok: false, error: `Jev score question "${key}" requires a legend map.` };
            }
            const levelCount = Object.keys(q.legend).length;
            if (levelCount < JEV_MIN_SCORE_LEVELS || levelCount > JEV_MAX_SCORE_LEVELS) {
                return {
                    ok: false,
                    error: `Jev score question "${key}" must have ${JEV_MIN_SCORE_LEVELS}–${JEV_MAX_SCORE_LEVELS} legend levels (got ${levelCount}).`
                };
            }
        }
    }
    return { ok: true };
}
