// Options page. Talks directly to chrome.storage.local — the same
// backing store the content-script Storage wrapper uses.
//
// Values written by the Storage wrapper are JSON-stringified, so we
// match that here: parse on read, stringify on write.

import { bindSetup, canSaveAdvanced, customSharing, loadSharingControls, saveSharingControls } from './setup.js';
import { readDiagnostics, clearDiagnostics, formatDiagnostics, recordDiagnostic, flushDiagnostics } from '../shared/diagnostics.js';
import { markReady } from '../shared/smoke-anchors.js';
import { Storage } from '../shared/storage.js';
import { Crypto } from '../shared/crypto.js';
import { NSecBunkerClient } from '../shared/nsecbunker-client.js';
import { loadFlags, isEnabled, setOverride, resetOverrides } from '../shared/metadata/feature-flags.js';
import {
    TRANSCRIBER_PORT_STORAGE, TRANSCRIBER_TOKEN_STORAGE, TRANSCRIBER_ENGINE_STORAGE,
    ASSEMBLYAI_KEY_STORAGE, DEEPGRAM_KEY_STORAGE, normalizeEngine,
    LMSTUDIO_URL_STORAGE, LMSTUDIO_MODEL_STORAGE, sanitizePort, loopbackUrl
} from '../shared/transcriber-client.js';
import { deriveCompanionState } from '../shared/companion-status.js';
import { COMPANION_PERMISSION, onDemandEnabled } from '../shared/native-companion.js';
import { formatBuildInfo, getBuildInfo } from '../shared/build-info.js';
import {
    DEFAULT_LLM_MODEL, LLM_KEY_STORAGE, LLM_OPENAI_KEY_STORAGE, LLM_GEMINI_KEY_STORAGE,
    LLM_MODEL_STORAGE, LLM_DISCOVERED_MODELS_STORAGE,
    LLM_SUGGEST_KINDS_STORAGE, SUGGEST_KIND_LABELS, normalizeSuggestKinds
} from '../shared/llm-prompts.js';
import { setupModelPicker, refreshModelPicker } from './llm-models.js';
import { importAuditJson } from '../shared/audit/import.js';
import { articleHash as canonicalArticleHash } from '../shared/audit/article-hash.js';
import { listRuns, listPredictions, listResolutions } from '../shared/audit/audit-cache.js';
import { listArticleSummaries } from '../shared/archive-cache.js';
import { IdentityProfiles, workspaceBackup, resetWorkspace } from '../shared/identity-profiles.js';
import {
    detectLegacyWorkspaces, collectLegacyWorkspaceSnapshot,
    consolidateAllLegacyWorkspaces, removeAllLegacyWorkspaces
} from '../shared/workspace-consolidation.js';
import { EntityModel } from '../shared/entity-model.js';
import { LocalKeyManager } from '../shared/local-key-manager.js';
import { loadBlossomOptions, saveBlossomOptions, bindBlossomOptions } from './blossom-section.js';
import { loadVaultOptions, bindVaultOptions, probeVaultAfterIdentityImport } from './vault-section.js';
import { loadJevOptions, saveJevOptions, bindJevOptions } from './jev-section.js';
import { loadOverlayOptions, saveOverlayOptions, bindOverlayOptions } from './overlay-section.js';
import { JEV_KEY_STORAGE, JEV_MODEL_STORAGE, JEV_AUTO_TRIAGE_STORAGE } from '../shared/jev-config.js';

// Phase 24.3 — the previously-silent consequences of changing the
// primary identity, surfaced before every switch/generate/import
// (ENTITY_IDENTITY_DESIGN §6; the underlying facts are documented in
// identity-profiles.js and entity-sync.js).
const ROTATION_WARNING =
    'Switching the primary identity has consequences:\n\n' +
    '• Entity-sync blobs (kind 30078) encrypted to the OLD primary become unreadable to the new one.\n' +
    '• Existing records keep their old publish stamps — the portal attributes them per-identity.\n' +
    '• Entity keys DERIVED from the old primary cannot be re-derived from the new one (stored keys keep working — back them up first).\n' +
    '• The OwnedKeys manifest and entity profiles should be republished under the new identity.\n\n' +
    'Continue?';
import { collectBackupBlob, applyBackup, mergeBackup, validateBackup, estimateBackupSize } from '../shared/backup.js';
import { describeImportRefusals } from '../shared/extraction-import.js';
import { exportBundle } from '../shared/event-journal.js';

const browserApi = (typeof browser !== 'undefined' && browser.runtime) ? browser : chrome;

const DEFAULT_RELAYS = [
    { url: 'wss://relay.damus.io',     read: true, write: true, enabled: true },
    { url: 'wss://nos.lol',            read: true, write: true, enabled: true },
    { url: 'wss://relay.nostr.band',   read: true, write: true, enabled: true }
];

const DEFAULT_BUNKER_URL = 'ws://localhost:5454';

// ------------------------------------------------------------------
// Storage helpers (mirror Storage wrapper semantics)
// ------------------------------------------------------------------

function storageGet(key) {
    return new Promise((resolve) => {
        browserApi.storage.local.get([key], (res) => {
            const raw = res ? res[key] : undefined;
            if (raw === undefined || raw === null) return resolve(null);
            if (typeof raw === 'string') {
                try { return resolve(JSON.parse(raw)); } catch (_) { return resolve(raw); }
            }
            return resolve(raw);
        });
    });
}

function storageSet(key, value) {
    return new Promise((resolve) => {
        browserApi.storage.local.set({ [key]: JSON.stringify(value) }, () => resolve());
    });
}

function storageClearExtension() {
    const keys = [
        // Legacy userscript-era stores whose Settings tabs were removed —
        // still cleared so "erase all" purges any data left over from before.
        'publications', 'people', 'organizations', 'keypair_registry',
        'preferences',
        'local_primary_identity', 'xr_signing_state',
        // Phase 14.5: the LLM-assist secret key + model preference. The
        // key is a secret, so "erase all" must clear it too.
        LLM_KEY_STORAGE, LLM_OPENAI_KEY_STORAGE, LLM_GEMINI_KEY_STORAGE,
        LLM_MODEL_STORAGE, LLM_DISCOVERED_MODELS_STORAGE,   // + the key's model list
        // Cloud transcription keys are secrets under the same rule; the
        // engine preference goes with them — and so does the companion
        // auth token (review finding: it was the one stored secret
        // "erase all" left behind).
        ASSEMBLYAI_KEY_STORAGE, DEEPGRAM_KEY_STORAGE, TRANSCRIBER_ENGINE_STORAGE,
        TRANSCRIBER_TOKEN_STORAGE,
        // TypeSafe Jev key + preferences (Slice J.1).
        JEV_KEY_STORAGE, JEV_MODEL_STORAGE, JEV_AUTO_TRIAGE_STORAGE
    ];
    return new Promise((resolve) => {
        browserApi.storage.local.remove(keys, () => resolve());
    });
}

// ------------------------------------------------------------------
// LLM assist — raw (un-wrapped) storage for the secret key + model.
// The SW client reads these as PLAIN strings (not JSON), so write them
// the same way. The key value is never echoed back into the page.
// ------------------------------------------------------------------

function llmRawGet(key) {
    return new Promise((resolve) => {
        browserApi.storage.local.get([key], (res) => {
            const v = res ? res[key] : undefined;
            resolve(typeof v === 'string' ? v : '');
        });
    });
}

function llmRawSet(key, value) {
    return new Promise((resolve) => {
        browserApi.storage.local.set({ [key]: value }, () => resolve());
    });
}

function llmRawRemove(key) {
    return new Promise((resolve) => {
        browserApi.storage.local.remove([key], () => resolve());
    });
}

// ------------------------------------------------------------------
// Tabs
// ------------------------------------------------------------------

function wireTabs() {
    const tabs = document.querySelectorAll('.xr-opt__tab');
    const sections = document.querySelectorAll('.xr-opt__section');

    tabs.forEach(tab => {
        tab.addEventListener('click', () => {
            const target = tab.dataset.tab;
            tabs.forEach(t => t.classList.toggle('xr-opt__tab--active', t === tab));
            sections.forEach(s => s.classList.toggle('xr-opt__section--active', s.dataset.section === target));
        });
    });
}

function activateTab(name) {
    document.querySelectorAll('.xr-opt__tab').forEach(t =>
        t.classList.toggle('xr-opt__tab--active', t.dataset.tab === name));
    document.querySelectorAll('.xr-opt__section').forEach(s =>
        s.classList.toggle('xr-opt__section--active', s.dataset.section === name));
}

// Per-element clear timers — a fresh flash cancels the previous one,
// so a slow operation's stale timer can never wipe the message that
// reports its outcome (T1 review: the safety-backup flash's timer was
// erasing a refusal message sub-second later).
const _flashTimers = new WeakMap();
function flash(el, msg, ok = true) {
    if (!el) return;
    const prior = _flashTimers.get(el);
    if (prior) clearTimeout(prior);
    el.textContent = msg;
    el.classList.toggle('xr-opt__status--ok', ok);
    el.classList.toggle('xr-opt__status--err', !ok);
    _flashTimers.set(el, setTimeout(() => {
        el.textContent = '';
        el.classList.remove('xr-opt__status--ok', 'xr-opt__status--err');
    }, 3000));
}

// ------------------------------------------------------------------
// Relays
// ------------------------------------------------------------------

let _relayState = []; // [{url, read, write, enabled}]

async function loadRelays() {
    // Read structured shape if present, else fall back to default_relays.
    const prefs = (await storageGet('preferences')) || {};
    if (Array.isArray(prefs.relays) && prefs.relays.length > 0) {
        _relayState = prefs.relays.map((r) => ({
            url: String(r && r.url || ''),
            read: r && r.read !== false,
            write: r && r.write !== false,
            enabled: r && r.enabled !== false
        })).filter((r) => r.url);
    } else if (Array.isArray(prefs.default_relays) && prefs.default_relays.length > 0) {
        _relayState = prefs.default_relays.map((url) => ({
            url, read: true, write: true, enabled: true
        }));
    } else {
        _relayState = DEFAULT_RELAYS.map((r) => ({ ...r }));
    }
    renderRelays();
    await loadBlossomOptions(browserApi);
    await loadVaultOptions(browserApi);
}

function renderRelays() {
    const rows = document.getElementById('relays-rows');
    rows.innerHTML = '';
    _relayState.forEach((relay, i) => {
        const row = document.createElement('div');
        row.className = 'xr-opt__relays-row';
        row.setAttribute('role', 'row');
        row.innerHTML = `
            <input type="text" data-i="${i}" data-field="url" value="${escapeAttr(relay.url)}" spellcheck="false" />
            <input type="checkbox" data-i="${i}" data-field="read" ${relay.read ? 'checked' : ''} />
            <input type="checkbox" data-i="${i}" data-field="write" ${relay.write ? 'checked' : ''} />
            <input type="checkbox" data-i="${i}" data-field="enabled" ${relay.enabled ? 'checked' : ''} />
            <button class="xr-opt__btn" data-action="remove" data-i="${i}">Remove</button>
        `;
        rows.appendChild(row);
    });
    rows.querySelectorAll('input').forEach((el) => {
        el.addEventListener('change', onRelayFieldChange);
    });
    rows.querySelectorAll('[data-action="remove"]').forEach((el) => {
        el.addEventListener('click', onRelayRemove);
    });
}

function escapeAttr(s) {
    return String(s).replace(/[&<>"']/g, (c) => ({
        '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    }[c]));
}

function onRelayFieldChange(ev) {
    const i = +ev.target.dataset.i;
    const field = ev.target.dataset.field;
    if (!_relayState[i]) return;
    if (field === 'url') _relayState[i].url = ev.target.value.trim();
    else _relayState[i][field] = ev.target.checked;
}

function onRelayRemove(ev) {
    const i = +ev.target.dataset.i;
    _relayState.splice(i, 1);
    renderRelays();
}

function onRelayAdd() {
    const input = document.getElementById('relays-add-url');
    const url = input.value.trim();
    const status = document.getElementById('relays-status');
    if (!url) { flash(status, 'Enter a URL', false); return; }
    if (!/^wss?:\/\//i.test(url)) { flash(status, 'Must start with wss:// or ws://', false); return; }
    if (_relayState.some((r) => r.url === url)) { flash(status, 'Already in list', false); return; }
    _relayState.push({ url, read: true, write: true, enabled: true });
    input.value = '';
    renderRelays();
}

async function saveRelays() {
    const status = document.getElementById('relays-status');
    const invalid = _relayState.find((r) => !/^wss?:\/\//i.test(r.url));
    if (invalid) { flash(status, `Not a ws/wss URL: ${invalid.url}`, false); return; }
    const prefs = (await storageGet('preferences')) || {};
    prefs.relays = _relayState.map((r) => ({ ...r }));
    // Keep default_relays in sync so existing readers (nostr-client.js etc.)
    // continue to see only enabled+writable URLs.
    prefs.default_relays = _relayState
        .filter((r) => r.enabled && r.write)
        .map((r) => r.url);
    await storageSet('preferences', prefs);
    await saveBlossomOptions();
    flash(status, 'Saved.');
}

function resetRelays() {
    _relayState = DEFAULT_RELAYS.map((r) => ({ ...r }));
    renderRelays();
}

// ------------------------------------------------------------------
// Signing
// ------------------------------------------------------------------

async function loadSigning() {
    const prefs = (await storageGet('preferences')) || {};
    const method = (prefs.signing_method === 'nip07' || prefs.signing_method === 'nsecbunker')
        ? prefs.signing_method
        : 'local';
    document.querySelectorAll('input[name="signing-method"]').forEach((r) => {
        r.checked = r.value === method;
    });
    document.getElementById('bunker-url').value = prefs.nsecbunker_url || DEFAULT_BUNKER_URL;
    const kind0Box = document.getElementById('pref-publish-entity-kind0');
    if (kind0Box) kind0Box.checked = !!prefs.publish_entity_kind0;
    refreshSigningPanels();
    await refreshLocalKeyState();
    await refreshActiveLine();
    await refreshNip07State();

    // First-run banner
    const banner = document.getElementById('signing-firstrun');
    banner.style.display = (await signingIsConfigured(prefs)) ? 'none' : '';
}

function selectedMethod() {
    const r = document.querySelector('input[name="signing-method"]:checked');
    return r ? r.value : 'local';
}

function refreshSigningPanels() {
    const method = selectedMethod();
    document.getElementById('signing-panel-local').style.display       = method === 'local' ? '' : 'none';
    document.getElementById('signing-panel-nip07').style.display       = method === 'nip07' ? '' : 'none';
    document.getElementById('signing-panel-nsecbunker').style.display  = method === 'nsecbunker' ? '' : 'none';
}

async function saveSigning() {
    const method = selectedMethod();
    const status = document.getElementById('signing-status');
    const url = document.getElementById('bunker-url').value.trim();
    if (method === 'nsecbunker' && url && !/^wss?:\/\//i.test(url)) {
        flash(status, 'NSecBunker URL must start with ws:// or wss://', false);
        return;
    }
    const prefs = (await storageGet('preferences')) || {};
    prefs.signing_method = method;
    prefs.signing_method_configured = true;
    const kind0Box = document.getElementById('pref-publish-entity-kind0');
    if (kind0Box) prefs.publish_entity_kind0 = !!kind0Box.checked;
    if (url) prefs.nsecbunker_url = url;
    await storageSet('preferences', prefs);
    document.getElementById('signing-firstrun').style.display = 'none';
    flash(status, 'Saved.');
    await refreshActiveLine();
}

/** Is signing actually set up? Derived from STATE, not from whether the
 *  Save button on this tab was ever pressed.
 *
 *  `signing_method_configured` records a button press. A user who
 *  imported an nsec, restored a backup, switched workspaces, or upgraded
 *  from a build that predates the flag has a working signer and has
 *  never touched Save — and the page told them "not configured yet" and
 *  showed the first-run welcome banner, beside an ACTIVE identity with
 *  published events. Field-found 2026-08-23 on an archive with 68
 *  published events. (docs/PORTAL_UX_REVIEW.md's A-class: the interface
 *  lying about its own state.)
 *
 *  The flag stays authoritative when set — this only ADDS the cases it
 *  misses. */
async function signingIsConfigured(prefs) {
    if (prefs.signing_method_configured) return true;
    const method = (prefs.signing_method === 'nip07' || prefs.signing_method === 'nsecbunker')
        ? prefs.signing_method
        : 'local';
    if (method === 'nip07') return true;                     // only ever set deliberately
    if (method === 'nsecbunker') return !!prefs.nsecbunker_url;
    const id = await storageGet('local_primary_identity');   // Local: a key IS the configuration
    return !!(id && id.npub);
}

async function refreshActiveLine() {
    const el = document.getElementById('signing-active');
    const prefs = (await storageGet('preferences')) || {};
    const method = (prefs.signing_method === 'nip07' || prefs.signing_method === 'nsecbunker')
        ? prefs.signing_method
        : 'local';
    if (!(await signingIsConfigured(prefs))) {
        el.textContent = 'Active method: not configured yet — pick one below.';
        return;
    }
    if (method === 'local') {
        const id = await storageGet('local_primary_identity');
        el.textContent = id && id.npub
            ? `Active method: Local — ${id.npub}`
            : 'Active method: Local — no key yet';
    } else if (method === 'nip07') {
        el.textContent = 'Active method: NIP-07 (browser extension)';
    } else if (method === 'nsecbunker') {
        el.textContent = `Active method: NSecBunker — ${prefs.nsecbunker_url || '(no URL set)'}`;
    }
}

function truncNpub(npub) {
    return npub ? npub.slice(0, 14) + '…' + npub.slice(-6) : '—';
}

async function refreshLocalKeyState() {
    const el = document.getElementById('local-key-state');
    const { identity, profile, saved } = await IdentityProfiles.active();
    if (identity && identity.npub) {
        const label = saved ? escapeAttr(profile.label) : 'unsaved identity';
        el.innerHTML = `Active: <strong>${label}</strong> — <code>${escapeAttr(truncNpub(identity.npub))}</code>`;
    } else {
        el.textContent = 'No key yet — create a new identity below.';
    }
    document.getElementById('identity-save-current').style.display =
        (identity && !saved) ? '' : 'none';
    await renderIdentityList(identity);
    document.getElementById('local-export-row').style.display = 'none';
    document.getElementById('local-export-pre').textContent = '';
}

async function renderIdentityList(activeIdentity) {
    const host = document.getElementById('identity-list');
    const profiles = await IdentityProfiles.list();
    if (!profiles.length) { host.innerHTML = ''; return; }
    const activePk = activeIdentity ? activeIdentity.pubkey : null;
    host.innerHTML = profiles.map((p) => {
        const isActive = p.pubkey === activePk;
        return `<div class="xr-opt__identity-row${isActive ? ' xr-opt__identity-row--active' : ''}" data-pubkey="${escapeAttr(p.pubkey)}">
            <span class="xr-opt__identity-label">${escapeAttr(p.label)}</span>
            <code class="xr-opt__identity-npub">${escapeAttr(truncNpub(p.npub))}</code>
            ${isActive
        ? '<span class="xr-opt__identity-active">active</span>'
        : '<button type="button" class="xr-opt__btn xr-opt__btn--small" data-act="use">Use</button>'}
            <button type="button" class="xr-opt__btn xr-opt__btn--small" data-act="rename">Rename</button>
            <button type="button" class="xr-opt__btn xr-opt__btn--small" data-act="copy">Copy npub</button>
            ${isActive ? '' : '<button type="button" class="xr-opt__btn xr-opt__btn--small xr-opt__btn--danger" data-act="remove">Remove</button>'}
        </div>`;
    }).join('');
    host.querySelectorAll('button[data-act]').forEach((btn) => {
        btn.addEventListener('click', () => onIdentityAction(btn));
    });
}

async function onIdentityAction(btn) {
    const status = document.getElementById('local-status');
    const row = btn.closest('.xr-opt__identity-row');
    const pubkey = row && row.getAttribute('data-pubkey');
    const act = btn.getAttribute('data-act');
    try {
        if (act === 'use') {
            if (!confirm(ROTATION_WARNING)) return;
            const profile = await IdentityProfiles.activate(pubkey);
            flash(status, `Switched to "${profile.label}". New captures publish under this identity; existing records keep their old stamps — use Start fresh workspace (Advanced) for a clean slate.`);
        } else if (act === 'rename') {
            // Label-only: bindings (workspaces, derived entity keys,
            // publish stamps) all key on the PUBKEY, so a relabel is
            // safe everywhere. The flash says so — the reasonable fear
            // here is that renaming re-derives something.
            const all = await IdentityProfiles.getAll();
            const p = all[pubkey];
            const label = prompt('New label for this profile:', p ? p.label : '');
            if (label === null) return;
            const profile = await IdentityProfiles.rename(pubkey, label);
            flash(status, `Renamed to "${profile.label}". Labels are display-only — workspace bindings and entity keys follow the pubkey, not the name.`);
        } else if (act === 'copy') {
            const all = await IdentityProfiles.getAll();
            const p = all[pubkey];
            if (p && p.npub) await navigator.clipboard.writeText(p.npub);
            flash(status, 'npub copied.');
            return;
        } else if (act === 'remove') {
            const all = await IdentityProfiles.getAll();
            const p = all[pubkey];
            if (!confirm(`Remove profile "${p ? p.label : pubkey}"? Its nsec is deleted with it — back it up first if you might need it again.`)) return;
            await IdentityProfiles.remove(pubkey);
            flash(status, 'Profile removed.');
        }
        await refreshLocalKeyState();
        await refreshActiveLine();
    } catch (e) {
        flash(status, (e && e.message) || String(e), false);
    }
}

async function identityCreate() {
    const status = document.getElementById('local-status');
    const label = document.getElementById('identity-new-label').value;
    if (!confirm(ROTATION_WARNING)) return;
    try {
        const profile = await IdentityProfiles.create(label);
        document.getElementById('identity-new-label').value = '';
        document.getElementById('identity-new-row').style.display = 'none';
        flash(status, `Created and switched to "${profile.label}".`);
        await refreshLocalKeyState();
        await refreshActiveLine();
    } catch (e) {
        flash(status, 'Create failed: ' + (e && e.message), false);
    }
}

// Phase 24.3 — the keystore-loss recovery surface for
// EntityModel.restoreDerivedKeys (ENTITY_IDENTITY_DESIGN §3): re-derive
// every missing owned entity key from the active primary. Derived-era
// entities recover their ORIGINAL pubkey; legacy random keys re-derive
// to a new one (reported, never hidden).
async function restoreEntityKeys() {
    const status = document.getElementById('local-status');
    try {
        await LocalKeyManager.init();
        const { restored, skipped, stampFailed } = await EntityModel.restoreDerivedKeys();
        // CW.4: entities derived under a DIFFERENT identity profile are
        // refused, loudly — restoring them here would mint wrong pubkeys.
        const skipNote = skipped.length
            ? ` ${skipped.length} entit${skipped.length === 1 ? 'y belongs' : 'ies belong'} to a DIFFERENT identity profile`
                + ` (${skipped.map((s) => s.name).join(', ')}) — switch to that profile to restore them.`
            : '';
        const unverified = restored.filter((r) => !r.verified).length;
        const unverifiedNote = unverified
            ? ` ${unverified} had no recorded origin — verify their pubkeys against published events`
                + ' (entities created before key derivation come back with a NEW pubkey).'
            : '';
        if (restored.length === 0 && skipped.length === 0) {
            flash(status, 'Nothing to restore — every owned entity already has its key.');
        } else if (restored.length === 0) {
            flash(status, `Nothing restored.${skipNote}`, false);
        } else {
            flash(status, `Restored ${restored.length} entity key${restored.length === 1 ? '' : 's'}: `
                + restored.map((r) => r.name).join(', ') + '.' + unverifiedNote + skipNote + (stampFailed ? ' Recording their origin failed (a storage error), so a later restore will ask again.' : ''), skipped.length === 0 && !stampFailed);
        }
    } catch (e) {
        flash(status, 'Restore failed: ' + (e && e.message), false);
    }
}

async function identitySaveCurrent() {
    const status = document.getElementById('local-status');
    const label = prompt('Label for the current identity (e.g. "Personal"):');
    if (label === null) return;
    try {
        const profile = await IdentityProfiles.saveCurrent(label);
        flash(status, `Saved as "${profile.label}".`);
        await refreshLocalKeyState();
    } catch (e) {
        flash(status, 'Save failed: ' + (e && e.message), false);
    }
}

async function refreshNip07State() {
    const el = document.getElementById('nip07-state');
    const state = await storageGet('xr_signing_state');
    if (state && state.method === 'nip07' && state.pubkey) {
        el.textContent = `Detected — pubkey ${state.pubkey.slice(0, 16)}…`;
    } else if (state && state.method === 'nip07-missing') {
        el.textContent = 'Not detected on the last visited tab.';
    } else {
        el.textContent = 'Status unknown — open any page with X-Ray loaded to detect.';
    }
}

async function localImport() {
    const status = document.getElementById('local-status');
    const value = document.getElementById('local-import-input').value;
    const label = document.getElementById('local-import-label').value || 'Imported';
    if (!confirm(ROTATION_WARNING)) return;
    try {
        const profile = await IdentityProfiles.importNsec(label, value);
        document.getElementById('local-import-input').value = '';
        document.getElementById('local-import-label').value = '';
        document.getElementById('local-import-row').style.display = 'none';
        flash(status, `Imported and switched to "${profile.label}".`);
        await refreshLocalKeyState();
        await refreshActiveLine();
        probeVaultAfterIdentityImport(browserApi).catch(() => {});
    } catch (e) {
        flash(status, 'Import failed: ' + (e && e.message), false);
    }
}

async function localExportShow() {
    const status = document.getElementById('local-status');
    const id = await storageGet('local_primary_identity');
    if (!id || !id.nsec) { flash(status, 'No key to export.', false); return; }
    const row = document.getElementById('local-export-row');
    const pre = document.getElementById('local-export-pre');
    pre.textContent = id.nsec;
    row.style.display = '';
}

async function localExportCopy() {
    const status = document.getElementById('local-status');
    const text = document.getElementById('local-export-pre').textContent;
    try {
        await navigator.clipboard.writeText(text);
        flash(status, 'Copied to clipboard.');
    } catch (e) {
        flash(status, 'Copy failed: ' + (e && e.message), false);
    }
}

// ------------------------------------------------------------------
// Workspace (Advanced): backup download + fresh-workspace reset
// ------------------------------------------------------------------

function downloadBlob(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
}

function downloadJson(obj, filename) {
    downloadBlob(new Blob([JSON.stringify(obj, null, 2)], { type: 'application/json' }), filename);
}

async function workspaceDownloadBackup() {
    const status = document.getElementById('workspace-status');
    try {
        const snapshot = await workspaceBackup();
        downloadJson(snapshot, `xray-workspace-${new Date().toISOString().slice(0, 10)}.json`);
        flash(status, 'Backup downloaded. It contains private keys — store it like an nsec.');
    } catch (e) {
        flash(status, 'Backup failed: ' + (e && e.message), false);
    }
}

// ------------------------------------------------------------------
// Legacy workspaces consolidation (2026-12-14) — shown ONLY when
// pre-unification non-default workspaces still sit on disk. Lets the
// user download per-workspace recovery backups, consolidate all content
// (including same-device entity keys) non-destructively into the
// unified archive, and remove the legacy copies once verified.
// ------------------------------------------------------------------

function wsBtn(label, danger = false) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'xr-opt__btn' + (danger ? ' xr-opt__btn--danger' : '');
    b.textContent = label;
    return b;
}

function summarizeConsolidationResult(res) {
    const parts = [];
    if (res.storage.idsAdded > 0) parts.push(`+${res.storage.idsAdded} storage record${res.storage.idsAdded === 1 ? '' : 's'}`);
    if (res.localKeysAdded > 0) parts.push(`+${res.localKeysAdded} entity key${res.localKeysAdded === 1 ? '' : 's'}`);
    let dbAdded = 0;
    let dbMerged = 0;
    for (const stores of Object.values(res.databases || {})) {
        for (const st of Object.values(stores || {})) {
            dbAdded += (st && st.added) || 0;
            dbMerged += (st && st.merged) || 0;
        }
    }
    if (dbAdded > 0) parts.push(`+${dbAdded} archive/audit/journal row${dbAdded === 1 ? '' : 's'}`);
    if (dbMerged > 0) parts.push(`${dbMerged} extraction${dbMerged === 1 ? '' : 's'} merged`);
    if (res.keyCollisions && res.keyCollisions.length > 0) {
        parts.push(`${res.keyCollisions.length} key collision${res.keyCollisions.length === 1 ? '' : 's'} kept local`);
    }
    if (res.errors && res.errors.length > 0) {
        parts.push(`${res.errors.length} database error${res.errors.length === 1 ? '' : 's'}`);
    }
    return parts.length ? parts.join(', ') : 'nothing new (already consolidated)';
}

async function renderLegacyWorkspaces() {
    const section = document.getElementById('legacy-ws-section');
    const host = document.getElementById('legacy-ws-list');
    const status = document.getElementById('legacy-ws-status');
    if (!section || !host) return;
    try {
        const { workspaces } = await detectLegacyWorkspaces();
        if (!workspaces.length) {
            section.hidden = true;
            host.replaceChildren();
            return;
        }
        section.hidden = false;
        host.replaceChildren();
        for (const ws of workspaces) {
            const row = document.createElement('div');
            row.className = 'xr-opt__wsrow' + (ws.wasActive ? ' xr-opt__wsrow--active' : '');

            const title = document.createElement('span');
            title.className = 'xr-opt__wsname';
            title.textContent = ws.label;
            title.title = ws.id;
            row.appendChild(title);

            const meta = document.createElement('span');
            meta.className = 'xr-opt__wsmeta';
            meta.textContent = ` — ${ws.storageKeys.length} storage store${ws.storageKeys.length === 1 ? '' : 's'}`
                + (ws.databases.length ? ` · ${ws.databases.length} database${ws.databases.length === 1 ? '' : 's'}` : '');
            row.appendChild(meta);

            if (ws.wasActive) {
                const badge = document.createElement('span');
                badge.className = 'xr-opt__wsbadge';
                badge.textContent = 'PREVIOUSLY ACTIVE';
                row.appendChild(badge);
            }

            const actions = document.createElement('span');
            actions.className = 'xr-opt__wsactions';
            const dlBtn = wsBtn('Download backup');
            dlBtn.addEventListener('click', async () => {
                try {
                    const snap = await collectLegacyWorkspaceSnapshot(ws.id);
                    downloadJson(snap, `xray-legacy-workspace-${ws.label.replace(/[^a-z0-9-]+/gi, '-')}-${new Date().toISOString().slice(0, 10)}.json`);
                    flash(status, `Downloaded backup for "${ws.label}".`);
                } catch (e) {
                    flash(status, 'Backup failed: ' + (e && e.message), false);
                }
            });
            actions.appendChild(dlBtn);
            row.appendChild(actions);
            host.appendChild(row);
        }
    } catch (e) {
        flash(status, 'Could not inspect legacy workspaces: ' + (e && e.message), false);
    }
}

async function consolidateLegacyWorkspacesFlow() {
    const status = document.getElementById('legacy-ws-status');
    const report = document.getElementById('legacy-ws-report');
    const btn = document.getElementById('legacy-ws-consolidate');
    if (btn) btn.disabled = true;
    try {
        flash(status, 'Consolidating legacy workspaces into the unified archive…');
        const { results, totalErrors } = await consolidateAllLegacyWorkspaces();
        if (report) {
            report.replaceChildren();
            const ul = document.createElement('ul');
            for (const res of results) {
                const li = document.createElement('li');
                li.textContent = `${res.label}: ${summarizeConsolidationResult(res)}`;
                ul.appendChild(li);
            }
            report.appendChild(ul);
            report.hidden = results.length === 0;
        }
        if (totalErrors > 0) {
            flash(status, `Consolidated with ${totalErrors} database error(s) — see report below. Legacy copies were left intact; re-run to retry.`, false);
        } else {
            flash(status, `Consolidated ${results.length} legacy workspace${results.length === 1 ? '' : 's'} into the unified archive. Reload any open X-Ray tabs; remove the legacy copies once verified.`);
        }
        await renderLegacyWorkspaces();
    } catch (e) {
        flash(status, 'Consolidation failed: ' + (e && e.message), false);
    } finally {
        if (btn) btn.disabled = false;
    }
}

async function removeLegacyWorkspacesFlow() {
    const status = document.getElementById('legacy-ws-status');
    const typed = prompt(
        'Remove all legacy workspace copies from this device?\n\n'
        + 'Make sure you have consolidated them (or downloaded backups) first. '
        + 'Your unified archive, saved identities, and settings are untouched.\n\n'
        + 'Type REMOVE to delete the legacy workspace copies.');
    if (typed === null) return;
    if (String(typed).trim().toUpperCase() !== 'REMOVE') {
        flash(status, 'Not removed — confirmation text did not match.', false);
        return;
    }
    try {
        const { removed } = await removeAllLegacyWorkspaces();
        flash(status, `Removed ${removed.length} legacy workspace cop${removed.length === 1 ? 'y' : 'ies'}.`);
        await renderLegacyWorkspaces();
    } catch (e) {
        flash(status, 'Remove failed: ' + (e && e.message), false);
    }
}

async function workspaceResetFlow() {
    const status = document.getElementById('workspace-status');
    const typed = prompt(
        'Reset your local archive?\n\n' +
        'CLEARS: entities (+ their keypairs and the entity-sync key), claims, ' +
        'evidence links, assessments, forensic findings, truth adjudications, ' +
        'platform accounts, portal viewer npubs, Library bookmarks, pins, ' +
        'comparisons, project questions and notes, the archive cache, audit ' +
        'records (audits cost money to recompute!), the signed-event ' +
        'journal, and the rebuildable Library, portal and network caches.\n\n' +
        'KEEPS: settings, relays, feature flags, the LLM key, and your saved ' +
        'identities.\n\n' +
        'Close every other X-Ray tab first — an open portal tab can block ' +
        'the cache deletion until it closes.\n\n' +
        'A backup will download first. Type RESET to continue.');
    if (typed === null) return;
    if (String(typed).trim().toUpperCase() !== 'RESET') {
        flash(status, 'Not reset — confirmation text did not match.', false);
        return;
    }
    try {
        const safety = await workspaceBackup();
        downloadJson(safety, `xray-workspace-${new Date().toISOString().slice(0, 10)}.json`);
        const result = await resetWorkspace();
        flash(status, `Archive reset: cleared ${result.cleared.length} stores and ${result.databases.length} caches. Reload any open X-Ray pages.`);
        await refreshLocalKeyState();
        await refreshActiveLine();
    } catch (e) {
        flash(status, 'Reset failed: ' + (e && e.message), false);
    }
}

// ------------------------------------------------------------------
// Full backup (Advanced): export / restore / signed-events bundle
// ------------------------------------------------------------------

function fmtBytes(n) {
    if (!Number.isFinite(n) || n < 0) return '?';
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`;
    if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
    return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

// Fire-and-forget: sizes the source-bytes checkbox label so the default-ON
// choice is informed. Failure just leaves the label empty.
async function refreshBackupEstimate() {
    const el = document.getElementById('backup-size-estimate');
    if (!el) return;
    try {
        const est = await estimateBackupSize();
        el.textContent = est.sourceDocCount
            ? `— ${est.sourceDocCount} document(s); backup ≈ ${fmtBytes(est.withBytes)} with, ${fmtBytes(est.withoutBytes)} without`
            : `— none stored; backup ≈ ${fmtBytes(est.withoutBytes)}`;
    } catch (_) {
        el.textContent = '';
    }
}

async function backupDownloadFull() {
    const status = document.getElementById('backup-status');
    const includeSourceBytes = document.getElementById('backup-include-bytes').checked;
    flash(status, 'Building backup…');
    try {
        const blob = await collectBackupBlob({ includeSourceBytes });
        downloadBlob(blob, `xray-backup-${new Date().toISOString().slice(0, 10)}.json`);
        flash(status, 'Backup downloaded. It contains private keys — store it like an nsec, never send it to anyone.');
    } catch (e) {
        flash(status, 'Backup failed: ' + (e && e.message), false);
    }
}

// The key-free export the sharing docs point at (B4c): same corpus,
// no identity material, stamped so Restore refuses it (merge is its
// path in). This is the file a colleague should ever receive.
async function backupDownloadShareable() {
    const status = document.getElementById('backup-status');
    const includeSourceBytes = document.getElementById('backup-include-bytes').checked;
    flash(status, 'Building shareable copy…');
    try {
        const blob = await collectBackupBlob({ includeSourceBytes, shareable: true });
        downloadBlob(blob, `xray-shareable-${new Date().toISOString().slice(0, 10)}.json`);
        flash(status, 'Shareable copy downloaded — no private keys or API credentials inside. '
            + 'A colleague brings it in with Import & merge.');
    } catch (e) {
        flash(status, 'Shareable copy failed: ' + (e && e.message), false);
    }
}

async function backupRestoreFromFile(file) {
    const status = document.getElementById('backup-status');
    // Hoisted so the catch can report what was already dropped before a
    // mid-restore failure (review: the buffered warns were silently
    // discarded on the failure path — a regression vs the old console,
    // which at least kept them in DevTools).
    const warns = [];
    try {
        const parsed = JSON.parse(await file.text());
        const problems = validateBackup(parsed);
        if (problems.length) throw new Error(problems.join('; '));
        const storageKeys = Object.keys(parsed.storage || {}).length;
        const dbNames = Object.keys(parsed.databases || {}).join(', ') || 'none';
        const typed = prompt(
            'Restore from backup?\n\n' +
            `REPLACES the current workspace, settings, identities, archive, and ` +
            `journal with the backup's contents (${storageKeys} storage keys; ` +
            `databases: ${dbNames}; exported ${parsed.exportedAt || 'unknown'}` +
            `${parsed.xrayVersion ? `; written by X-Ray ${parsed.xrayVersion}` : ''}).\n\n` +
            'A safety backup of the CURRENT data downloads first. Your API ' +
            'credentials (LLM key, cloud transcription keys, companion token) ' +
            'are untouched.\n\nType RESTORE to continue.');
        if (typed === null) return;
        if (String(typed).trim().toUpperCase() !== 'RESTORE') {
            flash(status, 'Not restored — confirmation text did not match.', false);
            return;
        }
        // A fresh attempt owns the report surface — a stale report from
        // an earlier merge must not be misread as this restore's.
        renderBackupReport([]);
        flash(status, 'Downloading safety backup…');
        downloadBlob(await collectBackupBlob({ includeSourceBytes: true }),
            `xray-backup-safety-${new Date().toISOString().slice(0, 10)}.json`);
        flash(status, 'Restoring…');
        await applyBackup(parsed, { warn: (m) => warns.push(m) });
        // Anything the restore DROPS (a store or database the current
        // schema doesn't know, a credential the file smuggled, a scope
        // narrowing) goes in the persistent report — these used to go
        // to the DevTools console, which no non-technical user has
        // open. The reload is NOT optional after a restore: every form
        // on this page still holds pre-restore state, and one Save
        // press would write it back over the restored settings. So the
        // report is stashed and re-rendered after the reload instead
        // of holding the stale page open to read it.
        if (warns.length) {
            stashBackupReport({
                lines: warns,
                headline: 'Restore report — parts of the file were NOT applied:',
                note: 'The rest of the backup is restored.'
            });
            flash(status, `Restored, with ${warns.length} part(s) skipped — reloading; `
                + 'the report stays on screen.');
        } else {
            flash(status, 'Restored — reloading…');
        }
        setTimeout(() => location.reload(), 1200);
    } catch (e) {
        const msg = 'Restore failed: ' + (e && e.message);
        // The refusals (shareable copy, newer-than-understood file)
        // carry multi-sentence guidance — a 3-second flash is not a
        // surface for that. They land in the persistent report, above
        // anything already dropped before a mid-restore failure.
        renderBackupReport([...warns, msg], {
            headline: 'Restore did not complete:',
            note: warns.length
                ? 'The skipped parts above were dropped before the failure; the safety '
                    + 'backup downloaded first holds the pre-restore state.'
                : null
        });
        flash(status, msg, false);
    }
}

// Merge-import — accrual, not replacement. A colleague's (or an older)
// backup folds INTO the current corpus: missing items added by id,
// extraction records merged at the claim-proposal (atom) level, local data never
// deleted or overwritten, config/identities in the file ignored.
async function backupMergeFromFile(file) {
    const status = document.getElementById('backup-status');
    const warns = [];   // hoisted — the catch reports what already landed
    try {
        const parsed = JSON.parse(await file.text());
        const problems = validateBackup(parsed);
        if (problems.length) throw new Error(problems.join('; '));
        const storageKeys = Object.keys(parsed.storage || {}).length;
        const dbNames = Object.keys(parsed.databases || {}).join(', ') || 'none';
        const typed = prompt(
            'Import & merge this backup into the current corpus?\n\n' +
            `ADDS the file's content to what you already have (${storageKeys} storage keys; ` +
            `databases: ${dbNames}; exported ${parsed.exportedAt || 'unknown'}).\n\n` +
            'Nothing local is deleted or overwritten: items are deduplicated by id, ' +
            'per-article extraction records merge at the claim-proposal level, and the ' +
            'file\'s settings/identities are ignored.\n\n' +
            'Imported quotes are re-located in YOUR copy of each article — offsets from ' +
            'another machine are never trusted — so analysis of an article you have not ' +
            'captured is reported rather than merged. Review decisions in the file are ' +
            'recorded as theirs, never applied as yours.\n\n' +
            'A safety backup of the CURRENT data downloads first.\n\nType MERGE to continue.');
        if (typed === null) return;
        if (String(typed).trim().toUpperCase() !== 'MERGE') {
            flash(status, 'Not merged — confirmation text did not match.', false);
            return;
        }
        // A fresh attempt owns the report surface.
        renderBackupReport([]);
        flash(status, 'Downloading safety backup…');
        downloadBlob(await collectBackupBlob({ includeSourceBytes: true }),
            `xray-backup-safety-${new Date().toISOString().slice(0, 10)}.json`);
        flash(status, 'Merging…');
        // Warn-channel drops (a store/database the current schema
        // doesn't know) join the persistent report below and suppress
        // the auto-reload, same rule as the extraction refusals.
        const summary = await mergeBackup(parsed, {
            warn: (m) => warns.push(m),
            onProgress: (p) => {
                if (p && p.total > 25) flash(status, `Merging… ${p.done}/${p.total} extraction records`);
            }
        });
        const s = summary.storage || {};
        let rowsAdded = 0;
        let rowsMerged = 0;
        let rowsSkipped = 0;
        for (const stores of Object.values(summary.databases || {})) {
            for (const st of Object.values(stores || {})) {
                rowsAdded += st.added || 0;
                rowsMerged += st.merged || 0;
                rowsSkipped += st.skipped || 0;
            }
        }
        const errs = summary.errors || [];
        const parts = [
            `${s.idsAdded || 0} item(s) added across ${(s.keysMerged || 0) + (s.keysAdded || 0)} storage key(s)`,
            `${rowsAdded} database record(s) added, ${rowsMerged} merged in place`
        ];
        if (rowsSkipped) parts.push(`${rowsSkipped} record(s) skipped (not safely mergeable — see the report below)`);

        // MA.7 — the extraction report. Refusals are actionable ("capture
        // that article and re-import"), so they go in a PERSISTENT element
        // rather than a status flash that self-clears after 3 seconds,
        // and anything refused SUPPRESSES the auto-reload that would
        // otherwise wipe both the report and the console.
        const extr = ((summary.databases || {})['xray-audits'] || {})['article-extractions'] || {};
        const reportLines = [
            ...errs.map((e) => `Database ${e.database} FAILED mid-merge: ${e.error} — `
                + 'what landed is saved; re-importing the same file is safe.'),
            ...warns,
            ...describeImportRefusals(extr.refusals, extr.unresolved)
        ];
        const held = (extr.refusals && (extr.refusals.noLocalText || extr.refusals.unlocatedQuotes
                                        || extr.refusals.unpinnedKey)) || 0;
        renderBackupReport(reportLines, {
            headline: held > 0
                ? 'Merge report — some analysis could NOT be verified against this machine’s text:'
                : 'Merge report:',
            note: held > 0
                ? 'Nothing was lost from this machine, and re-importing the same file '
                    + 'after capturing the missing articles is safe — the merge is idempotent.'
                : null
        });
        // A partial merge is reported as partial, never as a failure or
        // a clean success: what landed is already durable, and
        // re-running the same file is idempotent.
        if (errs.length) {
            flash(status,
                `Partly merged — ${parts.join('; ')}. ${errs.length} database stage(s) FAILED ` +
                `(${errs.map((e) => e.database).join(', ')}); what landed is saved and re-importing ` +
                'the same file is safe. See the report below.', false);
        } else if (warns.length) {
            flash(status, `Merged — ${parts.join('; ')}, with ${warns.length} part(s) skipped — `
                + 'see the report below.', false);
        } else if (held) {
            // Same suppressed-reload branch as errs/warns — the message
            // must not promise a reload the gate below never fires
            // (review: the "Reloading…" lie survived here after being
            // fixed on its two sibling branches).
            flash(status, `Merged — ${parts.join('; ')}. Some analysis needs action — `
                + 'see the report below.');
        } else {
            flash(status, `Merged — ${parts.join('; ')}. Reloading…`);
        }
        // Reload only when there is nothing for the user to read. A
        // refusal names articles they may want to capture, a warn names
        // data the merge dropped; wiping either three seconds later
        // would make the merge look clean when it wasn't.
        if (!held && !errs.length && !warns.length) setTimeout(() => location.reload(), 3000);
    } catch (e) {
        const msg = 'Merge failed: ' + (e && e.message);
        renderBackupReport([...warns, msg], {
            headline: 'Merge did not complete:',
            note: warns.length
                ? 'The parts above were skipped before the failure; what landed is saved, '
                    + 'and re-importing the same file is safe.'
                : null
        });
        flash(status, msg, false);
    }
}

// A restore's report must survive the post-restore reload (the reload
// itself is mandatory — the page's forms hold pre-restore state, and a
// Save press would clobber the restored settings). Stashed in
// sessionStorage across the reload, re-rendered once by init, then
// cleared.
const BACKUP_REPORT_STASH = 'xray:options:backup-report';
function stashBackupReport(payload) {
    try { sessionStorage.setItem(BACKUP_REPORT_STASH, JSON.stringify(payload)); } catch (_) { /* best-effort */ }
}
function renderStashedBackupReport() {
    try {
        const raw = sessionStorage.getItem(BACKUP_REPORT_STASH);
        if (!raw) return;
        sessionStorage.removeItem(BACKUP_REPORT_STASH);
        const p = JSON.parse(raw);
        renderBackupReport(p.lines || [], { headline: p.headline, note: p.note });
    } catch (_) { /* best-effort */ }
}

// The persistent half of a restore/merge outcome (MA.7, generalized in
// T1 to carry the warn channel too). Empty ⇒ hidden, so a clean run
// leaves no clutter behind.
function renderBackupReport(lines, { headline, note = null } = {}) {
    const host = document.getElementById('backup-merge-report');
    if (!host) return;
    host.textContent = '';
    if (!lines || !lines.length) { host.hidden = true; return; }
    host.hidden = false;
    const head = document.createElement('strong');
    head.textContent = headline || 'Report:';
    host.appendChild(head);
    const ul = document.createElement('ul');
    for (const line of lines) {
        const li = document.createElement('li');
        li.textContent = line;
        ul.appendChild(li);
    }
    host.appendChild(ul);
    if (note) {
        const el = document.createElement('div');
        el.className = 'xr-opt__hint';
        el.textContent = note;
        host.appendChild(el);
    }
}

// The win-plan §5.1 durability artifact: every published event, verbatim
// signed JSON, replayable by anyone against any relay. No keys inside.
async function backupExportEventsBundle() {
    const status = document.getElementById('backup-status');
    try {
        const bundle = await exportBundle();
        if (!bundle.count) {
            flash(status, 'Journal is empty — nothing has been published since the journal shipped.', false);
            return;
        }
        downloadJson(bundle, `xray-events-bundle-${new Date().toISOString().slice(0, 10)}.json`);
        flash(status, `Exported ${bundle.count} signed event(s).`);
    } catch (e) {
        flash(status, 'Export failed: ' + (e && e.message), false);
    }
}

async function bunkerTest() {
    const status = document.getElementById('bunker-test-status');
    const url = document.getElementById('bunker-url').value.trim() || DEFAULT_BUNKER_URL;
    flash(status, 'Connecting…');
    try {
        await NSecBunkerClient.connect(url);
        flash(status, 'Connected.');
    } catch (e) {
        flash(status, 'Failed: ' + (e && e.message), false);
    }
}

// Epistemic-audit import (13.5). The options-side gate is the archive
// match: the audit must be about text the user actually captured
// (current or a retained prior version). importAuditJson then applies
// the RQ1 invariant — re-hash, schema-validate — before anything
// persists. Local-only; publishing is 13.8 behind the flag.
async function importAuditFromFile(file) {
    const status = document.getElementById('audit-status');
    try {
        const parsed = JSON.parse(await file.text());
        const body = parsed && parsed.article && parsed.article.body_markdown;
        if (typeof body !== 'string' || !body) {
            throw new Error('not a scorer export — article.body_markdown missing');
        }
        const claimed = await canonicalArticleHash(body);
        const records = await listArticleSummaries();
        const match = records.find((r) => r.articleHash === claimed
            || (Array.isArray(r.priorVersions) && r.priorVersions.some((v) => v.articleHash === claimed)));
        if (!match) {
            throw new Error('no local capture matches this audit\'s article hash — capture the article first');
        }
        const summary = await importAuditJson(parsed, { localArticleHash: claimed });
        const bits = [`${summary.modulesValid} modules valid`];
        if (summary.modulesFailed) bits.push(`${summary.modulesFailed} failed validation`);
        if (summary.predictionsImported) bits.push(`${summary.predictionsImported} predictions`);
        if (summary.predictionsSkipped) bits.push(`${summary.predictionsSkipped} predictions skipped`);
        flash(status, summary.alreadyImported
            ? (summary.ledgerUpdated
                ? `Re-imported — ledger updated; changed events re-publish (${bits.join(', ')}).`
                : `Already imported — ledger unchanged (${bits.join(', ')}).`)
            : `Imported — ${bits.join(', ')}.`,
        summary.modulesFailed === 0);
    } catch (e) {
        flash(status, 'Import failed: ' + (e && e.message), false);
    }
}

// The audit ledger is PRECIOUS — audits cost money to recompute — so
// the design marks it export-included, never droppable. This is that
// export: the full xray-audits stores (runs incl. publish marks,
// predictions, resolutions) as one JSON file. No keys, no secrets —
// everything in it is local audit data.
async function exportAuditLedger() {
    const status = document.getElementById('audit-status');
    try {
        const [runs, predictions, resolutions] = await Promise.all([
            listRuns(), listPredictions(), listResolutions()
        ]);
        const payload = {
            format: 'xray-audit-ledger/1',
            exported_at: new Date().toISOString(),
            runs, predictions, resolutions
        };
        const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `xray-audit-ledger-${new Date().toISOString().slice(0, 10)}.json`;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        URL.revokeObjectURL(url);
        flash(status, `Exported ${runs.length} run(s), ${predictions.length} prediction(s), ${resolutions.length} resolution(s).`);
    } catch (e) {
        flash(status, 'Export failed: ' + (e && e.message), false);
    }
}

// ------------------------------------------------------------------
// Advanced
// ------------------------------------------------------------------

async function loadAdvanced() {
    refreshBackupEstimate(); // fire-and-forget — sizes the backup checkbox label
    const prefs = (await storageGet('preferences')) || {};
    document.getElementById('pref-archive-sensitivity').value =
        prefs.archive_banner_sensitivity || 'always';
    document.getElementById('pref-debug').checked = prefs.debug === true;

    // Experimental flags (metadata/feature-flags.js — stored under the
    // `xray:flags` key, not preferences).
    await loadFlags();
    loadSharingControls();
    // gate, not a publish path.
    document.getElementById('pref-network-page').checked = isEnabled('networkPage');
    document.getElementById('qa-open-network').hidden = !isEnabled('networkPage');

    // Moral lens (Phase 16): its control is PARKED (T3, 2026-08-09) —
    // the flag and every module survive, but there is no checkbox on
    // this page to read into. See the note in options.html.

    // AI vision — independent of llmAssist; shares the key.
    document.getElementById('pref-ai-vision').checked = isEnabled('aiVision');

    // Case synthesis (Phase 20.4) — requires llmAssist + the key on top.
    document.getElementById('pref-case-synthesis').checked = isEnabled('caseSynthesis');
    // (autoPreAnalyze retired in UA.3 — every Suggest click IS the one
    // cache-first map call now, so there is nothing left to prepay.)
    document.getElementById('pref-capture-automation').checked = isEnabled('captureAutomation');

    // Local transcription (companion service) + the LM Studio post-pass.
    // Port / URL / model live under their own storage keys (the LLM-key
    // pattern); blank fields mean "use the default".
    document.getElementById('pref-local-transcription').checked = isEnabled('localTranscription');
    document.getElementById('pref-direct-cloud-transcription').checked = isEnabled('directCloudTranscription');
    document.getElementById('pref-transcript-claim-drafts').checked = isEnabled('transcriptClaimDrafts');
    const rawPort = await new Promise((resolve) => {
        browserApi.storage.local.get([TRANSCRIBER_PORT_STORAGE],
            (res) => resolve(res ? res[TRANSCRIBER_PORT_STORAGE] : undefined));
    });
    document.getElementById('pref-transcriber-port').value = rawPort != null ? String(rawPort) : '';
    // Companion token: presence-only, like every credential below (B4a,
    // 2026-08-10 — this field used to load the stored VALUE into the
    // DOM, and JOURNAL 2026-08-08 records a real Hugging Face token
    // pasted here; the relabel that followed left the echo in place).
    setKeyStatus('transcriber-token-status', (await llmRawGet(TRANSCRIBER_TOKEN_STORAGE)).length > 0, 'token');
    document.getElementById('pref-transcriber-token').value = '';
    // Engine preference + cloud key presence (never the key VALUES —
    // the LLM-key rule: the DOM only ever learns whether one is set).
    // '' = never chosen: jobs carry no engine and the companion's own
    // default rules (the visible bottom tier of the hierarchy).
    const storedEngine = await llmRawGet(TRANSCRIBER_ENGINE_STORAGE);
    document.getElementById('pref-transcribe-engine').value =
        storedEngine ? normalizeEngine(storedEngine) : '';
    setKeyStatus('aai-key-status', (await llmRawGet(ASSEMBLYAI_KEY_STORAGE)).length > 0);
    setKeyStatus('dg-key-status', (await llmRawGet(DEEPGRAM_KEY_STORAGE)).length > 0);
    document.getElementById('pref-aai-key').value = '';
    document.getElementById('pref-dg-key').value = '';
    setupCompanionStatus();
    setupDiagnostics();
    document.getElementById('pref-lmstudio-url').value = await llmRawGet(LMSTUDIO_URL_STORAGE);
    document.getElementById('pref-lmstudio-model').value = await llmRawGet(LMSTUDIO_MODEL_STORAGE);

    // LLM assist (Phase 14.5). The flag lives in feature-flags; the key
    // + model live under their own chrome.storage.local keys. We never
    // load the key VALUE back into the DOM — only whether one is set.
    document.getElementById('pref-llm-assist').checked = isEnabled('llmAssist');
    const [hasKey, hasOpenAiKey, hasGeminiKey] = await Promise.all([
        llmRawGet(LLM_KEY_STORAGE).then((v) => v.length > 0),
        llmRawGet(LLM_OPENAI_KEY_STORAGE).then((v) => v.length > 0),
        llmRawGet(LLM_GEMINI_KEY_STORAGE).then((v) => v.length > 0)
    ]);
    await setupModelPicker({
        saved: await llmRawGet(LLM_MODEL_STORAGE),
        hasKey: hasKey || hasOpenAiKey || hasGeminiKey
    });
    setKeyStatus('llm-key-status', hasKey);
    setKeyStatus('llm-openai-key-status', hasOpenAiKey);
    setKeyStatus('llm-gemini-key-status', hasGeminiKey);
    document.getElementById('pref-llm-key').value = '';
    const openAiEl = document.getElementById('pref-llm-openai-key');
    if (openAiEl) openAiEl.value = '';
    const geminiEl = document.getElementById('pref-llm-gemini-key');
    if (geminiEl) geminiEl.value = '';

    // Per-kind suggestion toggles (default: entities + claims).
    populateLlmKinds();
    const rawKinds = await new Promise((resolve) => {
        browserApi.storage.local.get([LLM_SUGGEST_KINDS_STORAGE],
            (res) => resolve(res ? res[LLM_SUGGEST_KINDS_STORAGE] : undefined));
    });
    const enabledKinds = normalizeSuggestKinds(rawKinds);
    for (const { kind } of SUGGEST_KIND_LABELS) {
        const cb = document.getElementById(`pref-llm-kind-${kind}`);
        if (cb) cb.checked = enabledKinds.includes(kind);
    }

    await loadJevOptions(browserApi);
    await loadOverlayOptions();

    const overrides = prefs.config_overrides || {};
    document.getElementById('pref-cache-enabled').checked =
        overrides.article_cache_enabled !== false;
    document.getElementById('pref-cache-budget').value =
        overrides.article_cache_budget_mb != null ? overrides.article_cache_budget_mb : '';
    document.getElementById('pref-min-content').value =
        overrides.min_content_length != null ? overrides.min_content_length : '';
    document.getElementById('pref-max-claim').value =
        overrides.max_claim_length != null ? overrides.max_claim_length : '';
}

async function saveAdvanced() {
    if (!await canSaveAdvanced()) return;
    const prefs = (await storageGet('preferences')) || {};
    prefs.archive_banner_sensitivity =
        document.getElementById('pref-archive-sensitivity').value;
    prefs.debug = document.getElementById('pref-debug').checked;

    const cacheBudget = document.getElementById('pref-cache-budget').value;
    const minContent = document.getElementById('pref-min-content').value;
    const maxClaim = document.getElementById('pref-max-claim').value;
    prefs.config_overrides = {
        article_cache_enabled: document.getElementById('pref-cache-enabled').checked,
        article_cache_budget_mb: cacheBudget === '' ? null : Math.max(1, parseInt(cacheBudget, 10) || 0),
        min_content_length: minContent === '' ? null : Math.max(0, parseInt(minContent, 10) || 0),
        max_claim_length: maxClaim === '' ? null : Math.max(0, parseInt(maxClaim, 10) || 0)
    };

    await storageSet('preferences', prefs);

    // Hidden flags retain their explicit overrides when saving unrelated preferences.
    const editable = customSharing();
    if (editable) await saveSharingControls();

    const networkOn = document.getElementById('pref-network-page').checked;
    await setOverride('networkPage', networkOn ? true : null);
    document.getElementById('qa-open-network').hidden = !networkOn;

    // Kind-3 mirror (25.6): consent dialog on the off→on transition —
    // publishing who you follow is public and irrevocable in practice.
    const followPubBox = document.getElementById('pref-follow-publish');
    let followPubOn = editable && followPubBox.checked;
    if (followPubOn && !isEnabled('followListPublishing')) {
        const consent = confirm(
            'Publish your follow list?\n\n'
            + 'Enabling this lets the Network page mirror your GLOBAL follows '
            + 'as a standard NIP-02 contact list (kind 3), signed by your '
            + 'primary identity.\n\n'
            + '• WHO YOU FOLLOW becomes public — replaceable, but irrevocable '
            + 'in practice (relays and archives keep copies).\n'
            + '• Case- and entity-scoped follows never publish.\n'
            + '• Each publish merges with your existing remote kind 3 first, '
            + 'so a contact list from another client is preserved, never '
            + 'wiped.\n\n'
            + 'OK to enable; Cancel to keep follows local-only.');
        if (!consent) {
            followPubOn = false;
            followPubBox.checked = false;
        }
    }
    if (editable) await setOverride('followListPublishing', followPubOn ? true : null);

    // Moral lens (Phase 16): control PARKED (T3, 2026-08-09). Nothing
    // is written here — any existing `moralLens` override in storage is
    // left exactly as the user set it, so parking cannot silently flip
    // the flag for someone who had turned it on.

    // AI vision: same override shape.
    const visionOn = document.getElementById('pref-ai-vision').checked;
    await setOverride('aiVision', visionOn ? true : null);

    // Case synthesis (Phase 20.4).
    const synthOn = document.getElementById('pref-case-synthesis').checked;
    await setOverride('caseSynthesis', synthOn ? true : null);

    // Capture automation (Phase 27 K.4).
    const captureAutoOn = document.getElementById('pref-capture-automation').checked;
    await setOverride('captureAutomation', captureAutoOn ? true : null);

    // Local transcription + LM Studio claim drafts. The client pins both
    // services to loopback; a non-loopback LM Studio URL is refused here
    // with a visible message rather than silently ignored later.
    const transcribeOn = document.getElementById('pref-local-transcription').checked;
    await setOverride('localTranscription', transcribeOn ? true : null);
    // The companion-free route has its OWN flag: it is reachable with
    // the companion checkbox off, which is the entire point of it.
    const directOn = document.getElementById('pref-direct-cloud-transcription').checked;
    await setOverride('directCloudTranscription', directOn ? true : null);
    const draftsOn = document.getElementById('pref-transcript-claim-drafts').checked;
    await setOverride('transcriptClaimDrafts', draftsOn ? true : null);
    const portField = (document.getElementById('pref-transcriber-port').value || '').trim();
    if (portField === '' || String(sanitizePort(portField)) === portField) {
        if (portField === '') await llmRawRemove(TRANSCRIBER_PORT_STORAGE);
        else await llmRawSet(TRANSCRIBER_PORT_STORAGE, portField);
    } else {
        document.getElementById('pref-transcriber-port').value = '';
        await llmRawRemove(TRANSCRIBER_PORT_STORAGE);
        flash(document.getElementById('advanced-status'), 'Invalid transcriber port — reset to the default (8756).');
    }
    // Token saves only when typed — blank keeps the stored one (the
    // cloud-key pattern below; clearing is the explicit button). The
    // pre-B4 behavior where a blank field REMOVED the token is gone:
    // the field is no longer populated, so blank almost always means
    // "untouched", not "cleared".
    const tokenField = (document.getElementById('pref-transcriber-token').value || '').trim();
    if (tokenField) {
        await llmRawSet(TRANSCRIBER_TOKEN_STORAGE, tokenField);
        document.getElementById('pref-transcriber-token').value = '';
        setKeyStatus('transcriber-token-status', true, 'token');
    }

    // Engine preference: '' (companion default) REMOVES the key so jobs
    // carry no engine at all; cloud keys save only when the user typed
    // one (blank leaves the saved key untouched — the LLM-key pattern).
    const chosenEngine = document.getElementById('pref-transcribe-engine').value;
    if (chosenEngine) await llmRawSet(TRANSCRIBER_ENGINE_STORAGE, normalizeEngine(chosenEngine));
    else await llmRawRemove(TRANSCRIBER_ENGINE_STORAGE);
    for (const [fieldId, statusId, storageKey] of [
        ['pref-aai-key', 'aai-key-status', ASSEMBLYAI_KEY_STORAGE],
        ['pref-dg-key', 'dg-key-status', DEEPGRAM_KEY_STORAGE]
    ]) {
        const field = document.getElementById(fieldId);
        const typed = (field.value || '').trim();
        if (typed) {
            await llmRawSet(storageKey, typed);
            field.value = '';
            setKeyStatus(statusId, true);
        }
    }
    const lmUrlField = (document.getElementById('pref-lmstudio-url').value || '').trim();
    if (lmUrlField === '') {
        await llmRawRemove(LMSTUDIO_URL_STORAGE);
    } else if (loopbackUrl(lmUrlField)) {
        await llmRawSet(LMSTUDIO_URL_STORAGE, lmUrlField);
    } else {
        document.getElementById('pref-lmstudio-url').value = '';
        await llmRawRemove(LMSTUDIO_URL_STORAGE);
        flash(document.getElementById('advanced-status'),
            'LM Studio URL must be a loopback address (127.0.0.1 / localhost) — reset to the default.');
    }
    const lmModelField = (document.getElementById('pref-lmstudio-model').value || '').trim();
    if (lmModelField) await llmRawSet(LMSTUDIO_MODEL_STORAGE, lmModelField);
    else await llmRawRemove(LMSTUDIO_MODEL_STORAGE);

    // LLM assist: flag + model preference always; the key only when the
    // user typed a new one (blank leaves the saved key untouched).
    const llmOn = document.getElementById('pref-llm-assist').checked;
    await setOverride('llmAssist', llmOn ? true : null);
    await llmRawSet(LLM_MODEL_STORAGE, document.getElementById('pref-llm-model').value || DEFAULT_LLM_MODEL);
    let anyKeyUpdated = false;
    for (const [fieldId, storageKey, statusId] of [
        ['pref-llm-key', LLM_KEY_STORAGE, 'llm-key-status'],
        ['pref-llm-openai-key', LLM_OPENAI_KEY_STORAGE, 'llm-openai-key-status'],
        ['pref-llm-gemini-key', LLM_GEMINI_KEY_STORAGE, 'llm-gemini-key-status']
    ]) {
        const keyField = document.getElementById(fieldId);
        const typedKey = keyField ? (keyField.value || '').trim() : '';
        if (typedKey) {
            await llmRawSet(storageKey, typedKey);
            keyField.value = '';
            setKeyStatus(statusId, true);
            anyKeyUpdated = true;
        }
    }
    if (anyKeyUpdated) refreshModelPicker();   // a new key may reach a different account

    // Enabled suggestion kinds — stored as an explicit array (an empty
    // array is a valid "suggest nothing" choice; the pass surfaces that).
    const checkedKinds = SUGGEST_KIND_LABELS
        .map(({ kind }) => kind)
        .filter((kind) => {
            const cb = document.getElementById(`pref-llm-kind-${kind}`);
            return cb && cb.checked;
        });
    await llmRawSet(LLM_SUGGEST_KINDS_STORAGE, checkedKinds);
    await saveJevOptions(browserApi);
    await saveOverlayOptions();

    flash(document.getElementById('advanced-status'), 'Saved.');
}


// Companion service status — the live panel above the transcription
// settings. Replaces the old one-shot "Check service" line, which
// probed once at page load and then went stale: start the service and
// the page kept insisting it was unreachable until you clicked.
//
// Shape: a persistent container repainted in place (never re-created,
// or the aria-live announcement is lost — the #signing-active
// precedent), driven by a sequential poll that runs only while the
// Advanced tab is showing and the page is visible.
//
// The engine and its keys ARE extension storage now (the 2026-08-02
// posture, docs/JOURNAL.md); /health tells us what the SERVICE would do
// on its own, and deriveCompanionState reconciles the two so the panel
// says which engine will actually run.
const COMPANION_POLL_MS = 5000;   // > the 3000ms ping timeout, so probes cannot stack

let companionPoll = null;         // { stop() } — the only interval on this page

function renderCompanionStatus(state) {
    const host = document.getElementById('companion-status');
    const dotWrap = document.getElementById('companion-state');
    const detail = document.getElementById('companion-detail');
    const recovery = document.getElementById('companion-recovery');
    if (!host || !dotWrap || !detail || !recovery) return;

    host.classList.remove('xr-opt__companion--ok', 'xr-opt__companion--warn', 'xr-opt__companion--err');
    if (state.level !== 'checking') host.classList.add(`xr-opt__companion--${state.level}`);

    // Only touch the live region when the WORD changes — a polite region
    // repainted every 5s would nag a screen reader for no new information.
    if (dotWrap.textContent !== state.state) dotWrap.textContent = state.state;
    detail.textContent = state.detail || '';

    recovery.textContent = '';
    const hasRecovery = (state.steps && state.steps.length) || state.command;
    recovery.hidden = !hasRecovery;
    if (!hasRecovery) return;

    if (state.steps && state.steps.length) {
        const ol = document.createElement('ol');
        for (const step of state.steps) {
            const li = document.createElement('li');
            li.textContent = step;
            ol.appendChild(li);
        }
        recovery.appendChild(ol);
    }
    if (state.command) {
        const pre = document.createElement('code');
        pre.className = 'xr-opt__cmd';
        pre.textContent = state.command;
        recovery.appendChild(pre);

        const copy = document.createElement('button');
        copy.type = 'button';
        copy.className = 'xr-opt__btn xr-opt__btn--small';
        copy.style.marginTop = '8px';
        copy.textContent = 'Copy command';
        copy.addEventListener('click', async () => {
            try {
                await navigator.clipboard.writeText(state.command);
                copy.textContent = 'Copied';
                setTimeout(() => { copy.textContent = 'Copy command'; }, 2000);
            } catch (_) {
                copy.textContent = 'Copy failed';
            }
        });
        recovery.appendChild(copy);
    }
}

function setupCompanionStatus() {
    const btn = document.getElementById('transcriber-check');
    const host = document.getElementById('companion-status');
    if (!host) return;
    const toggle = document.getElementById('companion-on-demand');
    const http = document.getElementById('companion-http');
    const id = browserApi.runtime.id;
    const target = id === 'xray@nostr-article-capture' ? '--firefox' : `--chrome-id ${id}`;
    document.getElementById('companion-install').textContent =
        `uv run --no-project companion/transcriber/install.py ${target}`;
    let nativeMode;
    const syncMode = async () => {
        const enabled = await onDemandEnabled();
        if (enabled !== nativeMode) {
            nativeMode = enabled;
            toggle.checked = enabled;
            http.hidden = enabled;
            if (enabled) renderCompanionStatus({
                level: 'ok', state: 'On demand enabled',
                detail: 'Use Recheck now to test startup. The companion exits automatically when idle.'
            });
        }
        return enabled;
    };
    syncMode();

    // Reachability transitions are when the auth probe is worth its
    // extra request — not every tick.
    let lastReachable = null;

    const probe = async () => {
        let resp = null;
        try {
            const wantAuth = lastReachable !== true;
            resp = await browserApi.runtime.sendMessage({
                type: 'xray:transcribe:ping',
                probeAuth: wantAuth
            });
        } catch (_) {
            resp = { ok: false, error: 'Options page could not reach the extension worker.' };
        }
        lastReachable = !!(resp && resp.ok);
        const enginePrefEl = document.getElementById('pref-transcribe-engine');
        const port = Number(document.getElementById('pref-transcriber-port')?.value) || undefined;
        renderCompanionStatus(deriveCompanionState({
            resp,
            enginePref: enginePrefEl ? enginePrefEl.value : '',
            port: port || 8756,
            // DC.2: with a companion-free route configured, an absent
            // companion is a working state, not a fault to shout about.
            // Read the CHECKBOX, not the stored flag — the panel polls
            // live and must track an unsaved toggle the way the rest of
            // this form does.
            directEnabled: !!document.getElementById('pref-direct-cloud-transcription')?.checked
        }));
    };

    // Sequential, self-limiting: a slow ping delays the next tick rather
    // than stacking on top of it (the reader's transcribe-flow shape).
    const startPolling = () => {
        if (companionPoll) return;
        let stopped = false;
        let timer = null;
        const loop = async () => {
            if (stopped) return;
            if (!document.hidden && !toggle.disabled && isAdvancedVisible() && !(await syncMode())) await probe();
            if (stopped) return;
            timer = setTimeout(loop, COMPANION_POLL_MS);
        };
        loop();
        companionPoll = {
            stop() {
                stopped = true;
                if (timer) clearTimeout(timer);
                timer = null;
            }
        };
    };

    const stopPolling = () => {
        if (!companionPoll) return;
        companionPoll.stop();
        companionPoll = null;
    };

    // Idempotent: loadAdvanced() re-runs on the Clear-all path, which
    // would otherwise stack a second heartbeat.
    stopPolling();
    startPolling();

    if (!host.dataset.wired) {
        host.dataset.wired = '1';
        const copy = document.getElementById('companion-install-copy');
        copy.addEventListener('click', async () => {
            try {
                await navigator.clipboard.writeText(document.getElementById('companion-install').textContent);
                copy.textContent = 'Copied';
            } catch (_) { copy.textContent = 'Copy failed'; }
            setTimeout(() => { copy.textContent = 'Copy install command'; }, 2000);
        });
        toggle.addEventListener('change', async () => {
            toggle.disabled = true;
            try {
                if (toggle.checked) await browserApi.permissions.request(COMPANION_PERMISSION);
                else await browserApi.permissions.remove(COMPANION_PERMISSION);
                toggle.checked = await syncMode();
                lastReachable = null;
                await probe();
            } catch (error) {
                toggle.checked = !!nativeMode;
                renderCompanionStatus({ level: 'err', state: 'Permission change failed', detail: error.message });
            } finally {
                toggle.disabled = false;
            }
        });
        document.addEventListener('visibilitychange', () => {
            if (document.hidden) stopPolling();
            else if (isAdvancedVisible()) startPolling();
        });
        if (btn) {
            btn.addEventListener('click', async () => {
                btn.disabled = true;
                lastReachable = null;   // force the auth probe on a manual recheck
                try { await probe(); } finally { btn.disabled = false; }
            });
        }
    }
}

/** True while the Advanced tab is the one on screen. */
function isAdvancedVisible() {
    const sec = document.querySelector('.xr-opt__section[data-section="advanced"]');
    return !!(sec && sec.classList.contains('xr-opt__section--active'));
}

// Render the per-kind suggestion checkboxes from the single source of
// truth (SUGGEST_KIND_LABELS). Built with DOM nodes (no innerHTML) so the
// lint stays clean; labels/hints are static constants regardless.
function populateLlmKinds() {
    const host = document.getElementById('pref-llm-kinds');
    if (!host || host.childElementCount > 0) return;
    for (const { kind, label, hint } of SUGGEST_KIND_LABELS) {
        const wrap = document.createElement('label');
        wrap.className = 'xr-opt__field xr-opt__field--inline';
        const cb = document.createElement('input');
        cb.type = 'checkbox';
        cb.id = `pref-llm-kind-${kind}`;
        const span = document.createElement('span');
        const strong = document.createElement('strong');
        strong.textContent = label;
        span.appendChild(strong);
        span.appendChild(document.createTextNode(` — ${hint}`));
        wrap.appendChild(cb);
        wrap.appendChild(span);
        host.appendChild(wrap);
    }
    // 2026-07-20 — Suggest is the EXTRACTION pass. The judgment kinds
    // moved to their corpus-level homes; say where, so nobody hunts
    // for the old checkboxes.
    const note = document.createElement('p');
    note.className = 'xr-opt__hint';
    note.textContent = 'Relationships, assessments, and forensic findings are no longer '
        + 'suggested per capture — cross-article links and the per-subject forensic pass '
        + 'run from the case dashboard, where their evidence actually lives; assessments '
        + 'are authored in the reader\'s assess modal.';
    host.appendChild(note);
}

function clearProviderLlmKey(storageKey, fieldId, statusId, label) {
    return async () => {
        await llmRawRemove(storageKey);
        setKeyStatus(statusId, false);
        const field = document.getElementById(fieldId);
        if (field) field.value = '';
        flash(document.getElementById('llm-status'), `${label} key cleared.`);
    };
}

function setKeyStatus(statusId, saved, noun = 'key') {
    const el = document.getElementById(statusId);
    if (el) el.textContent = saved ? `A ${noun} is saved on this device.` : `No ${noun} saved yet.`;
}

function clearTranscriberKey(storageKey, fieldId, statusId, noun = 'key') {
    return async () => {
        await llmRawRemove(storageKey);
        document.getElementById(fieldId).value = '';
        setKeyStatus(statusId, false, noun);
        flash(document.getElementById('advanced-status'),
            `${noun.charAt(0).toUpperCase()}${noun.slice(1)} cleared.`);
    };
}

async function clearAll() {
    // The confirm must promise exactly what storageClearExtension
    // delivers. The old text claimed "entities, the keypair registry"
    // — but those keys (publications/people/organizations/
    // keypair_registry) are the LEGACY userscript stores; the modern
    // workspace (entities, local_keys, claims, the archives) lives
    // elsewhere and is untouched here. That is what "Start fresh
    // workspace" (above, Advanced) is for — say so.
    if (!confirm('Erase X-Ray SETTINGS: relays, preferences, the local signing key, '
        + 'the LLM API key, feature flags, and legacy userscript-era stores. '
        + 'Your workspace CONTENT (entities, claims, captured articles, archives) is NOT touched — '
        + 'use "Start fresh workspace" for that. This cannot be undone. Continue?')) return;
    await storageClearExtension();
    // Reset experimental flags too — otherwise a wipe leaves the
    // public judgment-publishing path enabled.
    try { await resetOverrides(); } catch (_) { /* best-effort */ }
    await Promise.all([loadRelays(), loadSigning(), loadAdvanced()]);
}

// ------------------------------------------------------------------
// Wire-up
// ------------------------------------------------------------------

document.addEventListener('DOMContentLoaded', async () => {
    // Build stamp in the header — removes "which build am I actually
    // running?" ambiguity (version alone doesn't identify a branch build).
    const buildEl = document.getElementById('xr-build-info');
    if (buildEl) buildEl.textContent = formatBuildInfo();

    wireTabs();
    // A restore that skipped parts of the file stashed its report
    // before reloading — surface it now, on the freshly-loaded page.
    renderStashedBackupReport();
    await Promise.all([
        loadRelays(),
        loadSigning(),
        loadAdvanced()
    ]);

    // Auto-activate Signing tab if not yet configured. Same derivation
    // as the banner and the active line — otherwise every visit to
    // Settings yanks a working user to Signing forever.
    const prefs = (await storageGet('preferences')) || {};
    const profile = await bindSetup();
    if (location.hash === '#setup' || profile === 'reader') activateTab('setup');
    else if (!(await signingIsConfigured(prefs))) activateTab('signing');

    // Quick-action header buttons (replace the old popup's role).
    document.getElementById('qa-toggle-capture').addEventListener('click', () => {
        browserApi.runtime.sendMessage({ type: 'xray:forward:xray:capture' });
    });
    document.getElementById('qa-open-entities').addEventListener('click', () => {
        browserApi.runtime.sendMessage({ type: 'xray:openEntities' });
    });
    document.getElementById('qa-open-library').addEventListener('click', () => {
        browserApi.tabs.create({ url: browserApi.runtime.getURL('src/library/index.html') });
    });
    document.getElementById('qa-open-portal').addEventListener('click', () => {
        browserApi.runtime.sendMessage({ type: 'xray:openPortal' });
    });
    document.getElementById('qa-open-network').addEventListener('click', () => {
        browserApi.runtime.sendMessage({ type: 'xray:openNetwork' });
    });
    document.getElementById('qa-capture-tips').addEventListener('click', () => {
        browserApi.runtime.sendMessage({ type: 'xray:openCaptureTips' });
    });

    document.getElementById('relays-save').addEventListener('click', saveRelays);
    document.getElementById('relays-reset').addEventListener('click', resetRelays);
    document.getElementById('relays-open-sync').addEventListener('click', () => {
        const url = browserApi.runtime.getURL('src/portal/index.html#sync');
        if (browserApi.tabs && typeof browserApi.tabs.create === 'function') browserApi.tabs.create({ url });
        else window.open(url, '_blank', 'noopener');
    });
    document.getElementById('relays-add').addEventListener('click', onRelayAdd);

    document.querySelectorAll('input[name="signing-method"]').forEach((r) => {
        r.addEventListener('change', refreshSigningPanels);
    });
    document.getElementById('signing-save').addEventListener('click', saveSigning);

    document.getElementById('identity-new-toggle').addEventListener('click', () => {
        const row = document.getElementById('identity-new-row');
        row.style.display = row.style.display === 'none' ? '' : 'none';
    });
    document.getElementById('identity-new-create').addEventListener('click', identityCreate);
    document.getElementById('identity-save-current').addEventListener('click', identitySaveCurrent);
    document.getElementById('restore-entity-keys').addEventListener('click', restoreEntityKeys);
    document.getElementById('workspace-backup').addEventListener('click', workspaceDownloadBackup);
    document.getElementById('workspace-reset').addEventListener('click', workspaceResetFlow);
    document.getElementById('legacy-ws-consolidate').addEventListener('click', consolidateLegacyWorkspacesFlow);
    document.getElementById('legacy-ws-remove').addEventListener('click', removeLegacyWorkspacesFlow);
    renderLegacyWorkspaces();
    document.getElementById('backup-download').addEventListener('click', backupDownloadFull);
    document.getElementById('backup-download-shareable').addEventListener('click', backupDownloadShareable);
    document.getElementById('backup-restore').addEventListener('click', () => {
        document.getElementById('backup-file').click();
    });
    document.getElementById('backup-file').addEventListener('change', (e) => {
        const file = e.target.files && e.target.files[0];
        if (file) backupRestoreFromFile(file);
        e.target.value = '';
    });
    document.getElementById('backup-merge').addEventListener('click', () => {
        document.getElementById('backup-merge-file').click();
    });
    document.getElementById('backup-merge-file').addEventListener('change', (e) => {
        const file = e.target.files && e.target.files[0];
        if (file) backupMergeFromFile(file);
        e.target.value = '';
    });
    document.getElementById('backup-events-bundle').addEventListener('click', backupExportEventsBundle);
    document.getElementById('local-import-toggle').addEventListener('click', () => {
        const row = document.getElementById('local-import-row');
        row.style.display = row.style.display === 'none' ? '' : 'none';
    });
    document.getElementById('local-import-save').addEventListener('click', localImport);
    document.getElementById('local-export-toggle').addEventListener('click', localExportShow);
    document.getElementById('local-export-copy').addEventListener('click', localExportCopy);
    document.getElementById('bunker-test').addEventListener('click', bunkerTest);

    document.getElementById('audit-import').addEventListener('click', () => {
        document.getElementById('audit-file').click();
    });
    document.getElementById('audit-export').addEventListener('click', () => {
        exportAuditLedger();
    });
    document.getElementById('audit-file').addEventListener('change', (e) => {
        const file = e.target.files && e.target.files[0];
        if (file) importAuditFromFile(file);
        e.target.value = '';
    });

    document.getElementById('advanced-save').addEventListener('click', saveAdvanced);
    document.getElementById('llm-key-clear').addEventListener('click',
        clearProviderLlmKey(LLM_KEY_STORAGE, 'pref-llm-key', 'llm-key-status', 'Anthropic'));
    document.getElementById('llm-openai-key-clear').addEventListener('click',
        clearProviderLlmKey(LLM_OPENAI_KEY_STORAGE, 'pref-llm-openai-key', 'llm-openai-key-status', 'OpenAI'));
    document.getElementById('llm-gemini-key-clear').addEventListener('click',
        clearProviderLlmKey(LLM_GEMINI_KEY_STORAGE, 'pref-llm-gemini-key', 'llm-gemini-key-status', 'Gemini'));
    document.getElementById('aai-key-clear').addEventListener('click',
        clearTranscriberKey(ASSEMBLYAI_KEY_STORAGE, 'pref-aai-key', 'aai-key-status'));
    document.getElementById('dg-key-clear').addEventListener('click',
        clearTranscriberKey(DEEPGRAM_KEY_STORAGE, 'pref-dg-key', 'dg-key-status'));
    document.getElementById('transcriber-token-clear').addEventListener('click',
        clearTranscriberKey(TRANSCRIBER_TOKEN_STORAGE, 'pref-transcriber-token',
            'transcriber-token-status', 'token'));
    bindBlossomOptions(browserApi);
    bindVaultOptions(browserApi);
    bindJevOptions(browserApi, { flash });
    bindOverlayOptions({ flash });
    document.getElementById('clear-all').addEventListener('click', clearAll);

    // Last act of init: the browser smoke waits for this stamp
    // (src/shared/smoke-anchors.js). Keep it last.
    markReady('options');
});
// Re-export for tests / debugging.
export { Storage, Crypto };


// Diagnostics (shared/diagnostics.js): copy the local error ring with
// the build identity, so a report is diagnosable without a console.
function setupDiagnostics() {
    const copy = document.getElementById('diagnostics-copy');
    const clear = document.getElementById('diagnostics-clear');
    const status = document.getElementById('diagnostics-status');
    if (!copy || copy.dataset.wired) return;
    copy.dataset.wired = '1';
    const say = (msg) => { if (status) status.textContent = msg; };
    copy.addEventListener('click', async () => {
        try {
            const entries = await readDiagnostics();
            const manifest = browserApi.runtime.getManifest ? browserApi.runtime.getManifest() : {};
            const info = getBuildInfo();
            const text = formatDiagnostics(entries, { version: manifest.version, commit: info && info.commit });
            await navigator.clipboard.writeText(text);
            say(`Copied ${entries.length} entr${entries.length === 1 ? 'y' : 'ies'}.`);
        } catch (err) { say('Copy failed: ' + ((err && err.message) || err)); }
    });
    // Self-test: the feature must be verifiable without contriving a
    // real failure. Field-found 2026-08-23: the walk instruction "clear
    // a key and let a transcribe refuse" was impossible — the DC.1
    // picker deliberately routes a keyless engine to Settings instead
    // of letting it fail. A diagnostics surface you can only verify by
    // breaking something is itself unverifiable.
    const testBtn = document.getElementById('diagnostics-test');
    if (testBtn) testBtn.addEventListener('click', async () => {
        try {
            recordDiagnostic('options', 'diagnostics self-test — this entry confirms capture and copy work');
            await flushDiagnostics();
            say('Test entry recorded — press Copy diagnostics to see it.');
        } catch (err) { say('Test failed: ' + ((err && err.message) || err)); }
    });
    if (clear) clear.addEventListener('click', async () => {
        try { await clearDiagnostics(); say('Cleared.'); }
        catch (err) { say('Clear failed: ' + ((err && err.message) || err)); }
    });
}
