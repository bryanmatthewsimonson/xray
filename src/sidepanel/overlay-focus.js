// Side panel: the inline overlay's CSP fallback & docked context view.
// When a strict-CSP page blocks the cross-origin overlay iframe, the
// background stores `{ url, itemIds }` under `overlay_sidepanel_focus` and
// opens the side panel, which fetches the full context through `xray:overlay:card`.

import { share, openForShare } from '../share/controls.js';
import { Utils } from '../shared/utils.js';
import { loadFlags, isEnabled } from '../shared/metadata/feature-flags.js';
import { renderList as renderOverlayList, esc as escOverlay } from '../overlay/render.js';
import { checkEdition } from '../overlay/doi-search.js';

const $ = (sel, root = document) => root.querySelector(sel);

const OVERLAY_FOCUS_KEY = 'overlay_sidepanel_focus';
const state = {
    focus: null,
    items: [],
    pageContext: null,
    stealthEdit: null,
    unfollowedCollapsed: [],
    absence: {},
    networkEnabled: false,
    ring: 'circle',
    tab: 'all',
    showRejected: false
};

function paintOverlayFocus() {
    const box = $('#xr-ov-focus');
    if (!box) return;
    const f = state.focus;
    if (!f) { box.hidden = true; box.innerHTML = ''; return; }
    box.innerHTML = '<div class="xr-ov-focus-head" style="display:flex;justify-content:space-between;align-items:center;padding:8px 10px;border-bottom:1px solid #e2e8f0;background:#f8fafc">'
        + `<strong style="font-size:12px" title="${escOverlay(f.url)}">🩻 X-Ray context for this page</strong>`
        + '<button type="button" class="xr-side__ghost-btn" data-xr-ov-action="dismiss-focus">Dismiss</button>'
        + '</div>'
        + '<div style="padding:8px 10px;display:flex;flex-direction:column;gap:8px">'
        + renderOverlayList(state.items, {
            ring: state.ring,
            tab: state.tab,
            showRejected: state.showRejected,
            pageContext: state.pageContext,
            stealthEdit: state.stealthEdit,
            unfollowedCollapsed: state.unfollowedCollapsed,
            absence: state.absence,
            networkEnabled: state.networkEnabled,
            actions: true
        })
        + '</div>';
    box.hidden = false;
}

async function showOverlayFocus() {
    const area = typeof chrome !== 'undefined' && chrome.storage && chrome.storage.session;
    if (!area || !isEnabled('inlineOverlay')) return;
    let focus = null;
    try { focus = (await area.get(OVERLAY_FOCUS_KEY))[OVERLAY_FOCUS_KEY] || null; } catch (_) { focus = null; }
    if (!focus || typeof focus.url !== 'string' || !Array.isArray(focus.itemIds)) {
        state.focus = null;
        paintOverlayFocus();
        return;
    }
    let resp = null;
    try {
        resp = await chrome.runtime.sendMessage({ type: 'xray:overlay:card', url: focus.url, itemIds: null });
    } catch (_) { resp = null; }
    state.focus = focus;
    if (resp && resp.ok) {
        state.items = Array.isArray(resp.allItems) ? resp.allItems : (Array.isArray(resp.items) ? resp.items : []);
        state.pageContext = resp.pageContext || null;
        state.stealthEdit = resp.stealthEdit || null;
        state.unfollowedCollapsed = Array.isArray(resp.unfollowedCollapsed) ? resp.unfollowedCollapsed : [];
        state.absence = resp.absence || {};
        state.networkEnabled = !!resp.networkEnabled;
    } else {
        state.items = [];
        state.pageContext = null;
    }
    paintOverlayFocus();
}

function wireOverlay() {
    const box = $('#xr-ov-focus');
    if (!box) return;
    box.addEventListener('click', async (ev) => {
        const btn = ev.target && ev.target.closest && ev.target.closest('[data-xr-ov-action]');
        if (!btn) return;
        const action = btn.getAttribute('data-xr-ov-action');
        if (action === 'share' && state.focus) {
            if (btn.dataset.ref) return share({ coord: btn.dataset.ref }, ev.shiftKey);
            return openForShare(() => chrome.runtime.sendMessage({ type: 'xray:overlay:openReader', url: state.focus.url }));
        }
        if (action === 'toggle-rejected') {
            state.showRejected = !state.showRejected;
            paintOverlayFocus();
        } else if (action === 'tab') {
            state.tab = btn.getAttribute('data-tab') || 'all';
            paintOverlayFocus();
        } else if (action === 'ring') {
            state.ring = btn.getAttribute('data-ring') || 'circle';
            if ((state.ring === 'network' && !state.absence.networkChecked)
                || (state.ring === 'everyone' && !state.absence.everyoneChecked)) {
                const resp = await chrome.runtime.sendMessage({ type: 'xray:overlay:pull', url: state.focus.url, ring: state.ring });
                if (resp && resp.ok) {
                    state.items = resp.allItems || [];
                    state.pageContext = resp.pageContext || null;
                    state.absence = resp.absence || {};
                    state.unfollowedCollapsed = resp.unfollowedCollapsed || [];
                }
            }
            paintOverlayFocus();
        } else if (action === 'check-edition' && state.focus) {
            await checkEdition(state, state.focus.url, btn.dataset.ring, btn.dataset.group, paintOverlayFocus);
        } else if (action === 'pull' && state.focus) {
            const ring = btn.getAttribute('data-ring') || 'network';
            const resp = await chrome.runtime.sendMessage({ type: 'xray:overlay:pull', url: state.focus.url, ring });
            if (resp && resp.ok) {
                state.items = resp.allItems || [];
                state.pageContext = resp.pageContext || null;
                state.absence = resp.absence || {};
                state.unfollowedCollapsed = resp.unfollowedCollapsed || [];
                paintOverlayFocus();
            }
        } else if (action === 'open-reader' && state.focus) {
            await chrome.runtime.sendMessage({ type: 'xray:overlay:openReader', url: state.focus.url });
        } else if (action === 'dismiss-focus') {
            state.focus = null;
            paintOverlayFocus();
            try { chrome.storage.session.remove(OVERLAY_FOCUS_KEY); } catch (_) { /* ignore */ }
        }
    });
    if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.onChanged) {
        chrome.storage.onChanged.addListener((changes, area) => {
            if (area === 'session' && OVERLAY_FOCUS_KEY in changes) {
                showOverlayFocus().catch(() => {});
            }
        });
    }
    loadFlags().then(showOverlayFocus).catch(() => {});
}

export function wireOverlayFocus() {
    try { wireOverlay(); } catch (err) {
        Utils.error('[X-Ray Sidepanel] overlay fallback unavailable:', err);
    }
}
