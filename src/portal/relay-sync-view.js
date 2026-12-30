// Portal Relay Sync view — two-way consolidation between remote relays
// and local storage (Pull from remote relays → Local; Push from Local →
// target relay(s)).
//
// Built with createElement/textContent only (no dynamic innerHTML).
// Routes all relay queries through `xray:relay:query` and all publishes
// through `relay-sync-push.js` (which uses `publish-gate.js`) — never
// imports `nostr-client.js`.

import { shortNpub } from '../shared/researcher.js';
import { el, clear, truncate } from './dom.js';
import { Signer } from '../shared/signer.js';
import { Storage } from '../shared/storage.js';
import { Utils } from '../shared/utils.js';
import {
    LEGACY_NAC_RELAYS,
    parsePubkeyInput, parseRelayUrlsInput, normalizeSyncRelayUrl,
    fetchFromSourceRelays, planRelayPull, applyRelayPull
} from '../shared/relay-sync-pull.js';
import {
    planRelayPush, executeRelayPush, indexTargetRelayPresence
} from '../shared/relay-sync-push.js';
import { openArchivedInReader } from './open-archived.js';

const PRESET_RELAYS = [
    'wss://relay.primal.net',
    'wss://relay.damus.io',
    'wss://nos.lol',
    'wss://relay.nostr.band'
];

const PACING_PRESETS = {
    balanced: { label: 'Balanced (3 concurrent, 50ms)', concurrency: 3, delayMs: 50 },
    gentle:   { label: 'Gentle (1 concurrent, 250ms — rate-limited relays)', concurrency: 1, delayMs: 250 },
    fast:     { label: 'Fast (6 concurrent, 0ms — personal/local relay)', concurrency: 6, delayMs: 0 }
};

function sendRelayQuery(filter, relays, timeoutMs = 8000) {
    return new Promise((resolve) => {
        try {
            chrome.runtime.sendMessage({ type: 'xray:relay:query', relays, filter, timeoutMs }, (resp) => {
                if (chrome.runtime.lastError) {
                    resolve({ ok: false, error: chrome.runtime.lastError.message });
                    return;
                }
                resolve(resp || { ok: false, error: 'No response from service worker' });
            });
        } catch (err) {
            resolve({ ok: false, error: (err && err.message) || String(err) });
        }
    });
}

function makeCheckboxRow(labelText, checked, hint = '') {
    const label = el('label', 'xr-rsync__check');
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.checked = !!checked;
    label.appendChild(input);
    const body = el('span', 'xr-rsync__check-body');
    const main = el('span', 'xr-rsync__check-label', labelText);
    body.appendChild(main);
    if (hint) body.appendChild(el('span', 'xr-rsync__hint', hint));
    label.appendChild(body);
    return { label, input, main };
}

function makeProgressBar() {
    const wrap = el('div', 'xr-rsync__progress');
    wrap.hidden = true;
    const track = el('div', 'xr-rsync__track');
    const fill = el('div', 'xr-rsync__fill');
    track.appendChild(fill);
    const text = el('div', 'xr-rsync__progress-text');
    wrap.appendChild(track);
    wrap.appendChild(text);
    return {
        wrap,
        update(done, total, msg) {
            wrap.hidden = false;
            const pct = total > 0 ? Math.min(100, Math.round((done / total) * 100)) : 0;
            fill.style.width = `${pct}%`;
            text.textContent = msg;
        },
        hide() { wrap.hidden = true; }
    };
}

function renderPulledArticlesList(host, articles, { canOpen = false } = {}) {
    if (!Array.isArray(articles) || articles.length === 0) return;
    const nacCount = articles.filter((a) => a && a.legacyNac).length;
    const det = el('details', 'xr-rsync__articles');
    const summaryText = canOpen
        ? `Synced local articles (${articles.length}${nacCount ? ` · ${nacCount} from nostr-article-capture` : ''}) — open in reader`
        : `Articles found (${articles.length}${nacCount ? ` · ${nacCount} from nostr-article-capture` : ''})`;
    det.appendChild(el('summary', null, summaryText));
    const ul = el('ul', 'xr-rsync__article-list');
    for (const art of articles.slice(0, 200)) {
        const li = el('li', 'xr-rsync__article-row');
        const main = el('div', 'xr-rsync__article-main');
        main.appendChild(el('span', 'xr-rsync__article-title', truncate(art.title || art.url, 110)));
        const meta = el('span', 'xr-rsync__hint');
        const bits = [];
        if (art.domain) bits.push(art.domain);
        if (art.createdAt) bits.push(new Date(art.createdAt * 1000).toLocaleDateString());
        if (art.legacyNac) bits.push('nostr-article-capture');
        if (canOpen) bits.push(art.added ? 'added' : 'already local');
        else bits.push(art.isNew ? 'new' : 'already local');
        meta.textContent = bits.join(' · ');
        main.appendChild(meta);
        li.appendChild(main);
        if (canOpen && art.url) {
            const btn = el('button', 'xr-portal__btn xr-portal__btn--ghost', 'Open in reader');
            btn.type = 'button';
            btn.addEventListener('click', async () => {
                btn.disabled = true;
                const out = await openArchivedInReader(art.url);
                if (!out.ok) {
                    btn.textContent = 'Open failed';
                    Utils.error('Relay Sync: open archived article failed', out.error);
                }
                btn.disabled = false;
            });
            li.appendChild(btn);
        }
        ul.appendChild(li);
    }
    if (articles.length > 200) {
        ul.appendChild(el('li', 'xr-rsync__hint', `… +${articles.length - 200} more articles`));
    }
    det.appendChild(ul);
    host.appendChild(det);
}

function renderSummaryGrid(host, rows) {
    clear(host);
    const grid = el('div', 'xr-rsync__grid');
    for (const { label, value, detail } of rows) {
        const card = el('div', 'xr-rsync__stat');
        card.appendChild(el('div', 'xr-rsync__stat-label', label));
        card.appendChild(el('div', 'xr-rsync__stat-val', String(value)));
        if (detail) card.appendChild(el('div', 'xr-rsync__stat-sub', detail));
        grid.appendChild(card);
    }
    host.appendChild(grid);
}

function formatModelBreakdown(byModel) {
    const entries = Object.entries(byModel || {}).filter(([, n]) => n > 0);
    if (!entries.length) return '';
    return entries.map(([k, n]) => `${n} ${k}`).join(', ');
}

/** Collect every known local pubkey (resolved identities, viewers, saved profiles, manual npubs). */
export async function collectKnownPubkeys(identities = [], viewers = []) {
    const map = new Map();
    const add = (pubkey, label, defaultChecked) => {
        if (typeof pubkey !== 'string' || !/^[0-9a-f]{64}$/i.test(pubkey)) return;
        const pk = pubkey.toLowerCase();
        const prev = map.get(pk);
        if (prev) {
            if (label && !prev.labels.includes(label)) prev.labels.push(label);
            if (defaultChecked) { prev.checked = true; prev.mine = true; }
            return;
        }
        map.set(pk, { pubkey: pk, labels: label ? [label] : [], checked: !!defaultChecked, mine: !!defaultChecked });
    };
    for (const id of identities) add(id.pubkey, (id.sources || []).join(', ') || 'identity', true);
    try {
        const primary = await Storage.primaryIdentity.get();
        if (primary && primary.pubkey) add(primary.pubkey, 'Local identity', true);
    } catch (_) { /* best-effort */ }
    try {
        // `identity_profiles` is stored as `{ [pubkey]: { pubkey, npub, label, ... } }`.
        const profiles = await Storage.get('identity_profiles', {});
        const list = Array.isArray(profiles) ? profiles : Object.values(profiles || {});
        for (const p of list) {
            if (p && p.pubkey) add(p.pubkey, p.label ? `profile: ${p.label}` : 'saved profile', true);
        }
    } catch (_) { /* best-effort */ }
    for (const v of viewers) add(v.pubkey, 'viewer — check to include in pull', false);
    try {
        // Fallback read of `portal_identities` in case Relay Sync opened before boot() finished.
        const manual = await Storage.get('portal_identities', []);
        for (const pk of Array.isArray(manual) ? manual : []) {
            if (!map.has(String(pk || '').toLowerCase())) {
                add(pk, 'viewer — check to include in pull', false);
            }
        }
    } catch (_) { /* best-effort */ }
    return [...map.values()];
}

/**
 * Render the dedicated Relay Sync view into `host`.
 * Returns `{ syncKeys(identities, viewers, entityCount) }` so the portal
 * can live-update the key checkboxes when the user adds/removes header chips
 * without clobbering edited relay inputs or an active sync.
 */
export async function renderRelaySyncView(host, {
    identities = [],
    viewers = [],
    entityCount = 0,
    relays = [],
    writeRelays = [],
    callbacks = {}
} = {}) {
    clear(host);

    const wrap = el('div', 'xr-rsync');
    const head = el('div', 'xr-view__head');
    const back = el('button', 'xr-portal__btn xr-portal__btn--ghost', '← Back to Archive');
    back.type = 'button';
    back.addEventListener('click', () => { if (callbacks.onBack) callbacks.onBack(); });
    head.appendChild(back);
    head.appendChild(el('span', 'xr-view__title', 'Relay Sync'));
    wrap.appendChild(head);

    wrap.appendChild(el('p', 'xr-rsync__intro',
        'Two complementary layers keep your archive safe: Cloud Vault (Section 0) encrypts and automatically syncs '
        + 'your ENTIRE local library — including unpublished captures, drafts, audits, extractions, briefs, notes, and '
        + 'PDFs — privately to your own key. Public NOSTR Relay Sync (Sections 1 & 2) pulls or pushes public signed '
        + 'NOSTR events across relays. NIP-42 AUTH challenges are answered automatically when using Local or NSecBunker signing.'));

    const [knownPubkeys, structuredRelays] = await Promise.all([
        collectKnownPubkeys(identities, viewers),
        Storage.relays.get().catch(() => ({ relays: [] }))
    ]);
    const configuredAll = (structuredRelays && Array.isArray(structuredRelays.relays)) ? structuredRelays.relays : [];
    const defaultReadRelays = configuredAll.filter((r) => r.enabled && r.read).map((r) => r.url);
    const defaultWriteRelays = configuredAll.filter((r) => r.enabled && r.write).map((r) => r.url);
    const initialSourceRelays = defaultReadRelays.length ? defaultReadRelays : relays;
    const initialTargetRelays = defaultWriteRelays.length ? defaultWriteRelays : (writeRelays.length ? writeRelays : relays);

    // =================================================================
    // SECTION 0: CLOUD VAULT (FULL ENCRYPTED LIBRARY SYNC)
    // =================================================================
    const sendVault = (payload) => new Promise((resolve) => {
        try {
            chrome.runtime.sendMessage(payload, (resp) => {
                if (chrome.runtime.lastError) {
                    resolve({ ok: false, error: chrome.runtime.lastError.message });
                    return;
                }
                resolve(resp || { ok: false, error: 'No response from service worker' });
            });
        } catch (err) {
            resolve({ ok: false, error: (err && err.message) || String(err) });
        }
    });

    const vaultCard = el('section', 'xr-rsync__card');
    vaultCard.appendChild(el('h2', 'xr-rsync__heading', '0. Cloud Vault — Full Encrypted Library Sync (Private)'));
    vaultCard.appendChild(el('p', 'xr-rsync__hint',
        'Dropbox-style encrypted backup and multi-device sync for everything stored locally '
        + '(unpublished articles, prior versions, claims, assessments, entities & keys, audits, '
        + 'article extractions, case briefs, entity pages, page notes, and encrypted PDFs via Blossom). '
        + 'Encrypted client-side with NIP-44 v2 + AES-256-GCM; your primary nsec and API keys never leave this browser.'));

    const vaultStatusLine = el('div', 'xr-rsync__hint', 'Loading Cloud Vault status…');
    vaultCard.appendChild(vaultStatusLine);
    const vaultTargetsLine = el('div', 'xr-rsync__hint', '');
    vaultCard.appendChild(vaultTargetsLine);

    const vaultBtnRow = el('div', 'xr-rsync__actions');
    const vSyncBtn = el('button', 'xr-portal__btn', '☁ Sync Vault Now');
    vSyncBtn.type = 'button';
    const vProbeBtn = el('button', 'xr-portal__btn xr-portal__btn--ghost', 'Check Vault on Relay');
    vProbeBtn.type = 'button';
    const vMergeBtn = el('button', 'xr-portal__btn xr-portal__btn--ghost', 'Merge from Vault…');
    vMergeBtn.type = 'button';
    const vReplaceBtn = el('button', 'xr-portal__btn xr-portal__btn--ghost', 'Full Restore…');
    vReplaceBtn.type = 'button';
    const vCfgBtn = el('button', 'xr-portal__btn xr-portal__btn--ghost', 'Vault Settings…');
    vCfgBtn.type = 'button';
    vaultBtnRow.append(vSyncBtn, vProbeBtn, vMergeBtn, vReplaceBtn, vCfgBtn);
    vaultCard.appendChild(vaultBtnRow);

    const vaultResultLine = el('div', 'xr-rsync__hint', '');
    vaultCard.appendChild(vaultResultLine);

    const fmtVaultCounts = (c) => {
        if (!c || typeof c !== 'object') return '0 items';
        const parts = [];
        if (c.articles) parts.push(`${c.articles} articles`);
        if (c.claims) parts.push(`${c.claims} claims`);
        if (c.entities) parts.push(`${c.entities} entities`);
        if (c.audits) parts.push(`${c.audits} audits/briefs`);
        if (c.notes) parts.push(`${c.notes} notes`);
        if (c.sourceDocs) parts.push(`${c.sourceDocs} PDFs/docs`);
        return parts.length ? parts.join(' · ') : '0 items';
    };

    const refreshVaultCard = async () => {
        const st = await sendVault({ type: 'xray:vault:status' });
        if (!st || !st.ok) {
            vaultStatusLine.textContent = `Vault status unavailable: ${(st && st.error) || 'unknown error'}`;
            return;
        }
        const when = st.state && st.state.lastSyncAt
            ? new Date(st.state.lastSyncAt).toLocaleString()
            : 'never';
        const modeLabel = st.config && st.config.enabled
            ? (st.config.autoSync ? `Enabled (auto-sync every ${st.config.intervalMinutes || 15}m)` : 'Enabled (manual)')
            : 'Off (click Vault Settings… to enable auto-sync)';
        vaultStatusLine.textContent = `Status: ${modeLabel} · Last sync: ${when} · Snapshot: ${fmtVaultCounts(st.state && st.state.counts)}`;
        const rText = (st.effectiveRelays && st.effectiveRelays.length) ? st.effectiveRelays.join(', ') : 'none';
        const bText = (st.effectiveBlossomServers && st.effectiveBlossomServers.length)
            ? st.effectiveBlossomServers.map((s) => s.url).join(', ')
            : 'none configured';
        vaultTargetsLine.textContent = `Vault relays: ${rText}  |  Blossom: ${bText}`;
    };

    const setVaultBusy = (busy) => {
        vSyncBtn.disabled = busy;
        vProbeBtn.disabled = busy;
        vMergeBtn.disabled = busy;
        vReplaceBtn.disabled = busy;
    };

    vSyncBtn.addEventListener('click', async () => {
        setVaultBusy(true);
        vaultResultLine.textContent = 'Syncing encrypted Cloud Vault (pull + push)…';
        const res = await sendVault({ type: 'xray:vault:sync' });
        setVaultBusy(false);
        if (!res.ok) {
            vaultResultLine.textContent = `Vault sync error: ${res.error || 'some items failed'}`;
        } else {
            const p = res.pushed || {};
            const ap = (res.pulled && res.pulled.applied) || {};
            const pulledN = (ap.storageWritten || 0) + (ap.idbAdded || 0) + (ap.idbUpdated || 0);
            vaultResultLine.textContent = `Synced: uploaded ${p.uploadedRecords || 0} record(s), ${p.uploadedBlobs || 0} encrypted PDF(s); pulled ${pulledN} update(s), ${ap.sourceDocsRestored || 0} PDF(s).`;
            if (pulledN > 0 && typeof callbacks.onSynced === 'function') callbacks.onSynced();
        }
        await refreshVaultCard();
    });

    vProbeBtn.addEventListener('click', async () => {
        setVaultBusy(true);
        vaultResultLine.textContent = 'Checking configured relays for encrypted Cloud Vault…';
        const res = await sendVault({ type: 'xray:vault:probe', includeFullPreview: true });
        setVaultBusy(false);
        if (!res.ok) {
            vaultResultLine.textContent = `Check failed: ${res.error || 'unknown error'}`;
        } else if (!res.found) {
            vaultResultLine.textContent = 'No encrypted Cloud Vault found on the configured relays yet.';
        } else {
            vaultResultLine.textContent = `Remote Vault found: ${fmtVaultCounts(res.summary)} (${res.recordCount} encrypted records).`;
        }
    });

    const handleVaultRestore = async (mode) => {
        setVaultBusy(true);
        vaultResultLine.textContent = 'Previewing remote Cloud Vault…';
        const preview = await sendVault({ type: 'xray:vault:restore', mode, dryRun: true });
        if (!preview.ok || !preview.found) {
            setVaultBusy(false);
            vaultResultLine.textContent = preview.ok ? 'No Cloud Vault found on your configured relays.' : `Preview failed: ${preview.error}`;
            return;
        }
        const promptMsg = mode === 'replace'
            ? `Replace your local X-Ray library with the remote Cloud Vault (${fmtVaultCounts(preview.counts)})? Your primary nsec and API keys are preserved.`
            : `Merge remote Cloud Vault (${fmtVaultCounts(preview.counts)}) into this machine without deleting local work?`;
        if (!confirm(promptMsg)) {
            setVaultBusy(false);
            vaultResultLine.textContent = 'Cancelled.';
            return;
        }
        vaultResultLine.textContent = mode === 'replace' ? 'Restoring full library from Cloud Vault…' : 'Merging Cloud Vault…';
        const res = await sendVault({ type: 'xray:vault:restore', mode, dryRun: false });
        setVaultBusy(false);
        if (!res.ok) {
            vaultResultLine.textContent = `Restore finished with errors: ${res.error || 'some blobs failed'}`;
        } else {
            vaultResultLine.textContent = `Vault ${mode === 'replace' ? 'restored' : 'merged'}: ${fmtVaultCounts(res.counts)}.`;
            if (typeof callbacks.onSynced === 'function') callbacks.onSynced();
        }
        await refreshVaultCard();
    };

    vMergeBtn.addEventListener('click', () => handleVaultRestore('merge'));
    vReplaceBtn.addEventListener('click', () => handleVaultRestore('replace'));
    vCfgBtn.addEventListener('click', () => {
        try { chrome.runtime.openOptionsPage(); } catch (_) { /* non-extension context */ }
    });

    wrap.appendChild(vaultCard);
    refreshVaultCard().catch(() => {});

    // =================================================================
    // SECTION 1: PULL FROM REMOTE RELAYS → LOCAL
    // =================================================================
    const pullCard = el('section', 'xr-rsync__card');
    pullCard.appendChild(el('h2', 'xr-rsync__heading', '1. Pull Public NOSTR Events from Remote Relays → Local Machine'));

    // Source relays input + one-click presets
    pullCard.appendChild(el('label', 'xr-rsync__label', 'Source relays (one wss:// URL per line)'));
    const pullRelaysTa = document.createElement('textarea');
    pullRelaysTa.className = 'xr-rsync__textarea';
    pullRelaysTa.rows = 3;
    pullRelaysTa.placeholder = 'wss://relay.primal.net\nwss://relay.damus.io';
    pullRelaysTa.value = initialSourceRelays.join('\n');
    pullCard.appendChild(pullRelaysTa);

    const presetRow = el('div', 'xr-rsync__presets');
    presetRow.appendChild(el('span', 'xr-rsync__hint', 'Quick add:'));
    for (const url of PRESET_RELAYS) {
        const chip = el('button', 'xr-badge xr-badge--action', `+ ${url.replace(/^wss:\/\//, '')}`);
        chip.type = 'button';
        chip.addEventListener('click', () => {
            const cur = parseRelayUrlsInput(pullRelaysTa.value).urls;
            const norm = normalizeSyncRelayUrl(url);
            if (!cur.includes(norm)) {
                pullRelaysTa.value = [...cur, norm].join('\n');
            }
        });
        presetRow.appendChild(chip);
    }
    const nacRelaysBtn = el('button', 'xr-badge xr-badge--action', `+ nostr-article-capture relays (${LEGACY_NAC_RELAYS.length})`);
    nacRelaysBtn.type = 'button';
    nacRelaysBtn.title = `Add all historical nostr-article-capture default relays: ${LEGACY_NAC_RELAYS.join(', ')}`;
    nacRelaysBtn.addEventListener('click', () => {
        const cur = parseRelayUrlsInput(pullRelaysTa.value).urls;
        const merged = [...new Set([...cur, ...LEGACY_NAC_RELAYS.map(normalizeSyncRelayUrl).filter(Boolean)])];
        pullRelaysTa.value = merged.join('\n');
    });
    presetRow.appendChild(nacRelaysBtn);
    pullCard.appendChild(presetRow);

    // Author pubkeys checkboxes + Select all / Mine only + extra npubs input
    const keyHeadRow = el('div', 'xr-rsync__label-row');
    keyHeadRow.appendChild(el('div', 'xr-rsync__label', 'Author keys to pull'));
    const selectAllBtn = el('button', 'xr-badge xr-badge--action', 'Select all');
    selectAllBtn.type = 'button';
    const selectMineBtn = el('button', 'xr-badge xr-badge--action', 'Mine only');
    selectMineBtn.type = 'button';
    keyHeadRow.appendChild(selectAllBtn);
    keyHeadRow.appendChild(selectMineBtn);
    pullCard.appendChild(keyHeadRow);

    const keyList = el('div', 'xr-rsync__keylist');
    const keyChecks = [];
    const keyCheckMap = new Map();
    const emptyKeyHint = el('div', 'xr-rsync__hint', 'No local keys resolved yet — paste your npub(s) below.');
    const entityKeysNote = el('div', 'xr-rsync__hint');

    function updateEntityKeysNote(count) {
        if (count > 0) {
            entityKeysNote.textContent = `+ ${count.toLocaleString()} local subject reference(s) — historical kind-0 profiles are fetched automatically when the entity option below is checked.`;
            entityKeysNote.hidden = false;
        } else {
            entityKeysNote.hidden = true;
        }
    }

    function upsertKeyRows(rows, { autoCheckNew = false } = {}) {
        if (rows.length > 0 && emptyKeyHint.parentNode) emptyKeyHint.remove();
        for (const k of rows) {
            const existing = keyCheckMap.get(k.pubkey);
            if (existing) {
                existing.mine = existing.mine || !!k.mine;
                if (existing.hintEl) existing.hintEl.textContent = k.labels.join(' · ');
                continue;
            }
            const row = makeCheckboxRow(
                shortNpub(k.pubkey),
                autoCheckNew ? true : k.checked,
                k.labels.join(' · ')
            );
            row.label.title = k.pubkey;
            const entry = {
                pubkey: k.pubkey,
                mine: !!k.mine,
                input: row.input,
                hintEl: row.label.querySelector('.xr-rsync__hint')
            };
            keyChecks.push(entry);
            keyCheckMap.set(k.pubkey, entry);
            keyList.appendChild(row.label);
        }
        if (keyChecks.length === 0 && !emptyKeyHint.parentNode) {
            keyList.appendChild(emptyKeyHint);
        }
    }

    selectAllBtn.addEventListener('click', () => {
        for (const k of keyChecks) k.input.checked = true;
    });
    selectMineBtn.addEventListener('click', () => {
        for (const k of keyChecks) k.input.checked = !!k.mine;
    });

    upsertKeyRows(knownPubkeys, { autoCheckNew: false });
    updateEntityKeysNote(entityCount);
    pullCard.appendChild(keyList);
    pullCard.appendChild(entityKeysNote);

    const extraKeyRow = el('div', 'xr-rsync__label-row');
    extraKeyRow.appendChild(el('label', 'xr-rsync__label', 'Additional keys / npubs (optional — older devices or nostr-article-capture keys)'));
    const importNacKeysBtn = el('button', 'xr-badge xr-badge--action', 'Import NAC keypair JSON…');
    importNacKeysBtn.type = 'button';
    importNacKeysBtn.title = 'Load publication or user pubkeys from a nostr-article-capture keypair registry JSON export';
    const importNacKeysInput = document.createElement('input');
    importNacKeysInput.type = 'file';
    importNacKeysInput.accept = '.json,application/json';
    importNacKeysInput.hidden = true;
    importNacKeysBtn.addEventListener('click', () => { importNacKeysInput.value = ''; importNacKeysInput.click(); });
    importNacKeysInput.addEventListener('change', async () => {
        const file = importNacKeysInput.files && importNacKeysInput.files[0];
        if (!file) return;
        try {
            const text = await file.text();
            const parsed = parsePubkeyInput(text);
            if (!parsed.pubkeys.length) {
                pullStatus.textContent = `No author or publication pubkeys found in ${file.name}.`;
                return;
            }
            const cur = parsePubkeyInput(extraKeysTa.value).pubkeys;
            const merged = [...new Set([...cur, ...parsed.pubkeys])];
            extraKeysTa.value = merged.join('\n');
            pullStatus.textContent = `Loaded ${parsed.pubkeys.length} pubkey(s) from ${file.name}. Click "Scan relays (preview)" to search for captures.`;
        } catch (err) {
            pullStatus.textContent = `Could not read ${file.name}: ${(err && err.message) || err}`;
        }
    });
    extraKeyRow.appendChild(importNacKeysBtn);
    extraKeyRow.appendChild(importNacKeysInput);
    pullCard.appendChild(extraKeyRow);
    const extraKeysTa = document.createElement('textarea');
    extraKeysTa.className = 'xr-rsync__textarea';
    extraKeysTa.rows = 2;
    extraKeysTa.placeholder = 'npub1…, 64-char hex pubkey, or paste nostr-article-capture keypair registry JSON';
    pullCard.appendChild(extraKeysTa);

    // Pull options
    const optHydrate = makeCheckboxRow(
        'Hydrate into local X-Ray models',
        true,
        'Adds missing articles, claims, entities, assessments, links, audits, findings, verdicts, and accounts (accrual-only — never overwrites richer local data).'
    );
    const optJournal = makeCheckboxRow(
        'Save verbatim signed events to local journal',
        true,
        'Stores original signatures in xray-events so events from any key can be rebroadcast verbatim to your target relay.'
    );
    const optEntities = makeCheckboxRow(
        'Fetch referenced entity profiles (kind 0) & decrypt entity backups (kind 30078)',
        true,
        'Recover names, types and public references, including those in older encrypted records.'
    );
    const optLegacyNac = makeCheckboxRow(
        'Include nostr-article-capture legacy captures & links',
        true,
        'Discovers v1.x multi-pubkey articles tagged with you as capturer, inline article claims, legacy kind-30043 evidence links, and predecessor entity/account formats.'
    );
    const pullOpts = el('div', 'xr-rsync__opts');
    pullOpts.appendChild(optHydrate.label);
    pullOpts.appendChild(optJournal.label);
    pullOpts.appendChild(optEntities.label);
    pullOpts.appendChild(optLegacyNac.label);
    pullCard.appendChild(pullOpts);

    // Pull controls
    const pullActions = el('div', 'xr-rsync__actions');
    const pullScanBtn = el('button', 'xr-portal__btn', 'Scan relays (preview)');
    pullScanBtn.type = 'button';
    const pullRunBtn = el('button', 'xr-portal__btn xr-rsync__btn-primary', 'Pull to local');
    pullRunBtn.type = 'button';
    pullRunBtn.disabled = true;
    const pullPauseBtn = el('button', 'xr-portal__btn xr-portal__btn--ghost', 'Pause');
    pullPauseBtn.type = 'button';
    pullPauseBtn.hidden = true;
    const pullCancelBtn = el('button', 'xr-portal__btn xr-portal__btn--ghost', 'Cancel');
    pullCancelBtn.type = 'button';
    pullCancelBtn.hidden = true;
    pullActions.appendChild(pullScanBtn);
    pullActions.appendChild(pullRunBtn);
    pullActions.appendChild(pullPauseBtn);
    pullActions.appendChild(pullCancelBtn);
    pullCard.appendChild(pullActions);

    const pullProgress = makeProgressBar();
    pullCard.appendChild(pullProgress.wrap);
    const pullStatus = el('div', 'xr-rsync__status');
    pullCard.appendChild(pullStatus);
    const pullPreviewHost = el('div', 'xr-rsync__preview');
    pullCard.appendChild(pullPreviewHost);
    wrap.appendChild(pullCard);

    let scannedPullRecords = null;
    let pullController = null;

    function getSelectedPullPubkeys() {
        const pks = keyChecks.filter((k) => k.input.checked).map((k) => k.pubkey);
        const extra = parsePubkeyInput(extraKeysTa.value);
        return {
            pubkeys: [...new Set([...pks, ...extra.pubkeys])],
            invalid: extra.invalid
        };
    }

    function setPullBusy(busy) {
        pullScanBtn.disabled = busy;
        pullRunBtn.disabled = busy || !scannedPullRecords || scannedPullRecords.length === 0;
        pullPauseBtn.hidden = !busy;
        pullCancelBtn.hidden = !busy;
        if (!busy) pullPauseBtn.textContent = 'Pause';
    }

    pullPauseBtn.addEventListener('click', () => {
        if (!pullController) return;
        pullController.paused = !pullController.paused;
        pullPauseBtn.textContent = pullController.paused ? 'Resume' : 'Pause';
        pullStatus.textContent = pullController.paused ? 'Paused — click Resume to continue.' : 'Resuming…';
    });
    pullCancelBtn.addEventListener('click', () => {
        if (!pullController) return;
        pullController.cancelled = true;
        pullStatus.textContent = 'Cancelling…';
    });

    pullScanBtn.addEventListener('click', async () => {
        const { urls, invalid: badRelays } = parseRelayUrlsInput(pullRelaysTa.value);
        const { pubkeys, invalid: badKeys } = getSelectedPullPubkeys();
        if (badRelays.length) {
            pullStatus.textContent = `Invalid relay URL(s): ${badRelays.join(', ')}`;
            return;
        }
        if (badKeys.length) {
            pullStatus.textContent = `Invalid pubkey/npub(s): ${badKeys.join(', ')}`;
            return;
        }
        if (!urls.length) { pullStatus.textContent = 'Enter at least one wss:// source relay.'; return; }
        if (!pubkeys.length) { pullStatus.textContent = 'Select or enter at least one author pubkey.'; return; }

        pullController = { paused: false, cancelled: false };
        scannedPullRecords = null;
        clear(pullPreviewHost);
        setPullBusy(true);
        pullStatus.textContent = `Scanning ${urls.length} relay(s) for ${pubkeys.length} key(s)…`;
        pullProgress.update(0, 1, 'Querying relays…');

        try {
            const fetched = await fetchFromSourceRelays({
                sourceRelays: urls,
                pubkeys,
                includeEntityProfiles: optEntities.input.checked,
                includeLegacyCapturer: optLegacyNac.input.checked,
                query: sendRelayQuery,
                controller: pullController,
                onProgress: ({ phase, fetched: n }) => {
                    const label = phase === 'fetching-entities'
                        ? `Fetching referenced entity profiles… ${n} events fetched`
                        : phase === 'fetching-legacy-nac'
                            ? `Scanning for nostr-article-capture v1.x captures… ${n} events fetched`
                            : `Fetching authored events… ${n} events fetched`;
                    pullProgress.update(50, 100, label);
                }
            });
            if (fetched.cancelled) {
                pullStatus.textContent = 'Scan cancelled.';
                pullProgress.hide();
                return;
            }
            scannedPullRecords = fetched.records;
            pullProgress.update(85, 100, 'Comparing against local storage…');
            const preview = await planRelayPull(scannedPullRecords);
            pullProgress.update(100, 100, `Scanned ${preview.totalEvents} deduplicated event(s).`);

            renderSummaryGrid(pullPreviewHost, [
                { label: 'Total events', value: preview.totalEvents, detail: `${preview.journal.newInJournal} new for journal` },
                {
                    label: 'Articles',
                    value: `${preview.articles.newLocal} new`,
                    detail: `${preview.articles.alreadyLocal} already local`
                        + (preview.articles.legacyNac ? ` · ${preview.articles.legacyNac} nostr-article-capture` : '')
                },
                { label: 'Claims', value: `${preview.claims.newLocal} new`, detail: `${preview.claims.alreadyLocal} already local` },
                { label: 'Entities', value: `${preview.entities.newLocal} new`, detail: `${preview.entities.alreadyLocal} local · ${preview.entities.syncBlobs} 30078 backups` },
                { label: 'Assessments & links', value: `${preview.assessments.newLocal + preview.links.newLocal} new`, detail: `${preview.assessments.total} assess · ${preview.links.total} links` },
                { label: 'Audits / findings / verdicts', value: `${preview.audits.newLocal + preview.findings.newLocal + preview.verdicts.newLocal} new`, detail: `${preview.accounts.newLocal} new accounts · ${preview.other.total} other` }
            ]);
            renderPulledArticlesList(pullPreviewHost, preview.articleSummaries, { canOpen: false });

            const errs = Object.entries(fetched.relayErrors || {});
            const notes = [];
            if (errs.length) notes.push(`Relay errors: ${errs.map(([u, e]) => `${u} (${e})`).join('; ')}`);
            if (fetched.truncated) notes.push('Some relays hit the page limit — older events may require narrower queries.');
            if (preview.totalEvents === 0) {
                pullStatus.textContent = notes.length ? notes.join(' · ') : 'No events found on those relays for the selected keys.';
            } else {
                pullStatus.textContent = `Preview ready (${preview.totalEvents} events). Review counts above and click "Pull to local" to import.`
                    + (notes.length ? `  ⚠ ${notes.join(' · ')}` : '');
            }
        } catch (err) {
            Utils.error('Relay Sync pull scan failed:', err);
            pullStatus.textContent = `Scan failed: ${(err && err.message) || err}`;
            pullProgress.hide();
        } finally {
            pullController = null;
            setPullBusy(false);
        }
    });

    pullRunBtn.addEventListener('click', async () => {
        if (!scannedPullRecords || !scannedPullRecords.length) return;
        pullController = { paused: false, cancelled: false };
        setPullBusy(true);
        pullStatus.textContent = 'Importing into local archive & journal…';

        try {
            const res = await applyRelayPull(scannedPullRecords, {
                hydrateModels: optHydrate.input.checked,
                journalEvents: optJournal.input.checked,
                decryptEntitySync: optEntities.input.checked,
                includeLegacyNac: optLegacyNac.input.checked,
                controller: pullController,
                onProgress: ({ phase, done, total }) => {
                    pullProgress.update(done, total || 1, `${phase}: ${done}/${total}`);
                }
            });
            const m = res.models;
            const summaryText = res.cancelled
                ? 'Pull cancelled (already-processed items were saved).'
                : `Pull complete — Journal: +${res.journal.added} added (${res.journal.updated} merged). `
                    + `Local models: +${m.articles.added} articles`
                    + (m.articles.legacyNac ? ` (${m.articles.legacyNac} from nostr-article-capture)` : '')
                    + `, +${m.claims.added} claims`
                    + (m.claims.stamped ? ` (${m.claims.stamped} stamped)` : '')
                    + `, +${m.entities.added} entities, +${m.entitySync.added} decrypted entity backups`
                    + `, +${m.assessments.added} assessments, +${m.links.added} links, +${m.accounts.added} accounts`
                    + `, +${m.audits.added + m.predictions.added + m.resolutions.added} audit items`
                    + `, +${m.findings.added + m.verdicts.added + m.integrity.added} findings/verdicts.`
                    + (res.errors.length ? ` (${res.errors.length} skipped with warnings)` : '');
            pullStatus.textContent = summaryText;
            pullProgress.update(100, 100, res.cancelled ? 'Cancelled' : 'Done');
            if (res.pulledArticles && res.pulledArticles.length) {
                const prevList = pullPreviewHost.querySelector('.xr-rsync__articles');
                if (prevList) prevList.remove();
                renderPulledArticlesList(pullPreviewHost, res.pulledArticles, { canOpen: true });
            }
            if (res.errors.length) {
                const det = el('details', 'xr-rsync__errors');
                det.appendChild(el('summary', null, `Import warnings (${res.errors.length})`));
                const ul = el('ul');
                for (const line of res.errors.slice(0, 100)) ul.appendChild(el('li', null, line));
                det.appendChild(ul);
                pullPreviewHost.appendChild(det);
            }
            if (callbacks.onSyncComplete) callbacks.onSyncComplete();
        } catch (err) {
            Utils.error('Relay Sync pull apply failed:', err);
            pullStatus.textContent = `Pull failed: ${(err && err.message) || err}`;
        } finally {
            pullController = null;
            setPullBusy(false);
        }
    });

    // =================================================================
    // SECTION 2: PUSH FROM LOCAL MACHINE → TARGET RELAY(S)
    // =================================================================
    const pushCard = el('section', 'xr-rsync__card');
    pushCard.appendChild(el('h2', 'xr-rsync__heading', '2. Push from Local Machine → Target Relay(s)'));

    pushCard.appendChild(el('label', 'xr-rsync__label', 'Target relay(s) to consolidate onto (one wss:// URL per line)'));
    const pushRelaysTa = document.createElement('textarea');
    pushRelaysTa.className = 'xr-rsync__textarea';
    pushRelaysTa.rows = 2;
    pushRelaysTa.placeholder = 'wss://your-target-relay.example';
    pushRelaysTa.value = initialTargetRelays.join('\n');
    pushCard.appendChild(pushRelaysTa);

    const pushOpts = el('div', 'xr-rsync__opts');
    const optSkipConfirmed = makeCheckboxRow(
        'Skip events already confirmed on target relay',
        true,
        'Makes pausing, resuming, and re-running idempotent.'
    );
    const optProbeTarget = makeCheckboxRow(
        'Check target relay live during scan',
        true,
        'Queries the target relay first so events it already holds are skipped even if the local journal lacks a confirmation for it.'
    );
    const optLatestOnly = makeCheckboxRow(
        'Latest version per replaceable address only',
        true,
        'Avoids pushing superseded drafts of editable articles, claims, and profiles.'
    );
    const optHistory = makeCheckboxRow(
        'Include historical events from other authors',
        false,
        'Replay original signatures without changing authorship. This can disclose links between accounts. Legacy profiles and key lists stay archived.'
    );
    pushOpts.appendChild(optSkipConfirmed.label);
    pushOpts.appendChild(optProbeTarget.label);
    pushOpts.appendChild(optLatestOnly.label);
    pushOpts.appendChild(optHistory.label);
    pushCard.appendChild(pushOpts);

    pushCard.appendChild(el('div', 'xr-rsync__label', 'Buckets to push'));
    const bucketWrap = el('div', 'xr-rsync__opts');
    const bVerbatim = makeCheckboxRow(
        'Replay signed journal events',
        false,
        'Preserve original authors, timestamps and signatures.'
    );
    const bPreJournal = makeCheckboxRow(
        'Publish local records missing signed copies and updated entity descriptions',
        false,
        'These events will be attributed to the selected signer. Subject references can link different accounts.'
    );
    const bUnpublished = makeCheckboxRow(
        'Sign & publish unpublished local items',
        false,
        'Never-published local captures, claims, entities (kind 30071), and judgments — signed with your active key and published to the target relay.'
    );
    const bEntitySync = makeCheckboxRow(
        'Push encrypted entity sync (kind 30078) + NIP-65 relay list (kind 10002)',
        false,
        'Use the selected Local identity to encrypt subject references. Legacy entity keys stay in the archive.'
    );
    bucketWrap.appendChild(bVerbatim.label);
    bucketWrap.appendChild(bPreJournal.label);
    bucketWrap.appendChild(bUnpublished.label);
    bucketWrap.appendChild(bEntitySync.label);
    pushCard.appendChild(bucketWrap);

    // Pacing selector
    const paceRow = el('div', 'xr-rsync__pace');
    paceRow.appendChild(el('label', 'xr-rsync__label', 'Send pacing'));
    const paceSelect = document.createElement('select');
    paceSelect.className = 'xr-portal__case xr-portal__menu';
    for (const [k, def] of Object.entries(PACING_PRESETS)) {
        const opt = new Option(def.label, k);
        paceSelect.appendChild(opt);
    }
    paceSelect.value = 'balanced';
    paceRow.appendChild(paceSelect);
    pushCard.appendChild(paceRow);

    // Push action buttons
    const pushActions = el('div', 'xr-rsync__actions');
    const pushScanBtn = el('button', 'xr-portal__btn', 'Scan local inventory (preview)');
    pushScanBtn.type = 'button';
    const pushRunBtn = el('button', 'xr-portal__btn xr-rsync__btn-primary', 'Push to target relay');
    pushRunBtn.type = 'button';
    pushRunBtn.disabled = true;
    const pushPauseBtn = el('button', 'xr-portal__btn xr-portal__btn--ghost', 'Pause');
    pushPauseBtn.type = 'button';
    pushPauseBtn.hidden = true;
    const pushCancelBtn = el('button', 'xr-portal__btn xr-portal__btn--ghost', 'Cancel');
    pushCancelBtn.type = 'button';
    pushCancelBtn.hidden = true;
    const pushRetryBtn = el('button', 'xr-portal__btn xr-portal__btn--ghost', 'Retry failed');
    pushRetryBtn.type = 'button';
    pushRetryBtn.hidden = true;
    pushActions.appendChild(pushScanBtn);
    pushActions.appendChild(pushRunBtn);
    pushActions.appendChild(pushPauseBtn);
    pushActions.appendChild(pushCancelBtn);
    pushActions.appendChild(pushRetryBtn);
    pushCard.appendChild(pushActions);

    const pushProgress = makeProgressBar();
    pushCard.appendChild(pushProgress.wrap);
    const pushStatus = el('div', 'xr-rsync__status');
    pushCard.appendChild(pushStatus);
    const pushLiveErrors = el('div', 'xr-rsync__live-errors');
    pushLiveErrors.hidden = true;
    pushCard.appendChild(pushLiveErrors);
    const pushPreviewHost = el('div', 'xr-rsync__preview');
    pushCard.appendChild(pushPreviewHost);
    wrap.appendChild(pushCard);

    function renderLiveErrorBreakdown(groups) {
        if (!Array.isArray(groups) || groups.length === 0) {
            pushLiveErrors.hidden = true;
            clear(pushLiveErrors);
            return;
        }
        pushLiveErrors.hidden = false;
        clear(pushLiveErrors);
        pushLiveErrors.appendChild(el('div', 'xr-rsync__live-errors-title', 'Failure reasons (live):'));
        const ul = el('ul');
        for (const g of groups.slice(0, 8)) {
            const parts = [];
            if (g.kinds && g.kinds.length) parts.push(`kinds: ${g.kinds.slice(0, 6).join(', ')}${g.kinds.length > 6 ? '…' : ''}`);
            if (g.pubkeys && g.pubkeys.length) {
                const pks = g.pubkeys.slice(0, 4).map(shortNpub).join(', ');
                parts.push(`authors: ${pks}${g.pubkeys.length > 4 ? ` +${g.pubkeys.length - 4}` : ''}`);
            }
            ul.appendChild(el('li', null, `${g.count}× ${g.error}${parts.length ? ` (${parts.join(' · ')})` : ''}`));
        }
        pushLiveErrors.appendChild(ul);
    }

    let currentPushPlan = null;
    let lastFailedItems = [];
    let pushController = null;

    function invalidatePlan() {
        currentPushPlan = null;
        lastFailedItems = [];
        pushRetryBtn.hidden = true;
        clear(pushPreviewHost);
        updatePushRunLabel();
        pushStatus.textContent = 'Scan again to review the changed selection.';
    }
    for (const opt of [optHistory, optLatestOnly, optProbeTarget, optSkipConfirmed]) {
        opt.input.addEventListener('change', invalidatePlan);
    }
    pushRelaysTa.addEventListener('input', invalidatePlan);

    function selectedPushBuckets() {
        return {
            verbatim: bVerbatim.input.checked,
            preJournal: bPreJournal.input.checked,
            unpublished: bUnpublished.input.checked,
            entitySync: bEntitySync.input.checked
        };
    }

    function selectedPushCount() {
        if (!currentPushPlan) return 0;
        const inc = selectedPushBuckets();
        const c = currentPushPlan.counts;
        return (inc.verbatim ? c.verbatim : 0)
            + (inc.preJournal ? c.preJournal : 0)
            + (inc.unpublished ? c.unpublished : 0)
            + (inc.entitySync ? c.entitySync : 0);
    }

    function updatePushRunLabel() {
        const n = selectedPushCount();
        pushRunBtn.textContent = currentPushPlan ? `Push to target relay (${n})` : 'Push to target relay';
        pushRunBtn.disabled = !!pushController || !currentPushPlan || n === 0;
    }

    for (const cb of [bVerbatim.input, bPreJournal.input, bUnpublished.input, bEntitySync.input]) {
        cb.addEventListener('change', updatePushRunLabel);
    }

    function setPushBusy(busy) {
        pushScanBtn.disabled = busy;
        pushRelaysTa.disabled = busy;
        for (const opt of [optHistory, optLatestOnly, optProbeTarget, optSkipConfirmed]) opt.input.disabled = busy;
        pushPauseBtn.hidden = !busy;
        pushCancelBtn.hidden = !busy;
        pushRetryBtn.hidden = busy || lastFailedItems.length === 0;
        if (!busy) pushPauseBtn.textContent = 'Pause';
        updatePushRunLabel();
    }

    pushPauseBtn.addEventListener('click', () => {
        if (!pushController) return;
        pushController.paused = !pushController.paused;
        pushPauseBtn.textContent = pushController.paused ? 'Resume' : 'Pause';
        pushStatus.textContent = pushController.paused ? 'Paused — click Resume to continue.' : 'Resuming…';
    });
    pushCancelBtn.addEventListener('click', () => {
        if (!pushController) return;
        pushController.cancelled = true;
        pushStatus.textContent = 'Cancelling…';
    });

    pushScanBtn.addEventListener('click', async () => {
        const { urls, invalid } = parseRelayUrlsInput(pushRelaysTa.value);
        if (invalid.length) { pushStatus.textContent = `Invalid target relay URL(s): ${invalid.join(', ')}`; return; }
        if (!urls.length) { pushStatus.textContent = 'Enter at least one wss:// target relay.'; return; }

        pushController = { paused: false, cancelled: false };
        currentPushPlan = null;
        lastFailedItems = [];
        renderLiveErrorBreakdown([]);
        clear(pushPreviewHost);
        setPushBusy(true);
        pushStatus.textContent = 'Scanning local inventory…';
        pushProgress.update(10, 100, 'Scanning local storage & event journal…');

        try {
            const activePubkey = await Signer.getPublicKey();
            let knownTargetEventIds = null;
            let knownTargetAddresses = null;
            let targetProbeComplete = false;
            let probeWarning = '';

            if (optProbeTarget.input.checked && optSkipConfirmed.input.checked) {
                const { pubkeys } = getSelectedPullPubkeys();
                const probePubkeys = optHistory.input.checked ? [...new Set([...pubkeys, activePubkey])] : [activePubkey];
                if (probePubkeys.length > 0) {
                    pushProgress.update(25, 100, `Checking ${urls.length} target relay(s) for existing events…`);
                    const probed = await fetchFromSourceRelays({
                        sourceRelays: urls,
                        pubkeys: probePubkeys,
                        includeEntityProfiles: false,
                        query: sendRelayQuery,
                        controller: pushController,
                        onProgress: ({ fetched }) => pushProgress.update(50, 100, `Probing target relay… ${fetched} existing event(s) found`)
                    });
                    if (probed.cancelled) {
                        pushStatus.textContent = 'Scan cancelled.';
                        pushProgress.hide();
                        return;
                    }
                    const idx = indexTargetRelayPresence(probed.records);
                    knownTargetEventIds = idx.eventIds;
                    knownTargetAddresses = idx.addresses;
                    const errs = Object.entries(probed.relayErrors || {});
                    targetProbeComplete = errs.length === 0 && !probed.truncated;
                    if (errs.length) {
                        probeWarning = `Target probe warning: ${errs.map(([u, e]) => `${u} (${e})`).join('; ')}`;
                    } else if (probed.truncated) {
                        probeWarning = 'Target probe hit the page ceiling — falling back to local journal confirmation stamps as well.';
                    }
                }
            }

            pushProgress.update(80, 100, 'Computing push buckets…');
            currentPushPlan = await planRelayPush({
                targetRelays: urls,
                latestOnly: optLatestOnly.input.checked,
                skipConfirmedOnTarget: optSkipConfirmed.input.checked,
                knownTargetEventIds,
                knownTargetAddresses,
                targetProbeComplete,
                activePubkey, includeHistorical: optHistory.input.checked
            });
            const c = currentPushPlan.counts;
            const b1Detail = 'Original signatures preserved';
            const subjects = currentPushPlan.subjectCounts;
            pushPreviewHost.appendChild(el('p', 'xr-view__counts',
                'Subject records · ' + subjects.due + ' to sign · ' + (subjects.local - subjects.due) +
                ' unchanged or covered by journal · ' + subjects.foreign + ' external · ' + subjects.unresolved + ' unresolved'));
            pushPreviewHost.appendChild(el('p', 'xr-view__counts', 'Signing identity (public key) · ' + activePubkey));
            bVerbatim.main.textContent = 'Replay signed journal events (' + c.verbatim + ')';
            bPreJournal.main.textContent = `Publish missing local records and updated entities (${c.preJournal})`;
            bUnpublished.main.textContent = `Sign & publish unpublished local items (${c.unpublished})`;
            bEntitySync.main.textContent = `Push encrypted entity sync (30078) + NIP-65 relay list (${c.entitySync})`;

            renderSummaryGrid(pushPreviewHost, [
                { label: 'Journal / pulled', value: c.verbatim, detail: b1Detail },
                { label: 'Published + entities', value: c.preJournal, detail: formatModelBreakdown(c.preJournalByModel) || 'none' },
                { label: 'Unpublished local', value: c.unpublished, detail: formatModelBreakdown(c.unpublishedByModel) || 'none' },
                { label: 'Entity sync + NIP-65', value: c.entitySync, detail: 'primary-signed 30078 + 10002' },
                {
                    label: 'Skipped',
                    value: currentPushPlan.skippedConfirmed + currentPushPlan.skippedOtherAuthors + currentPushPlan.skippedEntityKind0 + currentPushPlan.skippedKeyBackups,
                    detail: `${currentPushPlan.skippedConfirmed} already on target`
                        + (currentPushPlan.skippedOtherAuthors ? ' · ' + currentPushPlan.skippedOtherAuthors + ' other authors or historical manifests' : '')
                        + (currentPushPlan.skippedKeyBackups ? ' · ' + currentPushPlan.skippedKeyBackups + ' legacy key backups' : '')
                        + (currentPushPlan.skippedEntityKind0 ? ` · ${currentPushPlan.skippedEntityKind0} legacy kind-0` : '')
                }
            ]);

            const warnings = [...(currentPushPlan.warnings || [])];
            if (probeWarning) warnings.push(probeWarning);
            pushProgress.update(100, 100, `Preview ready — ${selectedPushCount()} item(s) selected.`);
            pushStatus.textContent = `Inventory ready for ${urls.join(', ')}.`
                + (warnings.length ? `  ⚠ ${warnings.join(' · ')}` : '');
        } catch (err) {
            Utils.error('Relay Sync push scan failed:', err);
            pushStatus.textContent = `Scan failed: ${(err && err.message) || err}`;
            pushProgress.hide();
        } finally {
            pushController = null;
            setPushBusy(false);
        }
    });

    async function runPush(retryItems = null) {
        if (!currentPushPlan || pushController) return;
        const { urls, invalid } = parseRelayUrlsInput(pushRelaysTa.value);
        if (invalid.length) { pushStatus.textContent = `Invalid target relay URL(s): ${invalid.join(', ')}`; return; }
        if (!urls.length) { pushStatus.textContent = 'Enter at least one wss:// target relay.'; return; }

        const pace = PACING_PRESETS[paceSelect.value] || PACING_PRESETS.balanced;
        pushController = { paused: false, cancelled: false };
        lastFailedItems = [];
        renderLiveErrorBreakdown([]);
        setPushBusy(true);
        pushStatus.textContent = `Pushing to ${urls.join(', ')}…`;

        try {
            const res = await executeRelayPush(currentPushPlan, {
                targetRelays: urls,
                includeBuckets: selectedPushBuckets(),
                retryItems,
                concurrency: pace.concurrency,
                delayMs: pace.delayMs,
                controller: pushController,
                onProgress: (p) => {
                    pushProgress.update(
                        p.processed,
                        p.total || 1,
                        `${p.processed}/${p.total} — ✓ ${p.confirmed} confirmed · ${p.skipped} skipped · ✗ ${p.failed} failed`
                        + (p.retries ? ` · ${p.retries} retries` : '')
                        + (p.currentLabel ? ` — ${truncate(p.currentLabel, 60)}` : '')
                    );
                    if (p.errorBreakdown && p.errorBreakdown.length) {
                        renderLiveErrorBreakdown(p.errorBreakdown);
                    }
                }
            });
            lastFailedItems = res.failedItems || [];
            renderLiveErrorBreakdown(res.errorBreakdown || []);
            pushRetryBtn.textContent = `Retry failed (${lastFailedItems.length})`;
            pushStatus.textContent = (res.cancelled ? 'Push cancelled — ' : 'Push complete — ')
                + `✓ ${res.confirmed} confirmed, ${res.assumed} assumed (no OK), ${res.skipped} skipped, ✗ ${res.failed} failed`
                + (res.retries ? ` (${res.retries} retries)` : '') + '.';

            // Show failure log if anything failed.
            const prevErrs = pushPreviewHost.querySelector('.xr-rsync__errors');
            if (prevErrs) prevErrs.remove();
            if (lastFailedItems.length > 0) {
                const det = el('details', 'xr-rsync__errors');
                det.open = true;
                det.appendChild(el('summary', null, `Failed items (${lastFailedItems.length})`));
                const ul = el('ul');
                for (const fi of lastFailedItems.slice(0, 100)) {
                    const authorSuffix = fi.pubkey ? ` by ${shortNpub(fi.pubkey)}` : '';
                    ul.appendChild(el('li', null,
                        `[${fi.bucket} kind ${fi.kind}${authorSuffix}] ${truncate(fi.label || fi.id, 80)} — ${fi.error || 'unknown error'}`));
                }
                if (lastFailedItems.length > 100) {
                    ul.appendChild(el('li', null, `… +${lastFailedItems.length - 100} more`));
                }
                det.appendChild(ul);
                pushPreviewHost.appendChild(det);
            }
            if (callbacks.onSyncComplete) callbacks.onSyncComplete();
        } catch (err) {
            Utils.error('Relay Sync push failed:', err);
            pushStatus.textContent = `Push failed: ${(err && err.message) || err}`;
        } finally {
            pushController = null;
            setPushBusy(false);
        }
    }

    pushRunBtn.addEventListener('click', () => runPush(null));
    pushRetryBtn.addEventListener('click', () => {
        if (lastFailedItems.length) runPush([...lastFailedItems]);
    });

    host.appendChild(wrap);

    return {
        async syncKeys(nextIdentities = [], nextViewers = [], nextEntityCount = 0) {
            if (!wrap.isConnected) return;
            const updated = await collectKnownPubkeys(nextIdentities, nextViewers);
            upsertKeyRows(updated, { autoCheckNew: true });
            updateEntityKeysNote(nextEntityCount);
        }
    };
}
