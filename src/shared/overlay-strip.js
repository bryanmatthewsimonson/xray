// Inline overlay — strip our own marker / UI nodes from a cloned DOM
// tree before capture (Readability, HTML snapshot). Second line of
// defence behind `withOverlaySuspended` in the content script.
//
// Pure helper: takes a DOM root via parameter, never touches globals,
// and never throws so capture is never blocked.

export const OVERLAY_REMOVE_SELECTOR = [
    '.xr-ov-pin',
    '.xr-ov-gutter',
    '.xr-ov-chip',
    '#xr-ov-style',
    '.xr-ov-frame',
    '.xr-ov-yt-strip',
    '.xr-ov-yt-tick',
    '.xr-ov-yt-dock'
].join(', ');

/**
 * Remove every X-Ray inline-overlay element from `root` and unwrap any
 * fallback `<mark class="xr-ov-mark">` wrappers in place.
 *
 * @param {Element|Document|null} root
 */
export function stripOverlayNodes(root) {
    try {
        if (!root || typeof root.querySelectorAll !== 'function') return;
        Array.prototype.forEach.call(root.querySelectorAll(OVERLAY_REMOVE_SELECTOR), (n) => {
            if (n.parentNode) n.parentNode.removeChild(n);
        });
        Array.prototype.forEach.call(root.querySelectorAll('.xr-ov-mark'), (m) => {
            const parent = m.parentNode;
            if (!parent) return;
            while (m.firstChild) parent.insertBefore(m.firstChild, m);
            parent.removeChild(m);
        });
    } catch (_) { /* never block a capture on overlay cleanup */ }
}
