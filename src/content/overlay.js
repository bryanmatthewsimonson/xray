// Inline & YouTube Overlay — content-script orchestrator (isolated world).
//
// Receives ONLY sanitized locating data (`toLookupItems` + `toLookupSummary`)
// from `xray:overlay:lookup`. Never holds or renders private note text,
// claim text, verdicts, assessments, rationales, or author pubkeys: all
// content renders inside the cross-origin extension iframe (`overlay-frame.js`).
//
// Highlights via CSS Custom Highlight API (zero DOM mutation inside page
// text — immune to React reconciliation breakage) with an exact-node-restoring
// `<mark>` fallback for Firefox 128–139. Suspends completely around every
// X-Ray capture so live-DOM capture paths remain byte-identical.

import { Utils } from '../shared/utils.js';
import { Storage } from '../shared/storage.js';
import { documentIdentifiers } from '../shared/platforms/scholar-meta.js';
import {
    buildTextIndex,
    resolve,
    locate,
    normalizeForMatch
} from '../shared/context/anchor-resolve.js';
import { mountHighlights, HIGHLIGHT_NAMES } from './overlay-highlights.js';
import { mountYouTube, isWatchPage } from './overlay-youtube.js';

export const URL_POLL_MS = 1000;
export const OBSERVER_DEBOUNCE_MS = 2000;
export const OBSERVER_GIVE_UP_MS = 30000;
export const MAX_READD = 3;
export const LOOKUP_RETRY_MS = 1000;

const SITE_OFF_KEY = 'overlay_site_off';
const OVERLAY_PREFS_KEY = 'overlay_prefs';
const CONTEXT_CHARS = 32;
const MAX_QUOTE = 2000;
const STYLE_ID = 'xr-ov-style';
const KINDS = new Set(['claim', 'finding', 'question', 'quote', 'audit', 'brief-quote', 'extraction', 'note']);
const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'SVG', 'TEXTAREA', 'INPUT', 'SELECT', 'NAV']);
const UI_SELECTOR = '.xr-ov-pin, .xr-ov-gutter, .xr-ov-chip, .xr-ov-frame, .xr-ov-yt-strip, .xr-ov-yt-dock';

const CSS = `
::highlight(${HIGHLIGHT_NAMES.base}){background-color:rgba(250,204,21,.28);color:inherit}
::highlight(${HIGHLIGHT_NAMES.dense}){background-color:rgba(234,179,8,.42);color:inherit}
::highlight(${HIGHLIGHT_NAMES.contradicted}){background-color:rgba(239,68,68,.20);text-decoration:underline wavy rgba(185,28,28,.85);color:inherit}
.xr-ov-mark{background:rgba(250,204,21,.28);border-radius:2px;color:inherit;cursor:pointer}
.xr-ov-mark-dense{background:rgba(234,179,8,.42)}
.xr-ov-mark-contra{background:rgba(239,68,68,.18);text-decoration:underline wavy rgba(185,28,28,.85)}
.xr-ov-gutter{position:fixed;inset:0;pointer-events:none;z-index:2147482900}
.xr-ov-pin{all:unset;box-sizing:border-box;display:inline-flex;align-items:center;justify-content:center;width:16px;height:16px;margin:0 2px;font:600 10px/1 system-ui,sans-serif;color:#fff;background:#3b3b8f;border-radius:50%;cursor:pointer;vertical-align:super;user-select:none;box-shadow:0 1px 3px rgba(15,23,42,.28)}
.xr-ov-gutter-dot{position:fixed;pointer-events:auto;margin:0;vertical-align:baseline}
.xr-ov-pin:hover{transform:scale(1.14);background:#2e2e75}
.xr-ov-pin-contra{background:#b91c1c}
.xr-ov-pin-contra:hover{background:#991b1b}
.xr-ov-pin-forensic{background:#0f766e;border-radius:3px}
.xr-ov-pin-audit{background:#fff;color:#475569;border:1.5px solid #475569;border-radius:2px}
.xr-ov-chip{position:fixed;right:14px;bottom:14px;z-index:2147483000;font:12px/1.35 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;color:#fff;display:flex;flex-direction:column;align-items:flex-end;gap:6px}
.xr-ov-chip-bar{display:flex;align-items:center;gap:2px;background:#1e293b;color:#f8fafc;border-radius:999px;box-shadow:0 4px 16px rgba(15,23,42,.28),0 0 0 1px rgba(255,255,255,.12);overflow:hidden}
.xr-ov-chip-bar.xr-ov-chip-contra{background:#7f1d1d}
.xr-ov-chip-btn{all:unset;cursor:pointer;padding:6px 11px;font-weight:600;display:inline-flex;align-items:center;gap:6px}
.xr-ov-chip-btn:hover{background:rgba(255,255,255,.10)}
.xr-ov-chip-more{all:unset;cursor:pointer;padding:6px 9px 6px 6px;border-left:1px solid rgba(255,255,255,.16);opacity:.85}
.xr-ov-chip-more:hover{opacity:1;background:rgba(255,255,255,.10)}
.xr-ov-menu{display:none;background:#fff;color:#0f172a;border-radius:8px;box-shadow:0 8px 24px rgba(15,23,42,.22),0 0 0 1px rgba(15,23,42,.1);padding:4px;min-width:168px}
.xr-ov-menu.open{display:block}
.xr-ov-menu button{all:unset;display:block;width:100%;box-sizing:border-box;padding:6px 10px;border-radius:5px;cursor:pointer;font-size:12px;color:#0f172a}
.xr-ov-menu button:hover{background:#f1f5f9}
.xr-ov-yt-strip{position:absolute;left:0;right:0;top:-4px;height:14px;pointer-events:none;z-index:55}
.xr-ov-yt-tick{all:unset;position:absolute;top:0;width:6px;min-width:6px;height:12px;margin-left:-3px;background:#6366f1;border:1px solid #fff;border-radius:3px;pointer-events:auto;cursor:pointer;box-shadow:0 1px 3px rgba(0,0,0,.45)}
.xr-ov-yt-tick.xr-ov-yt-span{margin-left:0;border-radius:3px;opacity:.88}
.xr-ov-yt-tick.xr-ov-yt-tick-contra{background:#dc2626}
.xr-ov-yt-tick:hover{transform:scaleY(1.25);z-index:2}
.xr-ov-yt-cue-hit{border-left:3px solid #6366f1 !important;padding-left:6px !important;background:rgba(99,102,241,.07) !important;cursor:pointer}
.xr-ov-yt-cue-contra{border-left-color:#dc2626 !important;background:rgba(220,38,38,.08) !important}
`;

function noHash(u) {
    return String(u || '').split('#')[0];
}

function hostOf(u) {
    try { return new URL(u).hostname.toLowerCase(); } catch (_) { return ''; }
}

function isRejected(it) {
    return it && it.kind === 'extraction' && it.reviewState === 'rejected';
}

function insideOverlayUi(node) {
    let cur = node;
    while (cur) {
        if (cur.nodeType === 1 && typeof cur.matches === 'function') {
            try { if (cur.matches(UI_SELECTOR)) return true; } catch (_) { /* ignore */ }
        }
        cur = cur.parentNode;
    }
    return false;
}

function pickRoot(doc) {
    if (!doc) return null;
    // Always index `doc.body` (skipping SCRIPT/STYLE/NAV/form controls) rather
    // than trusting the first `<article>` tag: many news sites put `<article>`
    // on sidebar promo tiles or split headlines/body outside `<article>`.
    return doc.body || doc.documentElement || null;
}

const MAX_DOM_CHARS = 350000;
const MAX_FUZZY_PER_PAGE = 20;

function collectTextNodes(root) {
    const out = [];
    if (!root) return out;
    let total = 0;
    const walk = (node) => {
        if (!node || total >= MAX_DOM_CHARS) return;
        if (node.nodeType === 1) {
            const tag = (node.tagName || '').toUpperCase();
            if (SKIP_TAGS.has(tag)) return;
            if (typeof node.matches === 'function') {
                try { if (node.matches(UI_SELECTOR)) return; } catch (_) { /* ignore */ }
            }
            if (node.hidden) return;
            for (let c = node.firstChild; c; c = c.nextSibling) {
                if (total >= MAX_DOM_CHARS) break;
                walk(c);
            }
        } else if (node.nodeType === 3) {
            if (node.nodeValue && /\S/.test(node.nodeValue)) {
                out.push({ ref: node, text: node.nodeValue });
                total += node.nodeValue.length;
            }
        }
    };
    walk(root);
    return out;
}

/**
 * Group overlapping resolved `{ range, loc, item }` entries so one passage
 * receives a single gutter shape opening all covering items.
 */
function groupResolved(entries) {
    if (!entries.length) return [];
    const sorted = entries.slice().sort((a, b) => a.range.start - b.range.start || b.range.end - a.range.end);
    const groups = [];
    for (const e of sorted) {
        const last = groups[groups.length - 1];
        if (last && e.range.start < last.end) {
            last.end = Math.max(last.end, e.range.end);
            last.items.push(e.item);
        } else {
            groups.push({
                start: e.range.start,
                end: e.range.end,
                loc: e.loc,
                items: [e.item]
            });
        }
    }
    return groups;
}

/**
 * Format honest per-family chip text (never a cross-family judgment total —
 * CONSTITUTION Art. 5/6). Only populated families render; if nothing is on
 * this page yet but wider rings exist, shows "X-Ray · Check relays".
 */
export function buildChipLabel(summary, unlocatedCount = 0) {
    const s = summary || {};
    const parts = [];
    if (s.bridgeNotices > 0) parts.push(s.bridgeNotices + (s.bridgeNotices === 1 ? ' automated notice' : ' automated notices'));
    if (s.claims > 0) parts.push(`${s.claims} ${s.claims === 1 ? 'claim' : 'claims'}`);
    if (s.contradictions > 0) parts.push(`${s.contradictions} ${s.contradictions === 1 ? 'contradiction' : 'contradictions'}`);
    if (s.findings > 0) parts.push(`${s.findings} ${s.findings === 1 ? 'forensic' : 'forensic'}`);
    if (s.questions > 0) parts.push(`${s.questions} ${s.questions === 1 ? 'question' : 'questions'}`);
    if (s.quotes > 0) parts.push(`${s.quotes} ${s.quotes === 1 ? 'quote' : 'quotes'}`);
    if (s.briefs > 0) parts.push(`${s.briefs} ${s.briefs === 1 ? 'brief' : 'briefs'}`);
    if (s.audits > 0) parts.push(`${s.audits} ${s.audits === 1 ? 'audit' : 'audits'}`);
    if (s.responses > 0) parts.push(`${s.responses} ${s.responses === 1 ? 'rebuttal' : 'rebuttals'}`);
    if (s.notes > 0) parts.push(`${s.notes} ${s.notes === 1 ? 'note' : 'notes'}`);
    if (s.hasRelatedEditions) parts.push('Related editions');
    if (!parts.length && s.canCheckEditions) return 'X-Ray · Find related editions';
    if (!parts.length && s.extractions > 0) parts.push(`${s.extractions} extracted`);
    if (unlocatedCount > 0) parts.push(`${unlocatedCount} unlocated`);
    if (!parts.length) {
        if (s.hasBlossomArchive) return 'X-Ray · Archived copy';
        if (s.hasAnyRingBeyondMine) return 'X-Ray · Check relays';
        return '';
    }
    return 'X-Ray · ' + parts.slice(0, 3).join(' · ');
}

/**
 * Capture a clean W3C TextQuoteSelector from the user's current selection,
 * ignoring any text inside our own `.xr-ov-*` UI nodes.
 */
export function captureSelection(sel) {
    if (!sel || sel.isCollapsed || !sel.rangeCount) return null;
    const range = sel.getRangeAt(0);
    if (!range || insideOverlayUi(range.startContainer) || insideOverlayUi(range.endContainer)) {
        return null;
    }
    const raw = String(sel.toString() || '').trim();
    if (!raw) return null;
    const exact = raw.length > MAX_QUOTE ? raw.slice(0, MAX_QUOTE) : raw;
    let prefix = '';
    let suffix = '';
    try {
        if (range.startContainer && range.startContainer.nodeType === 3) {
            const val = range.startContainer.nodeValue || '';
            prefix = val.slice(Math.max(0, range.startOffset - CONTEXT_CHARS), range.startOffset);
        }
        if (range.endContainer && range.endContainer.nodeType === 3) {
            const val = range.endContainer.nodeValue || '';
            suffix = val.slice(range.endOffset, range.endOffset + CONTEXT_CHARS);
        }
    } catch (_) { /* best-effort context */ }
    return {
        quote: exact,
        anchor: [{ type: 'TextQuoteSelector', exact, prefix, suffix }]
    };
}

/**
 * Suspend the inline overlay completely around a capture so no overlay DOM
 * can ever reach live-DOM capture paths; always resumes in `finally`.
 */
export async function withOverlaySuspended(handle, fn) {
    if (handle && typeof handle.suspend === 'function') {
        try { handle.suspend(); } catch (err) { Utils.error('overlay: suspend failed', err); }
    }
    try {
        return await fn();
    } finally {
        if (handle && typeof handle.resume === 'function') {
            try { handle.resume(); } catch (err) { Utils.error('overlay: resume failed', err); }
        }
    }
}

/**
 * Start the inline overlay controller in the current tab.
 */
export function startOverlay(env = {}) {
    const win = env.window || (typeof window !== 'undefined' ? window : null);
    const doc = env.document || (win && win.document);
    const chromeApi = env.chrome || (typeof chrome !== 'undefined' ? chrome : null);
    const onOpen = typeof env.onOpen === 'function' ? env.onOpen : () => {};
    const onClose = typeof env.onClose === 'function' ? env.onClose : () => {};
    const getVideoSeconds = typeof env.getVideoSeconds === 'function' ? env.getVideoSeconds : () => null;
    const forceMarkFallback = !!env.forceMarkFallback;

    let dead = false;
    let suspended = 0;
    let gen = 0;
    let currentUrl = (win && win.location && win.location.href) || '';
    let items = [];
    let summary = null;
    let styleEl = null;
    let chipEl = null;
    let highlightHandle = null;
    let yt = null;
    let observer = null;
    let obsDebounce = null;
    let obsGiveUp = null;
    let urlTimer = null;
    let reAdds = 0;
    let lastLiveSample = '';

    const textLocated = new Set();
    const ytLocated = new Set();
    let unlocatedIds = [];
    let unlocatedReasons = {};

    function ensureStyle() {
        if (!doc || !doc.head) return;
        if (styleEl && styleEl.parentNode) return;
        styleEl = doc.getElementById(STYLE_ID) || doc.createElement('style');
        styleEl.id = STYLE_ID;
        styleEl.textContent = CSS;
        if (!styleEl.parentNode) doc.head.appendChild(styleEl);
    }

    function removeMarkers() {
        if (highlightHandle) {
            try { highlightHandle.teardown(); } catch (_) { /* ignore */ }
            highlightHandle = null;
        }
    }

    function removeChip() {
        if (chipEl && chipEl.parentNode) chipEl.parentNode.removeChild(chipEl);
        chipEl = null;
    }

    function stopObserver() {
        if (obsDebounce) { clearTimeout(obsDebounce); obsDebounce = null; }
        if (obsGiveUp) { clearTimeout(obsGiveUp); obsGiveUp = null; }
        if (observer) {
            try { observer.disconnect(); } catch (_) { /* ignore */ }
            observer = null;
        }
    }

    function stopYouTube() {
        if (yt) {
            try { yt.teardown(); } catch (err) { Utils.error('overlay: yt teardown failed', err); }
            yt = null;
        }
    }

    function recount() {
        unlocatedIds = [];
        for (const it of items) {
            if (isRejected(it)) continue;
            if (!textLocated.has(it.id) && !ytLocated.has(it.id)) {
                unlocatedIds.push(it.id);
            }
        }
    }

    function fireOpen(detail) {
        onOpen({
            ...detail,
            url: currentUrl,
            unlocated: unlocatedIds.slice(),
            unlocatedReasons: { ...unlocatedReasons },
            liveTextSample: lastLiveSample
        });
    }

    function buildChip() {
        removeChip();
        if (!doc || !doc.body) return;
        const label = buildChipLabel(summary, unlocatedIds.length);
        if (!label) return;

        const wrap = doc.createElement('div');
        wrap.className = 'xr-ov-chip';

        const menu = doc.createElement('div');
        menu.className = 'xr-ov-menu';

        const openDrawerBtn = doc.createElement('button');
        openDrawerBtn.type = 'button';
        openDrawerBtn.textContent = 'Open X-Ray context drawer';
        openDrawerBtn.addEventListener('click', () => {
            menu.classList.remove('open');
            fireOpen({ itemIds: items.map((i) => i.id), rect: wrap.getBoundingClientRect(), mode: 'list' });
        });

        const addNoteBtn = doc.createElement('button');
        addNoteBtn.type = 'button';
        addNoteBtn.textContent = 'Add personal note';
        addNoteBtn.addEventListener('click', () => {
            menu.classList.remove('open');
            const sec = getVideoSeconds();
            fireOpen({
                itemIds: [],
                rect: wrap.getBoundingClientRect(),
                mode: 'new-note',
                draft: typeof sec === 'number' ? { seconds: sec } : {}
            });
        });

        const hideBtn = doc.createElement('button');
        hideBtn.type = 'button';
        hideBtn.textContent = 'Hide on this site';
        hideBtn.addEventListener('click', async () => {
            menu.classList.remove('open');
            const h = hostOf(currentUrl);
            if (!h) return;
            try {
                const list = await Storage.get(SITE_OFF_KEY, []);
                const arr = Array.isArray(list) ? list : [];
                if (!arr.includes(h)) {
                    arr.push(h);
                    await Storage.set(SITE_OFF_KEY, arr);
                }
            } catch (_) { /* ignore */ }
            suspend();
        });

        menu.appendChild(openDrawerBtn);
        menu.appendChild(addNoteBtn);
        menu.appendChild(hideBtn);

        const bar = doc.createElement('div');
        bar.className = 'xr-ov-chip-bar' + (summary && summary.contradictions > 0 ? ' xr-ov-chip-contra' : '');

        const mainBtn = doc.createElement('button');
        mainBtn.type = 'button';
        mainBtn.className = 'xr-ov-chip-btn';
        mainBtn.textContent = label;
        mainBtn.addEventListener('click', () => {
            menu.classList.remove('open');
            fireOpen({ itemIds: items.map((i) => i.id), rect: bar.getBoundingClientRect(), mode: 'list' });
        });

        const moreBtn = doc.createElement('button');
        moreBtn.type = 'button';
        moreBtn.className = 'xr-ov-chip-more';
        moreBtn.setAttribute('aria-label', 'X-Ray overlay options');
        moreBtn.textContent = '▾';
        moreBtn.addEventListener('click', (ev) => {
            ev.stopPropagation();
            menu.classList.toggle('open');
        });

        bar.appendChild(mainBtn);
        bar.appendChild(moreBtn);
        wrap.appendChild(menu);
        wrap.appendChild(bar);
        doc.body.appendChild(wrap);
        chipEl = wrap;
    }

    function place() {
        removeMarkers();
        textLocated.clear();
        unlocatedReasons = {};

        // On YouTube watch/Shorts pages, annotations anchor to video timestamps
        // & transcript cues via `mountYouTube`, never random SPA DOM text.
        if (isWatchPage(currentUrl)) {
            recount();
            return;
        }

        const anchorable = items.filter((it) => !isRejected(it) && (it.quote || it.anchor));
        if (!anchorable.length) {
            for (const it of items) {
                if (!isRejected(it)) unlocatedReasons[it.id] = 'page-level';
            }
            recount();
            return;
        }

        const root = pickRoot(doc);
        const segs = collectTextNodes(root);
        const index = buildTextIndex(segs);
        lastLiveSample = normalizeForMatch(index.text.slice(0, 20000));

        const resolvedEntries = [];
        let fuzzyUsed = 0;
        for (const it of items) {
            if (isRejected(it)) continue;
            if (!it.quote && !it.anchor) {
                unlocatedReasons[it.id] = 'page-level';
                continue;
            }
            const wantsFuzzy = it.allowFuzzy !== false && fuzzyUsed < MAX_FUZZY_PER_PAGE;
            const r = resolve(index, it, { allowFuzzy: wantsFuzzy });
            if (wantsFuzzy && (!r.range || r.method === 'fuzzy')) fuzzyUsed += 1;
            if (!r.range) {
                unlocatedReasons[it.id] = r.reason || 'not-found';
                continue;
            }
            const loc = locate(index, r.range.start, r.range.end);
            if (!loc) {
                unlocatedReasons[it.id] = 'not-found';
                continue;
            }
            textLocated.add(it.id);
            resolvedEntries.push({ range: r.range, loc, item: it });
        }

        const groups = groupResolved(resolvedEntries);
        if (groups.length) {
            highlightHandle = mountHighlights({
                window: win,
                document: doc,
                groups,
                onOpen: fireOpen,
                forceMarkFallback
            });
        }
        recount();
    }

    function startObserver() {
        stopObserver();
        if (isWatchPage(currentUrl)) return;
        if (!doc || !doc.body || typeof MutationObserver !== 'function') return;
        if (unlocatedIds.length === 0) return;
        observer = new MutationObserver(() => {
            if (dead || suspended || reAdds >= MAX_READD) return;
            if (obsDebounce) clearTimeout(obsDebounce);
            obsDebounce = setTimeout(() => {
                obsDebounce = null;
                if (dead || suspended || reAdds >= MAX_READD) return;
                reAdds += 1;
                try {
                    place();
                    buildChip();
                    if (unlocatedIds.length === 0) stopObserver();
                } catch (_) { /* degrade silently */ }
            }, OBSERVER_DEBOUNCE_MS);
        });
        try {
            observer.observe(doc.body, { childList: true, subtree: true });
        } catch (_) {
            observer = null;
            return;
        }
        obsGiveUp = setTimeout(stopObserver, OBSERVER_GIVE_UP_MS);
    }

    async function lookup(url) {
        if (!chromeApi || !chromeApi.runtime || typeof chromeApi.runtime.sendMessage !== 'function') return null;
        const once = () => new Promise((res) => {
            try {
                const hints = documentIdentifiers(doc);
                chromeApi.runtime.sendMessage({ type: 'xray:overlay:lookup', url, hints }, (resp) => {
                    if (chromeApi.runtime && chromeApi.runtime.lastError) return res(null);
                    res(resp || null);
                });
            } catch (_) { res(null); }
        });
        let resp = await once();
        if (!resp && !dead) {
            await new Promise((r) => setTimeout(r, LOOKUP_RETRY_MS));
            if (!dead) resp = await once();
        }
        return resp && resp.ok ? resp : null;
    }

    async function readOverlayPrefs() {
        try {
            const p = await Storage.get(OVERLAY_PREFS_KEY, {});
            return (p && typeof p === 'object') ? p : {};
        } catch (_) {
            return {};
        }
    }

    function startYouTube(myGen, prefs) {
        stopYouTube();
        ytLocated.clear();
        if (!isWatchPage(currentUrl)) return;
        const timed = items.filter((i) => !isRejected(i) && typeof i.seconds === 'number' && Number.isFinite(i.seconds) && i.seconds >= 0);
        const onLocated = (r) => {
            if (dead || myGen !== gen) return;
            ytLocated.clear();
            for (const id of r.located) ytLocated.add(id);
            for (const id of r.unlocated) {
                if (!unlocatedReasons[id]) unlocatedReasons[id] = 'duration';
            }
            recount();
            buildChip();
        };
        yt = mountYouTube({
            window: win,
            document: doc,
            chrome: chromeApi,
            onOpen: fireOpen,
            onClose,
            onLocated,
            onChanged: () => refresh()
        }, timed, {
            autoPop: prefs.youtubeAutoPop !== false,
            dockedStrip: prefs.youtubeDockedStrip !== false,
            summary,
            url: currentUrl
        });
    }

    async function apply() {
        const myGen = ++gen;
        stopObserver();
        stopYouTube();
        removeMarkers();
        removeChip();
        items = [];
        summary = null;
        reAdds = 0;
        unlocatedIds = [];
        unlocatedReasons = {};
        currentUrl = (win && win.location && win.location.href) || '';
        if (suspended || dead) return;

        const resp = await lookup(currentUrl);
        if (dead || suspended || myGen !== gen || !resp || resp.disabled || resp.siteOff) return;

        items = (Array.isArray(resp.items) ? resp.items : [])
            .filter((it) => it && KINDS.has(it.kind) && typeof it.id === 'string');
        summary = resp.summary || null;

        const hasAnything = items.length > 0
            || (summary && (summary.canCheckEditions || summary.pageContextCount > 0 || summary.hasBlossomArchive || summary.hasAnyRingBeyondMine));
        if (!hasAnything) return;

        const prefs = await readOverlayPrefs();
        if (dead || suspended || myGen !== gen) return;

        try {
            ensureStyle();
            place();
            buildChip();
            startObserver();
            startYouTube(myGen, prefs);
        } catch (err) {
            Utils.error('overlay: apply failed', err);
            removeMarkers();
            removeChip();
        }
    }

    function seekVideo(sec) {
        if (yt && typeof yt.seekTo === 'function') yt.seekTo(sec);
    }

    function addNote() {
        if (dead) return;
        try {
            const sel = win && typeof win.getSelection === 'function' ? win.getSelection() : null;
            const cap = captureSelection(sel);
            if (cap) {
                let rect = { top: 40, left: 40, right: 40, bottom: 40 };
                try { rect = sel.getRangeAt(0).getBoundingClientRect(); } catch (_) { /* default */ }
                fireOpen({ itemIds: [], rect, mode: 'new-note', draft: cap });
                return;
            }
            const seconds = getVideoSeconds();
            if (typeof seconds === 'number' && Number.isFinite(seconds)) {
                fireOpen({ itemIds: [], rect: { top: 60, left: 60, bottom: 60 }, mode: 'new-note', draft: { seconds } });
            }
        } catch (err) {
            Utils.error('overlay: addNote failed', err);
        }
    }

    function suspend() {
        if (dead) return;
        suspended += 1;
        gen += 1;
        // Wrap each teardown step independently so a failure in one never
        // leaves overlay DOM on the page during a capture.
        try { stopObserver(); } catch (_) { /* ignore */ }
        try { stopYouTube(); } catch (_) { /* ignore */ }
        try { onClose(); } catch (_) { /* ignore */ }
        try { removeMarkers(); } catch (_) { /* ignore */ }
        try { removeChip(); } catch (_) { /* ignore */ }
        try {
            if (styleEl && styleEl.parentNode) styleEl.parentNode.removeChild(styleEl);
            styleEl = null;
        } catch (_) { /* ignore */ }
    }

    function resume() {
        if (dead || !suspended) return;
        suspended -= 1;
        if (suspended) return;
        apply().catch((err) => Utils.error('overlay: resume failed', err));
    }

    function refresh() {
        if (dead || suspended) return;
        apply().catch((err) => Utils.error('overlay: refresh failed', err));
    }

    function teardown() {
        if (dead) return;
        dead = true;
        gen += 1;
        stopObserver();
        stopYouTube();
        try { doc.removeEventListener('yt-navigate-finish', onYtNavigate); } catch (_) { /* ignore */ }
        if (urlTimer) { clearInterval(urlTimer); urlTimer = null; }
        removeMarkers();
        removeChip();
        items = [];
        summary = null;
        lastLiveSample = '';
        if (styleEl && styleEl.parentNode) styleEl.parentNode.removeChild(styleEl);
        styleEl = null;
    }

    function onYtNavigate() {
        if (dead || suspended) return;
        apply().catch((err) => Utils.error('overlay: yt relookup failed', err));
    }
    try { doc.addEventListener('yt-navigate-finish', onYtNavigate); } catch (_) { /* ignore */ }

    urlTimer = setInterval(() => {
        if (dead || suspended || (doc && doc.hidden)) return;
        const href = (win && win.location && win.location.href) || '';
        if (noHash(href) !== noHash(currentUrl)) {
            apply().catch((err) => Utils.error('overlay: relookup failed', err));
        }
    }, URL_POLL_MS);

    apply().catch((err) => Utils.error('overlay: start failed', err));

    return { teardown, refresh, suspend, resume, addNote, seekVideo };
}
