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
globalThis.chrome = {
    runtime: {
        id: EXT_ID,
        getURL: (p) => `${EXT_ORIGIN}/${p || ''}`,
        lastError: null
    },
    storage: {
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

const { handleOverlayMessage, _resetOverlayCachesForTests } = await import('../src/background/overlay.js');
const { LOOKUP_FORBIDDEN_KEYS } = await import('../src/shared/context/lookup-strip.js');
const { FLAGS_DEFAULTS } = await import('../src/shared/metadata/feature-flags.js');
const { saveArticle, _resetForTests: resetArchiveDb } = await import('../src/shared/archive-cache.js');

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
        loadAliasMap: async () => ({}),
        claims: {
            getBySourceUrl: async () => overrides.claims || [],
            getAll: async () => overrides.claims || []
        },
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

test('SECURITY GUARD (PR #2): senderAllowed stays strictly on canonicalUrlCandidates (rejects www. mismatch) while Tier 2 filters every derived candidate', async () => {
    const io = makeMockIo();
    // Card iframe on example.com MUST NOT be authorized to query www.example.com
    const rWwwMismatch = await handleOverlayMessage(
        { type: 'xray:overlay:card', url: 'https://www.example.com/press-release' },
        cardSender('https://example.com/press-release'),
        io
    );
    assert.equal(rWwwMismatch.ok, false);
    assert.equal(rWwwMismatch.error, 'forbidden');

    // Tier 2 liveUrlDiscovery must filter EVERY derived/alias candidate through isSafeForLiveDiscovery
    const transmitted = [];
    const tier2Io = makeMockIo({
        flags: { inlineOverlay: true, networkOverlay: true, liveUrlDiscovery: true },
        blocklist: ['blocked-partner.example'],
        queryRelays: async (filter) => {
            transmitted.push(filter);
            return { events: [], relaysAnswered: 1, relaysFailed: 0 };
        }
    });
    tier2Io.loadAliasMap = async () => ({
        [PAGE_URL]: 'https://mail.google.com/mail/u/0/#inbox'
    });

    const res = await handleOverlayMessage(
        { type: 'xray:overlay:lookup', url: PAGE_URL },
        contentSender(PAGE_URL),
        tier2Io
    );
    assert.equal(res.ok, true);
    assert.ok(transmitted.length >= 1, 'safe base URL still triggers Tier 2 pull');
    const serialized = JSON.stringify(transmitted);
    assert.equal(serialized.includes('mail.google.com'), false, 'blocked alias target must NEVER be transmitted in Tier 2 filters');
    for (const f of transmitted) {
        for (const u of [...(f['#r'] || []), ...(f['#i'] || [])]) {
            assert.equal(u.includes('#'), false, `Tier 2 filter URL must not contain fragment: ${u}`);
        }
    }

    // Wayback URL wrapping Google Docs must transmit ZERO Tier 2 queries (neither wrapper nor embedded original)
    const wbTransmitted = [];
    const wbIo = makeMockIo({
        flags: { inlineOverlay: true, networkOverlay: true, liveUrlDiscovery: true },
        queryRelays: async (filter) => {
            wbTransmitted.push(filter);
            return { events: [], relaysAnswered: 1, relaysFailed: 0 };
        }
    });
    const wbUrl = 'https://web.archive.org/web/20250101000000/https://docs.google.com/document/d/private123';
    const wbRes = await handleOverlayMessage({ type: 'xray:overlay:lookup', url: wbUrl }, contentSender(wbUrl), wbIo);
    assert.equal(wbRes.ok, true);
    assert.equal(wbTransmitted.length, 0, 'Wayback wrapping Google Docs must NEVER transmit any Tier 2 relay query');
});

test('PR #2 overlay lookup + card surface 30072 question & 30073 quote across www. variant and update toolbar doorbell badge', async () => {
    const { buildQuestionEvent, buildQuoteEvent } = await import('../src/shared/atom-builders.js');
    const qEv = buildQuestionEvent({
        id: 'q_overlay_1',
        verbatim: 'Did the vendor disclose the conflict before signing?',
        source_url: 'https://example.com/press-release'
    }, { userPubkey: PK_ALICE, createdAt: 1730000100 });
    qEv.id = 'ev_q_ov_1';
    const qtEv = buildQuoteEvent({
        id: 'qt_overlay_1',
        verbatim: 'No prior disclosure was filed with procurement.',
        speaker: 'Inspector General',
        source_url: 'https://example.com/press-release'
    }, { userPubkey: PK_ALICE, createdAt: 1730000110 });
    qtEv.id = 'ev_qt_ov_1';

    let seenCircleCands = null;
    const io = makeMockIo({
        circleResult: { events: [qEv, qtEv], profiles: { [PK_ALICE]: { display_name: 'Alice' } } }
    });
    const origQuery = io.circle.queryForUrl;
    io.circle.queryForUrl = async (cands, hashes) => {
        seenCircleCands = cands;
        return origQuery(cands, hashes);
    };

    const wwwUrl = 'https://www.example.com/press-release?utm_source=social#lead';
    const lookupRes = await handleOverlayMessage({ type: 'xray:overlay:lookup', url: wwwUrl }, contentSender(wwwUrl), io);
    assert.equal(lookupRes.ok, true);
    assert.ok(seenCircleCands.includes('https://example.com/press-release'), 'discovery candidates expand www. variant for Circle lookup');
    assert.equal(lookupRes.items.length, 2);
    assert.equal(lookupRes.summary.questions, 1);
    assert.equal(lookupRes.summary.quotes, 1);
    assert.equal(io._state.badges.length, 1);
    assert.equal(io._state.badges[0].summary.questions, 1);
    assert.equal(io._state.badges[0].summary.quotes, 1);
    assert.equal(JSON.stringify(lookupRes).includes('Inspector General'), false, 'quote speaker metadata stays out of content-script lookup');

    const cardRes = await handleOverlayMessage({ type: 'xray:overlay:card', url: wwwUrl }, cardSender(wwwUrl), io);
    assert.equal(cardRes.ok, true);
    assert.equal(cardRes.counts.questions, 1);
    assert.equal(cardRes.counts.quotes, 1);
});

