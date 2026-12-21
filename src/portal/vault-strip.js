// Portal Cloud Vault live status strip & reconciliation clarity note (Phase 2 & 3).
//
// Extracted from portal/index.js to stay within structure-guards Rule 5's
// 1500-line ceiling. Built strictly with createElement/textContent and uses
// only `xray:vault:*` runtime messages (never imports nostr-client.js).

import { el, clear } from './dom.js';
import { VAULT_CONFIG_KEY, VAULT_STATE_KEY } from '../shared/vault-keys.js';

let _lastStatus = null;

function sendVaultMsg(payload) {
    return new Promise((resolve) => {
        try {
            const api = (typeof browser !== 'undefined' && browser.runtime) ? browser
                : ((typeof chrome !== 'undefined' && chrome.runtime) ? chrome : null);
            if (!api || !api.runtime || !api.runtime.sendMessage) {
                resolve({ ok: false, error: 'Extension runtime unavailable' });
                return;
            }
            api.runtime.sendMessage(payload, (resp) => {
                resolve(resp || { ok: false, error: 'No response from background worker' });
            });
        } catch (err) {
            resolve({ ok: false, error: (err && err.message) || String(err) });
        }
    });
}

function openSettingsPage() {
    try {
        const api = (typeof browser !== 'undefined' && browser.runtime) ? browser : chrome;
        if (api && api.runtime && api.runtime.openOptionsPage) api.runtime.openOptionsPage();
    } catch (_) { /* non-extension context */ }
}

function formatAgo(msOrSec) {
    if (!msOrSec) return 'never';
    const ms = msOrSec > 1e12 ? msOrSec : msOrSec * 1000;
    const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
    if (diffSec < 15) return 'just now';
    if (diffSec < 60) return `${diffSec}s ago`;
    const mins = Math.floor(diffSec / 60);
    if (mins < 60) return `${mins}m ago`;
    const hrs = Math.floor(mins / 60);
    if (hrs < 48) return `${hrs}h ago`;
    return new Date(ms).toLocaleDateString();
}

function formatShortCounts(c) {
    if (!c || typeof c !== 'object') return '';
    const bits = [];
    if (c.articles) bits.push(`${c.articles} art`);
    if (c.claims) bits.push(`${c.claims} claims`);
    if (c.entities) bits.push(`${c.entities} entities`);
    if (c.audits) bits.push(`${c.audits} audits`);
    if (c.sourceDocs) bits.push(`${c.sourceDocs} PDFs`);
    return bits.join(' · ');
}

function renderVaultStrip(host, resp, { onSynced, onOpenSync }) {
    if (!host) return;
    clear(host);
    if (!resp || !resp.ok) {
        host.hidden = true;
        return;
    }
    host.hidden = false;
    _lastStatus = resp;

    const { config, state, syncing, hasLocalIdentity } = resp;
    const left = el('div', 'xr-vault-strip__left');
    const dot = el('span', 'xr-vault-strip__dot');
    const text = el('span', 'xr-vault-strip__text');

    let tone = 'idle';
    if (!hasLocalIdentity) {
        tone = 'idle';
        text.textContent = '☁ Cloud Vault: set up or import a local primary key in Settings ▸ Signing to enable encrypted full-library sync.';
    } else if (syncing) {
        tone = 'busy';
        text.textContent = '☁ Cloud Vault syncing encrypted library…';
    } else if (!config.enabled) {
        tone = 'idle';
        text.textContent = '☁ Cloud Vault is off — enable automatic encrypted sync so unpublished drafts, notes, audits, and PDFs stay backed up.';
    } else if (state.lastError) {
        tone = 'error';
        text.textContent = `☁ Cloud Vault sync error: ${state.lastError}`;
    } else if (state.pendingChanges) {
        tone = 'pending';
        const counts = formatShortCounts(state.counts);
        text.textContent = `☁ Cloud Vault · saving changes… (last synced ${formatAgo(state.lastSyncAt)}${counts ? ` · ${counts}` : ''})`;
    } else if (state.lastSyncAt) {
        tone = 'ok';
        const counts = formatShortCounts(state.counts);
        text.textContent = `☁ Cloud Vault synced · ${formatAgo(state.lastSyncAt)}${counts ? ` (${counts})` : ''}`;
    } else {
        tone = 'pending';
        text.textContent = '☁ Cloud Vault enabled · click Sync now to upload your encrypted library.';
    }
    dot.classList.add(`xr-vault-strip__dot--${tone}`);
    left.appendChild(dot);
    left.appendChild(text);
    host.appendChild(left);

    const actions = el('div', 'xr-vault-strip__actions');
    if (hasLocalIdentity && config.enabled) {
        const syncBtn = el('button', 'xr-portal__btn xr-portal__btn--ghost xr-vault-strip__btn', syncing ? 'Syncing…' : 'Sync now');
        syncBtn.type = 'button';
        syncBtn.disabled = !!syncing;
        syncBtn.addEventListener('click', async () => {
            syncBtn.disabled = true;
            syncBtn.textContent = 'Syncing…';
            const res = await sendVaultMsg({ type: 'xray:vault:sync' });
            const fresh = await sendVaultMsg({ type: 'xray:vault:status' });
            renderVaultStrip(host, fresh, { onSynced, onOpenSync });
            if (res && res.ok && res.pulled && res.pulled.applied) {
                const ap = res.pulled.applied;
                if ((ap.storageWritten || 0) + (ap.idbAdded || 0) + (ap.idbUpdated || 0) > 0 && typeof onSynced === 'function') {
                    onSynced();
                }
            }
        });
        actions.appendChild(syncBtn);
    }

    if (typeof onOpenSync === 'function') {
        const openSyncBtn = el('button', 'xr-portal__btn xr-portal__btn--ghost xr-vault-strip__btn', 'Vault & Sync');
        openSyncBtn.type = 'button';
        openSyncBtn.addEventListener('click', onOpenSync);
        actions.appendChild(openSyncBtn);
    }

    const cfgBtn = el('button', 'xr-portal__btn xr-portal__btn--ghost xr-vault-strip__btn', config.enabled ? 'Settings…' : 'Enable Cloud Vault…');
    cfgBtn.type = 'button';
    cfgBtn.addEventListener('click', openSettingsPage);
    actions.appendChild(cfgBtn);

    host.appendChild(actions);
}

/**
 * Mount the live Cloud Vault status strip into `#xr-vault-strip` and subscribe
 * to storage updates so background sync transitions render in real time.
 */
export function mountVaultStrip(host, { onSynced = null, onOpenSync = null } = {}) {
    if (!host) return;
    const refresh = () => {
        sendVaultMsg({ type: 'xray:vault:status' })
            .then((resp) => renderVaultStrip(host, resp, { onSynced, onOpenSync }))
            .catch(() => {});
    };
    refresh();

    try {
        const api = (typeof browser !== 'undefined' && browser.storage) ? browser
            : ((typeof chrome !== 'undefined' && chrome.storage) ? chrome : null);
        if (api && api.storage && api.storage.onChanged) {
            api.storage.onChanged.addListener((changes, area) => {
                if (area === 'local' && changes && (changes[VAULT_STATE_KEY] || changes[VAULT_CONFIG_KEY])) {
                    refresh();
                }
            });
        }
    } catch (_) { /* non-extension context */ }
}

/**
 * Append a clear distinction note to the Archive reconciliation panel so users
 * can tell Private Cloud Vault backup apart from Public NOSTR publishing.
 */
export function appendReconVaultNote(host) {
    if (!host) return;
    const note = el('div', 'xr-recon__legend xr-recon__vault-note');
    const apply = (resp) => {
        if (!resp || !resp.ok) {
            note.textContent = 'Note: "local only" above means not yet published as public NOSTR events.';
            return;
        }
        if (resp.config && resp.config.enabled && resp.state && resp.state.lastSyncAt) {
            note.textContent = `☁ Cloud Vault backed up (${formatAgo(resp.state.lastSyncAt)}): "local only" above refers to public NOSTR publishing — your unpublished drafts, notes, and audits are encrypted and safely synced in your private Vault.`;
        } else if (resp.config && resp.config.enabled) {
            note.textContent = '☁ Cloud Vault is enabled: "local only" above refers to public NOSTR publishing. Run Sync now to encrypt and back up unpublished drafts to your private Vault.';
        } else {
            note.textContent = 'Tip: "local only" above refers to public NOSTR publishing. Enable Cloud Vault in Settings ▸ Relays to automatically encrypt and back up unpublished drafts across devices.';
        }
    };
    if (_lastStatus) {
        apply(_lastStatus);
    } else {
        apply(null);
        sendVaultMsg({ type: 'xray:vault:status' }).then(apply).catch(() => {});
    }
    host.appendChild(note);
}
