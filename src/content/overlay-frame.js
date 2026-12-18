// Inline overlay — parent side of the cross-origin card & drawer iframe
// (content script, isolated world).
//
// Mounts ONE extension-origin iframe (`src/overlay/overlay-card.html`) beside
// a clicked marker, YouTube tick, or corner chip, and hands it locating IDs
// via an origin-bound + contentWindow-bound + nonce-checked `postMessage`.
//
// Fullscreen-safe: mounts inside `document.fullscreenElement ||
// document.documentElement` and re-parents cleanly on `fullscreenchange`,
// fixing the Nov 2026 YouTube fullscreen invisibility gap.
//
// CSP fallback: if a strict page's `frame-src` blocks the extension frame,
// `ready` never arrives within FALLBACK_MS, so we remove the frame and
// route to `xray:overlay:openInSidePanel`.

import { Utils } from '../shared/utils.js';

export const CARD_PATH = 'src/overlay/overlay-card.html';
export const FALLBACK_MS = 1500;
export const FRAME_WIDTH = 390;
export const DRAWER_WIDTH = 440;
export const FRAME_HEIGHT = 280;
const MARGIN = 10;
const GAP = 8;
const MIN_HEIGHT = 110;
const MAX_HEIGHT = 580;
const MAX_ITEM_IDS = 500;
const MODES = new Set(['cards', 'list', 'new-note']);

function num(v, d) {
    return typeof v === 'number' && Number.isFinite(v) ? v : d;
}

/**
 * Top-left for a card of `size` beside `rect`, inside `viewport` (CSS px).
 */
export function positionFor(rect, size, viewport) {
    const r = rect && typeof rect === 'object' ? rect : {};
    const vw = num(viewport && viewport.width, 1024);
    const vh = num(viewport && viewport.height, 768);
    const w = num(size && size.width, FRAME_WIDTH);
    const h = num(size && size.height, FRAME_HEIGHT);
    const top = num(r.top, MARGIN);
    const bottom = num(r.bottom, top);
    const left = Math.max(MARGIN, Math.min(num(r.left, MARGIN), vw - w - MARGIN));
    let y = bottom + GAP;
    if (y + h > vh - MARGIN) {
        y = top - h - GAP;
        if (y < MARGIN) y = MARGIN;
    }
    return { left, top: y };
}

function originOf(url) {
    try {
        const u = new URL(url);
        return u.host ? u.protocol + '//' + u.host : '';
    } catch (_) { return ''; }
}

function makeNonce(win) {
    const bytes = new Uint8Array(16);
    const c = (win && win.crypto) || (typeof crypto !== 'undefined' ? crypto : null);
    if (c && typeof c.getRandomValues === 'function') c.getRandomValues(bytes);
    else for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
    return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

function idList(v) {
    return Array.isArray(v) ? v.filter((i) => typeof i === 'string').slice(0, MAX_ITEM_IDS) : [];
}

function mountHost(doc) {
    return (doc && doc.fullscreenElement) || (doc && doc.documentElement) || (doc && doc.body) || null;
}

export function mountFrame(env = {}) {
    const win = env.window || (typeof window !== 'undefined' ? window : null);
    const doc = env.document || (win && win.document);
    const chromeApi = env.chrome || (typeof chrome !== 'undefined' ? chrome : null);
    const notify = typeof env.notify === 'function' ? env.notify : () => {};
    const onChanged = typeof env.onChanged === 'function' ? env.onChanged : () => {};
    const onSeek = typeof env.onSeek === 'function' ? env.onSeek : () => {};
    if (!win || !doc || !chromeApi || !chromeApi.runtime) {
        return { open() {}, close() {}, isOpen: () => false };
    }

    let frame = null;
    let nonce = null;
    let pending = null;
    let timer = null;
    let height = FRAME_HEIGHT;
    let width = FRAME_WIDTH;
    let anchorRect = null;
    let isAutoPop = false;

    function cardOrigin() {
        try { return originOf(chromeApi.runtime.getURL(CARD_PATH)); } catch (_) { return ''; }
    }

    function place() {
        if (!frame) return;
        const vp = { width: num(win.innerWidth, 1024), height: num(win.innerHeight, 768) };
        const w = Math.min(width, vp.width - 2 * MARGIN);
        const h = Math.max(MIN_HEIGHT, Math.min(height, MAX_HEIGHT, vp.height - 2 * MARGIN));
        const pos = positionFor(anchorRect, { width: w, height: h }, vp);
        const s = frame.style;
        s.left = pos.left + 'px';
        s.top = pos.top + 'px';
        s.width = w + 'px';
        s.height = h + 'px';
    }

    function onFullscreenChange() {
        if (!frame) return;
        const host = mountHost(doc);
        if (host && frame.parentNode !== host) {
            try { host.appendChild(frame); } catch (_) { /* ignore */ }
        }
        place();
    }

    function onPageClick(ev) {
        if (!frame || !ev) return;
        if (ev.target && ev.target.closest && ev.target.closest('.xr-ov-pin, .xr-ov-gutter, .xr-ov-chip, .xr-ov-yt-strip, .xr-ov-frame')) return;
        close();
    }

    function onKeyDown(ev) {
        if (ev && ev.key === 'Escape' && frame) close();
    }

    function close() {
        if (timer) { clearTimeout(timer); timer = null; }
        try { win.removeEventListener('message', onMessage); } catch (_) { /* ignore */ }
        try { win.removeEventListener('resize', place); } catch (_) { /* ignore */ }
        try { doc.removeEventListener('fullscreenchange', onFullscreenChange); } catch (_) { /* ignore */ }
        try { doc.removeEventListener('mousedown', onPageClick, true); } catch (_) { /* ignore */ }
        try { doc.removeEventListener('keydown', onKeyDown, true); } catch (_) { /* ignore */ }
        if (frame && frame.parentNode) frame.parentNode.removeChild(frame);
        frame = null;
        nonce = null;
        pending = null;
        isAutoPop = false;
    }

    function onMessage(ev) {
        if (!frame || !ev || ev.source !== frame.contentWindow) return;
        const origin = cardOrigin();
        if (!origin || ev.origin !== origin) return;
        const data = ev.data;
        if (!data || typeof data !== 'object' || data.nonce !== nonce) return;

        if (data.xrOv === 'ready') {
            if (timer) { clearTimeout(timer); timer = null; }
            if (pending && frame.contentWindow) {
                try { frame.contentWindow.postMessage(pending, origin); } catch (_) { /* ignore */ }
                pending = null;
            }
            return;
        }
        if (data.xrOv === 'resize' && typeof data.height === 'number' && Number.isFinite(data.height)) {
            height = Math.max(MIN_HEIGHT, Math.min(MAX_HEIGHT, Math.ceil(data.height)));
            place();
            return;
        }
        if (data.xrOv === 'close') {
            close();
            return;
        }
        if (data.xrOv === 'changed') {
            onChanged();
            return;
        }
        if (data.xrOv === 'seek' && typeof data.seconds === 'number' && Number.isFinite(data.seconds)) {
            onSeek(data.seconds);
        }
    }

    function triggerFallback(url, itemIds) {
        close();
        if (isAutoPop) return; // auto-pop never forces sidepanel fallback
        try {
            chromeApi.runtime.sendMessage({
                type: 'xray:overlay:openInSidePanel',
                url,
                itemIds
            }, (resp) => {
                if (chromeApi.runtime && chromeApi.runtime.lastError) {
                    notify('This site blocks inline cards — open the X-Ray side panel to view notes.');
                    return;
                }
                if (!resp || !resp.opened) {
                    notify('This site blocks inline cards — open the X-Ray side panel to view notes.');
                }
            });
        } catch (err) {
            Utils.error('overlay-frame: sidepanel fallback failed', err);
        }
    }

    function open(detail = {}) {
        const mode = MODES.has(detail.mode) ? detail.mode : 'cards';
        const url = typeof detail.url === 'string' && detail.url ? detail.url : (win.location && win.location.href) || '';
        if (!url) return null;
        if (detail.auto && frame) return null; // never replace an open user card

        close();
        isAutoPop = !!detail.auto;
        width = mode === 'list' ? DRAWER_WIDTH : FRAME_WIDTH;
        height = mode === 'list' ? 480 : FRAME_HEIGHT;
        anchorRect = detail.rect || { top: 40, left: Math.max(12, num(win.innerWidth, 1024) - width - 16), bottom: 40 };
        nonce = makeNonce(win);
        const ids = idList(detail.itemIds);
        pending = {
            xrOv: 'show',
            nonce,
            url,
            itemIds: ids,
            mode,
            draft: detail.draft || null,
            unlocated: Array.isArray(detail.unlocated) ? detail.unlocated.slice(0, MAX_ITEM_IDS) : [],
            unlocatedReasons: detail.unlocatedReasons && typeof detail.unlocatedReasons === 'object' ? detail.unlocatedReasons : {},
            liveTextSample: typeof detail.liveTextSample === 'string' ? detail.liveTextSample.slice(0, 20000) : ''
        };

        const el = doc.createElement('iframe');
        el.className = 'xr-ov-frame';
        el.setAttribute('title', 'X-Ray Context Card');
        el.setAttribute('referrerpolicy', 'no-referrer');
        el.style.position = 'fixed';
        el.style.zIndex = '2147483646';
        el.style.border = 'none';
        el.style.borderRadius = '12px';
        el.style.boxShadow = '0 12px 36px rgba(15, 23, 42, 0.28), 0 0 0 1px rgba(15, 23, 42, 0.12)';
        el.style.background = '#ffffff';
        el.src = chromeApi.runtime.getURL(CARD_PATH) + '#nonce=' + encodeURIComponent(nonce);

        frame = el;
        place();
        const host = mountHost(doc);
        if (!host) { close(); return null; }
        host.appendChild(el);

        win.addEventListener('message', onMessage);
        win.addEventListener('resize', place, { passive: true });
        doc.addEventListener('fullscreenchange', onFullscreenChange);
        doc.addEventListener('mousedown', onPageClick, true);
        doc.addEventListener('keydown', onKeyDown, true);

        timer = setTimeout(() => {
            if (pending) triggerFallback(url, ids);
        }, FALLBACK_MS);

        return el;
    }

    return {
        open,
        close,
        isOpen: () => !!frame,
        getFrameElement: () => frame
    };
}
