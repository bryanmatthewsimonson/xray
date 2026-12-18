// Options → Advanced → LLM assist → Model. The built-in roster, then
// the newer models the saved key's Anthropic account lists, in their
// own group (JOURNAL 2026-09-29). Moved out of index.js when the picker
// gained the account check; the worker makes the call (xray:llm:models)
// and holds the key — this page only renders what comes back.

import {
    LLM_MODELS, LLM_PROVIDER_LABELS, LLM_DISCOVERED_MODELS_STORAGE,
    newerThanRoster, resolveModel
} from '../shared/llm-prompts.js';

const browserApi = (typeof browser !== 'undefined' && browser.runtime) ? browser : chrome;

export const LATEST_GROUP_LABEL = 'Latest';
export const NEWER_GROUP_LABEL = 'Newer — not yet verified with X-Ray';

export function olderGroupLabel(provider) {
    return `Older — ${LLM_PROVIDER_LABELS[provider] || 'Anthropic'}`;
}

/**
 * The picker as data: all latest models from every provider together at
 * the top, followed by older models grouped by company, then any newly
 * discovered account models.
 */
export function pickerEntries(discovered) {
    const latest = LLM_MODELS
        .filter((m) => m.latest)
        .map((m) => ({ group: LATEST_GROUP_LABEL, id: m.id, label: m.label }));
    const older = LLM_MODELS
        .filter((m) => !m.latest)
        .map((m) => ({ group: olderGroupLabel(m.provider), id: m.id, label: m.label }));
    return [
        ...latest,
        ...older,
        ...discovered.map((m) => ({ group: NEWER_GROUP_LABEL, id: m.id, label: m.label }))
    ];
}

function render(sel, discovered, selected) {
    sel.textContent = '';
    const groups = new Map();
    for (const e of pickerEntries(discovered)) {
        const opt = document.createElement('option');
        opt.value = e.id;
        opt.textContent = e.label;
        if (!e.group) { sel.appendChild(opt); continue; }
        let group = groups.get(e.group);
        if (!group) {
            group = document.createElement('optgroup');
            group.label = e.group;
            sel.appendChild(group);
            groups.set(e.group, group);
        }
        group.appendChild(opt);
    }
    sel.value = resolveModel(selected, discovered);
}

function readStoredModels() {
    return new Promise((resolve) => {
        browserApi.storage.local.get([LLM_DISCOVERED_MODELS_STORAGE], (res) => {
            const stored = res ? res[LLM_DISCOVERED_MODELS_STORAGE] : null;
            resolve(newerThanRoster(stored && stored.models));
        });
    });
}

function setStatus(text) {
    const el = document.getElementById('llm-models-status');
    if (!el) return;
    el.textContent = text;
    el.hidden = !text;
}

/**
 * Render from the stored list, selecting the saved model; then, with a
 * key saved, ask the account for newer models without holding up the
 * page.
 */
export async function setupModelPicker({ saved, hasKey }) {
    const sel = document.getElementById('pref-llm-model');
    if (!sel) return;
    render(sel, await readStoredModels(), saved);
    if (hasKey) refreshModelPicker();
}

/** Ask the worker for the account's newer models; re-render, keeping the current choice. */
export async function refreshModelPicker() {
    const sel = document.getElementById('pref-llm-model');
    if (!sel) return;
    let res;
    try {
        res = await browserApi.runtime.sendMessage({ type: 'xray:llm:models' });
    } catch (err) {
        res = { ok: false, error: (err && err.message) || 'no response from the extension' };
    }
    if (res && res.ok) {
        render(sel, newerThanRoster(res.models), sel.value);
        setStatus(Array.isArray(res.warnings) && res.warnings.length
            ? `Some model lists couldn't be refreshed: ${res.warnings.join(' ')}`
            : '');
    } else {
        setStatus(`Couldn't check your provider account for newer models: ${(res && res.error) || 'no response'}`);
    }
}
