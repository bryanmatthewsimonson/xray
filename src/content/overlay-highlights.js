// In-page text highlight & gutter-rail renderer (content script, isolated world).
//
// Primary strategy (Chrome/Edge 105+, Firefox 140+):
//   CSS Custom Highlight API (`CSS.highlights` + `Highlight`).
//   Mutates ZERO page DOM nodes inside the article body — completely immune
//   to React reconciliation crashes (`NotFoundError` on `removeChild`) and
//   keeps live-DOM captures byte-identical.
//
// Fallback strategy (Firefox 128–139, keeping strict_min_version: 128.0):
//   Reversible `<mark class="xr-ov-mark">` wraps with an exact-node split
//   log restored on teardown (never `Node.normalize()`).
//
// Constitutional visual language (MARGIN_DESIGN §4 / Art. 5–6):
//   - One calm base tint for annotated passages; subtle darker step where
//     >= 3 items of the SAME family overlap (never a cross-family score).
//   - Three slim gutter shapes: filled dot (claims/links/verdicts/notes),
//     open triangle (forensic maneuvers), hollow square (audit evidence).
//   - Audit evidence (`railOnly: true`) NEVER tints body text — gutter only.
//   - Zero authored text enters the page DOM (fixed strings only).

import { Utils } from '../shared/utils.js';

export const HIGHLIGHT_NAMES = Object.freeze({
    base: 'xr-ov-hl-base',
    dense: 'xr-ov-hl-dense',
    contradicted: 'xr-ov-hl-contradicted'
});

const GUTTER_SHAPE = Object.freeze({
    claim: '●',
    brief: '●',
    note: '●',
    extraction: '●',
    forensic: '△',
    audit: '□'
});

/** True when the browser supports CSS Custom Highlight API cleanly. */
export function supportsCustomHighlights(win) {
    try {
        const g = win || globalThis;
        return !!(g && g.CSS && g.CSS.highlights && typeof g.Highlight === 'function');
    } catch (_) {
        return false;
    }
}

/**
 * Determine whether >= 3 items of the SAME family cover one range.
 * Never sums across families (CONSTITUTION Art. 6 / MARGIN_DESIGN §4).
 */
export function hasSameFamilyDensity(items) {
    const counts = new Map();
    for (const it of items || []) {
        if (!it || it.railOnly) continue;
        const fam = it.family || it.kind || 'claim';
        const next = (counts.get(fam) || 0) + 1;
        if (next >= 3) return true;
        counts.set(fam, next);
    }
    return false;
}

function shapeForGroup(items) {
    const list = items || [];
    if (list.some((it) => it && it.family === 'audit')) return GUTTER_SHAPE.audit;
    if (list.some((it) => it && it.family === 'forensic')) return GUTTER_SHAPE.forensic;
    return GUTTER_SHAPE.claim;
}

function ariaLabelForGroup(items) {
    const list = items || [];
    const n = list.length;
    const base = n > 1 ? `X-Ray (${n} notes)` : 'X-Ray note';
    const tags = [];
    if (list.some((it) => it && (it.hasContradiction || it.hasPremiseAlert))) tags.push('contradiction');
    if (list.some((it) => it && it.family === 'forensic')) tags.push('forensic');
    if (list.some((it) => it && it.family === 'audit')) tags.push('audit');
    if (list.some((it) => it && it.kind === 'extraction' && it.reviewState === 'unreviewed')) tags.push('unreviewed model proposal');
    return tags.length ? `${base}: ${tags.join(', ')}` : base;
}

function pointInRect(x, y, rect) {
    return x >= rect.left - 2 && x <= rect.right + 2 && y >= rect.top - 2 && y <= rect.bottom + 2;
}

function buildDomRange(doc, loc) {
    try {
        if (!doc || typeof doc.createRange !== 'function') return null;
        if (!loc || !loc.startRef || !loc.endRef) return null;
        const sLen = (loc.startRef.nodeValue || '').length;
        const eLen = (loc.endRef.nodeValue || '').length;
        const sOff = Math.max(0, Math.min(loc.startOffset, sLen));
        const eOff = Math.max(0, Math.min(loc.endOffset, eLen));
        if (loc.startRef === loc.endRef && eOff <= sOff) return null;
        const range = doc.createRange();
        range.setStart(loc.startRef, sOff);
        range.setEnd(loc.endRef, eOff);
        return range;
    } catch (_) {
        return null;
    }
}

/**
 * Mount highlight markers for a set of resolved `{ loc, items }` groups.
 * Returns `{ mode: 'css-highlight' | 'mark', count, teardown() }`.
 */
export function mountHighlights({
    window: win,
    document: doc,
    groups,
    onOpen,
    forceMarkFallback = false
} = {}) {
    const list = Array.isArray(groups) ? groups : [];
    if (!doc || !list.length) return { mode: 'none', count: 0, teardown() {} };

    const useHighlightApi = !forceMarkFallback && supportsCustomHighlights(win);
    if (useHighlightApi) {
        return mountWithCustomHighlightApi({ win, doc, groups: list, onOpen });
    }
    return mountWithMarkFallback({ doc, groups: list, onOpen });
}

// ------------------------------------------------------------------
// Strategy 1: CSS Custom Highlight API (zero article DOM mutation!)
// ------------------------------------------------------------------

function mountWithCustomHighlightApi({ win, doc, groups, onOpen }) {
    const g = win || globalThis;
    const baseRanges = [];
    const denseRanges = [];
    const contraRanges = [];
    const activeEntries = []; // { range, items, dotBtn }

    const gutter = doc.createElement('div');
    gutter.className = 'xr-ov-gutter';
    gutter.setAttribute('aria-label', 'X-Ray passage markers');

    for (const grp of groups) {
        const range = buildDomRange(doc, grp.loc);
        if (!range) continue;
        const bodyItems = (grp.items || []).filter((it) => it && !it.railOnly);
        if (bodyItems.length > 0) {
            if (bodyItems.some((it) => it.hasContradiction || it.hasPremiseAlert)) {
                contraRanges.push(range);
            } else if (hasSameFamilyDensity(bodyItems)) {
                denseRanges.push(range);
            } else {
                baseRanges.push(range);
            }
        }
        const btn = doc.createElement('button');
        btn.type = 'button';
        btn.className = 'xr-ov-pin xr-ov-gutter-dot';
        if ((grp.items || []).some((it) => it && (it.hasContradiction || it.hasPremiseAlert))) {
            btn.className += ' xr-ov-pin-contra';
        } else if ((grp.items || []).some((it) => it && it.family === 'audit')) {
            btn.className += ' xr-ov-pin-audit';
        } else if ((grp.items || []).some((it) => it && it.family === 'forensic')) {
            btn.className += ' xr-ov-pin-forensic';
        }
        btn.textContent = shapeForGroup(grp.items);
        btn.setAttribute('aria-label', ariaLabelForGroup(grp.items));
        btn.title = ariaLabelForGroup(grp.items);
        btn.addEventListener('click', (ev) => {
            ev.stopPropagation();
            ev.preventDefault();
            if (typeof onOpen === 'function') {
                onOpen({
                    itemIds: grp.items.map((it) => it.id),
                    rect: btn.getBoundingClientRect(),
                    mode: 'cards'
                });
            }
        });
        gutter.appendChild(btn);
        activeEntries.push({ range, items: grp.items, dotBtn: btn });
    }

    if (!activeEntries.length) {
        return { mode: 'css-highlight', count: 0, teardown() {} };
    }

    try {
        if (baseRanges.length) g.CSS.highlights.set(HIGHLIGHT_NAMES.base, new g.Highlight(...baseRanges));
        else g.CSS.highlights.delete(HIGHLIGHT_NAMES.base);
        if (denseRanges.length) g.CSS.highlights.set(HIGHLIGHT_NAMES.dense, new g.Highlight(...denseRanges));
        else g.CSS.highlights.delete(HIGHLIGHT_NAMES.dense);
        if (contraRanges.length) g.CSS.highlights.set(HIGHLIGHT_NAMES.contradicted, new g.Highlight(...contraRanges));
        else g.CSS.highlights.delete(HIGHLIGHT_NAMES.contradicted);
    } catch (err) {
        Utils.error('overlay-highlights: CSS.highlights registration failed', err);
        return mountWithMarkFallback({ doc, groups, onOpen });
    }

    if (doc.documentElement) doc.documentElement.appendChild(gutter);

    let rafId = 0;
    const positionGutter = () => {
        rafId = 0;
        const vh = (win && win.innerHeight) || 800;
        const vw = (win && win.innerWidth) || 1200;
        const usedTops = [];
        for (const entry of activeEntries) {
            let rect;
            try { rect = entry.range.getBoundingClientRect(); } catch (_) { rect = null; }
            if (!rect || (rect.width === 0 && rect.height === 0) || rect.bottom < -20 || rect.top > vh + 20) {
                entry.dotBtn.style.display = 'none';
                continue;
            }
            let top = Math.max(4, Math.min(vh - 24, Math.round(rect.top + 1)));
            // Nudge vertically if two gutter shapes land on the same pixel band
            while (usedTops.some((t) => Math.abs(t - top) < 20)) top += 20;
            usedTops.push(top);
            const left = Math.max(4, Math.min(vw - 24, Math.round(rect.left - 22)));
            entry.dotBtn.style.display = 'flex';
            entry.dotBtn.style.top = top + 'px';
            entry.dotBtn.style.left = left + 'px';
        }
    };

    const schedulePosition = () => {
        if (rafId) return;
        const raf = (win && typeof win.requestAnimationFrame === 'function')
            ? win.requestAnimationFrame.bind(win)
            : (fn) => setTimeout(fn, 16);
        rafId = raf(positionGutter);
    };

    // Click on highlighted text with a COLLAPSED selection opens the card stack
    // (non-collapsed selections — drag, double-click, copy — remain untouched!).
    const onMouseUp = (ev) => {
        if (!ev || ev.button !== 0) return;
        if (ev.target && ev.target.closest && ev.target.closest('.xr-ov-gutter, .xr-ov-chip, .xr-ov-frame, .xr-ov-yt-dock')) return;
        try {
            const sel = win && typeof win.getSelection === 'function' ? win.getSelection() : null;
            if (sel && !sel.isCollapsed && String(sel.toString() || '').trim().length > 0) return;
        } catch (_) { /* ignore */ }
        const x = ev.clientX;
        const y = ev.clientY;
        const hitIds = [];
        let hitRect = null;
        for (const entry of activeEntries) {
            if (entry.items.every((it) => it.railOnly)) continue;
            let rects;
            try { rects = entry.range.getClientRects(); } catch (_) { continue; }
            for (const r of rects || []) {
                if (pointInRect(x, y, r)) {
                    for (const it of entry.items) {
                        if (!hitIds.includes(it.id)) hitIds.push(it.id);
                    }
                    if (!hitRect) hitRect = r;
                    break;
                }
            }
        }
        if (hitIds.length && typeof onOpen === 'function') {
            onOpen({ itemIds: hitIds, rect: hitRect, mode: 'cards' });
        }
    };

    positionGutter();
    try {
        if (win && typeof win.addEventListener === 'function') {
            win.addEventListener('scroll', schedulePosition, { passive: true, capture: true });
            win.addEventListener('resize', schedulePosition, { passive: true });
        }
        if (doc && typeof doc.addEventListener === 'function') {
            doc.addEventListener('mouseup', onMouseUp, true);
        }
    } catch (_) { /* ignore */ }

    return {
        mode: 'css-highlight',
        count: activeEntries.length,
        teardown() {
            if (rafId && win && typeof win.cancelAnimationFrame === 'function') {
                try { win.cancelAnimationFrame(rafId); } catch (_) { /* ignore */ }
            }
            try {
                if (win && typeof win.removeEventListener === 'function') {
                    win.removeEventListener('scroll', schedulePosition, { capture: true });
                    win.removeEventListener('resize', schedulePosition);
                }
                if (doc && typeof doc.removeEventListener === 'function') {
                    doc.removeEventListener('mouseup', onMouseUp, true);
                }
            } catch (_) { /* ignore */ }
            for (const name of Object.values(HIGHLIGHT_NAMES)) {
                try { g.CSS.highlights.delete(name); } catch (_) { /* ignore */ }
            }
            if (gutter.parentNode) gutter.parentNode.removeChild(gutter);
        }
    };
}

// ------------------------------------------------------------------
// Strategy 2: Reversible `<mark>` fallback (Firefox 128–139 / tests)
// ------------------------------------------------------------------

function mountWithMarkFallback({ doc, groups, onOpen }) {
    const records = []; // exact split restoration records

    for (const grp of groups) {
        const loc = grp.loc;
        if (!loc || !loc.startRef || !loc.startRef.parentNode) continue;
        const bodyItems = (grp.items || []).filter((it) => it && !it.railOnly);
        const node = loc.startRef;
        const parent = node.parentNode;
        const raw = node.nodeValue || '';
        const start = Math.max(0, Math.min(loc.startOffset, raw.length));
        const end = loc.startRef === loc.endRef
            ? Math.max(start, Math.min(loc.endOffset, raw.length))
            : raw.length;
        if (end <= start) continue;

        const pin = doc.createElement('button');
        pin.type = 'button';
        pin.className = 'xr-ov-pin';
        if ((grp.items || []).some((it) => it && (it.hasContradiction || it.hasPremiseAlert))) {
            pin.className += ' xr-ov-pin-contra';
        } else if ((grp.items || []).some((it) => it && it.family === 'audit')) {
            pin.className += ' xr-ov-pin-audit';
        } else if ((grp.items || []).some((it) => it && it.family === 'forensic')) {
            pin.className += ' xr-ov-pin-forensic';
        }
        pin.textContent = shapeForGroup(grp.items);
        pin.setAttribute('aria-label', ariaLabelForGroup(grp.items));
        pin.title = ariaLabelForGroup(grp.items);
        pin.addEventListener('click', (ev) => {
            ev.stopPropagation();
            ev.preventDefault();
            if (typeof onOpen === 'function') {
                onOpen({
                    itemIds: grp.items.map((it) => it.id),
                    rect: pin.getBoundingClientRect ? pin.getBoundingClientRect() : { top: 0, left: 0, bottom: 0, right: 0 },
                    mode: 'cards'
                });
            }
        });

        // Audit-only (`railOnly`): attach pin WITHOUT tinting the text node!
        if (bodyItems.length === 0) {
            try {
                parent.insertBefore(pin, node);
                records.push({ type: 'pin-only', pin });
            } catch (_) { /* ignore */ }
            continue;
        }

        const beforeText = raw.slice(0, start);
        const midText = raw.slice(start, end);
        const afterText = raw.slice(end);

        const mark = doc.createElement('mark');
        const isContra = bodyItems.some((it) => it.hasContradiction || it.hasPremiseAlert);
        const isDense = hasSameFamilyDensity(bodyItems);
        mark.className = 'xr-ov-mark'
            + (isContra ? ' xr-ov-mark-contra' : (isDense ? ' xr-ov-mark-dense' : ''));
        mark.textContent = midText;
        mark.addEventListener('click', (ev) => {
            ev.stopPropagation();
            if (typeof onOpen === 'function') {
                onOpen({
                    itemIds: grp.items.map((it) => it.id),
                    rect: mark.getBoundingClientRect ? mark.getBoundingClientRect() : { top: 0, left: 0, bottom: 0, right: 0 },
                    mode: 'cards'
                });
            }
        });

        try {
            const beforeNode = beforeText ? doc.createTextNode(beforeText) : null;
            const afterNode = afterText ? doc.createTextNode(afterText) : null;
            if (beforeNode) parent.insertBefore(beforeNode, node);
            parent.insertBefore(mark, node);
            parent.insertBefore(pin, node);
            if (afterNode) parent.insertBefore(afterNode, node);
            parent.removeChild(node);
            records.push({
                type: 'mark',
                original: node,
                beforeNode,
                mark,
                pin,
                afterNode
            });
        } catch (err) {
            Utils.error('overlay-highlights: mark fallback failed', err);
        }
    }

    return {
        mode: 'mark',
        count: records.length,
        teardown() {
            // Reverse order restores exact original text nodes without Node.normalize().
            for (let i = records.length - 1; i >= 0; i--) {
                const r = records[i];
                try {
                    if (r.type === 'pin-only') {
                        if (r.pin && r.pin.parentNode) r.pin.parentNode.removeChild(r.pin);
                        continue;
                    }
                    const anchor = r.mark && r.mark.parentNode ? r.mark
                        : (r.beforeNode && r.beforeNode.parentNode ? r.beforeNode
                            : (r.afterNode && r.afterNode.parentNode ? r.afterNode : null));
                    if (anchor && anchor.parentNode) {
                        anchor.parentNode.insertBefore(r.original, anchor);
                    }
                    for (const el of [r.beforeNode, r.mark, r.pin, r.afterNode]) {
                        if (el && el.parentNode) el.parentNode.removeChild(el);
                    }
                } catch (_) { /* best-effort exact restore */ }
            }
        }
    };
}
