// YouTube in-video annotations — scrubber progress-bar spans, click-to-seek,
// time-synced fullscreen-safe auto-pop cards, docked watch-page context strip,
// transcript-panel cue highlighting, Shorts support, and Blossom rescue.
//
// Zero authored text ever enters YouTube's DOM: scrubber ticks carry only
// fixed accessible labels ("X-Ray note at m:ss") and all card/dock content
// renders inside cross-origin extension iframes (`src/overlay/overlay-card.html`).

import { Utils } from '../shared/utils.js';
import { CARD_PATH, FRAME_WIDTH } from './overlay-frame.js';

export const POP_WINDOW_S = 1;
export const AUTO_CLOSE_MS = 8000;
export const PLAYER_WAIT_MS = 10000;
export const PLAYER_POLL_MS = 250;
export const RECHECK_MS = 2000;

const VIDEO_SEL = 'video.html5-main-video';
const BAR_SEL = '.ytp-progress-bar-container';
const FRAME_SEL = '.xr-ov-frame';
const AD_SELS = ['.html5-video-player.ad-showing', '.html5-video-player.ad-interrupting'];
const VIDEO_EVENTS = ['durationchange', 'loadedmetadata'];

/** True on a youtube.com watch or Shorts page. */
export function isWatchPage(url) {
    try {
        const u = new URL(url);
        const h = u.hostname.toLowerCase();
        if (h !== 'www.youtube.com' && h !== 'youtube.com' && h !== 'm.youtube.com') return false;
        return u.pathname === '/watch' || /^\/shorts\/[A-Za-z0-9_-]{6,}/.test(u.pathname);
    } catch (_) { return false; }
}

/** True while a pre/mid-roll ad is playing inside the shared `<video>`. */
export function adShowing(doc) {
    try { return AD_SELS.some((s) => !!doc.querySelector(s)); } catch (_) { return false; }
}

/** Current playback time in seconds, or null if unavailable / during an ad. */
export function videoSeconds(doc) {
    try {
        if (!doc || adShowing(doc)) return null;
        const v = doc.querySelector(VIDEO_SEL);
        const t = v && v.currentTime;
        return typeof t === 'number' && Number.isFinite(t) ? t : null;
    } catch (_) { return null; }
}

function fmt(seconds) {
    const s = Math.floor(seconds);
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const sec = String(s % 60).padStart(2, '0');
    return h ? `${h}:${String(m).padStart(2, '0')}:${sec}` : `${m}:${sec}`;
}

function validSeconds(v) {
    return typeof v === 'number' && Number.isFinite(v) && v >= 0;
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

function parseTranscriptTimestamp(raw) {
    const parts = String(raw || '').trim().split(':').map((p) => Number(p));
    if (parts.some((n) => !Number.isFinite(n))) return null;
    if (parts.length === 2) return parts[0] * 60 + parts[1];
    if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
    return null;
}

/**
 * Mount YouTube scrubber spans, auto-pop, transcript highlighting, and the
 * docked watch-page context strip.
 *
 * @param {object} env
 * @param {Array<{id:string, seconds:number|null, endSeconds?:number|null, hasContradiction?:boolean, family?:string}>} items
 * @param {{autoPop?:boolean, dockedStrip?:boolean, summary?:object|null, url?:string}} [opts]
 */
export function mountYouTube(env = {}, items = [], opts = {}) {
    const win = env.window || (typeof window !== 'undefined' ? window : null);
    const doc = env.document || (win && win.document);
    const chromeApi = env.chrome || (typeof chrome !== 'undefined' ? chrome : null);
    const onOpen = typeof env.onOpen === 'function' ? env.onOpen : () => {};
    const onClose = typeof env.onClose === 'function' ? env.onClose : () => {};
    const onLocated = typeof env.onLocated === 'function' ? env.onLocated : () => {};
    const onChanged = typeof env.onChanged === 'function' ? env.onChanged : () => {};
    const autoPopEnabled = opts.autoPop !== false;
    const dockedEnabled = opts.dockedStrip !== false;
    const pageUrl = opts.url || (win && win.location && win.location.href) || '';

    const timed = (items || []).filter((i) => i && typeof i.id === 'string' && validSeconds(i.seconds));
    const allIds = timed.map((i) => i.id);

    let dead = false;
    let built = false;
    let video = null;
    let bar = null;
    let laidDuration = null;
    let strip = null;
    let groups = [];            // { startSec, endSec, ids, hasContra, family, armed }
    let pollTimer = null;
    let giveUpTimer = null;
    let closeTimer = null;
    let popFrame = null;
    let dockEl = null;
    let dockNonce = null;
    let dockReady = false;
    let lastTimeSent = -1;
    let resolveReady;
    const ready = new Promise((r) => { resolveReady = r; });

    function report(located) {
        const set = new Set(located);
        const r = { located: allIds.filter((i) => set.has(i)), unlocated: allIds.filter((i) => !set.has(i)) };
        resolveReady(r);
        try { onLocated(r); } catch (err) { Utils.error('overlay-youtube: onLocated failed', err); }
    }

    function currentSeconds() {
        if (adShowing(doc)) return null;
        if (!video) return videoSeconds(doc);
        return Number.isFinite(video.currentTime) ? video.currentTime : null;
    }

    function seekTo(sec) {
        if (!validSeconds(sec)) return;
        const v = video || (doc && doc.querySelector(VIDEO_SEL));
        if (!v) return;
        try {
            v.currentTime = sec;
            if (typeof v.play === 'function' && v.paused) v.play().catch(() => {});
        } catch (_) { /* ignore */ }
    }

    // -- auto-close (pauses while hovered) ---------------------------
    function stopCloseTimer() {
        if (closeTimer) { clearTimeout(closeTimer); closeTimer = null; }
    }
    function startCloseTimer() {
        stopCloseTimer();
        closeTimer = setTimeout(() => {
            closeTimer = null;
            if (dead || !popFrame) return;
            const mounted = doc && doc.querySelector(FRAME_SEL);
            if (mounted === popFrame) {
                detachHover();
                try { onClose(); } catch (_) { /* ignore */ }
            }
        }, AUTO_CLOSE_MS);
    }
    function onFrameEnter() { stopCloseTimer(); }
    function onFrameLeave() { if (popFrame) startCloseTimer(); }
    function detachHover() {
        stopCloseTimer();
        if (popFrame) {
            try { popFrame.removeEventListener('mouseenter', onFrameEnter); } catch (_) { /* ignore */ }
            try { popFrame.removeEventListener('mouseleave', onFrameLeave); } catch (_) { /* ignore */ }
        }
        popFrame = null;
    }

    // -- Docked watch-page context strip (Common Notes YouTube UX) ---
    function cardOrigin() {
        try { return chromeApi && chromeApi.runtime ? originOf(chromeApi.runtime.getURL(CARD_PATH)) : ''; }
        catch (_) { return ''; }
    }

    function onDockMessage(ev) {
        if (!dockEl || !ev || ev.source !== dockEl.contentWindow) return;
        const origin = cardOrigin();
        if (!origin || ev.origin !== origin) return;
        const data = ev.data;
        if (!data || typeof data !== 'object' || data.nonce !== dockNonce) return;
        if (data.xrOv === 'ready') {
            dockReady = true;
            try {
                dockEl.contentWindow.postMessage({
                    xrOv: 'show',
                    nonce: dockNonce,
                    url: pageUrl,
                    itemIds: (items || []).map((i) => i.id),
                    mode: 'yt-dock'
                }, origin);
            } catch (_) { /* ignore */ }
            return;
        }
        if (data.xrOv === 'resize' && typeof data.height === 'number' && Number.isFinite(data.height)) {
            dockEl.style.height = Math.max(88, Math.min(440, Math.ceil(data.height))) + 'px';
            return;
        }
        if (data.xrOv === 'seek' && typeof data.seconds === 'number') {
            seekTo(data.seconds);
            return;
        }
        if (data.xrOv === 'changed') {
            onChanged();
        }
    }

    function mountDock() {
        if (!dockedEnabled || dockEl || !doc || !chromeApi || !chromeApi.runtime) return;
        // Don't spawn cross-origin extension iframes inside background tabs —
        // Chrome shares one extension renderer process across all iframes.
        if (doc.hidden) return;
        const summary = opts.summary;
        const hasAnything = (items && items.length > 0)
            || (summary && (summary.pageContextCount > 0 || summary.hasBlossomArchive || summary.hasAnyRingBeyondMine));
        if (!hasAnything) return;

        // Mount at top of `#secondary #secondary-inner` (right sidebar), else below player.
        const container = doc.querySelector('#secondary #secondary-inner')
            || doc.querySelector('#secondary')
            || doc.querySelector('#below');
        if (!container) return;

        dockNonce = makeNonce(win);
        dockReady = false;
        const iframe = doc.createElement('iframe');
        iframe.className = 'xr-ov-yt-dock';
        iframe.setAttribute('title', 'X-Ray Video Context');
        iframe.setAttribute('referrerpolicy', 'no-referrer');
        iframe.style.width = '100%';
        iframe.style.height = '180px';
        iframe.style.border = 'none';
        iframe.style.borderRadius = '12px';
        iframe.style.marginBottom = '12px';
        iframe.style.boxShadow = '0 1px 4px rgba(15, 23, 42, 0.14), 0 0 0 1px rgba(15, 23, 42, 0.1)';
        iframe.style.background = '#ffffff';
        iframe.src = chromeApi.runtime.getURL(CARD_PATH) + '#nonce=' + encodeURIComponent(dockNonce);

        if (container.firstChild) container.insertBefore(iframe, container.firstChild);
        else container.appendChild(iframe);
        dockEl = iframe;
        if (win && typeof win.addEventListener === 'function') {
            win.addEventListener('message', onDockMessage);
        }
    }

    function unmountDock() {
        if (win && typeof win.removeEventListener === 'function') {
            try { win.removeEventListener('message', onDockMessage); } catch (_) { /* ignore */ }
        }
        if (dockEl && dockEl.parentNode) dockEl.parentNode.removeChild(dockEl);
        dockEl = null;
        dockNonce = null;
        dockReady = false;
    }

    // -- Transcript panel highlighting -------------------------------
    function syncTranscriptPanel() {
        if (!doc || !groups.length) return;
        let segs;
        try { segs = doc.querySelectorAll('ytd-transcript-segment-renderer'); } catch (_) { return; }
        if (!segs || !segs.length) return;
        for (const seg of segs) {
            if (seg.dataset && seg.dataset.xrOvBound) continue;
            const tsEl = seg.querySelector('.segment-timestamp');
            const sec = tsEl ? parseTranscriptTimestamp(tsEl.textContent) : null;
            if (sec === null) continue;
            const hit = groups.find((g) => sec >= g.startSec - 2 && sec <= (g.endSec || g.startSec) + 2);
            if (!hit) continue;
            if (seg.dataset) seg.dataset.xrOvBound = '1';
            seg.classList.add('xr-ov-yt-cue-hit');
            if (hit.hasContra) seg.classList.add('xr-ov-yt-cue-contra');
            seg.addEventListener('click', () => {
                onOpen({
                    itemIds: hit.ids,
                    rect: seg.getBoundingClientRect ? seg.getBoundingClientRect() : { top: 40, left: 40, bottom: 60 },
                    mode: 'cards'
                });
            });
        }
    }

    // -- Playback timeupdate: auto-pop + dock active-time sync -------
    function onTimeUpdate() {
        if (dead || !video || adShowing(doc)) return;
        const t = video.currentTime;
        if (!Number.isFinite(t)) return;

        // Stream current playback second to docked strip (~1s throttle)
        if (dockEl && dockReady && Math.abs(t - lastTimeSent) >= 0.9) {
            lastTimeSent = t;
            const origin = cardOrigin();
            if (origin && dockEl.contentWindow) {
                try { dockEl.contentWindow.postMessage({ xrOv: 'time', nonce: dockNonce, seconds: t }, origin); }
                catch (_) { /* ignore */ }
            }
        }

        if (!autoPopEnabled || !groups.length) return;
        for (const grp of groups) {
            const lo = grp.startSec - POP_WINDOW_S;
            const hi = (grp.endSec != null ? grp.endSec : grp.startSec) + POP_WINDOW_S;
            const inside = t >= lo && t <= hi;
            if (!inside) {
                grp.armed = true;
                continue;
            }
            if (!grp.armed) continue;
            grp.armed = false;
            // Never clobber an already open card
            if (doc && doc.querySelector(FRAME_SEL)) continue;
            const playerRect = video.getBoundingClientRect
                ? video.getBoundingClientRect()
                : { top: 60, right: 900, left: 20, bottom: 500 };
            const rect = {
                top: Math.max(12, playerRect.top + 12),
                bottom: Math.max(12, playerRect.top + 12),
                left: Math.max(12, playerRect.right - FRAME_WIDTH - 16),
                right: playerRect.right - 16
            };
            onOpen({ itemIds: grp.ids, rect, mode: 'cards', auto: true });
            const mounted = doc && doc.querySelector(FRAME_SEL);
            if (mounted) {
                detachHover();
                popFrame = mounted;
                popFrame.addEventListener('mouseenter', onFrameEnter);
                popFrame.addEventListener('mouseleave', onFrameLeave);
                startCloseTimer();
            }
            break;
        }
    }

    // -- Scrubber strip layout ---------------------------------------
    function removeStrip() {
        if (strip && strip.parentNode) strip.parentNode.removeChild(strip);
        strip = null;
    }

    function detachVideo() {
        if (video) {
            try { video.removeEventListener('timeupdate', onTimeUpdate); } catch (_) { /* ignore */ }
            for (const ev of VIDEO_EVENTS) {
                try { video.removeEventListener(ev, sync); } catch (_) { /* ignore */ }
            }
        }
        video = null;
    }

    function layout(dur) {
        removeStrip();
        groups = [];
        if (!bar || !Number.isFinite(dur) || dur <= 0) return;

        const located = [];
        const bucketMap = new Map();
        for (const it of timed) {
            if (it.seconds > dur) continue;
            located.push(it.id);
            const key = `${Math.round(it.seconds)}|${it.endSeconds != null ? Math.round(it.endSeconds) : ''}`;
            const cur = bucketMap.get(key) || {
                startSec: it.seconds,
                endSec: it.endSeconds != null ? Math.min(dur, it.endSeconds) : null,
                ids: [],
                hasContra: false,
                family: it.family || 'claim',
                armed: true
            };
            cur.ids.push(it.id);
            if (it.hasContradiction || it.hasPremiseAlert) cur.hasContra = true;
            bucketMap.set(key, cur);
        }

        groups = [...bucketMap.values()].sort((a, b) => a.startSec - b.startSec);
        laidDuration = dur;

        if (groups.length) {
            const el = doc.createElement('div');
            el.className = 'xr-ov-yt-strip';
            for (const grp of groups) {
                const tick = doc.createElement('button');
                tick.type = 'button';
                tick.className = 'xr-ov-yt-tick'
                    + (grp.hasContra ? ' xr-ov-yt-tick-contra' : '')
                    + (grp.endSec != null && grp.endSec > grp.startSec ? ' xr-ov-yt-span' : '');
                const leftPct = Math.max(0, Math.min(100, (grp.startSec / dur) * 100));
                tick.style.left = leftPct.toFixed(3) + '%';
                if (grp.endSec != null && grp.endSec > grp.startSec) {
                    const widthPct = Math.max(0.6, Math.min(100 - leftPct, ((grp.endSec - grp.startSec) / dur) * 100));
                    tick.style.width = widthPct.toFixed(3) + '%';
                }
                const label = grp.endSec != null
                    ? `X-Ray note (${fmt(grp.startSec)}–${fmt(grp.endSec)})`
                    : `X-Ray note at ${fmt(grp.startSec)}`;
                tick.setAttribute('aria-label', label);
                tick.title = label;
                tick.addEventListener('click', (ev) => {
                    ev.stopPropagation();
                    ev.preventDefault();
                    seekTo(grp.startSec);
                    onOpen({
                        itemIds: grp.ids,
                        rect: tick.getBoundingClientRect ? tick.getBoundingClientRect() : { top: 80, left: 80, bottom: 100 },
                        mode: 'cards'
                    });
                });
                el.appendChild(tick);
            }
            bar.appendChild(el);
            strip = el;
        }

        built = true;
        report(located);
    }

    function sync() {
        if (dead || !doc || doc.hidden) return;
        mountDock();
        syncTranscriptPanel();

        if (adShowing(doc)) {
            removeStrip();
            return;
        }
        const v = doc.querySelector(VIDEO_SEL);
        const b = doc.querySelector(BAR_SEL);
        if (v !== video) {
            detachVideo();
            video = v;
            if (video) {
                video.addEventListener('timeupdate', onTimeUpdate);
                for (const ev of VIDEO_EVENTS) video.addEventListener(ev, sync);
            }
        }
        const dur = video && video.duration;
        if (!video || !b || !Number.isFinite(dur) || dur <= 0) return;

        const needsRebuild = b !== bar
            || laidDuration !== dur
            || (groups.length > 0 && (!strip || strip.parentNode !== b));
        bar = b;
        if (needsRebuild) layout(dur);
    }

    pollTimer = setInterval(() => {
        try { sync(); } catch (err) { Utils.error('overlay-youtube: sync failed', err); }
    }, built ? RECHECK_MS : PLAYER_POLL_MS);

    giveUpTimer = setTimeout(() => {
        giveUpTimer = null;
        if (!dead && !built) {
            built = true;
            report([]);
        }
        if (pollTimer) {
            clearInterval(pollTimer);
            pollTimer = setInterval(() => {
                try { sync(); } catch (_) { /* ignore */ }
            }, RECHECK_MS);
        }
    }, PLAYER_WAIT_MS);

    try { sync(); } catch (_) { /* wait for poll */ }

    function teardown() {
        if (dead) return;
        dead = true;
        if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
        if (giveUpTimer) { clearTimeout(giveUpTimer); giveUpTimer = null; }
        detachHover();
        detachVideo();
        removeStrip();
        unmountDock();
        if (!built) { built = true; resolveReady({ located: [], unlocated: allIds }); }
    }

    return { teardown, currentSeconds, seekTo, ready };
}
