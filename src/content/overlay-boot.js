// Inline overlay bootstrap + capture-suspension wrapper (content script).
//
// Keeps `src/content/index.js` compact, guarantees that every capture suspends
// the overlay (including captures triggered during early boot!), and reacts
// immediately when overlay flags, local records, or site-mute settings change
// so open tabs update without requiring a manual page reload.

import { Utils } from '../shared/utils.js';
import { loadFlags, isEnabled } from '../shared/metadata/feature-flags.js';
import { UI } from './ui.js';
import { startOverlay, withOverlaySuspended } from './overlay.js';
import { mountFrame } from './overlay-frame.js';
import { isWatchPage, videoSeconds } from './overlay-youtube.js';

let overlayHandle = null;
let frameHandle = null;
let captureActiveCount = 0;
let storageWatcherBound = false;
let refreshTimer = null;
let pendingVisibleRefresh = false;

const REFRESH_DEBOUNCE_MS = 300;

const REACTIVE_REFRESH_KEYS = new Set([
    'xray:flags',
    'overlay_site_off',
    'overlay_discovery_blocklist',
    'overlay_coverage_config',
    'overlay_coverage_status',
    'overlay_prefs',
    'article_claims',
    'article_questions',
    'article_quotes',
    'url_aliases',
    'behavioral_findings',
    'claim_assessments',
    'evidence_links',
    'adjudicated_verdicts',
    'integrity_findings',
    'page_notes',
    'follow_sets'
]);

function scheduleOverlayRefresh() {
    if (!overlayHandle || captureActiveCount > 0) return;
    if (typeof document !== 'undefined' && document.hidden) {
        pendingVisibleRefresh = true;
        return;
    }
    if (refreshTimer) clearTimeout(refreshTimer);
    refreshTimer = setTimeout(() => {
        refreshTimer = null;
        if (overlayHandle && captureActiveCount === 0) {
            overlayHandle.refresh();
        }
    }, REFRESH_DEBOUNCE_MS);
}

/**
 * Capture the page through `UI.openReader` with any active overlay cleanly
 * suspended for the entire capture (restored on success or failure).
 */
export function capturePage(opts) {
    captureActiveCount += 1;
    return withOverlaySuspended(overlayHandle, () => UI.openReader(opts))
        .catch((err) => Utils.error('Capture failed:', err))
        .finally(() => {
            captureActiveCount = Math.max(0, captureActiveCount - 1);
            if (captureActiveCount === 0 && overlayHandle) {
                scheduleOverlayRefresh();
            }
        });
}

/** The "Add X-Ray note" command handler (no-op while overlay is off). */
export function overlayAddNote() {
    if (overlayHandle) overlayHandle.addNote();
}

function mountOverlayNow() {
    if (overlayHandle) return;
    let overlay = null;
    frameHandle = mountFrame({
        window,
        document,
        chrome,
        notify: (m) => UI.showToast(m, 'warning'),
        onChanged: () => scheduleOverlayRefresh(),
        onSeek: (sec) => overlay && overlay.seekVideo(sec)
    });
    overlay = overlayHandle = startOverlay({
        window,
        document,
        chrome,
        onOpen: (d) => frameHandle && frameHandle.open(d),
        onClose: () => frameHandle && frameHandle.close(),
        getVideoSeconds: () => (isWatchPage(window.location.href) ? videoSeconds(document) : null)
    });
    if (captureActiveCount > 0) overlay.suspend();
}

function unmountOverlayNow() {
    if (refreshTimer) { clearTimeout(refreshTimer); refreshTimer = null; }
    pendingVisibleRefresh = false;
    if (frameHandle) {
        try { frameHandle.close(); } catch (_) { /* ignore */ }
        frameHandle = null;
    }
    if (overlayHandle) {
        try { overlayHandle.teardown(); } catch (_) { /* ignore */ }
        overlayHandle = null;
    }
}

function bindStorageWatcher() {
    if (storageWatcherBound) return;
    if (typeof chrome === 'undefined' || !chrome.storage || !chrome.storage.onChanged) return;
    storageWatcherBound = true;
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
        document.addEventListener('visibilitychange', () => {
            if (!document.hidden && pendingVisibleRefresh) {
                pendingVisibleRefresh = false;
                scheduleOverlayRefresh();
            }
        });
    }
    chrome.storage.onChanged.addListener((changes, areaName) => {
        if (areaName !== 'local' || !changes) return;
        const touched = Object.keys(changes);
        if (!touched.some((k) => REACTIVE_REFRESH_KEYS.has(k))) return;

        if ('xray:flags' in changes) {
            loadFlags().then(() => {
                if (isEnabled('inlineOverlay')) {
                    if (!overlayHandle) mountOverlayNow();
                    else scheduleOverlayRefresh();
                } else {
                    unmountOverlayNow();
                }
            }).catch(() => {});
            return;
        }
        scheduleOverlayRefresh();
    });
}

/** Boot the inline overlay when `inlineOverlay` is enabled (and react to live flag changes). */
export async function bootOverlay() {
    bindStorageWatcher();
    try {
        await loadFlags();
        if (!isEnabled('inlineOverlay')) return;
        mountOverlayNow();
    } catch (err) {
        Utils.error('Inline overlay failed to start:', err);
    }
}
