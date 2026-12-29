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

const SITE_OFF_KEY = 'overlay_site_off';
const OVERLAY_PREFS_KEY = 'overlay_prefs';
const DISCOVERY_BLOCKLIST_KEY = 'overlay_discovery_blocklist';

const $ = (id) => document.getElementById(id);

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
        el.textContent = `Following ${resp.followCount || 0} researcher(s) · ${m.eventCount || 0} indexed NOSTR events · last synced: ${last}`;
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
}

export function bindOverlayOptions({ flash } = {}) {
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
