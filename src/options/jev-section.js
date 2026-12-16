// Settings → Advanced → Fast Classification (TypeSafe Jev) section (Slice J.1).
//
// Extracted from options/index.js to keep options/index.js well under its
// structure-guards rule 5 line ceiling (mirroring ./blossom-section.js).
// Manages:
//   - `jevAssist` default-off feature flag toggle
//   - `xray:jev:key` secret BYOK API key (never echoed back into the DOM)
//   - `xray:jev:model` model selection (`JEV_MODELS`)
//   - `xray:jev:auto_triage` opt-in auto-run on Reader open (default off)
//   - Live connection check via `xray:jev:ping`

import { isEnabled, setOverride } from '../shared/metadata/feature-flags.js';
import {
    JEV_KEY_STORAGE,
    JEV_MODEL_STORAGE,
    JEV_AUTO_TRIAGE_STORAGE,
    JEV_MODELS,
    DEFAULT_JEV_MODEL,
    resolveJevModel
} from '../shared/jev-config.js';

function rawGet(browserApi, key) {
    return new Promise((resolve) => {
        try {
            browserApi.storage.local.get([key], (res) => {
                resolve(res ? res[key] : undefined);
            });
        } catch (_) { resolve(undefined); }
    });
}

function rawSet(browserApi, obj) {
    return new Promise((resolve) => {
        try {
            browserApi.storage.local.set(obj, () => resolve());
        } catch (_) { resolve(); }
    });
}

function rawRemove(browserApi, keys) {
    return new Promise((resolve) => {
        try {
            browserApi.storage.local.remove(keys, () => resolve());
        } catch (_) { resolve(); }
    });
}

function setKeyStatus(saved) {
    const el = document.getElementById('jev-key-status');
    if (el) el.textContent = saved ? 'A key is saved on this device.' : 'No key saved yet.';
}

function populateModels(savedModel) {
    const sel = document.getElementById('pref-jev-model');
    if (!sel) return;
    const resolved = resolveJevModel(savedModel);
    sel.replaceChildren();
    for (const m of JEV_MODELS) {
        const opt = document.createElement('option');
        opt.value = m.id;
        opt.textContent = m.label;
        if (m.id === resolved) opt.selected = true;
        sel.appendChild(opt);
    }
}

export async function loadJevOptions(browserApi) {
    const toggle = document.getElementById('pref-jev-assist');
    if (!toggle) return;
    toggle.checked = isEnabled('jevAssist');

    const [savedKey, savedModel, savedAuto] = await Promise.all([
        rawGet(browserApi, JEV_KEY_STORAGE),
        rawGet(browserApi, JEV_MODEL_STORAGE),
        rawGet(browserApi, JEV_AUTO_TRIAGE_STORAGE)
    ]);

    const hasKey = typeof savedKey === 'string' && savedKey.trim().length > 0;
    setKeyStatus(hasKey);

    const keyInput = document.getElementById('pref-jev-key');
    if (keyInput) keyInput.value = '';

    populateModels(typeof savedModel === 'string' ? savedModel : DEFAULT_JEV_MODEL);

    const autoEl = document.getElementById('pref-jev-auto-triage');
    if (autoEl) autoEl.checked = savedAuto === true || savedAuto === 'true';
}

export async function saveJevOptions(browserApi) {
    const toggle = document.getElementById('pref-jev-assist');
    if (!toggle) return;

    await setOverride('jevAssist', toggle.checked ? true : null);

    const modelEl = document.getElementById('pref-jev-model');
    const model = resolveJevModel(modelEl ? modelEl.value : DEFAULT_JEV_MODEL);
    const autoEl = document.getElementById('pref-jev-auto-triage');
    const autoTriage = !!(autoEl && autoEl.checked);

    const writes = {
        [JEV_MODEL_STORAGE]: model,
        [JEV_AUTO_TRIAGE_STORAGE]: autoTriage
    };

    const keyInput = document.getElementById('pref-jev-key');
    const typedKey = keyInput ? String(keyInput.value || '').trim() : '';
    if (typedKey) {
        writes[JEV_KEY_STORAGE] = typedKey;
    }

    await rawSet(browserApi, writes);
    if (typedKey) {
        if (keyInput) keyInput.value = '';
        setKeyStatus(true);
    }
}

export function bindJevOptions(browserApi, { flash } = {}) {
    const clearBtn = document.getElementById('jev-key-clear');
    const testBtn = document.getElementById('jev-test-btn');
    const statusEl = document.getElementById('jev-status');
    const say = (msg) => {
        if (typeof flash === 'function' && statusEl) flash(statusEl, msg);
        else if (statusEl) statusEl.textContent = msg;
    };

    if (clearBtn && !clearBtn.dataset.wired) {
        clearBtn.dataset.wired = '1';
        clearBtn.addEventListener('click', async () => {
            await rawRemove(browserApi, [JEV_KEY_STORAGE]);
            const keyInput = document.getElementById('pref-jev-key');
            if (keyInput) keyInput.value = '';
            setKeyStatus(false);
            say('Key cleared.');
        });
    }

    if (testBtn && !testBtn.dataset.wired) {
        testBtn.dataset.wired = '1';
        testBtn.addEventListener('click', async () => {
            testBtn.disabled = true;
            if (statusEl) statusEl.textContent = 'Testing connection…';
            try {
                // Persist current Jev section controls first so pasting a key
                // or flipping the toggle and immediately clicking Test works
                // without an extra Save round-trip.
                await saveJevOptions(browserApi);
                const resp = await browserApi.runtime.sendMessage({ type: 'xray:jev:ping' });
                if (resp && resp.ok) {
                    const ms = Number.isFinite(resp.latencyMs) ? `, ${resp.latencyMs} ms` : '';
                    say(`Connected (${resp.model || DEFAULT_JEV_MODEL}${ms}).`);
                } else {
                    if (statusEl) statusEl.textContent = (resp && resp.error) || 'Connection test failed.';
                }
            } catch (err) {
                if (statusEl) statusEl.textContent = (err && err.message) || 'Connection test failed.';
            } finally {
                testBtn.disabled = false;
            }
        });
    }
}
