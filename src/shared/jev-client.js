// TypeSafe Jev System One API client — background service worker only (Slice J.1).
//
// Talks exclusively to `JEV_API_URL` (https://api.typesafe.ai/v1/systemone).
// Deliberately imports NOTHING from `llm-client.js` or `transcriber-client.js`
// so neither the Anthropic key nor `X-Transcriber-Token` can ever touch this
// transport path.
//
// Consent gates (both must pass before any network call):
//   1. `jevAssist` feature flag is enabled (re-loaded fresh for MV3 wake safety), AND
//   2. a user-supplied TypeSafe API key is saved under `xray:jev:key`
//      (NEVER `preferences`, NEVER exported, NEVER logged).

import { Utils } from './utils.js';
import { loadFlags, isEnabled } from './metadata/feature-flags.js';
import {
    JEV_API_URL,
    JEV_KEY_STORAGE,
    JEV_MODEL_STORAGE,
    JEV_AUTO_TRIAGE_STORAGE,
    JEV_DEFAULT_TIMEOUT_MS,
    resolveJevModel,
    validateJevQuestions
} from './jev-config.js';

export {
    JEV_ORIGIN,
    JEV_API_URL,
    JEV_KEY_STORAGE,
    JEV_MODEL_STORAGE,
    JEV_AUTO_TRIAGE_STORAGE,
    JEV_MODELS,
    DEFAULT_JEV_MODEL,
    resolveJevModel
} from './jev-config.js';

// ------------------------------------------------------------------
// Storage helpers (callback → promise; SW-safe, whitelisted keys only)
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

async function readJevApiKey() {
    const res = await storageGetRaw([JEV_KEY_STORAGE]);
    const raw = res[JEV_KEY_STORAGE];
    return typeof raw === 'string' ? raw.trim() : '';
}

async function readJevModel() {
    const res = await storageGetRaw([JEV_MODEL_STORAGE]);
    return resolveJevModel(res[JEV_MODEL_STORAGE]);
}

async function readJevAutoTriage() {
    const res = await storageGetRaw([JEV_AUTO_TRIAGE_STORAGE]);
    return res[JEV_AUTO_TRIAGE_STORAGE] === true || res[JEV_AUTO_TRIAGE_STORAGE] === 'true';
}

/**
 * Current Jev readiness for extension pages — NEVER returns the key itself.
 *
 * @returns {Promise<{enabled: boolean, hasKey: boolean, ready: boolean, model: string, autoTriage: boolean}>}
 */
export async function getJevConfig() {
    await loadFlags();
    const enabled = isEnabled('jevAssist');
    const [key, model, autoTriage] = await Promise.all([
        readJevApiKey(),
        readJevModel(),
        readJevAutoTriage()
    ]);
    const hasKey = key.length > 0;
    return {
        enabled,
        hasKey,
        ready: enabled && hasKey,
        model,
        autoTriage
    };
}

// ------------------------------------------------------------------
// HTTP / retry helpers
// ------------------------------------------------------------------

const RETRYABLE_STATUSES = new Set([429, 502, 503, 504]);
const MAX_RETRY_DELAY_MS = 3000;
const DEFAULT_RETRY_DELAY_MS = 400;

function defaultSleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

function retryDelayMs(resp) {
    try {
        const hdr = resp && resp.headers && typeof resp.headers.get === 'function'
            ? resp.headers.get('retry-after') : null;
        if (hdr) {
            const secs = Number(hdr);
            if (Number.isFinite(secs) && secs >= 0) {
                return Math.min(MAX_RETRY_DELAY_MS, Math.max(100, Math.round(secs * 1000)));
            }
        }
    } catch (_) { /* ignore header parse errors */ }
    return DEFAULT_RETRY_DELAY_MS;
}

function summarizeHttpError(status, bodyText) {
    if (status === 401 || status === 403) {
        return 'TypeSafe Jev rejected the API key (HTTP ' + status + '). Check Settings → Advanced → Fast Classification.';
    }
    if (status === 429) {
        return 'TypeSafe Jev rate limit reached (HTTP 429). Try again in a moment.';
    }
    let detail = '';
    try {
        const parsed = JSON.parse(bodyText || '{}');
        detail = (parsed && (parsed.error && (parsed.error.message || parsed.error)))
            || (parsed && parsed.message)
            || '';
        if (typeof detail !== 'string') detail = '';
    } catch (_) {
        detail = '';
    }
    const clean = detail.trim().slice(0, 200);
    return clean
        ? `TypeSafe Jev request failed (HTTP ${status}): ${clean}`
        : `TypeSafe Jev request failed (HTTP ${status}).`;
}

function isValidState(state) {
    if (typeof state === 'string') return state.trim().length > 0;
    if (Array.isArray(state)) return state.length > 0;
    if (state && typeof state === 'object') return Object.keys(state).length > 0;
    return false;
}

/**
 * Evaluate a `state` against a map of typed `questions` on TypeSafe Jev.
 *
 * @param {object} opts
 * @param {string|object|Array} opts.state
 * @param {object} opts.questions
 * @param {string} [opts.model]
 * @param {boolean} [opts.longContext=false]
 * @param {number} [opts.timeoutMs]
 * @param {typeof fetch} [opts.fetchFn]
 * @param {(ms: number) => Promise<void>} [opts.sleepFn]
 * @returns {Promise<{ok:true, model:string, answers:object, usage:object|null} | {ok:false, error:string, status?:number}>}
 */
export async function runJevDecision({
    state,
    questions,
    model,
    longContext = false,
    timeoutMs = JEV_DEFAULT_TIMEOUT_MS,
    fetchFn = fetch,
    sleepFn = defaultSleep
} = {}) {
    await loadFlags();
    if (!isEnabled('jevAssist')) {
        return {
            ok: false,
            error: 'Fast Classification (TypeSafe Jev) is disabled. Enable it in Settings → Advanced.'
        };
    }

    const apiKey = await readJevApiKey();
    if (!apiKey) {
        return {
            ok: false,
            error: 'No TypeSafe Jev API key saved. Add your key in Settings → Advanced → Fast Classification.'
        };
    }

    if (!isValidState(state)) {
        return { ok: false, error: 'Jev request requires a non-empty state.' };
    }
    const valid = validateJevQuestions(questions);
    if (!valid.ok) return { ok: false, error: valid.error };

    const resolvedModel = model ? resolveJevModel(model) : await readJevModel();
    const payload = {
        model: resolvedModel,
        state,
        questions
    };

    const headers = {
        'Authorization': `Bearer ${apiKey}`,
        'Content-Type': 'application/json'
    };
    if (longContext === true) {
        headers['TypeSafe-Danger-Zone-Long-Context'] = 'true';
    }

    const maxAttempts = 2;
    let lastError = 'TypeSafe Jev request failed.';
    let lastStatus;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        const controller = typeof AbortController === 'function' ? new AbortController() : null;
        const timer = controller && timeoutMs > 0
            ? setTimeout(() => controller.abort(), timeoutMs)
            : null;
        try {
            const resp = await fetchFn(JEV_API_URL, {
                method: 'POST',
                headers,
                body: JSON.stringify(payload),
                ...(controller ? { signal: controller.signal } : {})
            });
            if (timer) clearTimeout(timer);

            if (!resp.ok) {
                const bodyText = typeof resp.text === 'function'
                    ? await resp.text().catch(() => '') : '';
                lastStatus = resp.status;
                lastError = summarizeHttpError(resp.status, bodyText);
                if (RETRYABLE_STATUSES.has(resp.status) && attempt < maxAttempts) {
                    await sleepFn(retryDelayMs(resp));
                    continue;
                }
                return { ok: false, error: lastError, status: resp.status };
            }

            let data;
            try {
                data = await resp.json();
            } catch (_) {
                return { ok: false, error: 'TypeSafe Jev returned malformed JSON.' };
            }

            if (!data || typeof data !== 'object' || !data.answers || typeof data.answers !== 'object' || Array.isArray(data.answers)) {
                return { ok: false, error: 'TypeSafe Jev response is missing an answers object.' };
            }

            return {
                ok: true,
                model: typeof data.model === 'string' && data.model.trim() ? data.model.trim() : resolvedModel,
                answers: data.answers,
                usage: (data.usage && typeof data.usage === 'object') ? data.usage : null
            };
        } catch (err) {
            if (timer) clearTimeout(timer);
            const aborted = err && err.name === 'AbortError';
            lastError = aborted
                ? `TypeSafe Jev timed out after ${Math.round(timeoutMs / 1000)}s.`
                : `TypeSafe Jev network error: ${(err && err.message) || 'request failed'}`;
            if (!aborted && attempt < maxAttempts) {
                await sleepFn(DEFAULT_RETRY_DELAY_MS);
                continue;
            }
            Utils.log('[Jev] request error:', lastError);
            return { ok: false, error: lastError, ...(lastStatus ? { status: lastStatus } : {}) };
        }
    }

    return { ok: false, error: lastError, ...(lastStatus ? { status: lastStatus } : {}) };
}

/**
 * Minimal health check against the live Jev endpoint using the saved key.
 */
export async function pingJev({ fetchFn = fetch, sleepFn = defaultSleep } = {}) {
    const start = Date.now();
    const res = await runJevDecision({
        state: 'X-Ray connection test.',
        questions: {
            ok: {
                type: 'noul',
                instructions: 'Is this text a connection test?'
            }
        },
        timeoutMs: 12000,
        fetchFn,
        sleepFn
    });
    if (!res.ok) return res;
    return {
        ok: true,
        model: res.model,
        latencyMs: Math.max(0, Date.now() - start),
        usage: res.usage
    };
}
