// Settings → Relays → Cloud Vault (Encrypted Sync) section (Phases 1, 2 & 4).
//
// Extracted from options/index.js to keep options/index.js well under its
// structure-guards Rule 5 ceiling (mirroring ./blossom-section.js).
// Pure DOM creation (createElement / textContent) — zero innerHTML of untrusted
// strings, zero console.* calls, zero hardcoded user domains.

import { VAULT_STATE_KEY } from '../shared/vault-keys.js';

function sendMsg(browserApi, payload) {
    return new Promise((resolve) => {
        try {
            browserApi.runtime.sendMessage(payload, (resp) => {
                resolve(resp || { ok: false, error: 'No response from background worker' });
            });
        } catch (err) {
            resolve({ ok: false, error: (err && err.message) || String(err) });
        }
    });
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

function formatCounts(c) {
    if (!c || typeof c !== 'object') return '';
    const parts = [];
    if (c.articles) parts.push(`${c.articles} article${c.articles === 1 ? '' : 's'}`);
    if (c.claims) parts.push(`${c.claims} claim${c.claims === 1 ? '' : 's'}`);
    if (c.entities) parts.push(`${c.entities} entit${c.entities === 1 ? 'y' : 'ies'}`);
    if (c.audits) parts.push(`${c.audits} audit/brief record${c.audits === 1 ? '' : 's'}`);
    if (c.notes) parts.push(`${c.notes} note${c.notes === 1 ? '' : 's'}`);
    if (c.sourceDocs) parts.push(`${c.sourceDocs} PDF/doc${c.sourceDocs === 1 ? '' : 's'}`);
    if (c.events) parts.push(`${c.events} journal event${c.events === 1 ? '' : 's'}`);
    return parts.length > 0 ? parts.join(' · ') : '0 items';
}

function parseLines(raw) {
    return String(raw || '')
        .split(/[\n,]+/)
        .map((s) => s.trim())
        .filter(Boolean);
}

function renderStatusCard(resp) {
    const card = document.getElementById('vault-status-card');
    if (!card) return;
    card.replaceChildren();

    if (!resp || !resp.ok) {
        card.textContent = `Could not load Cloud Vault status: ${(resp && resp.error) || 'unknown error'}`;
        return;
    }

    const { config, state, syncing, hasLocalIdentity, effectiveRelays, effectiveBlossomServers } = resp;

    const headline = document.createElement('div');
    headline.style.fontWeight = '600';
    headline.style.marginBottom = '4px';
    if (!hasLocalIdentity) {
        headline.textContent = 'Local primary key required — set up or import your nsec in Settings ▸ Signing first.';
    } else if (syncing) {
        headline.textContent = '☁ Cloud Vault syncing…';
    } else if (!config.enabled) {
        headline.textContent = '☁ Cloud Vault is off (enable below for automatic encrypted Dropbox-style sync).';
    } else if (state.lastError) {
        headline.textContent = `☁ Cloud Vault attention needed: ${state.lastError}`;
    } else if (state.pendingChanges) {
        headline.textContent = `☁ Cloud Vault enabled · local changes queued (last synced ${formatAgo(state.lastSyncAt)})`;
    } else if (state.lastSyncAt) {
        headline.textContent = `☁ Cloud Vault synced · ${formatAgo(state.lastSyncAt)}`;
    } else {
        headline.textContent = '☁ Cloud Vault enabled · ready for first sync';
    }
    card.appendChild(headline);

    const countsLine = document.createElement('div');
    countsLine.className = 'xr-opt__hint';
    countsLine.style.margin = '0 0 4px';
    countsLine.textContent = `Library snapshot: ${formatCounts(state.counts)}`;
    card.appendChild(countsLine);

    const targets = document.createElement('div');
    targets.className = 'xr-opt__hint';
    targets.style.margin = '0';
    const relayText = effectiveRelays && effectiveRelays.length > 0
        ? effectiveRelays.join(', ')
        : 'none configured';
    const blossomText = effectiveBlossomServers && effectiveBlossomServers.length > 0
        ? effectiveBlossomServers.map((s) => s.url).join(', ')
        : 'none (small docs <=256 KB inline; configure Blossom for large PDFs)';
    targets.textContent = `Relays: ${relayText}  |  Blossom: ${blossomText}`;
    card.appendChild(targets);
}

function readFormConfig() {
    const enabledEl = document.getElementById('pref-vault-enabled');
    const autoEl = document.getElementById('pref-vault-autosync');
    const intEl = document.getElementById('pref-vault-interval');
    const relaysEl = document.getElementById('pref-vault-relays');
    const docsEl = document.getElementById('pref-vault-source-docs');
    const blossomEl = document.getElementById('pref-vault-blossom');
    const settingsEl = document.getElementById('pref-vault-settings');

    return {
        enabled: !!(enabledEl && enabledEl.checked),
        autoSync: !!(autoEl && autoEl.checked),
        intervalMinutes: Number(intEl && intEl.value) || 15,
        relays: parseLines(relaysEl ? relaysEl.value : ''),
        includeSourceDocs: !!(docsEl && docsEl.checked),
        blossomServers: parseLines(blossomEl ? blossomEl.value : '').map((url) => ({
            url,
            enabled: true,
            allowLan: true
        })),
        syncSettings: !!(settingsEl && settingsEl.checked)
    };
}

function populateForm(config) {
    const enabledEl = document.getElementById('pref-vault-enabled');
    const autoEl = document.getElementById('pref-vault-autosync');
    const intEl = document.getElementById('pref-vault-interval');
    const relaysEl = document.getElementById('pref-vault-relays');
    const docsEl = document.getElementById('pref-vault-source-docs');
    const blossomEl = document.getElementById('pref-vault-blossom');
    const settingsEl = document.getElementById('pref-vault-settings');

    if (enabledEl) enabledEl.checked = !!config.enabled;
    if (autoEl) autoEl.checked = config.autoSync !== false;
    if (intEl) intEl.value = String(config.intervalMinutes || 15);
    if (relaysEl) relaysEl.value = (config.relays || []).join('\n');
    if (docsEl) docsEl.checked = config.includeSourceDocs !== false;
    if (blossomEl) {
        blossomEl.value = (config.blossomServers || [])
            .map((s) => (typeof s === 'string' ? s : s && s.url))
            .filter(Boolean)
            .join('\n');
    }
    if (settingsEl) settingsEl.checked = config.syncSettings !== false;
}

/** Hydrate the Cloud Vault controls and live status card. */
export async function loadVaultOptions(browserApi) {
    if (!document.getElementById('pref-vault-enabled')) return;
    const resp = await sendMsg(browserApi, { type: 'xray:vault:status' });
    if (resp && resp.ok && resp.config) {
        populateForm(resp.config);
    }
    renderStatusCard(resp);
}

/** Persist Cloud Vault settings through the background worker (updating alarms). */
export async function saveVaultOptions(browserApi) {
    const config = readFormConfig();
    return await sendMsg(browserApi, { type: 'xray:vault:saveConfig', config });
}

function setActionStatus(text, isError = false) {
    const el = document.getElementById('vault-action-status');
    if (!el) return;
    el.textContent = text;
    el.classList.toggle('xr-opt__status--ok', !isError && Boolean(text));
    el.classList.toggle('xr-opt__status--err', isError && Boolean(text));
}

function setButtonsBusy(busy) {
    for (const id of ['vault-save', 'vault-probe', 'vault-sync-now', 'vault-force-push', 'vault-restore-merge', 'vault-restore-replace']) {
        const btn = document.getElementById(id);
        if (btn) btn.disabled = busy;
    }
}

/** Bind all Cloud Vault Settings buttons and live state refresh once on page load. */
export function bindVaultOptions(browserApi) {
    const saveBtn = document.getElementById('vault-save');
    if (!saveBtn || saveBtn.dataset.wired) return;
    saveBtn.dataset.wired = '1';

    saveBtn.addEventListener('click', async () => {
        setButtonsBusy(true);
        try {
            const resp = await saveVaultOptions(browserApi);
            if (!resp.ok) {
                setActionStatus(`Save failed: ${resp.error || 'unknown error'}`, true);
            } else {
                setActionStatus('Vault settings saved.');
                await loadVaultOptions(browserApi);
            }
        } finally {
            setButtonsBusy(false);
        }
    });

    const probeBtn = document.getElementById('vault-probe');
    if (probeBtn) {
        probeBtn.addEventListener('click', async () => {
            setButtonsBusy(true);
            setActionStatus('Checking relays for an encrypted Cloud Vault…');
            try {
                await saveVaultOptions(browserApi);
                const resp = await sendMsg(browserApi, { type: 'xray:vault:probe', includeFullPreview: true });
                if (!resp.ok) {
                    setActionStatus(`Check failed: ${resp.error || 'unknown error'}`, true);
                } else if (!resp.found) {
                    setActionStatus(`No encrypted Cloud Vault found on ${(resp.relays || []).join(', ') || 'configured relays'} yet.`);
                } else {
                    const when = resp.updatedAt ? `updated ${formatAgo(resp.updatedAt)}` : 'present';
                    setActionStatus(`Found encrypted Cloud Vault (${when}): ${formatCounts(resp.summary)} (${resp.recordCount} encrypted records).`);
                }
                await loadVaultOptions(browserApi);
            } finally {
                setButtonsBusy(false);
            }
        });
    }

    const runSync = async (forceFull) => {
        setButtonsBusy(true);
        setActionStatus(forceFull ? 'Uploading complete encrypted library to Vault…' : 'Syncing Cloud Vault (pull + push)…');
        try {
            await saveVaultOptions(browserApi);
            const resp = await sendMsg(browserApi, { type: 'xray:vault:sync', forceFull });
            if (!resp.ok) {
                const errText = (resp.error)
                    || (resp.pushed && resp.pushed.errors && resp.pushed.errors[0] && resp.pushed.errors[0].error)
                    || 'Some records could not sync';
                setActionStatus(`Sync finished with errors: ${errText}`, true);
            } else {
                const p = resp.pushed || {};
                const pul = (resp.pulled && resp.pulled.applied) || {};
                const parts = [];
                if (p.uploadedRecords) parts.push(`uploaded ${p.uploadedRecords} record(s)`);
                if (p.uploadedBlobs) parts.push(`${p.uploadedBlobs} encrypted PDF/doc(s) to Blossom`);
                if (p.deletedRecords) parts.push(`removed ${p.deletedRecords} deleted item(s)`);
                if (pul.storageWritten || pul.idbAdded || pul.idbUpdated) {
                    parts.push(`pulled ${(pul.storageWritten || 0) + (pul.idbAdded || 0) + (pul.idbUpdated || 0)} update(s)`);
                }
                if (pul.sourceDocsRestored) parts.push(`restored ${pul.sourceDocsRestored} PDF/doc(s)`);
                if (p.skippedLargeDocs) parts.push(`${p.skippedLargeDocs} large PDF(s) skipped — configure Blossom to sync them`);
                setActionStatus(parts.length > 0 ? `Synced: ${parts.join(', ')}.` : 'Already up to date.');
            }
            await loadVaultOptions(browserApi);
        } finally {
            setButtonsBusy(false);
        }
    };

    const syncBtn = document.getElementById('vault-sync-now');
    if (syncBtn) syncBtn.addEventListener('click', () => runSync(false));

    const forceBtn = document.getElementById('vault-force-push');
    if (forceBtn) forceBtn.addEventListener('click', () => runSync(true));

    const runRestore = async (mode) => {
        setButtonsBusy(true);
        setActionStatus('Inspecting remote Cloud Vault before restoring…');
        try {
            await saveVaultOptions(browserApi);
            const preview = await sendMsg(browserApi, { type: 'xray:vault:restore', mode, dryRun: true });
            if (!preview.ok) {
                setActionStatus(`Preview failed: ${preview.error || 'unknown error'}`, true);
                return;
            }
            if (!preview.found) {
                setActionStatus('No Cloud Vault found on your configured relays.', true);
                return;
            }
            const summary = formatCounts(preview.counts);
            const promptText = mode === 'replace'
                ? `Replace your local X-Ray library with the encrypted Cloud Vault?\n\nRemote Vault contains: ${summary} (${preview.recordCount} records).\n\nYour primary nsec and third-party API keys stay untouched. Local unsynced items not in the Vault will be replaced.`
                : `Merge the encrypted Cloud Vault into your local library?\n\nRemote Vault contains: ${summary} (${preview.recordCount} records).\n\nMissing items will be added and newer edits merged; nothing local will be wiped.`;
            if (!confirm(promptText)) {
                setActionStatus('Restore cancelled.');
                return;
            }
            setActionStatus(mode === 'replace' ? 'Restoring full library from Cloud Vault…' : 'Merging Cloud Vault into local library…');
            const res = await sendMsg(browserApi, { type: 'xray:vault:restore', mode, dryRun: false });
            if (!res.ok) {
                setActionStatus(`Restore finished with warnings: ${res.error || 'some blobs failed to download'}`, true);
            } else {
                const ap = res.applied || {};
                const docNote = ap.sourceDocsRestored ? `, ${ap.sourceDocsRestored} PDF/doc(s) decrypted from Blossom` : '';
                setActionStatus(`Vault ${mode === 'replace' ? 'restored' : 'merged'}: ${formatCounts(res.counts)}${docNote}.`);
            }
            await loadVaultOptions(browserApi);
        } finally {
            setButtonsBusy(false);
        }
    };

    const mergeBtn = document.getElementById('vault-restore-merge');
    if (mergeBtn) mergeBtn.addEventListener('click', () => runRestore('merge'));

    const replaceBtn = document.getElementById('vault-restore-replace');
    if (replaceBtn) replaceBtn.addEventListener('click', () => runRestore('replace'));

    // Keep the status card live as background sync runs.
    if (browserApi && browserApi.storage && browserApi.storage.onChanged) {
        browserApi.storage.onChanged.addListener((changes, area) => {
            if (area === 'local' && changes && changes[VAULT_STATE_KEY]) {
                sendMsg(browserApi, { type: 'xray:vault:status' }).then(renderStatusCard);
            }
        });
    }
}

/**
 * First-run convenience: right after the user imports their primary `nsec`
 * in Settings ▸ Signing, silently probe their configured relays for an
 * existing encrypted Cloud Vault and offer one-click restore in the Signing panel.
 */
export async function probeVaultAfterIdentityImport(browserApi) {
    const host = document.getElementById('local-vault-detected');
    if (!host) return;
    host.style.display = 'none';
    host.replaceChildren();

    const resp = await sendMsg(browserApi, { type: 'xray:vault:probe' });
    if (!resp || !resp.ok || !resp.found) return;

    const title = document.createElement('div');
    const strong = document.createElement('strong');
    strong.textContent = '☁ Encrypted Cloud Vault detected on your relays';
    title.appendChild(strong);
    host.appendChild(title);

    const detail = document.createElement('div');
    detail.className = 'xr-opt__hint';
    detail.style.margin = '4px 0 8px';
    const when = resp.updatedAt ? `last updated ${formatAgo(resp.updatedAt)} · ` : '';
    detail.textContent = `${when}${formatCounts(resp.summary)}. Restore your full library and enable automatic Cloud Vault sync on this machine?`;
    host.appendChild(detail);

    const actions = document.createElement('div');
    actions.className = 'xr-opt__actions';
    actions.style.marginTop = '4px';

    const status = document.createElement('span');
    status.className = 'xr-opt__status';

    const makeBtn = (label, mode, primary) => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = primary ? 'xr-opt__btn xr-opt__btn--primary' : 'xr-opt__btn';
        btn.textContent = label;
        btn.addEventListener('click', async () => {
            btn.disabled = true;
            status.textContent = 'Restoring encrypted Cloud Vault…';
            const res = await sendMsg(browserApi, { type: 'xray:vault:restore', mode, dryRun: false });
            if (!res.ok) {
                status.textContent = `Restore error: ${res.error || 'failed'}`;
                btn.disabled = false;
                return;
            }
            // Enable auto-sync so this restored device stays automatically synced.
            await sendMsg(browserApi, { type: 'xray:vault:saveConfig', config: { enabled: true, autoSync: true } });
            status.textContent = `Restored ${formatCounts(res.counts)} and enabled Cloud Vault auto-sync.`;
            await loadVaultOptions(browserApi);
        });
        return btn;
    };

    actions.appendChild(makeBtn('Restore full library & enable sync', 'replace', true));
    actions.appendChild(makeBtn('Merge into local library', 'merge', false));
    actions.appendChild(status);
    host.appendChild(actions);

    host.style.display = '';
}
