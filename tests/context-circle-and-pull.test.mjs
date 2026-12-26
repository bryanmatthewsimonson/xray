// Unit & privacy-guard tests for:
//   - Tier 0 Zero-Leak Circle Context Index (`src/shared/context/circle-index.js`)
//   - Tier 1 Two-Hop Relay Pull & Tier 2 Live Discovery Safety Gate (`src/shared/context/relay-pull.js`)
//   - One-Click Follow Pack Parser (`src/shared/context/follow-packs.js`)

import 'fake-indexeddb/auto';
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

globalThis.chrome = globalThis.chrome || {
    runtime: { getURL: (p) => `chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/${p || ''}`, lastError: null },
    storage: { local: { get(_k, cb) { cb({}); }, set(_o, cb) { if (cb) cb(); }, remove(_k, cb) { if (cb) cb(); } } }
};

const {
    CIRCLE_SYNC_KINDS,
    indexRowForEvent,
    upsertCircleEvents,
    queryCircleForUrl,
    syncCircleIndex,
    getCircleMeta,
    clearCircleIndex,
    _resetCircleIndexForTests
} = await import('../src/shared/context/circle-index.js');
const {
    HOP1_NIP73_KINDS,
    isSafeForLiveDiscovery,
    safeLiveDiscoveryCandidates,
    buildUrlLookupFilters,
    buildGraphJoinFilters,
    buildArchiveReconstructFilters,
    pickReconstructedArticle,
    buildClaimLookupFilters,
    pullPageFromRelays
} = await import('../src/shared/context/relay-pull.js');
const { EventBuilder } = await import('../src/shared/event-builder.js');
const {
    parseNip51FollowSetEvent,
    parseFollowPackInput
} = await import('../src/shared/context/follow-packs.js');
const { Crypto } = await import('../src/shared/crypto.js');

const PK_ALICE = 'a'.repeat(64);
const PK_BOB = 'b'.repeat(64);
const HASH_DOC = '8'.repeat(64);
const PRESS_URL = 'https://example.com/press-release';
const COURT_URL = 'https://example.org/court-deposition';

beforeEach(async () => {
    _resetCircleIndexForTests();
    await clearCircleIndex();
});

test('PRIVACY GUARD (Tier 0): syncCircleIndex queries strictly by authors — NEVER transmits any URL in relay filters', async () => {
    const seenFilters = [];
    const seenRelays = [];
    const evClaim = {
        id: 'ev_sync_1',
        kind: 30040,
        pubkey: PK_ALICE,
        created_at: 1730000100,
        tags: [['d', 'c1'], ['r', PRESS_URL], ['x', HASH_DOC]],
        content: JSON.stringify({ text: 'Claim on press release', quote: 'zero contact' })
    };
    const evProfile = {
        id: 'ev_prof_1',
        kind: 0,
        pubkey: PK_ALICE,
        created_at: 1730000050,
        tags: [],
        content: JSON.stringify({ display_name: 'Alice Investigator' })
    };

    const res = await syncCircleIndex({
        followEntries: [{ pubkey: PK_ALICE, relayHints: ['wss://outbox.example.org'] }],
        configuredRelays: ['wss://relay.example.com'],
        queryRelays: async (filter, relays) => {
            seenFilters.push(filter);
            seenRelays.push(relays);
            if (filter.kinds.includes(30040)) return { events: [evClaim], relaysAnswered: 1, relaysFailed: 0 };
            if (filter.kinds.includes(0)) return { events: [evProfile], relaysAnswered: 1, relaysFailed: 0 };
            return { events: [], relaysAnswered: 1, relaysFailed: 0 };
        }
    });

    assert.equal(res.ok, true);
    assert.equal(res.authors, 1);
    assert.equal(res.stored, 1);
    assert.equal(res.profiles, 1);

    // Every filter MUST be author-scoped and MUST NEVER contain #r or #i URL filters
    assert.ok(seenFilters.length >= 2);
    for (const f of seenFilters) {
        assert.deepEqual(f.authors, [PK_ALICE]);
        assert.equal('#r' in f, false, 'Tier 0 Circle Sync must NEVER send #r URL filters');
        assert.equal('#i' in f, false, 'Tier 0 Circle Sync must NEVER send #i URL filters');
    }
    // NIP-65 relay hint widened the relay list
    assert.ok(seenRelays[0].includes('wss://outbox.example.org'));

    const meta = await getCircleMeta();
    assert.equal(meta.authorCount, 1);
    assert.ok(meta.lastSyncedAt > 0);
});

test('queryCircleForUrl resolves multi-hop local joins: URL -> hash CaseBrief (30068) + coord 30055 + paired contradicting 30040 on DIFFERENT URL', async () => {
    const pressCoord = `30040:${PK_ALICE}:claim-press`;
    const courtCoord = `30040:${PK_ALICE}:claim-court`;

    await upsertCircleEvents([
        // Claim on press release
        {
            id: 'e1', kind: 30040, pubkey: PK_ALICE, created_at: 100,
            tags: [['d', 'claim-press'], ['r', PRESS_URL], ['x', HASH_DOC]],
            content: JSON.stringify({ text: 'Press claim' })
        },
        // Paired claim on court URL (does NOT tag PRESS_URL at all!)
        {
            id: 'e2', kind: 30040, pubkey: PK_ALICE, created_at: 90,
            tags: [['d', 'claim-court'], ['r', COURT_URL]],
            content: JSON.stringify({ text: '2024 sworn court testimony' })
        },
        // 30055 contradiction linking pressCoord <-> courtCoord (does NOT tag PRESS_URL!)
        {
            id: 'e3', kind: 30055, pubkey: PK_ALICE, created_at: 110,
            tags: [['d', 'link-1'], ['a', pressCoord], ['a', courtCoord], ['rel', 'contradicts']],
            content: JSON.stringify({ relationship: 'contradicts', note: 'Perjury contradiction' })
        },
        // 30068 CaseBrief tagging only #x hash (does NOT tag PRESS_URL!)
        {
            id: 'e4', kind: 30068, pubkey: PK_ALICE, created_at: 120,
            tags: [['d', 'brief-1'], ['x', HASH_DOC], ['title', 'Case Brief']],
            content: JSON.stringify({ case_name: 'Case Brief', coverage_gaps: ['Omitted 2024 testimony'] })
        },
        // Kind-0 profile
        {
            id: 'e5', kind: 0, pubkey: PK_ALICE, created_at: 80,
            tags: [], content: JSON.stringify({ name: 'alice_inv' })
        }
    ]);

    const found = await queryCircleForUrl(PRESS_URL);
    const ids = new Set(found.events.map((e) => e.id));
    assert.ok(ids.has('e1'), 'URL-matched 30040 claim found');
    assert.ok(ids.has('e3'), 'Hop-2 coordinate-joined 30055 contradiction found');
    assert.ok(ids.has('e2'), 'Hop-2 paired 30040 court claim on different URL found');
    assert.ok(ids.has('e4'), 'Hop-2 hash-joined 30068 CaseBrief found');
    assert.equal(found.profiles[PK_ALICE].name, 'alice_inv');
});

test('indexRowForEvent canonicalizes YouTube short/youtu.be URLs into canonical watch URL index key', () => {
    const row = indexRowForEvent({
        id: 'yt1', kind: 30040, pubkey: PK_ALICE, created_at: 100,
        tags: [['d', 'yt-c1'], ['r', 'https://youtu.be/dQw4w9WgXcQ?t=42']],
        content: '{}'
    });
    assert.ok(row.urls.includes('https://www.youtube.com/watch?v=dQw4w9WgXcQ'));
});

test('Tier 1 relay-pull builds two-hop filters including paired counterpart 30040 #d fetch and executes end-to-end', async () => {
    const pressCoord = `30040:${PK_ALICE}:claim-press`;
    const courtCoord = `30040:${PK_BOB}:claim-court`;

    const hop1 = buildUrlLookupFilters([PRESS_URL], { authors: [PK_ALICE] });
    assert.equal(hop1.length, 2);
    assert.deepEqual(hop1[0]['#r'], [PRESS_URL]);
    assert.deepEqual(hop1[1]['#i'], [PRESS_URL]);

    const hop1Events = [
        {
            id: 'h1_c', kind: 30040, pubkey: PK_ALICE, created_at: 100,
            tags: [['d', 'claim-press'], ['r', PRESS_URL], ['x', HASH_DOC]], content: '{}'
        },
        {
            id: 'h1_l', kind: 30055, pubkey: PK_ALICE, created_at: 105,
            tags: [['d', 'l1'], ['a', pressCoord], ['a', courtCoord], ['rel', 'contradicts'], ['r', PRESS_URL]], content: '{}'
        }
    ];
    const hop2 = buildGraphJoinFilters(hop1Events, { authors: [PK_ALICE] });
    assert.ok(hop2.some((f) => f['#x'] && f['#x'].includes(HASH_DOC)), 'queries #x hash');
    assert.ok(hop2.some((f) => f['#a'] && f['#a'].includes(pressCoord)), 'queries #a claim coord');
    assert.ok(hop2.some((f) => f.kinds.includes(30040) && f['#d'] && f['#d'].includes('claim-court') && f.authors.includes(PK_BOB)),
        'fetches paired counterpart 30040 claim');
    assert.ok(hop2.some((f) => f.kinds.includes(0)), 'fetches kind-0 profiles');

    // End-to-end pullPageFromRelays
    const pulled = await pullPageFromRelays({
        url: PRESS_URL,
        ring: 'network',
        followEntries: [{ pubkey: PK_ALICE }],
        configuredRelays: ['wss://relay.example.com'],
        queryRelays: async (filter) => {
            if (filter['#r']) return { events: hop1Events, relaysAnswered: 2, relaysFailed: 0 };
            if (filter['#d'] && filter['#d'].includes('claim-court')) {
                return {
                    events: [{
                        id: 'h2_court', kind: 30040, pubkey: PK_BOB, created_at: 50,
                        tags: [['d', 'claim-court'], ['r', COURT_URL]], content: '{}'
                    }],
                    relaysAnswered: 2, relaysFailed: 0
                };
            }
            if (filter.kinds.includes(0)) {
                return {
                    events: [{ id: 'p0', kind: 0, pubkey: PK_ALICE, created_at: 10, tags: [], content: '{"display_name":"Alice"}' }],
                    relaysAnswered: 2, relaysFailed: 0
                };
            }
            return { events: [], relaysAnswered: 2, relaysFailed: 0 };
        }
    });

    assert.equal(pulled.relaysAnswered, 2);
    assert.ok(pulled.events.some((e) => e.id === 'h2_court'), 'counterpart claim returned by two-hop pull');
    assert.equal(pulled.profiles[PK_ALICE].display_name, 'Alice');
});

test('SECURITY GUARD (Tier 2): isSafeForLiveDiscovery admits public HTTPS only and rejects private/LAN/HTTP/creds/default+user blocklist', () => {
    assert.equal(isSafeForLiveDiscovery('https://example.com/news/story'), true);
    assert.equal(isSafeForLiveDiscovery('https://www.youtube.com/watch?v=dQw4w9WgXcQ'), true);

    const blocked = [
        'http://example.com/insecure',
        'https://user:pass@example.com/secret',
        'https://localhost/admin',
        'https://localhost./admin',
        'https://127.0.0.1/status',
        'https://192.168.1.50/router',
        'https://10.0.0.1/internal',
        'https://172.16.4.2/intranet',
        'https://169.254.169.254/latest/meta-data',
        'https://[::1]/local',
        'https://intranet.local/doc',
        'https://wiki.internal/secret',
        'https://mail.google.com/mail/u/0/',
        'https://docs.google.com/document/d/123',
        'https://secure.chase.com/account',
        'https://portal.mychart.org/patient'
    ];
    for (const u of blocked) {
        assert.equal(isSafeForLiveDiscovery(u), false, `should block ${u}`);
    }

    // Custom user blocklist (exact & subdomain)
    assert.equal(isSafeForLiveDiscovery('https://corp.example.org/hr', ['example.org']), false);
    assert.equal(isSafeForLiveDiscovery('https://example.org/hr', ['*.example.org']), false);
});

test('follow-packs.js parses plain npub lines with labels, JSON lists, and NIP-51 kind-30000 follow sets', () => {
    const npubA = Crypto.hexToNpub(PK_ALICE);
    const npubB = Crypto.hexToNpub(PK_BOB);

    // 1. Plain text lines
    const plain = parseFollowPackInput(`# Comment line\n${npubA} CourtWatch\n${PK_BOB}, DocketCheck\nnot-a-key`);
    assert.equal(plain.entries.length, 2);
    assert.equal(plain.entries[0].pubkey, PK_ALICE);
    assert.equal(plain.entries[0].label, 'CourtWatch');
    assert.equal(plain.entries[1].pubkey, PK_BOB);
    assert.equal(plain.entries[1].label, 'DocketCheck');
    assert.deepEqual(plain.invalid, ['not-a-key']);

    // 2. JSON array
    const fromJson = parseFollowPackInput(JSON.stringify([
        { npub: npubA, label: 'Alice', relays: ['wss://relay.example.com', 'https://bad-scheme.example'] }
    ]));
    assert.equal(fromJson.entries.length, 1);
    assert.deepEqual(fromJson.entries[0].relayHints, ['wss://relay.example.com']);

    // 3. NIP-51 kind 30000 event
    const nip51 = parseNip51FollowSetEvent({
        kind: 30000,
        tags: [
            ['d', 'court-investigators'],
            ['title', 'Court Watch Pack'],
            ['p', PK_ALICE, 'wss://relay.example.com', 'CourtWatch'],
            ['p', npubB, '', 'DocketCheck']
        ]
    });
    assert.equal(nip51.title, 'Court Watch Pack');
    assert.equal(nip51.entries.length, 2);
    assert.equal(nip51.entries[0].label, 'CourtWatch');
    assert.deepEqual(nip51.entries[0].relayHints, ['wss://relay.example.com']);

    const viaGeneric = parseFollowPackInput(JSON.stringify({
        kind: 30000,
        tags: [['title', 'Pack'], ['p', PK_ALICE]]
    }));
    assert.equal(viaGeneric.title, 'Pack');
    assert.equal(viaGeneric.entries[0].pubkey, PK_ALICE);
});

test('PR #2 NIP-73 filter parity: #i covers 30023/30040/30062/30072/30073 with fragment-free keys and CIRCLE_SYNC_KINDS includes 30072/30073', () => {
    for (const k of [30023, 30040, 30062, 30072, 30073]) {
        assert.ok(HOP1_NIP73_KINDS.includes(k), `HOP1_NIP73_KINDS must include ${k}`);
        assert.ok(CIRCLE_SYNC_KINDS.includes(k), `CIRCLE_SYNC_KINDS must include ${k}`);
    }
    const filters = buildUrlLookupFilters(['https://example.com/story#:~:text=excerpt'], { authors: [PK_ALICE] });
    assert.equal(filters.length, 2);
    assert.ok(filters[0]['#r'].includes('https://example.com/story#:~:text=excerpt'));
    assert.ok(filters[0]['#r'].includes('https://example.com/story'));
    assert.deepEqual(filters[1]['#i'], ['https://example.com/story'], '#i filter must be strictly fragment-free');
    for (const k of [30023, 30040, 30062, 30072, 30073]) {
        assert.ok(filters[1].kinds.includes(k));
    }

    const claimFilters = buildClaimLookupFilters('https://www.example.com/story?utm_source=x#top');
    assert.equal(claimFilters.length, 2);
    assert.deepEqual(claimFilters[0].kinds, [30040]);
    assert.deepEqual(claimFilters[1].kinds, [30040]);
    assert.ok(claimFilters[1]['#i'].includes('https://www.example.com/story'));
    assert.ok(claimFilters[1]['#i'].includes('https://example.com/story'));
    assert.ok(claimFilters[1]['#i'].every((u) => !u.includes('#')));
});

test('PR #2 Circle Index: indexes fragment-free keys, matches www./fragment variants offline, excludes 30023 outbound r, preserves responds-to', async () => {
    const fragClaim = {
        id: 'ev_frag_idx', kind: 30040, pubkey: PK_ALICE, created_at: 200,
        tags: [['d', 'c_frag'], ['r', 'https://example.com/story#:~:text=excerpt'], ['i', 'https://example.com/story'], ['k', 'web']],
        content: 'Claim with text-fragment r'
    };
    const citingArticle = {
        id: 'ev_outbound_only', kind: 30023, pubkey: PK_ALICE, created_at: 210,
        tags: [
            ['d', 'other_doc'],
            ['r', 'https://other.example.org/roundup'],
            ['r', 'https://example.com/story'],
            ['x', '5'.repeat(64)]
        ],
        content: 'Unrelated article that merely links to story'
    };
    const rebuttalArticle = {
        id: 'ev_rebuttal', kind: 30023, pubkey: PK_ALICE, created_at: 220,
        tags: [
            ['d', 'rebuttal_doc'],
            ['r', 'https://other.example.org/rebuttal'],
            ['responds-to', 'https://example.com/story', 'rebuts']
        ],
        content: 'Explicit rebuttal to story'
    };

    const citingRow = indexRowForEvent(citingArticle);
    assert.equal(citingRow.urls.includes('https://example.com/story'), false, '30023 outbound r must NOT be indexed in byUrl');

    await upsertCircleEvents([fragClaim, citingArticle, rebuttalArticle]);
    const hit = await queryCircleForUrl('https://www.example.com/story?utm_source=feed#top');
    const ids = new Set(hit.events.map((e) => e.id));
    assert.ok(ids.has('ev_frag_idx'), 'fragment-bearing claim found on www. query offline');
    assert.ok(ids.has('ev_rebuttal'), 'responds-to rebuttal still indexed and found');
    assert.equal(ids.has('ev_outbound_only'), false, 'outbound-link-only 30023 must NOT pollute Circle lookup');
});

test('PR #2 safeLiveDiscoveryCandidates gates BOTH base URL and every extra/derived candidate against blocklist', () => {
    assert.deepEqual(safeLiveDiscoveryCandidates('https://mail.google.com/mail/u/0/'), []);
    const cands = safeLiveDiscoveryCandidates('https://example.com/story#frag', ['blocked.example'], {
        extraCandidates: [
            'https://mail.google.com/secret',
            'http://example.com/insecure',
            'https://sub.blocked.example/page',
            'https://127.0.0.1/internal',
            'https://partner.example.org/mirror#section'
        ]
    });
    assert.ok(cands.includes('https://example.com/story'));
    assert.ok(cands.includes('https://www.example.com/story'));
    assert.ok(cands.includes('https://partner.example.org/mirror'));
    assert.equal(cands.some((u) => u.includes('mail.google.com') || u.includes('blocked.example') || u.includes('127.0.0.1') || u.startsWith('http://')), false);
});

test('PR #2 archive reconstruction: queries #r and #i, recovers variant/YouTube captures, dedupes altCount, and rejects outbound-r + synthetic 30023s', async () => {
    const filters = buildArchiveReconstructFilters('https://www.example.com/story?utm_source=ad#sec');
    assert.equal(filters.length, 2);
    assert.ok(filters[0]['#r'].includes('https://www.example.com/story?utm_source=ad#sec'));
    assert.ok(filters[1]['#i'].includes('https://www.example.com/story'));
    assert.ok(filters[1]['#i'].includes('https://example.com/story'));

    const realCapture = await EventBuilder.buildArticleEvent({
        url: 'https://example.com/story?ref=homepage',
        title: 'Authentic Captured Story',
        markdown: 'Original body text.',
        content: 'Original body text.'
    }, [], PK_ALICE);
    realCapture.id = 'ev_real_cap';
    realCapture.created_at = 1730001000;

    const outboundFalsePositive = await EventBuilder.buildArticleEvent({
        url: 'https://other.example.org/roundup',
        title: 'Roundup Linking To Story',
        markdown: 'See [story](https://example.com/story).',
        content: 'See [story](https://example.com/story).',
        links: [{ href: 'https://example.com/story', text: 'story' }]
    }, [], PK_BOB);
    outboundFalsePositive.id = 'ev_outbound_fp';
    outboundFalsePositive.created_at = 1730009000;

    const syntheticBrief = {
        id: 'ev_brief_fp', kind: 30023, pubkey: PK_BOB, created_at: 1730009500,
        tags: [['d', 'xray-brief:c1'], ['t', 'xray-case-brief'], ['r', 'https://example.com/story'], ['i', 'https://example.com/story'], ['title', 'Brief']],
        content: 'Case brief markdown'
    };
    const syntheticEntity = {
        id: 'ev_entity_fp', kind: 30023, pubkey: PK_BOB, created_at: 1730009600,
        tags: [['d', 'xray-entity-page:e1'], ['t', 'xray-entity-page'], ['r', 'https://example.com/story'], ['title', 'Entity']],
        content: 'Entity page markdown'
    };

    // Pass duplicate realCapture (as if returned by both #r and #i) alongside false positives
    const chosen = pickReconstructedArticle(
        [outboundFalsePositive, syntheticBrief, syntheticEntity, realCapture, realCapture],
        'https://www.example.com/story?utm_source=ad#sec',
        EventBuilder.reconstructArticleFromEvent
    );
    assert.ok(chosen, 'must find authentic capture across tracking-param + www. + fragment variance');
    assert.equal(chosen.pick.id, 'ev_real_cap');
    assert.equal(chosen.article.title, 'Authentic Captured Story');
    assert.equal(chosen.altCount, 0, 'duplicate event from #r + #i must NOT inflate altCount');

    // YouTube short-link probe recovers canonical watch capture
    const ytCapture = await EventBuilder.buildArticleEvent({
        url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
        title: 'Captured Talk',
        markdown: 'Transcript body.',
        content: 'Transcript body.'
    }, [], PK_ALICE);
    ytCapture.id = 'ev_yt_cap';
    ytCapture.created_at = 1730002000;
    const ytChosen = pickReconstructedArticle(
        [ytCapture],
        'https://youtu.be/dQw4w9WgXcQ?t=30',
        EventBuilder.reconstructArticleFromEvent
    );
    assert.ok(ytChosen, 'youtu.be probe must recover canonical watch capture');
    assert.equal(ytChosen.pick.id, 'ev_yt_cap');

    // Only false positives -> returns null
    const none = pickReconstructedArticle(
        [outboundFalsePositive, syntheticBrief, syntheticEntity],
        'https://example.com/story',
        EventBuilder.reconstructArticleFromEvent
    );
    assert.equal(none, null, 'outbound-link and synthetic 30023s must NEVER be selected');

    // D4: Deterministic tie-breaking on equal created_at (independent of arrival order)
    const tieA = { ...realCapture, id: '1111_tie', created_at: 1730005000 };
    const tieB = { ...realCapture, id: '9999_tie', created_at: 1730005000 };
    const pickAB = pickReconstructedArticle([tieA, tieB], 'https://example.com/story', EventBuilder.reconstructArticleFromEvent);
    const pickBA = pickReconstructedArticle([tieB, tieA], 'https://example.com/story', EventBuilder.reconstructArticleFromEvent);
    assert.equal(pickAB.pick.id, '1111_tie');
    assert.equal(pickBA.pick.id, '1111_tie', 'equal-timestamp tie-break must be order-independent');
});

test('P0 SECURITY (B1 + D2): archive wrappers around blocked/private URLs, IDN Unicode domains, and trailing-dot blocklist entries are rejected', () => {
    // Wayback wrapper around Google Docs / localhost / private IP must fail BOTH wrapper and original
    const wbDocs = 'https://web.archive.org/web/20250101000000/https://docs.google.com/document/d/secret123';
    const wbLocal = 'https://web.archive.org/web/20250101000000/https://localhost/admin';
    const wbPublic = 'https://web.archive.org/web/20250101000000/https://example.com/public-story';
    assert.equal(isSafeForLiveDiscovery(wbDocs), false, 'Wayback wrapping Google Docs must be blocked');
    assert.equal(isSafeForLiveDiscovery(wbLocal), false, 'Wayback wrapping localhost must be blocked');
    assert.equal(isSafeForLiveDiscovery(wbPublic), true, 'Wayback wrapping public HTTPS stays allowed');
    assert.deepEqual(safeLiveDiscoveryCandidates(wbDocs), [], 'safeLiveDiscoveryCandidates must return empty for unsafe wrapper');
    const viaExtra = safeLiveDiscoveryCandidates('https://example.com/story', [], { extraCandidates: [wbDocs] });
    assert.equal(viaExtra.some((u) => u.includes('docs.google.com') || u.includes('web.archive.org')), false);

    // D2: Unicode IDN & trailing DNS dot normalization
    assert.equal(isSafeForLiveDiscovery('https://bücher.example/private', ['bücher.example']), false, 'Unicode IDN exact block');
    assert.equal(isSafeForLiveDiscovery('https://sub.bücher.example/private', ['*.bücher.example.']), false, 'Unicode IDN wildcard + trailing dot');
    assert.equal(isSafeForLiveDiscovery('https://example.org/private', ['example.org.']), false, 'trailing DNS dot block');
});

test('P0 (B2 + D5): Hop-2 never harvests x-hash from citing or rebuttal 30023s; Circle preserves rebuttals without hash contamination; partial filter rejection survives', async () => {
    const targetUrl = 'https://example.com/target-b';
    const otherHash = '5'.repeat(64);
    const rebutHash = '6'.repeat(64);

    // 1. Relay pull: Hop 1 returns a citing 30023 (outbound r) AND a rebuttal 30023 (responds-to) + one valid filter while sibling rejects (D5)
    const citingEv = {
        id: 'ev_cit_a', kind: 30023, pubkey: PK_ALICE, created_at: 200,
        tags: [['d', 'doc_a'], ['r', 'https://other.example.org/a'], ['r', targetUrl], ['x', otherHash]],
        content: 'Article A citing B'
    };
    const rebutEv = {
        id: 'ev_reb_r', kind: 30023, pubkey: PK_ALICE, created_at: 210,
        tags: [['d', 'doc_r'], ['r', 'https://other.example.org/rebut'], ['responds-to', targetUrl, 'rebuts'], ['x', rebutHash]],
        content: 'Rebuttal to B'
    };
    const seenHop2Hashes = [];
    const pulled = await pullPageFromRelays({
        url: targetUrl,
        ring: 'everyone',
        configuredRelays: ['wss://relay.example.com'],
        queryRelays: async (filter) => {
            if (filter['#x']) seenHop2Hashes.push(...filter['#x']);
            if (filter['#i']) throw new Error('simulated single-filter relay failure');
            if (filter['#r']) return { events: [citingEv, rebutEv], relaysAnswered: 1, relaysFailed: 0 };
            return { events: [], relaysAnswered: 1, relaysFailed: 0 };
        }
    });
    assert.deepEqual(seenHop2Hashes, [], 'Hop-2 must NEVER query #x hashes of citing or rebuttal 30023s');
    assert.ok(pulled.events.some((e) => e.id === 'ev_reb_r'), 'surviving #r filter results preserved when #i filter rejects (D5)');

    // 2. Circle Index: rebuttal 30023 stays discoverable without pulling its unrelated 30070 extraction via #x
    const rebutExtraction = {
        id: 'ev_ext_rebut', kind: 30070, pubkey: PK_ALICE, created_at: 220,
        tags: [['d', `xray-extraction:${rebutHash}`], ['x', rebutHash], ['r', 'https://other.example.org/rebut']],
        content: JSON.stringify({ article_hash: rebutHash, article_url: 'https://other.example.org/rebut', assertions: [{ quote: 'rebuttal quote', status: 'unreviewed' }] })
    };
    await upsertCircleEvents([rebutEv, rebutExtraction]);
    const circleHit = await queryCircleForUrl(targetUrl);
    const hitIds = new Set(circleHit.events.map((e) => e.id));
    assert.ok(hitIds.has('ev_reb_r'), 'rebuttal 30023 still returned by Circle Index');
    assert.equal(hitIds.has('ev_ext_rebut'), false, 'rebuttal x-hash must NOT pull rebuttal 30070 into target page');
});

test('P0 (D1): Circle Index DB upgrade v1 -> v2 purges stale citation-polluted v1 rows and resets sync cursor', async () => {
    const { CONTEXT_INDEX_DB, CONTEXT_INDEX_DB_VERSION, openContextIndexDb } = await import('../src/shared/context/circle-index.js');
    assert.equal(CONTEXT_INDEX_DB_VERSION, 2);

    // Tear down any v2 DB and construct a legacy v1 DB with a stale citation-polluted row + sync cursor
    _resetCircleIndexForTests();
    await new Promise((res, rej) => {
        const del = globalThis.indexedDB.deleteDatabase(CONTEXT_INDEX_DB);
        del.onsuccess = () => res();
        del.onerror = () => rej(del.error);
    });
    const v1Db = await new Promise((res, rej) => {
        const open = globalThis.indexedDB.open(CONTEXT_INDEX_DB, 1);
        open.onupgradeneeded = () => {
            const db = open.result;
            const store = db.createObjectStore('events', { keyPath: 'key' });
            store.createIndex('byUrl', 'urls', { unique: false, multiEntry: true });
            store.createIndex('byHash', 'hashes', { unique: false, multiEntry: true });
            store.createIndex('byCoord', 'coords', { unique: false, multiEntry: true });
            store.createIndex('byEntity', 'entities', { unique: false, multiEntry: true });
            store.createIndex('byAuthor', 'pubkey', { unique: false });
            db.createObjectStore('profiles', { keyPath: 'pubkey' });
            db.createObjectStore('meta', { keyPath: 'id' });
        };
        open.onsuccess = () => res(open.result);
        open.onerror = () => rej(open.error);
    });
    await new Promise((res, rej) => {
        const tx = v1Db.transaction(['events', 'meta'], 'readwrite');
        tx.objectStore('events').put({
            key: `30023:${PK_ALICE}:stale_v1`,
            id: 'ev_stale_v1', kind: 30023, pubkey: PK_ALICE, created_at: 100,
            urls: ['https://other.example.org/a', 'https://example.com/polluted-target'],
            hashes: ['4'.repeat(64)], coords: [], entities: [],
            event: { id: 'ev_stale_v1', kind: 30023, pubkey: PK_ALICE, tags: [['d', 'stale_v1'], ['r', 'https://other.example.org/a'], ['r', 'https://example.com/polluted-target']] }
        });
        tx.objectStore('meta').put({ id: 'sync', lastSyncedAt: 1730000000, authorCount: 1 });
        tx.oncomplete = () => res();
        tx.onerror = () => rej(tx.error);
    });
    v1Db.close();

    // Opening with v2 must purge stale v1 rows and reset sync cursor
    await openContextIndexDb();
    const hit = await queryCircleForUrl('https://example.com/polluted-target');
    assert.equal(hit.events.length, 0, 'v1->v2 upgrade must purge stale citation-polluted row');
    const meta = await getCircleMeta();
    assert.equal(meta.lastSyncedAt, 0, 'v1->v2 upgrade must reset sync cursor for 30072/30073 backfill');
});


