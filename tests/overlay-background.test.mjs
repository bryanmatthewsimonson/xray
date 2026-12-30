// Unit & security-boundary tests for `src/background/overlay.js`:
//   - Feature-flag gating (MV3 wake re-check, default-off refusal)
//   - Site-mute (`overlay_site_off`) refusal on card/note while toolbar doorbell badge updates
//   - Strict `senderAllowed` (extension ID, exact pathname, canonical tab-URL binding,
//     tabless sidepanel fallback, content-script refusal on privileged ops)
//   - Lookup privacy boundary (zero LOOKUP_FORBIDDEN_KEYS / pubkeys in lookup reply)
//   - Cross-page note ownership guard on `note:save` / `note:delete`
//   - Tier 1 `pull` + Circle upsert + Membrane `incorporate` (`accept`/`dismiss`/`follow`/`expand-author`)
//   - `syncCircle` refuses content scripts; imports Follow Packs & triggers author-axis sync
//   - `openReader` reconstructs NOSTR 30023 + Blossom imeta when no local archive exists

import 'fake-indexeddb/auto';
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

const EXT_ID = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const EXT_ORIGIN = `chrome-extension://${EXT_ID}`;

const memStore = {};
const storageListeners = new Set();
globalThis.chrome = {
    runtime: {
        id: EXT_ID,
        getURL: (p) => `${EXT_ORIGIN}/${p || ''}`,
        lastError: null
    },
    storage: {
        onChanged: { addListener: (listener) => storageListeners.add(listener) },
        local: {
            get(keys, cb) {
                if (keys === null || keys === undefined) return cb({ ...memStore });
                const list = Array.isArray(keys) ? keys : [keys];
                const out = {};
                for (const k of list) if (k in memStore) out[k] = memStore[k];
                cb(out);
            },
            set(obj, cb) {
                Object.assign(memStore, obj);
                for (const listener of storageListeners) listener(obj, 'local');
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

const { handleOverlayMessage, summarizeByRelayStats, _resetOverlayCachesForTests } = await import('../src/background/overlay.js');
const { LOOKUP_FORBIDDEN_KEYS } = await import('../src/shared/context/lookup-strip.js');
const { FLAGS_DEFAULTS } = await import('../src/shared/metadata/feature-flags.js');
const { saveArticle, _resetForTests: resetArchiveDb } = await import('../src/shared/archive-cache.js');
const { QuestionModel } = await import('../src/shared/question-model.js');
const { QuoteModel } = await import('../src/shared/quote-model.js');
const { buildQuestionEvent, buildQuoteEvent } = await import('../src/shared/atom-builders.js');

const PK_ALICE = 'a'.repeat(64);
const PK_STRANGER = 'c'.repeat(64);
const PAGE_URL = 'https://example.com/press-release';
const OTHER_URL = 'https://example.org/other-page';

function makeMockIo(overrides = {}) {
    const flags = { inlineOverlay: true, networkOverlay: true, liveUrlDiscovery: false, ...(overrides.flags || {}) };
    const notes = new Map();
    const badges = [];
    const accepted = [];
    const declined = [];
    const follows = [{ pubkey: PK_ALICE, label: 'Alice' }];
    const openedArticles = [];
    const upsertedCircle = [];

    return {
        _state: { flags, notes, badges, accepted, declined, follows, openedArticles, upsertedCircle },
        runtimeId: () => EXT_ID,
        loadFlags: async () => flags,
        isEnabled: (name) => !!flags[name],
        readSiteOff: async () => overrides.siteOff || [],
        readDiscoveryBlocklist: async () => overrides.blocklist || [],
        getArticle: async () => overrides.article || null,
        loadAliasMap: async () => overrides.aliasMap || {},
        claims: {
            getBySourceUrl: async () => overrides.claims || [],
            getAll: async () => overrides.claims || []
        },
        questions: { getAll: async () => overrides.questions || {} },
        quotes: { getAll: async () => overrides.quotes || {} },
        assessments: { getAll: async () => [] },
        links: { getAll: async () => [] },
        findings: { getAll: async () => [] },
        propositions: { getAll: async () => ({}) },
        verdicts: { getAll: async () => ({ byProposition: {} }) },
        integrity: { getAll: async () => [] },
        auditRuns: { byHash: async () => [] },
        extraction: { get: async () => null },
        caseBriefs: { list: async () => [] },
        entities: { getAll: async () => ({}) },
        notes: {
            forUrls: async (urls) => [...notes.values()].filter((n) => urls.includes(n.url)),
            list: async () => [...notes.values()],
            save: async (rec) => {
                const id = rec.id || 'pn_0123456789abcdef';
                const saved = { ...rec, id, created: Date.now(), updated: Date.now() };
                notes.set(id, saved);
                return saved;
            },
            remove: async (id) => { notes.delete(id); }
        },
        follows: {
            getGlobal: async () => follows,
            addGlobal: async (entry) => { follows.push(entry); return entry; }
        },
        incorporation: {
            loadIncorporated: async () => ({}),
            loadDismissals: async () => ({}),
            acceptProposal: async (p) => { accepted.push(p); return { ok: true }; },
            declineProposal: async (p) => { declined.push(p); return { ok: true }; }
        },
        circle: {
            queryForUrl: async () => overrides.circleResult || { events: [], profiles: {} },
            sync: async (opts) => ({ ok: true, authors: (opts.followEntries || []).length, stored: 2, profiles: 1, relaysAnswered: 1, relaysFailed: 0 }),
            meta: async () => ({ lastSyncedAt: Math.floor(Date.now() / 1000), authorCount: follows.length }),
            upsert: async (evs) => { upsertedCircle.push(...evs); return { stored: evs.length, profiles: 0 }; }
        },
        relays: {
            configured: async () => ['wss://relay.example.com'],
            query: overrides.queryRelays || (async () => ({ events: [], relaysAnswered: 1, relaysFailed: 0 }))
        },
        selfPubkeys: async () => [],
        setBadge: (tabId, summary) => { badges.push({ tabId, summary }); },
        openSidePanel: async () => true,
        writeSidePanelFocus: async () => {},
        openReaderArticle: async (article) => { openedArticles.push(article); return 'art_1'; }
    };
}

const cardSender = (url = PAGE_URL) => ({
    id: EXT_ID,
    url: `${EXT_ORIGIN}/src/overlay/overlay-card.html#nonce=abc`,
    tab: { id: 7, url }
});
const sidepanelSender = () => ({
    id: EXT_ID,
    url: `${EXT_ORIGIN}/src/sidepanel/index.html`
});
const contentSender = (url = PAGE_URL) => ({
    id: EXT_ID,
    url,
    tab: { id: 7, url }
});

beforeEach(() => {
    _resetOverlayCachesForTests();
    for (const k of Object.keys(memStore)) delete memStore[k];
});

test('guard: all three overlay feature flags ship default-off in FLAGS_DEFAULTS', () => {
    assert.equal(FLAGS_DEFAULTS.inlineOverlay, false);
    assert.equal(FLAGS_DEFAULTS.networkOverlay, false);
    assert.equal(FLAGS_DEFAULTS.liveUrlDiscovery, false);
});

test('coverage hints stay on the toolbar, bind to a current top frame and never request the URL', async () => {
    const request = { type: 'xray:overlay:lookup', url: PAGE_URL };
    const sender = contentSender();
    const io = makeMockIo();
    const probes = [], hints = [];
    io.currentTab = async () => sender.tab;
    io.coverage = { check: async (url, blocked) => { probes.push([url, blocked]); return { authorCount: 3 }; } };
    io.setBadge = (_id, _summary, hint) => { if (hint) hints.push(hint); };
    const result = await handleOverlayMessage(request, sender, io);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(probes, [[PAGE_URL, []]]);
    assert.deepEqual(hints, [{ authorCount: 3 }]);
    assert.doesNotMatch(JSON.stringify(result), /coverage|authorCount/);
    for (const other of [{ ...sender, frameId: 1 }, { ...sender, id: 'foreign' },
        contentSender(OTHER_URL), { ...sender, tab: { ...sender.tab, incognito: true } }]) {
        await handleOverlayMessage(request, other, io);
    }
    io.readSiteOff = async () => ['example.com'];
    await handleOverlayMessage(request, sender, io);
    io.readSiteOff = async () => [];
    io._state.flags.networkOverlay = false;
    await handleOverlayMessage(request, sender, io);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(probes.length, 1);
});

test('only the focused side panel can load a disclosed indexer URL and failures never trigger relays', async () => {
    const io = makeMockIo();
    const origin = 'https://indexer.example';
    const msg = { type: 'xray:overlay:pull', url: PAGE_URL, indexer: origin, source: PAGE_URL, ring: 'everyone' };
    let loads = 0, pulls = 0;
    io.coverageTarget = async () => ({ origin, url: PAGE_URL });
    io.coverage = { readBundle: async () => { loads++; throw new Error('offline'); } };
    io.relays.query = async () => { pulls++; return { events: [] }; };
    for (const sender of [cardSender(), contentSender()]) assert.equal((await handleOverlayMessage(msg, sender, io)).ok, false);
    const panel = sidepanelSender();
    for (const bad of [{ indexer: origin + '/other' }, { source: OTHER_URL }, { ring: 'network' }]) {
        assert.equal((await handleOverlayMessage({ ...msg, ...bad }, panel, io)).ok, false);
    }
    assert.equal(loads, 0);
    assert.equal((await handleOverlayMessage(msg, panel, io)).ok, false);
    assert.equal(loads, 1);
    io.coverage.readBundle = async () => () => ({ events: [] });
    const result = await handleOverlayMessage(msg, panel, io);
    assert.equal(result.indexCount, 0);
    assert.equal(result.absence.everyoneChecked, false);
    assert.equal(pulls, 0);
});

test('conflicting or unreadable coverage settings never activate automatic plaintext pulls', async () => {
    let requests = 0;
    const io = makeMockIo({ flags: { liveUrlDiscovery: true } });
    io.relays.query = async () => { requests++; return { events: [] }; };
    for (const allowsLive of [async () => false, async () => { throw new Error('unreadable'); }]) {
        io.coverage = { allowsLive };
        await handleOverlayMessage({ type: 'xray:overlay:lookup', url: PAGE_URL }, contentSender(), io);
    }
    assert.equal(requests, 0);
});

test('a disclosed side-panel read verifies the bundle, keeps unfamiliar authors collapsed and supports preview', async () => {
    const { createCoverageClient } = await import('../src/background/overlay-coverage.js');
    const { example } = await import('./tools/mcp-example.mjs');
    const bundle = await example();
    const url = 'https://example.com/story', origin = 'https://index.example';
    const io = makeMockIo();
    const calls = [];
    io.relays.query = async () => { calls.push('unexpected relay'); return { events: [] }; };
    io.coverage = createCoverageClient({ getStrict: async () => ({ origin, mode: 'prefix' }) },
        async path => { calls.push(path); return Response.json(bundle); });
    io.coverageTarget = async () => ({ origin, url });
    const panel = sidepanelSender(), card = { type: 'xray:overlay:card', url };
    assert.deepEqual((await handleOverlayMessage(card, panel, io)).coverageTarget, { origin, url });
    assert.equal(calls.length, 0);
    const hit = await handleOverlayMessage({
        type: 'xray:overlay:pull', ring: 'everyone', url, indexer: origin, source: url
    }, panel, io);
    assert.equal(hit.unfollowedCollapsed.length, 2);
    assert.equal(hit.absence.everyoneChecked, false);
    const pubkey = bundle.events[2].pubkey;
    await handleOverlayMessage({ type: 'xray:overlay:incorporate', url, action: 'expand-author', pubkey }, panel, io);
    const preview = await handleOverlayMessage(card, panel, io);
    assert.ok(preview.items.some(i => i.kind === 'claim' && i.author.pubkey === pubkey));
    assert.deepEqual(calls, [origin + '/v1/url-bundle?url=' + encodeURIComponent(url)]);
});

test('Mine: standalone questions and quotes invalidate cached misses independently, including on deletion', async (t) => {
    const url = 'https://example.org/unarchived';
    const lookup = () => handleOverlayMessage({ type: 'xray:overlay:lookup', url }, contentSender(url));
    const reads = t.mock.method(globalThis.chrome.storage.local, 'get');
    const atomReads = () => reads.mock.calls.filter(({ arguments: [keys] }) =>
        keys?.includes('article_questions') || keys?.includes('article_quotes')).length;

    assert.equal((await lookup()).disabled, true);
    assert.equal(atomReads(), 0);
    memStore['xray:flags'] = { inlineOverlay: true, networkOverlay: false };
    assert.deepEqual((await lookup()).items, []);
    const warmReads = atomReads();
    assert.deepEqual((await lookup()).items, []);
    assert.equal(atomReads(), warmReads, 'a warm miss must skip the two registries');

    const question = await QuestionModel.create({ source_url: url, verbatim: 'Who paid?' });
    const beforeHit = atomReads();
    assert.equal((await lookup()).summary.questions, 1);
    assert.equal(atomReads() - beforeHit, 2, 'reuse both registries after rebuilding the index');
    await QuestionModel.delete(question.id);
    assert.deepEqual((await lookup()).items, []);
    const quote = await QuoteModel.create({ source_url: url, verbatim: 'We paid.' });
    assert.equal((await lookup()).summary.quotes, 1);
    await QuoteModel.delete(quote.id);
    assert.deepEqual((await lookup()).items, []);
    const afterDelete = atomReads();
    await lookup();
    assert.equal(atomReads(), afterDelete, 'deleted sources must leave the URL index');
});

test('Mine: a write during a URL scan cannot cache a stale miss for the canonical YouTube page', async (t) => {
    const url = 'https://www.youtube.com/watch?v=abc123def45';
    const lookup = () => handleOverlayMessage({ type: 'xray:overlay:lookup', url }, contentSender(url));
    memStore['xray:flags'] = { inlineOverlay: true };
    const read = QuoteModel.getAll;
    t.mock.method(QuoteModel, 'getAll', async () => {
        const prior = await read();
        await QuoteModel.create({ source_url: 'https://youtu.be/abc123def45?t=12', verbatim: 'An update.' });
        return prior;
    }, { times: 1 });
    await lookup();
    assert.equal((await lookup()).summary.quotes, 1);
});

test('Mine: saved Reader anchors and timing reach lookup, private details stay in the card', async () => {
    const url = 'https://example.org/interview';
    memStore['xray:flags'] = { inlineOverlay: true, networkOverlay: false };
    await saveArticle({ article: { url, title: 'Interview', markdown: 'Who paid? We paid.' } });
    await QuestionModel.create({
        source_url: url, verbatim: 'Who paid?', canonical_question: 'PRIVATE generalization',
        asked_by: 'PRIVATE interviewer', in_source_answer: 'PRIVATE answer',
        anchor: { selector: [{ type: 'TextQuoteSelector', exact: 'Who paid?', extra: 'PRIVATE' }] }
    });
    await QuoteModel.create({
        source_url: url, verbatim: 'We paid.', speaker: 'PRIVATE speaker', context_note: 'PRIVATE context',
        anchor: { selector: [{ type: 'FragmentSelector', value: 't=12,16' }] }
    });
    await QuoteModel.create({ source_url: OTHER_URL, original_source_url: url, verbatim: 'PRIVATE citation' });
    await QuestionModel.create({ source_url: 'https://www.example.org/interview', verbatim: 'PRIVATE other host?' });

    const lookup = await handleOverlayMessage({ type: 'xray:overlay:lookup', url }, contentSender(url));
    assert.equal(lookup.summary.questions, 1);
    assert.equal(lookup.summary.quotes, 1);
    assert.ok(lookup.items.every((item) => item.ring === 'mine' && item.allowFuzzy));
    assert.deepEqual(lookup.items.find((i) => i.kind === 'question').anchor,
        [{ type: 'TextQuoteSelector', exact: 'Who paid?' }]);
    const quote = lookup.items.find((i) => i.kind === 'quote');
    assert.deepEqual([quote.quote, quote.seconds, quote.endSeconds], ['We paid.', 12, 16]);
    assert.ok(!JSON.stringify(lookup).includes('PRIVATE'));

    const card = await handleOverlayMessage({ type: 'xray:overlay:card', url }, cardSender(url));
    assert.equal(card.items.length, 2);
    assert.equal(card.items.find((i) => i.kind === 'question').detail.canonical_question, 'PRIVATE generalization');
    assert.equal(card.items.find((i) => i.kind === 'quote').detail.context_note, 'PRIVATE context');
});

test('Mine: a saved alias works in both directions without an archive, including after a cached miss', async () => {
    const { chrome } = globalThis;
    const alias = 'https://archive.ph/a1234';
    const url = 'https://example.org/original';
    const lookup = (page) => handleOverlayMessage({ type: 'xray:overlay:lookup', url: page }, contentSender(page));
    memStore['xray:flags'] = { inlineOverlay: true };
    await QuestionModel.create({ source_url: alias, verbatim: 'What happened?' });
    assert.deepEqual((await lookup(url)).items, []);
    chrome.storage.local.set({ url_aliases: JSON.stringify({ [alias]: url }) });
    assert.equal((await lookup(url)).summary.questions, 1);
    await QuoteModel.create({ source_url: url, verbatim: 'This happened.' });
    assert.equal((await lookup(alias)).summary.quotes, 1);
    chrome.storage.local.set({ url_aliases: '{}' });
    assert.equal((await lookup(url)).summary.questions, 0);
    assert.equal((await lookup(alias)).summary.quotes, 0);
});

test('Mine: deduplicate my published copies but keep the same question and quote from a followed author', async () => {
    const me = 'b'.repeat(64);
    const question = { id: 'q1', source_url: PAGE_URL, verbatim: 'Who paid?' };
    const quote = { id: 'qt1', source_url: PAGE_URL, verbatim: 'We paid.' };
    const events = [me, PK_ALICE].flatMap((userPubkey) => [
        { ...buildQuestionEvent(question, { userPubkey }), id: 'question-' + userPubkey },
        { ...buildQuoteEvent(quote, { userPubkey }), id: 'quote-' + userPubkey }
    ]);
    const io = makeMockIo({ questions: { q1: question }, quotes: { qt1: quote }, circleResult: { events } });
    io.selfPubkeys = async () => [me];
    const res = await handleOverlayMessage({ type: 'xray:overlay:lookup', url: PAGE_URL }, contentSender(), io);
    for (const kind of ['question', 'quote']) {
        const items = res.items.filter((i) => i.kind === kind);
        assert.deepEqual(items.map((i) => i.ring).sort(), ['circle', 'mine']);
        assert.equal(items.find((i) => i.ring === 'mine').allowFuzzy, true);
        assert.equal(items.find((i) => i.ring === 'circle').allowFuzzy, false);
    }
    assert.equal(io._state.badges[0].summary.questions, 2);
    assert.equal(io._state.badges[0].summary.quotes, 2);
});

test('lookup returns disabled+empty when inlineOverlay is off; when enabled, strips all forbidden keys and updates toolbar doorbell badge', async () => {
    const offIo = makeMockIo({ flags: { inlineOverlay: false } });
    const offRes = await handleOverlayMessage({ type: 'xray:overlay:lookup', url: PAGE_URL }, contentSender(), offIo);
    assert.equal(offRes.disabled, true);
    assert.deepEqual(offRes.items, []);

    const circleClaim = {
        id: 'ev_c1',
        kind: 30040,
        pubkey: PK_ALICE,
        created_at: 1730000000,
        tags: [['d', 'c1'], ['r', PAGE_URL], ['quote', 'zero contact with the broker']],
        content: 'SECRET PRIVATE CLAIM SUMMARY'
    };
    const io = makeMockIo({
        circleResult: { events: [circleClaim], profiles: { [PK_ALICE]: { display_name: 'Alice' } } }
    });
    const res = await handleOverlayMessage({ type: 'xray:overlay:lookup', url: PAGE_URL }, contentSender(), io);
    assert.equal(res.ok, true);
    assert.equal(res.items.length, 1);
    assert.equal(io._state.badges.length, 1);
    assert.equal(io._state.badges[0].tabId, 7);

    // Verify ZERO forbidden keys or pubkeys cross to content script
    const json = JSON.stringify(res);
    assert.equal(json.includes(PK_ALICE), false, 'author pubkey must not appear in lookup response');
    assert.equal(json.includes('SECRET PRIVATE'), false, 'claim text must not appear in lookup response');
    for (const k of LOOKUP_FORBIDDEN_KEYS) {
        assert.equal(k in res.items[0], false, `forbidden key ${k} present on lookup item`);
    }
});

test('SECURITY GUARD: senderAllowed rejects content scripts, wrong extension ID, wrong path, and cross-tab URL mismatch; admits card iframe + canonical YT + tabless sidepanel', async () => {
    const io = makeMockIo();

    // Content script MUST be forbidden from reading full cards
    const rContent = await handleOverlayMessage({ type: 'xray:overlay:card', url: PAGE_URL }, contentSender(), io);
    assert.equal(rContent.ok, false);
    assert.equal(rContent.error, 'forbidden');

    // Wrong extension ID refused
    const rWrongExt = await handleOverlayMessage(
        { type: 'xray:overlay:card', url: PAGE_URL },
        { ...cardSender(), id: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' },
        io
    );
    assert.equal(rWrongExt.error, 'forbidden');

    // Different tab URL refused (prevents card iframe on Site A reading notes for Site B!)
    const rMismatch = await handleOverlayMessage(
        { type: 'xray:overlay:card', url: OTHER_URL },
        cardSender(PAGE_URL),
        io
    );
    assert.equal(rMismatch.error, 'forbidden');

    // Valid card iframe on matching tab succeeds
    const rOk = await handleOverlayMessage({ type: 'xray:overlay:card', url: PAGE_URL }, cardSender(PAGE_URL), io);
    assert.equal(rOk.ok, true);

    // Canonical YouTube match (youtu.be vs youtube.com/watch) succeeds
    const rYt = await handleOverlayMessage(
        { type: 'xray:overlay:card', url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' },
        cardSender('https://youtu.be/dQw4w9WgXcQ'),
        io
    );
    assert.equal(rYt.ok, true);

    // Tabless sidepanel succeeds (CSP fallback)
    const rSide = await handleOverlayMessage({ type: 'xray:overlay:card', url: PAGE_URL }, sidepanelSender(), io);
    assert.equal(rSide.ok, true);

    // Muted site refuses card iframe on tab
    const mutedIo = makeMockIo({ siteOff: ['example.com'] });
    const rMuted = await handleOverlayMessage({ type: 'xray:overlay:card', url: PAGE_URL }, cardSender(PAGE_URL), mutedIo);
    assert.equal(rMuted.ok, false);
    assert.equal(rMuted.error, 'disabled');
});

test('note:save & note:delete enforce cross-page ownership so Site A cannot edit/delete Site B notes', async () => {
    const io = makeMockIo();
    // Save note on PAGE_URL
    const saved = await handleOverlayMessage({
        type: 'xray:overlay:note:save',
        url: PAGE_URL,
        note: { quote: 'quoted passage', text: 'My personal note' }
    }, cardSender(PAGE_URL), io);
    assert.equal(saved.ok, true);
    const noteId = saved.note.id;

    // Attempt to delete PAGE_URL's note from a card iframe on OTHER_URL -> refused!
    const badDel = await handleOverlayMessage({
        type: 'xray:overlay:note:delete',
        url: OTHER_URL,
        id: noteId
    }, cardSender(OTHER_URL), io);
    assert.equal(badDel.ok, false);
    assert.equal(io._state.notes.size, 1);

    // Valid delete from PAGE_URL succeeds
    const okDel = await handleOverlayMessage({
        type: 'xray:overlay:note:delete',
        url: PAGE_URL,
        id: noteId
    }, cardSender(PAGE_URL), io);
    assert.equal(okDel.ok, true);
    assert.equal(io._state.notes.size, 0);
});

test('pull caches relay events, upserts followed events to Circle index, and incorporate supports accept/dismiss/follow/expand-author', async () => {
    const pulledClaim = {
        id: 'ev_pulled_1',
        kind: 30040,
        pubkey: PK_ALICE,
        created_at: 1730000100,
        tags: [['d', 'pulled_c1'], ['r', PAGE_URL], ['quote', 'offshore broker']],
        content: 'Pulled from relay'
    };
    const io = makeMockIo({
        queryRelays: async (filter) => {
            if (filter['#r']) return { events: [pulledClaim], relaysAnswered: 2, relaysFailed: 0 };
            return { events: [], relaysAnswered: 2, relaysFailed: 0 };
        }
    });

    const pullRes = await handleOverlayMessage(
        { type: 'xray:overlay:pull', url: PAGE_URL, ring: 'network' },
        cardSender(PAGE_URL),
        io
    );
    assert.equal(pullRes.ok, true);
    assert.equal(pullRes.absence.relaysAnswered, 2);
    assert.equal(io._state.upsertedCircle.length, 1);

    // Membrane dismiss calls declineProposal
    const disRes = await handleOverlayMessage({
        type: 'xray:overlay:incorporate',
        url: PAGE_URL,
        action: 'dismiss',
        ref: `30040:${PK_ALICE}:pulled_c1`,
        proposalClass: 'claim'
    }, cardSender(PAGE_URL), io);
    assert.equal(disRes.ok, true);
    assert.equal(io._state.declined.length, 1);

    // Follow stranger adds to FollowModel
    const folRes = await handleOverlayMessage({
        type: 'xray:overlay:incorporate',
        url: PAGE_URL,
        action: 'follow',
        pubkey: PK_STRANGER,
        label: 'NewInvestigator'
    }, cardSender(PAGE_URL), io);
    assert.equal(folRes.ok, true);
    assert.ok(io._state.follows.some((f) => f.pubkey === PK_STRANGER));

    // Expand stranger session-only
    const expRes = await handleOverlayMessage({
        type: 'xray:overlay:incorporate',
        url: PAGE_URL,
        action: 'expand-author',
        pubkey: PK_STRANGER
    }, cardSender(PAGE_URL), io);
    assert.equal(expRes.ok, true);
});

test('syncCircle refuses content scripts, allows extension options page, and imports Follow Packs', async () => {
    const io = makeMockIo();
    const bad = await handleOverlayMessage({ type: 'xray:overlay:syncCircle', action: 'status' }, contentSender(), io);
    assert.equal(bad.ok, false);
    assert.equal(bad.error, 'forbidden');

    const optsSender = { id: EXT_ID, url: `${EXT_ORIGIN}/src/options/options.html` };
    const imp = await handleOverlayMessage({
        type: 'xray:overlay:syncCircle',
        action: 'import-pack',
        raw: `${PK_STRANGER} NewWatcher`
    }, optsSender, io);
    assert.equal(imp.ok, true);
    assert.equal(imp.added, 1);
    assert.ok(io._state.follows.some((f) => f.pubkey === PK_STRANGER));
});

test('only the extension can subscribe to signed bridge packs, isolated from people follows and removable without a relay', async () => {
    const { TV1, signWith, FIXED_TIME_S } = await import('./tools/fixture-keys.mjs');
    const { bridgePackTags } = await import('../src/shared/context/bridges.js');
    const { FollowModel } = await import('../src/shared/follow-model.js');
    const anchor = { scope: 'global' };
    const pack = await signWith({ kind: 30000, content: '', created_at: FIXED_TIME_S, tags: bridgePackTags('science-integrity', TV1.pubkey) }, TV1);
    const io = makeMockIo();
    io.follows = {
        getGlobal: () => FollowModel.getSet(anchor, { includeBridges: true }),
        addGlobal: entry => FollowModel.addFollow(anchor, entry),
        removeGlobal: pk => FollowModel.removeFollow(anchor, pk)
    };
    const sender = { id: EXT_ID, url: EXT_ORIGIN + '/src/options/options.html' };
    const send = (message, from = sender) => handleOverlayMessage({ type: 'xray:overlay:syncCircle', ...message }, from, io);
    assert.equal((await send({ action: 'follow-bridge', pack }, contentSender())).ok, false);
    assert.equal((await send({ action: 'import-pack', raw: JSON.stringify(pack) })).ok, false);
    assert.equal((await send({ action: 'follow-bridge', pack: { ...pack, content: 'tampered' } })).ok, false);
    assert.deepEqual(await io.follows.getGlobal(), []);
    assert.equal((await send({ action: 'follow-bridge', pack })).ok, true);
    assert.deepEqual((await send({ action: 'bridge-list' })).entries, [{ pubkey: TV1.pubkey, family: 'science-integrity' }]);
    assert.deepEqual(await FollowModel.getSet(anchor), []);
    await assert.rejects(FollowModel.addFollow(anchor, { pubkey: TV1.pubkey, relayHints: ['wss://example.org'] }), /role/);
    io.circle.sync = () => assert.fail('unfollowing is local');
    assert.equal((await send({ action: 'unfollow-bridge', pubkey: TV1.pubkey })).ok, true);
    assert.deepEqual(await io.follows.getGlobal(), []);
});

test('openReader reconstructs NOSTR 30023 snapshot with Blossom imeta when no local capture exists', async () => {
    const snapEv = {
        id: 'ev_snap_blossom',
        kind: 30023,
        pubkey: PK_ALICE,
        created_at: 1730000000,
        tags: [
            ['d', 'snap-1'],
            ['r', PAGE_URL],
            ['title', 'Archived Video Before Deletion'],
            ['x', '7'.repeat(64)],
            ['imeta', 'url https://blossom.example.org/video.mp4', 'm video/mp4', 'x ' + '6'.repeat(64)]
        ],
        content: 'Archived transcript body.'
    };
    const io = makeMockIo({
        circleResult: { events: [snapEv], profiles: {} }
    });
    const res = await handleOverlayMessage({ type: 'xray:overlay:openReader', url: PAGE_URL }, cardSender(PAGE_URL), io);
    assert.equal(res.ok, true);
    assert.equal(res.source, 'nostr');
    assert.equal(io._state.openedArticles.length, 1);
    assert.equal(io._state.openedArticles[0].fromNostrArchive, true);
    assert.equal(io._state.openedArticles[0].mediaArchive.length, 1);
});

test('REGRESSION (real defaultIo): lookup and card succeed against real models (TruthAdjudicationModel.list, VerdictModel.list, IntegrityModel.list, ArchiveCache wrapper) and anchor legacy verbatim claims', async () => {
    resetArchiveDb();
    memStore['xray:flags'] = JSON.stringify({ inlineOverlay: true, networkOverlay: false });
    await saveArticle({
        article: {
            url: PAGE_URL,
            title: 'Official Press Release',
            markdown: 'Additional context from contemporaneous records is necessary to correct the record. It is not intended to shield offenders.'
        }
    });
    memStore.article_claims = JSON.stringify({
        claim_anchored: {
            id: 'claim_anchored',
            text: 'It is not intended to shield offenders.',
            quote: 'It is not intended to shield offenders.',
            anchor: [{ type: 'TextQuoteSelector', exact: 'It is not intended to shield offenders.' }],
            source_url: PAGE_URL,
            about: [],
            source: null,
            is_key: true,
            created: 1730000000
        },
        claim_legacy_verbatim: {
            id: 'claim_legacy_verbatim',
            text: 'Additional context from contemporaneous records is necessary to correct the record.',
            quote: null,
            anchor: null,
            source_url: PAGE_URL,
            about: [],
            source: null,
            is_key: false,
            created: 1730000001
        },
        claim_private_paraphrase: {
            id: 'claim_private_paraphrase',
            text: 'SECRET PRIVATE ANALYST PARAPHRASE NOT IN ARTICLE',
            quote: null,
            anchor: null,
            source_url: PAGE_URL,
            about: [],
            source: null,
            is_key: false,
            created: 1730000002
        }
    });

    // Call handleOverlayMessage WITHOUT a mock io — exercises real `defaultIo` end-to-end!
    const lookupRes = await handleOverlayMessage({ type: 'xray:overlay:lookup', url: PAGE_URL }, contentSender(PAGE_URL));
    assert.equal(lookupRes.ok, true, 'real defaultIo lookup must succeed without TypeError');
    assert.equal(lookupRes.items.length, 3);
    assert.equal(lookupRes.summary.claims, 3);

    const legacyItem = lookupRes.items.find((i) => i.id === 'claim:claim_legacy_verbatim');
    assert.equal(legacyItem.quote, 'Additional context from contemporaneous records is necessary to correct the record.',
        'legacy verbatim claim should expose its verbatim article passage as quote');

    const paraphraseItem = lookupRes.items.find((i) => i.id === 'claim:claim_private_paraphrase');
    assert.equal(paraphraseItem.quote, '', 'private non-verbatim paraphrase must NEVER leak to content script');
    assert.equal(JSON.stringify(lookupRes).includes('SECRET PRIVATE'), false);

    // Real `card` call through real `defaultIo`
    const cardRes = await handleOverlayMessage({ type: 'xray:overlay:card', url: PAGE_URL }, cardSender(PAGE_URL));
    assert.equal(cardRes.ok, true);
    assert.equal(cardRes.items.length, 3);
});

test('memory hygiene: pullCache is LRU-capped so browsing many pages cannot grow unboundedly', async () => {
    const io = makeMockIo({
        queryRelays: async () => ({ events: [], relaysAnswered: 1, relaysFailed: 0 })
    });

    // Pull 45 distinct pages (cap is 40).
    for (let i = 0; i < 45; i++) {
        const u = `https://example.com/page-${i}`;
        const res = await handleOverlayMessage(
            { type: 'xray:overlay:pull', url: u, ring: 'network' },
            cardSender(u),
            io
        );
        assert.equal(res.ok, true);
    }

    // Recent page (#44) is still cached: card sees networkChecked === true.
    const recentCard = await handleOverlayMessage(
        { type: 'xray:overlay:card', url: 'https://example.com/page-44' },
        cardSender('https://example.com/page-44'),
        io
    );
    assert.equal(recentCard.absence.networkChecked, true, 'recent URL stays in bounded pullCache');

    // Oldest page (#0) was evicted: card sees networkChecked === false.
    const evictedCard = await handleOverlayMessage(
        { type: 'xray:overlay:card', url: 'https://example.com/page-0' },
        cardSender('https://example.com/page-0'),
        io
    );
    assert.equal(evictedCard.absence.networkChecked, false, 'oldest URL evicted from bounded pullCache');
});

test('PRIVACY GUARD (Tier 2): overlay lookup honors blocklist across dotted mirrors, short YouTube links, and saved aliases', async () => {
    const short = 'https://youtu.be/abcdef12345?t=95';
    const watch = 'https://www.youtube.com/watch?v=abcdef12345';
    const archive = 'https://web.archive.org./web/20250101/';
    const proxy = 'https://12ft.io./proxy?q=';
    const google = 'https://webcache.googleusercontent.com./search?q=cache:';

    const lookupUrls = async (url, { blocklist = [], aliasMap = {} } = {}) => {
        _resetOverlayCachesForTests();
        const sent = [];
        const io = makeMockIo({
            flags: { inlineOverlay: true, networkOverlay: true, liveUrlDiscovery: true },
            blocklist,
            aliasMap,
            queryRelays: async (f) => {
                sent.push(...(f['#r'] || []), ...(f['#i'] || []));
                return { events: [], relaysAnswered: 1, relaysFailed: 0 };
            }
        });
        const res = await handleOverlayMessage({ type: 'xray:overlay:lookup', url }, contentSender(url), io);
        assert.equal(res.ok, true);
        return sent;
    };

    // Dotted mirrors wrapping short YouTube link + direct short YouTube must NEVER emit blocked youtube.com watch URL
    for (const u of [
        proxy + encodeURIComponent(short),
        archive + short,
        google + encodeURIComponent(short),
        short
    ]) {
        const sent = await lookupUrls(u, { blocklist: ['youtube.com'] });
        assert.ok(sent.includes(short), `allowed short URL retained for ${u}`);
        assert.equal(sent.includes(watch), false, `blocked watch URL must not be sent for ${u}`);
    }

    // Allowed short YouTube alias on another page keeps short URL without leaking blocked watch host
    const aliasSent = await lookupUrls(PAGE_URL, { blocklist: ['youtube.com'], aliasMap: { [PAGE_URL]: short } });
    assert.ok(aliasSent.includes(short) && !aliasSent.includes(watch));

    // Private/blocked saved alias on public page is dropped cleanly
    const privateAliasSent = await lookupUrls(PAGE_URL, { aliasMap: { [PAGE_URL]: 'https://localhost/internal' } });
    assert.equal(privateAliasSent.some((u) => u.includes('localhost')), false);

    // Control: with no blocklist, dotted Wayback mirror still discovers both short and canonical watch keys
    const unblocked = await lookupUrls(archive + short);
    assert.ok(unblocked.includes(short) && unblocked.includes(watch));
});

function enableLiveDiscovery() {
    memStore['xray:flags'] = JSON.stringify({ inlineOverlay: true, networkOverlay: true, liveUrlDiscovery: true });
    memStore.preferences = JSON.stringify({ relays: [{ url: 'wss://relay.invalid' }] });
}

test('Tier 2 distinguishes a missing list from failed or malformed blocklist reads', async (t) => {
    enableLiveDiscovery();
    const { NostrClient } = await import('../src/shared/nostr-client.js');
    const calls = [];
    t.mock.method(NostrClient, 'queryRelays', async (urls, filter) => {
        calls.push(filter);
        return { events: [], byRelay: { [urls[0]]: { received: 0, eose: true } } };
    });
    const lookup = async () => {
        _resetOverlayCachesForTests();
        calls.length = 0;
        const result = await handleOverlayMessage({ type: 'xray:overlay:lookup', url: PAGE_URL }, contentSender());
        assert.equal(result.ok, true, 'local lookup still succeeds');
    };
    await lookup();
    assert.ok(calls.some(f => f['#i']?.includes(PAGE_URL)), 'absent setting uses the defaults');
    memStore.overlay_discovery_blocklist = JSON.stringify(['www.example.com']);
    await lookup();
    assert.ok(calls.some(f => f['#r']?.includes(PAGE_URL)));
    assert.ok(!JSON.stringify(calls).includes('www.example.com'));

    const { chrome } = globalThis;
    const get = chrome.storage.local.get;
    const read = t.mock.method(chrome.storage.local, 'get', (keys, cb) => {
        if (!keys?.includes('overlay_discovery_blocklist')) return get(keys, cb);
        chrome.runtime.lastError = { message: 'simulated storage failure' };
        try { cb(undefined); } finally { chrome.runtime.lastError = null; }
    });
    await lookup();
    assert.deepEqual(calls, [], 'a failed read must stop both relay filters');
    read.mock.restore();
    for (const invalid of [{}, [null], [' '], ['https://www.example.com'], ['www.example.com/story'], ['*.'], ['...'], ['bad host'], ['*'], ['*example.com'], ['**.example.com'], ['。example.com']]) {
        memStore.overlay_discovery_blocklist = JSON.stringify(invalid);
        await lookup();
        assert.deepEqual(calls, [], `an invalid list must stop automatic queries: ${JSON.stringify(invalid)}`);
    }
});

test('Tier 2 counts failed connections separately from successful empty replies', async (t) => {
    enableLiveDiscovery();
    const { NostrClient } = await import('../src/shared/nostr-client.js');
    const connect = t.mock.method(NostrClient, 'connectToRelay', async () => { throw new Error('offline'); });
    // Use an unarchived page so no known hash creates an additional Hop 2 query.
    const url = 'https://news.example/empty';
    const counts = async () => {
        _resetOverlayCachesForTests();
        await handleOverlayMessage({ type: 'xray:overlay:lookup', url }, contentSender(url));
        const { absence } = await handleOverlayMessage({ type: 'xray:overlay:card', url }, cardSender(url));
        return [absence.everyoneChecked, absence.relaysAnswered, absence.relaysFailed];
    };
    assert.deepEqual(await counts(), [false, 0, 1]);
    assert.equal(connect.mock.callCount(), 2, 'one connection attempt per URL filter');
    t.mock.method(NostrClient, 'queryRelays', async ([relay]) => ({
        events: [], byRelay: { [relay]: { received: 0, eose: true } }
    }));
    assert.deepEqual(await counts(), [true, 1, 0]);
});

test('A page pull keeps its own zero counts when Circle has previous sync results', async () => {
    for (const [relaysAnswered, relaysFailed] of [[0, 1], [1, 0]]) {
        _resetOverlayCachesForTests();
        const io = makeMockIo({
            flags: { liveUrlDiscovery: true },
            queryRelays: async () => ({ events: [], relaysAnswered, relaysFailed })
        });
        io.circle.meta = async () => ({ lastSyncedAt: Date.now() / 1000, relaysAnswered: 5, relaysFailed: 3 });
        await handleOverlayMessage({ type: 'xray:overlay:lookup', url: PAGE_URL }, contentSender(), io);
        const { absence } = await handleOverlayMessage({ type: 'xray:overlay:card', url: PAGE_URL }, cardSender(), io);
        assert.deepEqual([absence.relaysAnswered, absence.relaysFailed], [relaysAnswered, relaysFailed]);
    }
});

for (const mirror of ['https://web.archive.org/web/20250101/', 'https://archive.ph/newest/']) {
    test('Tier 2 strips a separately encoded text directive before expanding ' + mirror, async () => {
        for (const directive of ['#:~:text=SAMPLE-SELECTION', '#section:~:text=SAMPLE-SELECTION']) {
            _resetOverlayCachesForTests();
            const url = mirror + PAGE_URL + encodeURIComponent(directive);
            const calls = [];
            const io = makeMockIo({
                flags: { liveUrlDiscovery: true },
                queryRelays: async (filter) => {
                    calls.push(filter);
                    return { events: [], relaysAnswered: 1, relaysFailed: 0 };
                }
            });
            await handleOverlayMessage({ type: 'xray:overlay:lookup', url }, contentSender(url), io);
            for (const key of ['#r', '#i']) {
                const urls = calls.flatMap(f => f[key] || []);
                assert.ok(urls.includes(PAGE_URL));
                assert.ok(!urls.some(u => u.includes('SAMPLE-SELECTION')));
            }
        }
    });
}

test('Tier 2 capture-then-revisit alias and persisted mirror alias do not reintroduce selection or lose sorted query params', async (t) => {
    enableLiveDiscovery();
    const { NostrClient } = await import('../src/shared/nostr-client.js');
    const { enrichArticleForPlatform } = await import('../src/shared/platforms/index.js');
    const { recordAlias } = await import('../src/shared/url-aliases.js');
    const calls = [];
    t.mock.method(NostrClient, 'queryRelays', async (urls, filter) => {
        calls.push(filter);
        return { events: [], byRelay: { [urls[0]]: { received: 0, eose: true } } };
    });

    const combined = encodeURIComponent('#section:~:text=SAMPLE-SELECTION');
    for (const mirror of ['https://web.archive.org/web/20250101/', 'https://archive.ph/newest/']) {
        delete memStore.url_aliases;
        delete memStore.overlay_discovery_blocklist;
        const url = mirror + PAGE_URL + combined;
        globalThis.window = { location: { href: url } };
        globalThis.document = {};
        try {
            await enrichArticleForPlatform({ url, comments: [{}], scholar: {}, markdown: 'Sample' }, null);
            await new Promise((r) => setImmediate(r));
        } finally {
            delete globalThis.window;
            delete globalThis.document;
        }
        _resetOverlayCachesForTests();
        calls.length = 0;
        const res = await handleOverlayMessage({ type: 'xray:overlay:lookup', url }, contentSender(url));
        assert.equal(res.ok, true);
        for (const k of ['#r', '#i']) {
            const urls = calls.flatMap((f) => f[k] || []);
            assert.ok(urls.includes(PAGE_URL), `${k} missing clean original after capture on ${mirror}`);
            assert.deepEqual(urls.filter((u) => u.includes('SAMPLE-SELECTION')), [], `${k} leaked selection after capture on ${mirror}`);
        }
    }

    // Persisted mirror alias with unsorted query + directive retains both content params
    delete memStore.url_aliases;
    delete memStore.url_discovery_aliases;
    const savedMirror = `https://web.archive.org/web/20250101/${PAGE_URL}?z=9&a=1${encodeURIComponent('#:~:text=SAMPLE-SELECTION')}`;
    await recordAlias(OTHER_URL, savedMirror);
    _resetOverlayCachesForTests();
    calls.length = 0;
    const res = await handleOverlayMessage({ type: 'xray:overlay:lookup', url: OTHER_URL }, contentSender(OTHER_URL));
    assert.equal(res.ok, true);
    for (const k of ['#r', '#i']) {
        const urls = calls.flatMap((f) => f[k] || []);
        assert.ok(urls.includes(`${PAGE_URL}?a=1&z=9`), `${k} lost z=9 from persisted mirror alias: ${JSON.stringify(urls)}`);
        assert.deepEqual(urls.filter((u) => u.includes('SAMPLE-SELECTION')), []);
    }
});

test('Tier 2 F1/F2: short archive.ph canonical capture, sorted mirror aliases, content preservation, and legacy fail-closed suppression', async (t) => {
    enableLiveDiscovery();
    const { NostrClient } = await import('../src/shared/nostr-client.js');
    const { enrichArticleForPlatform } = await import('../src/shared/platforms/index.js');
    const { recordAlias, loadAliasMap } = await import('../src/shared/url-aliases.js');
    const { normalize } = await import('../src/shared/metadata/url-normalizer.js');
    const calls = [];
    t.mock.method(NostrClient, 'queryRelays', async (urls, filter) => {
        calls.push(filter);
        return { events: [], byRelay: { [urls[0]]: { received: 0, eose: true } } };
    });

    const short = 'https://archive.ph/AbC12';
    const long = 'https://archive.ph/2021.03.29-224620/';
    const way = 'https://web.archive.org/web/20250101/';
    const today = 'https://archive.ph/newest/';
    const plain = encodeURIComponent('#:~:text=SAMPLE-SELECTION');
    const combined = encodeURIComponent('#section:~:text=SAMPLE-SELECTION');
    const multi = encodeURIComponent('#:~:foo=1&text=SAMPLE-SELECTION');

    const runLookup = async (url, { canonical, alias, blocklist } = {}) => {
        delete memStore.url_aliases;
        delete memStore.url_discovery_aliases;
        delete memStore.overlay_discovery_blocklist;
        if (blocklist !== undefined) memStore.overlay_discovery_blocklist = JSON.stringify(blocklist);
        if (canonical) {
            globalThis.window = { location: { href: url } };
            globalThis.document = {};
            try {
                const art = await enrichArticleForPlatform({ url: canonical, comments: [{}], scholar: {}, markdown: 'Sample' }, null);
                await new Promise((r) => setImmediate(r));
                assert.equal((await loadAliasMap())[normalize(url)], art.url);
            } finally { delete globalThis.window; delete globalThis.document; }
        }
        if (alias) assert.equal(await recordAlias(url, alias), true);
        _resetOverlayCachesForTests();
        calls.length = 0;
        const out = await handleOverlayMessage({ type: 'xray:overlay:lookup', url }, contentSender(url));
        assert.equal(out.ok, true);
        return { r: calls.flatMap((f) => f['#r'] || []), i: calls.flatMap((f) => f['#i'] || []) };
    };

    // F1: short archive.ph capture via long canonical (path + query) keeps short & clean original, zero selection
    for (const [base, suffix] of [[PAGE_URL, combined], [`${PAGE_URL}?z=9&a=1`, multi]]) {
        const tags = await runLookup(short, { canonical: long + base + suffix });
        for (const urls of [tags.r, tags.i]) {
            assert.ok(urls.includes(short));
            assert.ok(urls.includes(normalize(base)));
            assert.deepEqual(urls.filter((u) => u.includes('SAMPLE-SELECTION')), []);
        }
    }
    // F1 controls: clean canonical recovers original; blocked original stays excluded
    const cleanShort = await runLookup(short, { canonical: long + PAGE_URL });
    assert.ok(cleanShort.r.includes(PAGE_URL) && cleanShort.i.includes(PAGE_URL));
    const blockedShort = await runLookup(short, { canonical: long + PAGE_URL + plain, blocklist: ['news.example.com'] });
    assert.ok(blockedShort.r.includes(short) && [...blockedShort.r, ...blockedShort.i].every((u) => !u.includes('news.example.com')));

    // F2 privacy: sorted mirror aliases never leak text directives across all 3 orderings
    for (const [mirror, content, dir] of [
        [way, '?b=2&a=1', '%23:~:foo=1'],
        [today, '?b=2&a=1', '%23section:~:text=first'],
        [way, '?z=9', '%23:~:foo=1']
    ]) {
        const raw = `${mirror}${PAGE_URL}${content}${dir}&text=SAMPLE-SELECTION`;
        const tags = await runLookup(OTHER_URL, { alias: raw });
        for (const urls of [tags.r, tags.i]) {
            assert.ok(urls.includes(OTHER_URL));
            assert.ok(urls.includes(normalize(PAGE_URL + content)));
            assert.deepEqual(urls.filter((u) => u.includes('SAMPLE-SELECTION')), []);
        }
    }

    // F2 content: ordinary text=glossary + z=9 preceding encoded directive survive recordAlias -> lookup
    const contentBase = `${PAGE_URL}?z=9&text=glossary&a=1`;
    const contentTags = await runLookup(OTHER_URL, { alias: way + contentBase + plain });
    for (const urls of [contentTags.r, contentTags.i]) {
        assert.ok(urls.includes(normalize(contentBase)), `missing preserved text=glossary: ${JSON.stringify(urls)}`);
        assert.deepEqual(urls.filter((u) => u.includes('SAMPLE-SELECTION')), []);
    }

    // Wrapper host blocklist still blocks alias even when clean pre-sort target exists
    const wrapperBlocked = await runLookup(OTHER_URL, { alias: way + contentBase + plain, blocklist: ['web.archive.org'] });
    assert.ok(wrapperBlocked.r.includes(OTHER_URL));
    assert.ok([...wrapperBlocked.r, ...wrapperBlocked.i].every((u) => !u.includes('news.example.com')));

    // Legacy pre-fix sorted url_aliases (without url_discovery_aliases) fail closed on ambiguous query directives
    for (const [tabUrl, legacyTarget] of [
        [OTHER_URL, `${way}${PAGE_URL}?a=1%23%3A~%3Afoo%3D1&b=2&text=SAMPLE-SELECTION`],
        [OTHER_URL, `${way}${PAGE_URL}?text=SAMPLE-SELECTION&z=9%23%3A~%3Afoo%3D1`],
        [short, `${PAGE_URL}?text=SAMPLE-SELECTION&z=9%23%3A~%3Afoo%3D1`]
    ]) {
        delete memStore.url_discovery_aliases;
        delete memStore.overlay_discovery_blocklist;
        memStore.url_aliases = JSON.stringify({ [tabUrl]: legacyTarget });
        _resetOverlayCachesForTests();
        calls.length = 0;
        const out = await handleOverlayMessage({ type: 'xray:overlay:lookup', url: tabUrl }, contentSender(tabUrl));
        assert.equal(out.ok, true);
        const sent = calls.flatMap((f) => [...(f['#r'] || []), ...(f['#i'] || [])]);
        assert.ok(sent.includes(tabUrl));
        assert.deepEqual(sent.filter((u) => u.includes('SAMPLE-SELECTION')), [], `legacy alias leaked for ${tabUrl}`);
    }

    // Non-mirror direct literal path and alias remain addressable
    const literalTags = await runLookup(OTHER_URL, { alias: PAGE_URL + plain });
    assert.ok(literalTags.r.includes(PAGE_URL + plain) && literalTags.i.includes(PAGE_URL + plain));
});

test('PR #2b P0/P1 (B1 + B4 + outage + sender-auth): Tier 2 lookup blocks unsafe mirrors/aliases, stat.failed counts as failed, and total outage is never cached', async () => {
    // 1. B4: NostrClient sets BOTH eose:true and failed:true on connect failure
    assert.deepEqual(
        summarizeByRelayStats({
            'wss://dead.example': { eose: true, failed: true, received: 0, error: 'connect failed' },
            'wss://live.example': { eose: true, failed: false, received: 0 }
        }),
        { relaysAnswered: 1, relaysFailed: 1 }
    );
    assert.deepEqual(
        summarizeByRelayStats({
            'wss://dead.example': { eose: true, failed: true, received: 0 }
        }),
        { relaysAnswered: 0, relaysFailed: 1 }
    );

    // 2. B1 via real handleOverlayMessage: unsafe wrappers transmit ZERO outgoing relay filters
    const unsafeUrls = [
        'https://12ft.io/proxy?q=https%3A%2F%2Flocalhost%2Fsample',
        'https://12ft.io/proxy?q=https%3A%2F%2F%5B%3A%3A1%5D%2Fsecret',
        'https://example-com.cdn.ampproject.org/c/s/localhost/secret',
        'https://archive.ph/20260101/https://docs.google.com/document/d/1',
        'https://web.archive.org/web/20260101/https://web.archive.org/web/20250101/https://web.archive.org/web/20240101/https://web.archive.org/web/20230101/https://example.com/deep'
    ];
    for (const badUrl of unsafeUrls) {
        _resetOverlayCachesForTests();
        const sent = [];
        const io = makeMockIo({
            flags: { liveUrlDiscovery: true },
            queryRelays: async (filter) => { sent.push(filter); return { events: [], relaysAnswered: 1, relaysFailed: 0 }; }
        });
        const res = await handleOverlayMessage({ type: 'xray:overlay:lookup', url: badUrl }, contentSender(badUrl), io);
        assert.equal(res.ok, true);
        assert.equal(sent.length, 0, `Tier 2 lookup MUST transmit zero filters for unsafe URL: ${badUrl}`);
    }

    // 3. B1 blocked alias: www.private.example blocked -> neither www.private.example nor private.example transmitted!
    _resetOverlayCachesForTests();
    const aliasFilters = [];
    const aliasIo = makeMockIo({
        flags: { liveUrlDiscovery: true },
        blocklist: ['www.private.example'],
        aliasMap: { 'https://example.com/public': 'https://www.private.example/sample' },
        queryRelays: async (filter) => { aliasFilters.push(filter); return { events: [], relaysAnswered: 1, relaysFailed: 0 }; }
    });
    await handleOverlayMessage({ type: 'xray:overlay:lookup', url: 'https://example.com/public' }, contentSender('https://example.com/public'), aliasIo);
    assert.ok(aliasFilters.length > 0, 'public base URL still queries relays');
    const serializedAliasFilters = JSON.stringify(aliasFilters);
    assert.equal(serializedAliasFilters.includes('private.example'), false, 'blocked www. alias MUST NOT expand to bare private.example');

    // Public mirror control stays green
    _resetOverlayCachesForTests();
    const pubFilters = [];
    const pubIo = makeMockIo({
        flags: { liveUrlDiscovery: true },
        queryRelays: async (filter) => { pubFilters.push(filter); return { events: [], relaysAnswered: 1, relaysFailed: 0 }; }
    });
    await handleOverlayMessage(
        { type: 'xray:overlay:lookup', url: 'https://web.archive.org/web/20260101/https://example.org/story' },
        contentSender('https://web.archive.org/web/20260101/https://example.org/story'),
        pubIo
    );
    assert.ok(pubFilters.length > 0, 'public Wayback mirror wrapping public article stays allowed');

    // 4. Total relay outage is NOT cached in pullCache -> next lookup retries and succeeds on recovery
    _resetOverlayCachesForTests();
    let attempt = 0;
    const outageIo = makeMockIo({
        flags: { liveUrlDiscovery: true },
        queryRelays: async (filter) => {
            if (filter['#r'] || filter['#i']) attempt += 1;
            if (attempt <= 2) return { events: [], relaysAnswered: 0, relaysFailed: 2 };
            return { events: [], relaysAnswered: 1, relaysFailed: 0 };
        }
    });
    const outRes1 = await handleOverlayMessage({ type: 'xray:overlay:lookup', url: 'https://example.com/outage' }, contentSender('https://example.com/outage'), outageIo);
    assert.equal(outRes1.summary.everyoneChecked, false, 'total outage must not claim everyoneChecked');
    const callsAfterOutage = attempt;
    const outRes2 = await handleOverlayMessage({ type: 'xray:overlay:lookup', url: 'https://example.com/outage' }, contentSender('https://example.com/outage'), outageIo);
    assert.ok(attempt > callsAfterOutage, 'second lookup MUST retry because total outage was not cached');
    assert.equal(outRes2.summary.everyoneChecked, true, 'recovered lookup reports everyoneChecked');

    // 5. Sender auth boundary remains strictly canonical (rejects www swap)
    const wwwSwap = await handleOverlayMessage(
        { type: 'xray:overlay:card', url: 'https://www.example.com/press-release' },
        cardSender('https://example.com/press-release'),
        makeMockIo()
    );
    assert.equal(wwwSwap.ok, false, 'card senderAllowed must still reject www host swap');
});

const doiKey = 'doi:10.1234/example';
const doiCard = { type: 'xray:overlay:card', url: PAGE_URL };
const doiLookup = { type: 'xray:overlay:lookup', url: PAGE_URL, hints: { doi: doiKey } };
const doiPull = { type: 'xray:overlay:pull', url: PAGE_URL, editionKey: doiKey, ring: 'network' };
const edition = (pubkey, key = doiKey) => ({
    kind: 30023, id: pubkey, pubkey, content: 'Different text', created_at: 12,
    tags: [['r', OTHER_URL], ['d', 'another-source'], ['i', key], ['title', 'Another edition'], ['x', 'd'.repeat(64)]]
});

test('DOI discovery is local by default and related hashes never seed passage or archive joins', async () => {
    const calls = [];
    const io = makeMockIo({ queryRelays: async f => { calls.push(f); return { events: [], relaysAnswered: 1 }; } });
    io.readPageHints = async () => ({ doi: doiKey });
    io.circle.queryForEdition = async key => {
        assert.equal(key, doiKey);
        return [edition(PK_ALICE), edition(PK_STRANGER)];
    };
    const lookup = await handleOverlayMessage(doiLookup, contentSender(), io);
    assert.equal(lookup.summary.hasRelatedEditions, true);
    assert.deepEqual(lookup.items, []);
    for (const privateValue of [doiKey, PK_ALICE, OTHER_URL, 'Another edition', 'Different text']) {
        assert.ok(!JSON.stringify(lookup).includes(privateValue));
    }
    const card = await handleOverlayMessage(doiCard, cardSender(), io);
    assert.deepEqual(card.pageContext.editionGroups[0].editions.map(e => e.url), [OTHER_URL]);
    assert.equal(card.pageContext.editionGroups[0].key, doiKey);
    assert.ok(!card.stealthEdit?.snapshotHash);
    assert.deepEqual(card.allItems, []);
    assert.deepEqual(calls, []);
    io._state.flags.liveUrlDiscovery = true;
    await handleOverlayMessage(doiLookup, contentSender(), io);
    await handleOverlayMessage({ type: doiPull.type, ring: 'everyone', url: PAGE_URL }, cardSender(), io);
    assert.ok(calls.length >= 4);
    assert.ok(!JSON.stringify(calls).includes(doiKey));
    assert.ok(!JSON.stringify(calls).includes('d'.repeat(64)));
});

test('an explicit DOI pull uses one bounded article filter and rechecks the author and DOI locally', async () => {
    const calls = [];
    const io = makeMockIo({
        article: { url: PAGE_URL, scholar: { doi: '10.1234/EXAMPLE' } },
        queryRelays: async f => {
            calls.push(f);
            return { events: [edition(PK_ALICE), edition(PK_STRANGER), edition(PK_ALICE, 'doi:10.1234/no')],
                relaysAnswered: 1, relaysFailed: 1 };
        }
    });
    const result = await handleOverlayMessage(doiPull, cardSender(), io);
    assert.deepEqual(calls, [{ kinds: [30023], '#i': [doiKey], authors: [PK_ALICE], limit: 50 }]);
    assert.deepEqual(result.editions.map(e => e.pubkey), [PK_ALICE]);
    assert.equal(result.relaysFailed, 1);
    const everyone = await handleOverlayMessage({ ...doiPull, ring: 'everyone' }, sidepanelSender(), io);
    assert.equal(everyone.editions.length, 2);
    assert.equal(calls.length, 2);
    assert.equal(calls[1].authors, undefined);
    assert.deepEqual(io._state.upsertedCircle, []);
    assert.equal((await handleOverlayMessage(doiCard, cardSender(), io)).absence.everyoneChecked, false);
    io.relays.query = async () => ({ events: [], relaysAnswered: 0, relaysFailed: 2 });
    assert.match((await handleOverlayMessage(doiPull, cardSender(), io)).error, /No relays answered/);
});

test('site data, stale tabs, disabled settings and conflicting identifiers cannot authorize DOI requests', async () => {
    const calls = [];
    const queryRelays = async f => { calls.push(f); return { relaysAnswered: 1, events: [] }; };
    const article = { url: PAGE_URL, scholar: { doi: '10.1234/example' } };
    const io = makeMockIo({ article, queryRelays });
    for (const sender of [contentSender(), cardSender(OTHER_URL)]) {
        assert.equal((await handleOverlayMessage(doiPull, sender, io)).ok, false);
    }
    for (const overrides of [{ flags: { networkOverlay: false } }, { flags: { inlineOverlay: false } },
        { blocklist: ['example.com'] }, { siteOff: ['example.com'] }, { article: null }]) {
        assert.equal((await handleOverlayMessage(doiPull, cardSender(), makeMockIo({ article, queryRelays, ...overrides }))).ok, false);
    }
    for (const doi of ['doi:10.1234/other', '', ['x'], 'doi:10.1234/example?secret']) {
        assert.equal((await handleOverlayMessage({ ...doiPull, editionKey: doi }, cardSender(), io)).ok, false);
    }
    io.readPageHints = async () => ({ doi: 'doi:10.1234/conflict' });
    await handleOverlayMessage({ ...doiLookup, hints: { doi: 'doi:10.1234/conflict' } }, contentSender(), io);
    assert.equal((await handleOverlayMessage(doiCard, cardSender(), io)).pageContext.editionGroups, undefined);
    assert.equal((await handleOverlayMessage(doiPull, cardSender(), io)).ok, false);
    assert.deepEqual(calls, []);
});

test('a saved episode GUID stays local until clicked, then uses one exact author-scoped filter', async () => {
    const guid = 'Vendor:Ep-A', key = 'podcast:item:guid:' + guid;
    const article = { url: PAGE_URL, podcast: { feed_guid: 'Show-A', episode_guid: guid } };
    const calls = [];
    const io = makeMockIo({ article, queryRelays: async f => {
        calls.push(f);
        return { relaysAnswered: 1, events: [edition(PK_ALICE, key), edition(PK_STRANGER, key)] };
    } });
    io.circle.queryForEdition = async k => [edition(PK_ALICE, k), edition(PK_STRANGER, k)];
    const lookup = await handleOverlayMessage({ type: doiLookup.type, url: PAGE_URL }, contentSender(), io);
    assert.equal(lookup.summary.hasRelatedEditions, true);
    assert.deepEqual(lookup.items, []);
    for (const value of [guid, 'Show-A', PK_ALICE, OTHER_URL]) assert.ok(!JSON.stringify(lookup).includes(value));
    const card = await handleOverlayMessage(doiCard, cardSender(), io);
    assert.deepEqual(card.pageContext.editionGroups[0].editions.map(e => e.pubkey), [PK_ALICE]);
    assert.deepEqual(card.allItems, []);
    const pull = { ...doiPull, editionKey: key };
    for (const editionKey of ['podcast:guid:show-a', key.toLowerCase(), '', null]) {
        assert.equal((await handleOverlayMessage({ ...pull, editionKey }, cardSender(), io)).ok, false);
    }
    assert.deepEqual(calls, []);
    const result = await handleOverlayMessage(pull, cardSender(), io);
    assert.deepEqual(result.editions.map(e => e.pubkey), [PK_ALICE]);
    article.podcast.episode_guid = 'Changed';
    assert.equal((await handleOverlayMessage(pull, cardSender(), io)).ok, false);
    assert.deepEqual(calls, [{ kinds: [30023], '#i': [key], authors: [PK_ALICE], limit: 50 }]);
});

test('DOI plus arXiv counts a shared record once and pulls only the selected key from a current tab', async () => {
    const key = 'arxiv:2406.01234';
    const both = edition(PK_ALICE, key);
    both.tags.push(['arxiv', '2406.01234v1'], ['i', doiKey]);
    const legacy = edition(PK_STRANGER, doiKey);
    legacy.tags.push(['arxiv', '2406.01234v2']);
    const calls = [];
    const io = makeMockIo({ queryRelays: async f => {
        calls.push(f);
        return { relaysAnswered: 1, events: [both, legacy] };
    } });
    io.circle.queryForEdition = async () => [both];
    io.readPageHints = async () => ({ doi: doiKey, arxiv: key + 'v3' });
    const card = await handleOverlayMessage(doiCard, sidepanelSender(), io);
    assert.equal(card.counts.pageContextCount, 1);
    assert.deepEqual(card.pageContext.editionGroups.map(g => g.key), [doiKey, key]);
    assert.equal(card.pageContext.editionGroups[1].editions[0].version, 1);
    assert.deepEqual(calls, []);
    const pull = { ...doiPull, editionKey: key, ring: 'everyone' };
    const result = await handleOverlayMessage(pull, sidepanelSender(), io);
    assert.deepEqual(result.editions.map(e => e.version), [1]);
    for (const hints of [null, {}, { arxiv: '2406.00111' }]) {
        io.readPageHints = async () => hints;
        assert.equal((await handleOverlayMessage(pull, sidepanelSender(), io)).ok, false);
    }
    assert.deepEqual(calls, [{ kinds: [30023], '#i': [key], limit: 50 }]);
    assert.deepEqual(io._state.upsertedCircle, []);
});
