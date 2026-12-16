// Settings → Relays → Media archiving (Blossom) section (Slice B.1).
//
// Extracted from options/index.js to keep options/index.js well under its
// structure-guards rule 5 line ceiling. Manages:
//   - `blossomArchiving` default-off feature flag toggle
//   - `xray:blossom:servers` list (local self-hosted loopback, optional LAN,
//     and future remote HTTPS / Cloudflare R2 Blossom servers)
//   - `xray:blossom:quality` default preset (default 720p, up to 4K / Original)
//   - Live server reachability test via `xray:blossom:probe`

import { isEnabled, setOverride } from '../shared/metadata/feature-flags.js';
import {
    BLOSSOM_QUALITY_PRESETS,
    BLOSSOM_QUALITY_LABELS,
    normalizeBlossomQuality,
    validateBlossomServerUrl
} from '../shared/blossom.js';
import { getBlossomConfig, saveBlossomSettings } from '../shared/blossom-client.js';

let _servers = [];

function scopeLabel(scope) {
    if (scope === 'loopback') return 'local';
    if (scope === 'lan') return 'LAN';
    return 'public HTTPS';
}

function renderServerList(browserApi) {
    const list = document.getElementById('blossom-servers-list');
    if (!list) return;
    list.replaceChildren();
    if (_servers.length === 0) {
        const empty = document.createElement('p');
        empty.className = 'xr-opt__hint';
        empty.textContent = 'No Blossom servers configured yet. Add your local self-hosted server (e.g. http://127.0.0.1:3000) or an https:// Blossom host below.';
        list.appendChild(empty);
        return;
    }

    _servers.forEach((srv, idx) => {
        const row = document.createElement('div');
        row.className = 'xr-opt__relay-row';
        row.style.display = 'flex';
        row.style.alignItems = 'center';
        row.style.gap = '8px';
        row.style.marginBottom = '6px';

        const chk = document.createElement('input');
        chk.type = 'checkbox';
        chk.checked = srv.enabled !== false;
        chk.title = 'Enable this Blossom server';
        chk.addEventListener('change', () => { srv.enabled = chk.checked; });
        row.appendChild(chk);

        const label = document.createElement('span');
        label.style.flex = '1';
        label.style.fontFamily = 'ui-monospace, SFMono-Regular, Menlo, monospace';
        label.style.fontSize = '12.5px';
        label.textContent = `${srv.url} [${scopeLabel(srv.scope)}]`;
        row.appendChild(label);

        const testBtn = document.createElement('button');
        testBtn.type = 'button';
        testBtn.className = 'xr-opt__btn';
        testBtn.textContent = 'Test';
        testBtn.addEventListener('click', async () => {
            const status = document.getElementById('blossom-server-status');
            testBtn.disabled = true;
            if (status) status.textContent = `Probing ${srv.url}…`;
            try {
                const resp = await new Promise((resolve) => {
                    browserApi.runtime.sendMessage({
                        type: 'xray:blossom:probe',
                        serverUrl: srv.url,
                        allowLan: !!srv.allowLan
                    }, (r) => resolve(r || { ok: false, error: 'No response' }));
                });
                if (status) {
                    status.textContent = resp.ok && resp.reachable
                        ? `Reachable: ${srv.url} (HTTP ${resp.status})`
                        : `Unreachable: ${resp.error || 'could not connect'}`;
                }
            } finally {
                testBtn.disabled = false;
            }
        });
        row.appendChild(testBtn);

        const rmBtn = document.createElement('button');
        rmBtn.type = 'button';
        rmBtn.className = 'xr-opt__btn';
        rmBtn.textContent = 'Remove';
        rmBtn.addEventListener('click', () => {
            _servers.splice(idx, 1);
            renderServerList(browserApi);
        });
        row.appendChild(rmBtn);

        list.appendChild(row);
    });
}

function populateQualitySelect(currentQuality) {
    const sel = document.getElementById('pref-blossom-quality');
    if (!sel) return;
    if (sel.options.length === 0) {
        for (const preset of BLOSSOM_QUALITY_PRESETS) {
            const opt = document.createElement('option');
            opt.value = preset;
            opt.textContent = BLOSSOM_QUALITY_LABELS[preset] || preset;
            sel.appendChild(opt);
        }
    }
    sel.value = normalizeBlossomQuality(currentQuality);
}

/** Hydrate the Blossom settings controls from chrome.storage.local. */
export async function loadBlossomOptions(browserApi) {
    const chk = document.getElementById('pref-blossom-archiving');
    if (!chk) return;
    const cfg = await getBlossomConfig();
    chk.checked = isEnabled('blossomArchiving');
    _servers = cfg.servers.map((s) => ({ ...s }));
    populateQualitySelect(cfg.quality);
    renderServerList(browserApi);
}

/** Persist the Blossom flag, server list, and default quality preset. */
export async function saveBlossomOptions() {
    const chk = document.getElementById('pref-blossom-archiving');
    if (!chk) return;
    await setOverride('blossomArchiving', chk.checked ? true : null);
    const sel = document.getElementById('pref-blossom-quality');
    const quality = normalizeBlossomQuality(sel ? sel.value : '720');
    await saveBlossomSettings({ servers: _servers, quality });
}

/** Bind the "Add server" and "Save media archiving" buttons once during options init. */
export function bindBlossomOptions(browserApi) {
    const addBtn = document.getElementById('blossom-server-add');
    const saveBtn = document.getElementById('blossom-save');
    const saveStatus = document.getElementById('blossom-save-status');
    const input = document.getElementById('pref-blossom-server-input');
    const allowLanChk = document.getElementById('pref-blossom-allow-lan');
    const status = document.getElementById('blossom-server-status');
    if (saveBtn) {
        saveBtn.addEventListener('click', async () => {
            await saveBlossomOptions();
            if (saveStatus) {
                saveStatus.textContent = 'Saved.';
                setTimeout(() => { if (saveStatus.textContent === 'Saved.') saveStatus.textContent = ''; }, 2500);
            }
        });
    }
    if (!addBtn || !input) return;

    const addServer = () => {
        const raw = (input.value || '').trim();
        const allowLan = !!(allowLanChk && allowLanChk.checked);
        const check = validateBlossomServerUrl(raw, { allowLan });
        if (!check.ok) {
            if (status) status.textContent = `Could not add server: ${check.error}`;
            return;
        }
        if (_servers.some((s) => s.url === check.url)) {
            if (status) status.textContent = `${check.url} is already in your server list.`;
            return;
        }
        _servers.push({
            url: check.url,
            enabled: true,
            allowLan: check.scope === 'lan' ? true : allowLan,
            scope: check.scope
        });
        input.value = '';
        if (status) {
            status.textContent = `Added ${check.url} (${scopeLabel(check.scope)}) — click Save media archiving to persist.`;
        }
        renderServerList(browserApi);
    };

    addBtn.addEventListener('click', addServer);
    input.addEventListener('keydown', (ev) => {
        if (ev.key === 'Enter') { ev.preventDefault(); addServer(); }
    });

    const pullBtn = document.getElementById('blossom-sync-pull');
    const pubBtn = document.getElementById('blossom-sync-publish');
    if (pullBtn) {
        pullBtn.addEventListener('click', async () => {
            pullBtn.disabled = true;
            if (status) status.textContent = 'Querying relays for BUD-03 kind 10063 Blossom server list…';
            try {
                const resp = await new Promise((resolve) => {
                    browserApi.runtime.sendMessage({ type: 'xray:blossom:syncServers', mode: 'pull' }, (r) => resolve(r || { ok: false, error: 'No response' }));
                });
                if (!resp.ok) {
                    if (status) status.textContent = `Pull failed: ${resp.error || 'unknown error'}`;
                    return;
                }
                if (Array.isArray(resp.servers)) {
                    _servers = resp.servers.map((s) => ({ ...s }));
                    renderServerList(browserApi);
                }
                if (status) {
                    status.textContent = !resp.foundEvent
                        ? 'No kind 10063 Blossom server list found on your relays.'
                        : (resp.addedCount > 0
                            ? `Pulled kind 10063: added ${resp.addedCount} server(s) and saved.`
                            : `Pulled kind 10063 (${resp.remoteCount} remote server(s)) — already up to date.`);
                }
            } finally {
                pullBtn.disabled = false;
            }
        });
    }
    if (pubBtn) {
        pubBtn.addEventListener('click', async () => {
            pubBtn.disabled = true;
            if (status) status.textContent = 'Saving and publishing public https:// Blossom servers (kind 10063)…';
            try {
                await saveBlossomOptions();
                const resp = await new Promise((resolve) => {
                    browserApi.runtime.sendMessage({ type: 'xray:blossom:syncServers', mode: 'publish' }, (r) => resolve(r || { ok: false, error: 'No response' }));
                });
                if (!resp.ok) {
                    if (status) status.textContent = `Publish failed: ${resp.error || 'unknown error'}`;
                    return;
                }
                const okCount = resp.results && typeof resp.results.successful === 'number' ? resp.results.successful : 0;
                const total = resp.results && typeof resp.results.total === 'number' ? resp.results.total : 0;
                if (status) {
                    status.textContent = `Published ${resp.serverUrls.length} public https:// server(s) in kind 10063 (${okCount}/${total} relays). Local/LAN servers stayed private.`;
                }
            } finally {
                pubBtn.disabled = false;
            }
        });
    }
}
