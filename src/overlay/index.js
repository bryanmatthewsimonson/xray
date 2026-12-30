// Cross-origin overlay card, full context drawer, and YouTube dock controller.
// Runs strictly inside the extension-origin iframe (`src/overlay/overlay-card.html`).
//
// Security:
//   - Inert when embedded inside a nested third-party iframe (`window.parent !== window.top`).
//   - Fetches full data directly from the background SW via `xray:overlay:card`,
//     which binds `sender.tab.url` to `message.url`.
//   - Calls `markReady('overlay')` at boot so the browser smoke `pages` check passes.

import { chooseLink } from '../reader/claim-choice.js';
import { share, openForShare } from '../share/controls.js';
import { markReady } from '../shared/smoke-anchors.js';
import { checkEdition } from './doi-search.js';
import {
    scopeClaim,
    renderCardsView,
    renderList,
    renderYouTubeDock,
    renderNoteEditor,
    esc
} from './render.js';

const RING_RANK = Object.freeze({ mine: 0, circle: 1, network: 2, everyone: 3 });

const state = {
    nonce: '',
    url: '',
    mode: 'cards',
    itemIds: [],
    unlocated: new Set(),
    unlocatedReasons: {},
    liveTextSample: '',
    draft: null,
    editingNote: null,
    items: [],
    allItems: [],
    pageContext: null,
    stealthEdit: null,
    unfollowedCollapsed: [],
    absence: {},
    counts: {},
    networkEnabled: false,
    ring: 'circle',
    tab: 'all',
    showRejected: false,
    hiddenFamilies: new Set(),
    currentSeconds: -1,
    loading: false,
    error: ''
};

function parseNonce() {
    try {
        const m = /nonce=([^&]+)/.exec(String(window.location.hash || '').slice(1));
        return m ? decodeURIComponent(m[1]) : '';
    } catch (_) { return ''; }
}

function postToParent(payload) {
    if (!window.parent || window.parent === window) return;
    try {
        window.parent.postMessage({ ...payload, nonce: state.nonce }, '*');
    } catch (_) { /* ignore */ }
}

function sendResize() {
    const root = document.getElementById('xr-ov-root');
    if (!root) return;
    const h = Math.ceil(root.scrollHeight + 4);
    postToParent({ xrOv: 'resize', height: h });
}

/**
 * Update the active highlight on YouTube jump-list rows in place without
 * re-rendering `root.innerHTML`, so expanded `<details>` sections (Positions,
 * Cruxes, Corpus Context), scroll position, and text selections stay intact
 * while the video plays.
 */
function syncActiveYouTubeRows(root, curSec) {
    if (!root || typeof root.querySelectorAll !== 'function') return;
    const rows = root.querySelectorAll('.xr-ov-yt-row');
    for (const btn of rows) {
        const start = Number(btn.getAttribute('data-sec'));
        const endAttr = btn.getAttribute('data-end-sec');
        const end = endAttr !== null && endAttr !== '' ? Number(endAttr) : start + 8;
        const active = Number.isFinite(start) && Number.isFinite(end)
            && curSec >= start - 1 && curSec <= end + 1;
        btn.classList.toggle('xr-ov-yt-row--active', active);
    }
}

function filterByRing(list) {
    const maxRank = RING_RANK[state.ring] ?? 1;
    return (list || []).filter((it) => {
        if (!it) return false;
        const r = RING_RANK[it.ring || 'mine'] ?? 0;
        return r <= maxRank;
    }).map(item => scopeClaim(item, rank => RING_RANK[rank] <= maxRank));
}

function decorateUnlocated(list) {
    return (list || []).map((it) => ({
        ...it,
        unlocated: state.unlocated.has(it.id),
        unlocatedReason: state.unlocatedReasons[it.id] || 'not-found'
    }));
}

function paint() {
    const root = document.getElementById('xr-ov-root');
    if (!root) return;

    if (state.loading) {
        root.innerHTML = '<div class="xr-ov-banner">Loading X-Ray context…</div>';
        sendResize();
        return;
    }
    if (state.error) {
        root.innerHTML = `<div class="xr-ov-banner xr-ov-banner--contra">${esc(state.error)}</div>`;
        sendResize();
        return;
    }

    if (state.mode === 'new-note') {
        root.innerHTML = renderNoteEditor(state.draft || {}, state.editingNote);
        const ta = document.getElementById('xr-ov-note-input');
        if (ta) ta.focus();
        sendResize();
        return;
    }

    const opts = {
        ring: state.ring,
        tab: state.tab,
        showRejected: state.showRejected,
        hiddenFamilies: [...state.hiddenFamilies],
        pageContext: state.pageContext,
        stealthEdit: state.stealthEdit,
        liveTextSample: state.liveTextSample,
        unfollowedCollapsed: state.ring === 'everyone' ? state.unfollowedCollapsed : [],
        absence: state.absence,
        networkEnabled: state.networkEnabled,
        currentSeconds: state.currentSeconds,
        actions: true
    };

    if (state.mode === 'yt-dock') {
        const scoped = filterByRing(state.allItems);
        root.innerHTML = renderYouTubeDock(scoped, opts);
        sendResize();
        return;
    }

    if (state.mode === 'list') {
        const scoped = decorateUnlocated(filterByRing(state.allItems));
        root.innerHTML = '<div class="xr-ov-head">'
            + '<span class="xr-ov-title xr-brand">X-Ray Page Context</span>'
            + '<div class="xr-ov-head-actions">'
            + '<button type="button" class="xr-ov-btn" data-xr-ov-action="open-reader">Open in Reader</button>'
            + '<button type="button" class="xr-ov-btn xr-ov-btn--quiet" data-xr-ov-action="close" aria-label="Close">✕</button>'
            + '</div></div>'
            + renderList(scoped, opts);
        sendResize();
        return;
    }

    // Default: `cards` mode (clicked highlight / gutter marker / YouTube tick / auto-pop)
    const scoped = decorateUnlocated(filterByRing(state.items));
    root.innerHTML = '<div class="xr-ov-head">'
        + '<span class="xr-ov-title xr-brand">X-Ray</span>'
        + '<div class="xr-ov-head-actions">'
        + '<button type="button" class="xr-ov-btn" data-xr-ov-action="show-all">Full context</button>'
        + '<button type="button" class="xr-ov-btn xr-ov-btn--quiet" data-xr-ov-action="close" aria-label="Close">✕</button>'
        + '</div></div>'
        + renderCardsView(scoped, opts);
    sendResize();
}

function applyResponse(resp) {
    state.items = Array.isArray(resp.items) ? resp.items : [];
    state.allItems = Array.isArray(resp.allItems) ? resp.allItems : state.items;
    state.pageContext = resp.pageContext || null;
    state.stealthEdit = resp.stealthEdit || null;
    state.unfollowedCollapsed = Array.isArray(resp.unfollowedCollapsed) ? resp.unfollowedCollapsed : [];
    state.absence = resp.absence || {};
    state.counts = resp.counts || {};
    state.networkEnabled = !!resp.networkEnabled;
    if (!state.networkEnabled) state.ring = 'mine';
}

async function fetchCard() {
    if (!state.url || typeof chrome === 'undefined' || !chrome.runtime) return;
    state.loading = true;
    state.error = '';
    paint();
    try {
        const resp = await chrome.runtime.sendMessage({
            type: 'xray:overlay:card',
            url: state.url,
            itemIds: state.mode === 'cards' ? state.itemIds : null
        });
        state.loading = false;
        if (!resp || !resp.ok) {
            state.error = (resp && resp.error) || 'Could not load X-Ray context.';
        } else {
            applyResponse(resp);
        }
    } catch (err) {
        state.loading = false;
        state.error = (err && err.message) || 'Could not load X-Ray context.';
    }
    paint();
}

async function pullRelays(ring) {
    state.ring = ring;
    state.loading = true;
    state.error = '';
    paint();
    try {
        const resp = await chrome.runtime.sendMessage({
            type: 'xray:overlay:pull',
            url: state.url,
            ring
        });
        state.loading = false;
        if (!resp || !resp.ok) {
            state.error = (resp && resp.error) || 'Relay query failed.';
        } else {
            applyResponse(resp);
            postToParent({ xrOv: 'changed' });
        }
    } catch (err) {
        state.loading = false;
        state.error = (err && err.message) || 'Relay query failed.';
    }
    paint();
}

async function onActionClick(ev) {
    const btn = ev.target && ev.target.closest && ev.target.closest('[data-xr-ov-action]');
    if (!btn) return;
    const action = btn.getAttribute('data-xr-ov-action');

    if (action === 'share' && ev.isTrusted) {
        if (btn.dataset.ref) return share({ coord: btn.dataset.ref }, ev.shiftKey);
        return openForShare(() => chrome.runtime.sendMessage({ type: 'xray:overlay:openReader', url: state.url }));
    }
    if (action === 'close') {
        postToParent({ xrOv: 'close' });
        return;
    }
    if (action === 'show-all') {
        state.mode = 'list';
        await fetchCard();
        return;
    }
    if (action === 'tab') {
        state.tab = btn.getAttribute('data-tab') || 'all';
        paint();
        return;
    }
    if (action === 'toggle-rejected') {
        state.showRejected = !state.showRejected;
        paint();
        return;
    }
    if (action === 'toggle-family') {
        const fam = btn.getAttribute('data-family');
        if (fam) {
            if (state.hiddenFamilies.has(fam)) state.hiddenFamilies.delete(fam);
            else state.hiddenFamilies.add(fam);
            paint();
        }
        return;
    }
    if (action === 'ring') {
        const nextRing = btn.getAttribute('data-ring') || 'mine';
        state.ring = nextRing;
        if ((nextRing === 'network' && !state.absence.networkChecked)
            || (nextRing === 'everyone' && !state.absence.everyoneChecked)) {
            await pullRelays(nextRing);
            return;
        }
        paint();
        return;
    }
    if (action === 'check-edition') {
        await checkEdition(state, state.url, btn.dataset.ring, btn.dataset.group, paint);
        return;
    }
    if (action === 'pull') {
        const ring = btn.getAttribute('data-ring') || 'network';
        await pullRelays(ring);
        return;
    }
    if (action === 'seek') {
        const sec = Number(btn.getAttribute('data-sec'));
        if (Number.isFinite(sec)) postToParent({ xrOv: 'seek', seconds: sec });
        return;
    }
    if (action === 'open-reader') {
        const resp = await chrome.runtime.sendMessage({ type: 'xray:overlay:openReader', url: state.url });
        if (!resp || !resp.ok) {
            state.error = (resp && resp.error) || 'Could not open archived copy.';
            paint();
        }
        return;
    }
    if (action === 'accept' || action === 'dismiss' || action === 'follow' || action === 'expand-author') {
        const payload = {
            type: 'xray:overlay:incorporate',
            url: state.url,
            action,
            ref: btn.getAttribute('data-ref') || undefined,
            proposalClass: btn.getAttribute('data-class') || undefined,
            pubkey: btn.getAttribute('data-pubkey') || undefined,
            label: btn.getAttribute('data-label') || undefined
        };
        if (action === 'accept' && payload.proposalClass === 'claim') {
            const review = await chrome.runtime.sendMessage({ ...payload, action: 'review' });
            if (review?.hits?.length) payload.choice = await chooseLink(review, review.hits);
        }
        const resp = await chrome.runtime.sendMessage(payload);
        if (resp && resp.ok) {
            postToParent({ xrOv: 'changed' });
            await fetchCard();
        }
        if (!resp?.ok || resp.warning) {
            state.error = resp?.warning || resp?.error || 'Could not update the Library.';
            paint();
        }
        return;
    }
    if (action === 'edit-note') {
        const nid = btn.getAttribute('data-id');
        const hit = state.allItems.find((i) => i && i.kind === 'note' && i.detail && i.detail.id === nid);
        if (hit) {
            state.editingNote = {
                id: hit.detail.id,
                text: hit.detail.text,
                quote: hit.quote,
                anchor: hit.anchor,
                seconds: hit.seconds
            };
            state.mode = 'new-note';
            paint();
        }
        return;
    }
    if (action === 'delete-note') {
        const nid = btn.getAttribute('data-id');
        if (!nid) return;
        const resp = await chrome.runtime.sendMessage({ type: 'xray:overlay:note:delete', url: state.url, id: nid });
        if (resp && resp.ok) {
            postToParent({ xrOv: 'changed' });
            await fetchCard();
        }
        return;
    }
    if (action === 'save-note') {
        const ta = document.getElementById('xr-ov-note-input');
        const text = ta ? ta.value.trim() : '';
        if (!text) return;
        const base = state.editingNote || state.draft || {};
        const resp = await chrome.runtime.sendMessage({
            type: 'xray:overlay:note:save',
            url: state.url,
            note: {
                id: state.editingNote ? state.editingNote.id : undefined,
                anchor: base.anchor || null,
                quote: base.quote || null,
                seconds: typeof base.seconds === 'number' ? base.seconds : null,
                text
            }
        });
        if (resp && resp.ok) {
            state.editingNote = null;
            state.draft = null;
            state.mode = 'list';
            postToParent({ xrOv: 'changed' });
            await fetchCard();
        } else {
            state.error = (resp && resp.error) || 'Could not save note.';
            paint();
        }
        return;
    }
    if (action === 'cancel-note') {
        state.editingNote = null;
        if (state.allItems.length) {
            state.mode = 'list';
            paint();
        } else {
            postToParent({ xrOv: 'close' });
        }
    }
}

function init() {
    const root = document.getElementById('xr-ov-root');
    if (root) {
        root.addEventListener('click', (ev) => { onActionClick(ev).catch(() => {}); });
        // Re-measure iframe height whenever a `<details>` (Positions, Cruxes, etc.) toggles.
        root.addEventListener('toggle', () => { sendResize(); }, true);
    }

    // Security guard: stay inert if nested inside a third-party iframe (not top-level host).
    const isTopSelf = window.parent === window;
    const isDirectChildOfTop = window.parent === window.top;
    if (isTopSelf || isDirectChildOfTop) {
        state.nonce = parseNonce();
        window.addEventListener('message', (ev) => {
            if (!ev || ev.source !== window.parent) return;
            const data = ev.data;
            if (!data || typeof data !== 'object' || data.nonce !== state.nonce) return;

            if (data.xrOv === 'show') {
                state.url = typeof data.url === 'string' ? data.url : '';
                state.mode = typeof data.mode === 'string' ? data.mode : 'cards';
                state.itemIds = Array.isArray(data.itemIds) ? data.itemIds : [];
                state.unlocated = new Set(Array.isArray(data.unlocated) ? data.unlocated : []);
                state.unlocatedReasons = (data.unlocatedReasons && typeof data.unlocatedReasons === 'object') ? data.unlocatedReasons : {};
                state.liveTextSample = typeof data.liveTextSample === 'string' ? data.liveTextSample : '';
                state.draft = data.draft || null;
                state.editingNote = null;
                if (state.mode === 'new-note') {
                    paint();
                } else {
                    fetchCard();
                }
                return;
            }
            if (data.xrOv === 'time' && typeof data.seconds === 'number') {
                state.currentSeconds = data.seconds;
                if (state.mode === 'yt-dock') syncActiveYouTubeRows(root, data.seconds);
            }
        });

        if (!isTopSelf && state.nonce) {
            postToParent({ xrOv: 'ready' });
        } else if (root) {
            root.innerHTML = '<div class="xr-ov-banner">X-Ray overlay card shell ready.</div>';
        }
    }

    markReady('overlay');
}

if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
} else {
    init();
}
