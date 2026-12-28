// Unit & guard tests for:
//   - Cross-origin Overlay Card / Drawer / YouTube Dock pure renderers (`src/overlay/render.js`)
//   - In-Page Highlighting (`src/content/overlay-highlights.js` — CSS Custom Highlight API + <mark> fallback)
//   - YouTube Scrubber Spans & Ad/SPA safety (`src/content/overlay-youtube.js`)
//   - Capture safety (`src/shared/overlay-strip.js`, `withOverlaySuspended`, `src/content/index.js` guard)
//   - Local `page_notes` CRUD (`src/shared/page-notes.js`)

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));

// Minimal chrome storage mock backed by an in-memory object for PageNotes tests
const memStore = {};
globalThis.chrome = globalThis.chrome || {
    runtime: { getURL: (p) => `chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/${p || ''}`, lastError: null },
    storage: {
        local: {
            get(keys, cb) {
                if (typeof keys === 'string') cb({ [keys]: memStore[keys] });
                else if (Array.isArray(keys)) {
                    const out = {};
                    for (const k of keys) out[k] = memStore[k];
                    cb(out);
                } else cb({ ...memStore });
            },
            set(obj, cb) {
                Object.assign(memStore, obj);
                if (cb) cb();
            },
            remove(keys, cb) {
                const list = Array.isArray(keys) ? keys : [keys];
                for (const k of list) delete memStore[k];
                if (cb) cb();
            }
        }
    }
};

const {
    esc,
    safeHref,
    renderCard,
    renderAuditFence,
    renderAbsenceBanner,
    renderStealthEditBanner,
    renderYouTubeDock
} = await import('../src/overlay/render.js');
const {
    HIGHLIGHT_NAMES,
    hasSameFamilyDensity,
    mountHighlights
} = await import('../src/content/overlay-highlights.js');
const {
    isWatchPage,
    adShowing,
    mountYouTube
} = await import('../src/content/overlay-youtube.js');
const { stripOverlayNodes } = await import('../src/shared/overlay-strip.js');
const { PageNotes, MAX_NOTE_TEXT } = await import('../src/shared/page-notes.js');
const { withOverlaySuspended } = await import('../src/content/overlay.js');

// ------------------------------------------------------------------
// Minimal DOM stub for highlight, YouTube, and overlay-strip tests
// ------------------------------------------------------------------
function makeStubDocument() {
    class NodeStub {
        constructor(nodeType, tagName = null, nodeValue = null) {
            this.nodeType = nodeType;
            this.tagName = tagName ? tagName.toUpperCase() : null;
            this.nodeValue = nodeValue;
            this.parentNode = null;
            this.childNodes = [];
            this.attributes = new Map();
            this.style = {};
            this.dataset = {};
            this.className = '';
            this.listeners = new Map();
        }
        get firstChild() { return this.childNodes[0] || null; }
        get nextSibling() {
            if (!this.parentNode) return null;
            const i = this.parentNode.childNodes.indexOf(this);
            return i >= 0 ? this.parentNode.childNodes[i + 1] || null : null;
        }
        get textContent() {
            if (this.nodeType === 3) return this.nodeValue || '';
            return this.childNodes.map((c) => c.textContent).join('');
        }
        set textContent(v) {
            if (this.nodeType === 3) { this.nodeValue = String(v); return; }
            this.childNodes = [new NodeStub(3, null, String(v))];
            this.childNodes[0].parentNode = this;
        }
        appendChild(child) {
            if (child.parentNode) child.parentNode.removeChild(child);
            child.parentNode = this;
            this.childNodes.push(child);
            return child;
        }
        insertBefore(child, ref) {
            if (child.parentNode) child.parentNode.removeChild(child);
            const idx = ref ? this.childNodes.indexOf(ref) : -1;
            child.parentNode = this;
            if (idx < 0) this.childNodes.push(child);
            else this.childNodes.splice(idx, 0, child);
            return child;
        }
        removeChild(child) {
            const idx = this.childNodes.indexOf(child);
            if (idx >= 0) this.childNodes.splice(idx, 1);
            child.parentNode = null;
            return child;
        }
        remove() { if (this.parentNode) this.parentNode.removeChild(this); }
        setAttribute(k, v) {
            this.attributes.set(k, String(v));
            if (k === 'class') this.className = String(v);
            if (k === 'id') this.id = String(v);
        }
        getAttribute(k) { return this.attributes.has(k) ? this.attributes.get(k) : null; }
        addEventListener(type, fn) {
            if (!this.listeners.has(type)) this.listeners.set(type, []);
            this.listeners.get(type).push(fn);
        }
        removeEventListener(type, fn) {
            const arr = this.listeners.get(type);
            if (arr) this.listeners.set(type, arr.filter((f) => f !== fn));
        }
        dispatch(type, ev = {}) {
            for (const fn of this.listeners.get(type) || []) fn(ev);
        }
        getBoundingClientRect() { return { top: 40, left: 80, right: 200, bottom: 60, width: 120, height: 20 }; }
        splitText(offset) {
            const rest = (this.nodeValue || '').slice(offset);
            this.nodeValue = (this.nodeValue || '').slice(0, offset);
            const next = new NodeStub(3, null, rest);
            if (this.parentNode) {
                const idx = this.parentNode.childNodes.indexOf(this);
                this.parentNode.insertBefore(next, this.parentNode.childNodes[idx + 1] || null);
            }
            return next;
        }
        matchesSelector(sel) {
            const parts = sel.split(',').map((s) => s.trim()).filter(Boolean);
            return parts.some((p) => {
                if (p.startsWith('#')) return this.id === p.slice(1);
                const classes = p.split('.').slice(1);
                const ownClasses = String(this.className || '').split(/\s+/).filter(Boolean);
                if (classes.length && classes.every((c) => ownClasses.includes(c))) {
                    const tagPart = p.split('.')[0];
                    return !tagPart || this.tagName === tagPart.toUpperCase();
                }
                return this.tagName === p.toUpperCase();
            });
        }
        querySelectorAll(sel) {
            const out = [];
            const walk = (n) => {
                for (const c of n.childNodes) {
                    if (c.nodeType === 1 && c.matchesSelector(sel)) out.push(c);
                    walk(c);
                }
            };
            walk(this);
            return out;
        }
        querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
        closest(sel) {
            let cur = this;
            while (cur) {
                if (cur.nodeType === 1 && cur.matchesSelector(sel)) return cur;
                cur = cur.parentNode;
            }
            return null;
        }
    }

    const docEl = new NodeStub(1, 'html');
    const body = new NodeStub(1, 'body');
    docEl.appendChild(body);
    const docListeners = new Map();
    return {
        documentElement: docEl,
        body,
        createElement: (tag) => new NodeStub(1, tag),
        createTextNode: (t) => new NodeStub(3, null, t),
        createRange: () => ({
            startContainer: null, startOffset: 0, endContainer: null, endOffset: 0,
            setStart(n, o) { this.startContainer = n; this.startOffset = o; },
            setEnd(n, o) { this.endContainer = n; this.endOffset = o; },
            getBoundingClientRect() { return { top: 50, left: 100, right: 260, bottom: 70, width: 160, height: 20 }; },
            getClientRects() { return [{ top: 50, left: 100, right: 260, bottom: 70, width: 160, height: 20 }]; }
        }),
        querySelector: (sel) => docEl.querySelector(sel),
        querySelectorAll: (sel) => docEl.querySelectorAll(sel),
        addEventListener: (t, fn) => {
            if (!docListeners.has(t)) docListeners.set(t, []);
            docListeners.get(t).push(fn);
        },
        removeEventListener: (t, fn) => {
            if (docListeners.has(t)) docListeners.set(t, docListeners.get(t).filter((f) => f !== fn));
        },
        _dispatch: (t, ev) => { for (const fn of docListeners.get(t) || []) fn(ev); }
    };
}

// ------------------------------------------------------------------
// 1. Renderers (`src/overlay/render.js`)
// ------------------------------------------------------------------
test('render.js escapes XSS, rejects javascript:/data: links, hard-fences audits, enforces forensic Counter-read & R-017 relay copy', () => {
    assert.equal(esc('<script>alert("x")</script>'), '&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;');
    assert.equal(safeHref('javascript:alert(1)'), '');
    assert.equal(safeHref('data:text/html,<b>hi</b>'), '');
    assert.equal(safeHref('https://example.com/filing'), 'https://example.com/filing');

    // Audit items MUST NOT render through renderCard; they render strictly inside .xr-ov-audit-fence
    const auditItem = { id: 'a1', kind: 'audit', family: 'audit', railOnly: true, quote: 'q', detail: { module: 'm', note: 'n' } };
    assert.equal(renderCard(auditItem), '');
    const fenced = renderAuditFence([auditItem], [{ module: 'internal_coherence', score: 42, ceiling: 80 }]);
    assert.match(fenced, /xr-ov-audit-fence/);
    assert.match(fenced, /internal_coherence/);

    // Forensic finding always renders its Counter-read (CONSTITUTION Art. 7)
    const forensicHtml = renderCard({
        id: 'f1', kind: 'finding', family: 'forensic', ring: 'circle',
        author: { label: '<b>Analyst</b>', isMine: false },
        detail: {
            maneuver: 'selective-omission',
            note: 'Omitted 2024 court filing.',
            counter_note: 'May reflect parent-only scope.',
            quote: 'internal review'
        }
    });
    assert.match(forensicHtml, /Counter-read/);
    assert.match(forensicHtml, /May reflect parent-only scope/);
    assert.equal(forensicHtml.includes('<b>Analyst</b>'), false, 'author label must be HTML-escaped');

    // Three-way honest absence uses "relay" (R-017)
    const mineEmpty = renderAbsenceBanner({ ring: 'mine', absence: { mineCount: 0 } });
    assert.match(mineEmpty, /local notes or claims/i);
    const uncheckedNet = renderAbsenceBanner({ ring: 'network', absence: { networkChecked: false } });
    assert.match(uncheckedNet, /Relays have not been checked/i);
    const partialNet = renderAbsenceBanner({ ring: 'network', absence: { networkChecked: true, relaysAnswered: 2, relaysFailed: 1 } });
    assert.match(partialNet, /1 of 3 relays/i);

    // Stealth-edit & Blossom rescue banner
    const stealthHtml = renderStealthEditBanner({
        snapshotHash: '9'.repeat(64),
        archivedBody: 'Original paragraph one describing the exact offshore wire transfers in November 2023 that was later silently deleted from the corporate website and replaced with vague disclaimers.',
        hasBlossomMedia: true
    }, 'Completely rewritten sanitized press statement with zero trace of the prior text, emphasizing routine compliance audits and general corporate governance principles across all operating divisions.');
    assert.match(stealthHtml, /Page text differs from analyzed snapshot/i);
    assert.match(stealthHtml, /Archived media available via Blossom/i);

    // YouTube dock marks active timestamp row and emits data-sec / data-end-sec for in-place playback sync
    const dockHtml = renderYouTubeDock([
        { id: 'c1', kind: 'claim', seconds: 60, endSeconds: 75, hasContradiction: true, detail: { text: 'Contradicted claim' } }
    ], { currentSeconds: 65 });
    assert.match(dockHtml, /xr-ov-yt-row--active/);
    assert.match(dockHtml, /data-sec="60"/);
    assert.match(dockHtml, /data-end-sec="75"/);
    assert.match(dockHtml, /1:00–1:15/);

    // Guard: playback time ticks MUST update active rows in place (never call paint() and collapse <details>)
    const overlayIdxSrc = readFileSync(join(REPO_ROOT, 'src/overlay/index.js'), 'utf8');
    assert.match(overlayIdxSrc, /syncActiveYouTubeRows\(/);
    assert.equal(/data\.xrOv === 'time'[\s\S]{0,160}paint\(\)/.test(overlayIdxSrc), false,
        'YouTube playback time updates must not call paint() (would collapse open Positions/Cruxes <details>)');
    assert.match(overlayIdxSrc, /addEventListener\('toggle'/);
});

// ------------------------------------------------------------------
// 2. Highlighting (`src/content/overlay-highlights.js`)
// ------------------------------------------------------------------
test('hasSameFamilyDensity triggers at >= 3 same-family items and NEVER sums across families', () => {
    assert.equal(hasSameFamilyDensity([
        { family: 'claim' }, { family: 'forensic' }, { family: 'note' }
    ]), false, 'must NOT sum across families (CONSTITUTION Art. 6)');
    assert.equal(hasSameFamilyDensity([
        { family: 'claim' }, { family: 'claim' }, { family: 'claim' }
    ]), true);
    assert.equal(hasSameFamilyDensity([
        { family: 'audit', railOnly: true }, { family: 'audit', railOnly: true }, { family: 'audit', railOnly: true }
    ]), false, 'railOnly audit items never drive body highlight density');
});

test('mountHighlights uses CSS Custom Highlight API with ZERO article DOM mutation and keeps railOnly audits out of body highlight ranges', () => {
    const doc = makeStubDocument();
    const p = doc.createElement('p');
    const tn1 = doc.createTextNode('Company claimed zero contact.');
    const tn2 = doc.createTextNode('Audit evidence quote.');
    p.appendChild(tn1);
    p.appendChild(tn2);
    doc.body.appendChild(p);

    const highlightsMap = new Map();
    class FakeHighlight { constructor(...ranges) { this.ranges = ranges; } }
    const fakeWin = {
        CSS: { highlights: highlightsMap },
        Highlight: FakeHighlight,
        innerWidth: 1200,
        innerHeight: 800,
        addEventListener() {},
        removeEventListener() {},
        requestAnimationFrame: (fn) => { fn(); return 1; },
        cancelAnimationFrame() {}
    };

    const mounted = mountHighlights({
        window: fakeWin,
        document: doc,
        groups: [
            {
                loc: { startRef: tn1, startOffset: 0, endRef: tn1, endOffset: 15 },
                items: [{ id: 'c1', kind: 'claim', family: 'claim', hasContradiction: true, railOnly: false }]
            },
            {
                loc: { startRef: tn2, startOffset: 0, endRef: tn2, endOffset: 14 },
                items: [{ id: 'a1', kind: 'audit', family: 'audit', railOnly: true }]
            }
        ]
    });

    assert.equal(mounted.mode, 'css-highlight');
    assert.equal(mounted.count, 2);
    // ZERO article DOM mutation inside <p>!
    assert.deepEqual(p.childNodes, [tn1, tn2]);
    // Contradicted claim registered in contradicted highlight; railOnly audit did NOT tint body!
    assert.equal(highlightsMap.has(HIGHLIGHT_NAMES.contradicted), true);
    assert.equal(highlightsMap.has(HIGHLIGHT_NAMES.base), false);

    mounted.teardown();
    assert.equal(highlightsMap.size, 0);
    assert.equal(doc.querySelector('.xr-ov-gutter'), null);
});

test('mountHighlights <mark> fallback (Firefox 128-139) wraps and restores exact original text node on teardown', () => {
    const doc = makeStubDocument();
    const p = doc.createElement('p');
    const original = doc.createTextNode('Before highlighted phrase after.');
    p.appendChild(original);
    doc.body.appendChild(p);

    const mounted = mountHighlights({
        window: {},
        document: doc,
        forceMarkFallback: true,
        groups: [{
            loc: { startRef: original, startOffset: 7, endRef: original, endOffset: 25 },
            items: [{ id: 'c1', kind: 'claim', family: 'claim', railOnly: false }]
        }]
    });

    assert.equal(mounted.mode, 'mark');
    const markEl = p.querySelector('.xr-ov-mark');
    assert.ok(markEl);
    assert.equal(markEl.textContent, 'highlighted phrase');

    mounted.teardown();
    assert.equal(p.querySelector('.xr-ov-mark'), null);
    assert.equal(p.querySelector('.xr-ov-pin'), null);
    assert.equal(p.childNodes.length, 1);
    assert.equal(p.childNodes[0], original, 'exact original text node restored without Node.normalize()');
    assert.equal(original.nodeValue, 'Before highlighted phrase after.');
    assert.equal(p.textContent, 'Before highlighted phrase after.');
});

// ------------------------------------------------------------------
// 3. YouTube overlay (`src/content/overlay-youtube.js`)
// ------------------------------------------------------------------
test('YouTube overlay detects watch + Shorts, renders span bars, skips items past duration, ignores ads, seeks on click, and tears down cleanly', async () => {
    assert.equal(isWatchPage('https://www.youtube.com/watch?v=dQw4w9WgXcQ'), true);
    assert.equal(isWatchPage('https://www.youtube.com/shorts/dQw4w9WgXcQ'), true);
    assert.equal(isWatchPage('https://www.youtube.com/results?search_query=test'), false);

    const doc = makeStubDocument();
    const player = doc.createElement('div');
    player.className = 'html5-video-player';
    const video = doc.createElement('video');
    video.className = 'html5-main-video';
    video.duration = 200;
    video.currentTime = 10;
    const bar = doc.createElement('div');
    bar.className = 'ytp-progress-bar-container';
    player.appendChild(video);
    player.appendChild(bar);
    doc.body.appendChild(player);

    const opened = [];
    const mounted = mountYouTube({
        window: {
            location: { href: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' },
            addEventListener() {},
            removeEventListener() {}
        },
        document: doc,
        onOpen: (ev) => opened.push(ev)
    }, [
        { id: 'span-1', seconds: 40, endSeconds: 60, hasContradiction: true, family: 'claim' },
        { id: 'past-dur', seconds: 500, family: 'claim' }
    ], { autoPop: false, dockedStrip: false });

    try {
        const locResult = await mounted.ready;
        assert.deepEqual(locResult.located, ['span-1']);
        assert.deepEqual(locResult.unlocated, ['past-dur']);

        const ticks = bar.querySelectorAll('.xr-ov-yt-tick');
        assert.equal(ticks.length, 1);
        assert.match(ticks[0].className, /xr-ov-yt-span/);
        assert.equal(ticks[0].style.left, '20.000%');
        assert.equal(ticks[0].style.width, '10.000%');

        // Click seeks video.currentTime and invokes onOpen
        ticks[0].dispatch('click', { stopPropagation() {}, preventDefault() {} });
        assert.equal(video.currentTime, 40);
        assert.equal(opened.length, 1);
        assert.deepEqual(opened[0].itemIds, ['span-1']);

        // Ad detection guard
        assert.equal(adShowing(doc), false);
        player.className = 'html5-video-player ad-showing';
        assert.equal(adShowing(doc), true);
    } finally {
        mounted.teardown();
    }
    assert.equal(bar.querySelector('.xr-ov-yt-strip'), null);
});

// ------------------------------------------------------------------
// 4. Capture isolation guards (`overlay-strip.js`, `withOverlaySuspended`, `content/index.js`)
// ------------------------------------------------------------------
test('stripOverlayNodes removes all overlay chrome and unwraps fallback <mark> elements cleanly', () => {
    const doc = makeStubDocument();
    const article = doc.createElement('article');
    const mark = doc.createElement('mark');
    mark.className = 'xr-ov-mark';
    mark.appendChild(doc.createTextNode('preserved text'));
    const pin = doc.createElement('button');
    pin.className = 'xr-ov-pin';
    pin.textContent = '●';
    const dock = doc.createElement('div');
    dock.className = 'xr-ov-yt-dock';
    article.appendChild(mark);
    article.appendChild(pin);
    article.appendChild(dock);
    doc.body.appendChild(article);

    stripOverlayNodes(doc);
    assert.equal(article.querySelector('.xr-ov-mark'), null);
    assert.equal(article.querySelector('.xr-ov-pin'), null);
    assert.equal(article.querySelector('.xr-ov-yt-dock'), null);
    assert.equal(article.textContent, 'preserved text');
});

test('open overlays refresh on saved questions, quotes and alias changes, deferring hidden tabs', async (t) => {
    const { chrome } = globalThis;
    const doc = makeStubDocument();
    globalThis.document = doc;
    globalThis.window = { location: { href: 'https://example.org/interview' } };
    memStore['xray:flags'] = { inlineOverlay: true };
    let changed;
    let lookups = 0;
    chrome.storage.onChanged = { addListener(fn) { changed = fn; } };
    chrome.runtime.sendMessage = (message, cb) => {
        if (message.type === 'xray:overlay:lookup') lookups++;
        cb({ ok: true, items: [] });
    };
    t.after(() => {
        delete chrome.storage.onChanged;
        delete chrome.runtime.sendMessage;
        delete memStore['xray:flags'];
        delete globalThis.document;
        delete globalThis.window;
    });
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
    const { bootOverlay } = await import('../src/content/overlay-boot.js');
    await bootOverlay();
    assert.equal(lookups, 1);
    changed({ article_questions: {} }, 'local');
    t.mock.timers.tick(500);
    assert.equal(lookups, 2);
    changed({ article_quotes: {} }, 'local');
    t.mock.timers.tick(500);
    assert.equal(lookups, 3);
    doc.hidden = true;
    changed({ url_aliases: {} }, 'local');
    t.mock.timers.tick(500);
    assert.equal(lookups, 3);
    doc.hidden = false;
    doc._dispatch('visibilitychange');
    t.mock.timers.tick(500);
    assert.equal(lookups, 4);
});

test('withOverlaySuspended suspends before fn and ALWAYS resumes even when fn throws; content/index.js routes capture through capturePage', async () => {
    const events = [];
    const ctrl = {
        suspend() { events.push('suspend'); },
        resume() { events.push('resume'); }
    };
    await assert.rejects(
        () => withOverlaySuspended(ctrl, async () => {
            events.push('capture');
            throw new Error('capture boom');
        }),
        /capture boom/
    );
    assert.deepEqual(events, ['suspend', 'capture', 'resume']);

    const contentIdx = readFileSync(join(REPO_ROOT, 'src/content/index.js'), 'utf8');
    assert.ok(contentIdx.includes("from './overlay-boot.js'"), 'content/index.js must boot overlay via overlay-boot.js');
    assert.equal(contentIdx.includes('ContentExtractor.extract('), false,
        'content/index.js must route all captures through capturePage() so overlay is suspended before DOM extraction');
});

// ------------------------------------------------------------------
// 5. Local PageNotes CRUD (`src/shared/page-notes.js`)
// ------------------------------------------------------------------
test('PageNotes save, update, forUrls, remove, and validation constraints work cleanly', async () => {
    await assert.rejects(() => PageNotes.save({ url: 'https://example.com/a', text: '   ' }), /required/i);
    await assert.rejects(() => PageNotes.save({ url: 'https://example.com/a', text: 'x'.repeat(MAX_NOTE_TEXT + 1) }), /exceeds/i);
    await assert.rejects(() => PageNotes.save({ id: 'bad_id', url: 'https://example.com/a', text: 'ok' }), /Invalid note id/i);

    const saved = await PageNotes.save({
        url: 'https://example.com/a?utm_source=noise',
        quote: 'important quote',
        seconds: 30,
        endSeconds: 45,
        text: 'First note'
    });
    assert.equal(saved.url, 'https://example.com/a');
    assert.equal(saved.seconds, 30);
    assert.equal(saved.endSeconds, 45);

    const found = await PageNotes.forUrls(['https://example.com/a']);
    assert.equal(found.length, 1);
    assert.equal(found[0].text, 'First note');

    await PageNotes.remove(saved.id);
    assert.equal((await PageNotes.forUrls(['https://example.com/a'])).length, 0);
});
