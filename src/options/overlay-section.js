// Options → Advanced → In-Page & YouTube Overlay settings section.
//
// Controls:
//   - `inlineOverlay` flag (local in-page highlights, YouTube annotations, toolbar badge)
//   - `networkOverlay` flag (NOSTR Circle Sync + Scope Rings + cross-document context)
//   - `liveUrlDiscovery` flag (opt-in Tier 2 open-web `#r` lookup with privacy disclosure)
//   - YouTube preferences (`overlay_prefs`: auto-pop, docked context strip)
//   - Background Circle Sync status & manual "Sync follows now" button
//   - One-click Follow Pack import (pasted npub list or NIP-51 kind-30000 JSON)
//   - "Hidden on these sites" (`overlay_site_off`) and discovery blocklist (`overlay_discovery_blocklist`)

import { Storage } from '../shared/storage.js';
import { loadFlags, isEnabled, setOverride } from '../shared/metadata/feature-flags.js';
import { Utils } from '../shared/utils.js';
import { coverageSettings, COVERAGE_CONFIG, COVERAGE_STATUS } from '../shared/context/coverage-settings.js';
import { SNAPSHOT_AGE } from '../shared/context/coverage-filter.js';
import { bindBridgeDirectory } from './bridge-directory.js';

const SITE_OFF_KEY = 'overlay_site_off';
const OVERLAY_PREFS_KEY = 'overlay_prefs';
const DISCOVERY_BLOCKLIST_KEY = 'overlay_discovery_blocklist';

const $ = (id) => document.getElementById(id);

function selectedCoverage() {
    return coverageSettings({
        mode: $('coverage-mode')?.value, origin: $('coverage-origin')?.value,
        pin: $('coverage-pin')?.value.trim().toLowerCase()
    });
}

export function validCoverageOptions() {
    if (!$('coverage-mode') || $('coverage-mode').value === 'off') return true;
    const issue = !$('pref-inline-overlay').checked || !$('pref-network-overlay').checked
        ? 'Enable the in-page overlay and Circle Sync to use indexer discovery.'
        : $('pref-live-url-discovery').checked ? 'Turn off live URL discovery before using an indexer.'
            : !selectedCoverage() ? 'Enter an HTTPS origin without a path, or loopback HTTP. Signed downloads also need a 64-hex public key.' : '';
    if (issue) {
        $('coverage-status').textContent = issue;
        $('coverage-mode').focus();
    }
    return !issue;
}

async function showCoverage() {
    const mode = $('coverage-mode')?.value;
    if (!mode) return;
    $('coverage-settings').hidden = mode === 'off';
    $('coverage-signature').hidden = mode !== 'offline';
    $('coverage-explanation').textContent = mode === 'offline'
        ? 'Save to download a signed list now and refresh it hourly. Page checks stay on this device. The filter can give false positives.'
        : 'Each eligible page sends the first four hex digits of its URL hash to this indexer. The operator sees your IP and timing and may guess the page, especially in a small index.';
    const saved = await Storage.get(COVERAGE_STATUS);
    const selected = selectedCoverage();
    const status = $('coverage-status');
    status.textContent = '';
    if (mode !== 'offline' || selected?.mode !== 'offline' || saved?.origin !== selected.origin || saved?.pin !== selected.pin) return;
    if (saved.failed) status.textContent = 'Download or verification failed. Only a previously verified, unexpired snapshot can be used. Save to retry.';
    else if (saved.issued + SNAPSHOT_AGE <= Date.now() / 1000) status.textContent = 'Snapshot expired. Save to retry.';
    else status.textContent = `Verified ${saved.count} URLs · snapshot from ${new Date(saved.issued * 1000).toLocaleString()}`;
}

function renderSiteOffList(hosts) {
    const box = $('overlay-site-off-list');
    if (!box) return;
    const arr = Array.isArray(hosts) ? hosts : [];
    if (!arr.length) {
        box.innerHTML = '<span class="xr-opt__hint">No sites hidden.</span>';
        return;
    }
    box.innerHTML = arr.map((h) =>
        `<span class="xr-opt__chip" style="display:inline-flex;align-items:center;gap:6px;margin:2px 4px 2px 0;padding:3px 8px;border:1px solid #cbd5e1;border-radius:999px;font-size:12px">`
        + `<span>${Utils.escapeHtml(h)}</span>`
        + `<button type="button" class="xr-opt__btn" style="padding:1px 6px;font-size:11px" data-ov-unhide="${Utils.escapeHtml(h)}">Show</button>`
        + '</span>'
    ).join('');
}

async function refreshCircleStatus() {
    const el = $('overlay-circle-status');
    if (!el || typeof chrome === 'undefined' || !chrome.runtime) return;
    try {
        const resp = await Promise.race([
            chrome.runtime.sendMessage({ type: 'xray:overlay:syncCircle', action: 'status' }),
            new Promise((resolve) => setTimeout(() => resolve(null), 4000))
        ]);
        if (!resp || !resp.ok) { el.textContent = 'Circle index status unavailable.'; return; }
        const m = resp.meta || {};
        const last = m.lastSyncedAt ? new Date(m.lastSyncedAt * 1000).toLocaleString() : 'never';
        el.textContent = `Following ${resp.followCount || 0} source(s) · ${m.eventCount || 0} indexed NOSTR events · last synced: ${last}`;
    } catch (_) {
        el.textContent = 'Circle index status unavailable.';
    }
}

export async function loadOverlayOptions() {
    try {
        await loadFlags();
        const inlineCb = $('pref-inline-overlay');
        const netCb = $('pref-network-overlay');
        const liveCb = $('pref-live-url-discovery');
        if (inlineCb) inlineCb.checked = isEnabled('inlineOverlay');
        if (netCb) netCb.checked = isEnabled('networkOverlay');
        if (liveCb) liveCb.checked = isEnabled('liveUrlDiscovery');

        if ($('coverage-mode')) {
            const config = coverageSettings(await Storage.get(COVERAGE_CONFIG));
            $('coverage-mode').value = config?.mode || 'off';
            $('coverage-origin').value = config?.origin || '';
            $('coverage-pin').value = config?.pin || '';
            await showCoverage();
        }

        const prefs = await Storage.get(OVERLAY_PREFS_KEY, {});
        const ytPop = $('pref-overlay-yt-autopop');
        const ytDock = $('pref-overlay-yt-dock');
        if (ytPop) ytPop.checked = !(prefs && prefs.youtubeAutoPop === false);
        if (ytDock) ytDock.checked = !(prefs && prefs.youtubeDockedStrip === false);

        const siteOff = await Storage.get(SITE_OFF_KEY, []);
        renderSiteOffList(siteOff);

        const blocklist = await Storage.get(DISCOVERY_BLOCKLIST_KEY, []);
        const blockTa = $('overlay-discovery-blocklist');
        if (blockTa) blockTa.value = Array.isArray(blocklist) ? blocklist.join('\n') : '';

        // Non-blocking: never stall Options page boot waiting on background IPC.
        refreshCircleStatus().catch(() => {});
    } catch (err) {
        Utils.error('overlay-section: load failed', err);
    }
}

export async function saveOverlayOptions() {
    const inlineCb = $('pref-inline-overlay');
    const netCb = $('pref-network-overlay');
    const liveCb = $('pref-live-url-discovery');
    if (inlineCb) await setOverride('inlineOverlay', !!inlineCb.checked);
    if (netCb) await setOverride('networkOverlay', !!netCb.checked);
    if (liveCb) await setOverride('liveUrlDiscovery', !!liveCb.checked);

    const ytPop = $('pref-overlay-yt-autopop');
    const ytDock = $('pref-overlay-yt-dock');
    await Storage.set(OVERLAY_PREFS_KEY, {
        youtubeAutoPop: ytPop ? !!ytPop.checked : true,
        youtubeDockedStrip: ytDock ? !!ytDock.checked : true
    });

    const blockTa = $('overlay-discovery-blocklist');
    if (blockTa) {
        const list = blockTa.value
            .split(/[\s,]+/)
            .map((s) => s.trim().toLowerCase())
            .filter(Boolean);
        await Storage.set(DISCOVERY_BLOCKLIST_KEY, [...new Set(list)]);
    }
    if ($('coverage-mode')) {
        const selected = selectedCoverage();
        if (!await Storage.set(COVERAGE_CONFIG, selected && { ...selected, savedAt: Date.now() })) {
            throw new Error('Could not save discovery settings.');
        }
    }
}

export function bindOverlayOptions({ flash } = {}) {
    if ($('bridge-directory')) bindBridgeDirectory(refreshCircleStatus);
    if ($('coverage-mode')) {
        for (const id of ['coverage-mode', 'coverage-origin', 'coverage-pin']) {
            $(id).addEventListener('input', showCoverage);
        }
        chrome.storage.onChanged.addListener((changes, area) => {
            if (area === 'local' && changes[COVERAGE_STATUS]) showCoverage();
        });
    }
    const say = (msg) => {
        const st = $('overlay-sync-status');
        if (st) st.textContent = msg;
        if (typeof flash === 'function') flash($('advanced-status'), msg);
    };

    const syncBtn = $('overlay-circle-sync-btn');
    if (syncBtn) {
        syncBtn.addEventListener('click', async () => {
            syncBtn.disabled = true;
            say('Syncing followed researchers from relays…');
            try {
                const resp = await chrome.runtime.sendMessage({ type: 'xray:overlay:syncCircle', action: 'sync', full: true });
                if (resp && resp.ok) {
                    say(`Synced ${resp.stored || 0} event(s) from ${resp.authors || 0} researcher(s) (${resp.relaysAnswered || 0} relays answered).`);
                    // Non-blocking: never stall Options page boot waiting on background IPC.
                    refreshCircleStatus().catch(() => {});
                } else {
                    say((resp && resp.error) || 'Circle sync failed.');
                }
            } catch (err) {
                say('Circle sync error: ' + ((err && err.message) || err));
            } finally {
                syncBtn.disabled = false;
            }
        });
    }

    for (const [packBtn, ta, report] of [
        [$('overlay-follow-pack-import'), $('overlay-follow-pack-input'), say],
        [$('setup-pack-import'), $('setup-pack-input'), msg => { $('setup-pack-status').textContent = msg; }]
    ]) {
        if (!packBtn || !ta) continue;
        packBtn.addEventListener('click', async () => {
            const raw = ta ? ta.value.trim() : '';
            if (!raw) { report('Paste a Follow Pack first.'); return; }
            packBtn.disabled = true;
            report('Importing follow pack and syncing Circle index…');
            try {
                const resp = await chrome.runtime.sendMessage({
                    type: 'xray:overlay:syncCircle',
                    action: 'import-pack',
                    raw
                });
                if (resp && resp.ok) {
                    const inv = Array.isArray(resp.invalid) && resp.invalid.length ? ` (${resp.invalid.length} skipped)` : '';
                    const stored = (resp.sync && resp.sync.stored) || 0;
                    report(`Followed ${resp.added} researcher(s)${inv}; indexed ${stored} record(s).`);
                    if (ta) ta.value = '';
                    refreshCircleStatus().catch(() => {});
                } else {
                    report((resp && resp.error) || 'Import failed.');
                }
            } catch (err) {
                report('Import error: ' + ((err && err.message) || err));
            } finally {
                packBtn.disabled = false;
            }
        });
    }

    const siteOffBox = $('overlay-site-off-list');
    if (siteOffBox) {
        siteOffBox.addEventListener('click', async (ev) => {
            const btn = ev.target && ev.target.closest && ev.target.closest('[data-ov-unhide]');
            if (!btn) return;
            const host = btn.getAttribute('data-ov-unhide');
            const list = await Storage.get(SITE_OFF_KEY, []);
            const next = (Array.isArray(list) ? list : []).filter((h) => h !== host);
            await Storage.set(SITE_OFF_KEY, next);
            renderSiteOffList(next);
        });
    }
}
