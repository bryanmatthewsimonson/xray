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
    CONTEXT_INDEX_DB,
    CONTEXT_INDEX_DB_VERSION,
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
    isArticleSnapshotOfUrls,
    buildUrlLookupFilters,
    buildGraphJoinFilters,
    pullPageFromRelays,
    buildArchiveReconstructFilters,
    pickReconstructedArticle,
    buildClaimLookupFilters,
    filterClaimsForPage,
    mergeRelayQueryResponses,
    isImportedDocumentUrl
} = await import('../src/shared/context/relay-pull.js');
const { discoveryUrlCandidates } = await import('../src/shared/context/anchor-resolve.js');
const { EventBuilder } = await import('../src/shared/event-builder.js');
const { parseQuestionEvent, parseQuoteEvent } = await import('../src/shared/atom-builders.js');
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
    const hop2 = buildGraphJoinFilters(hop1Events, { authors: [PK_ALICE], urlCandidates: [PRESS_URL] });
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

test('PR #2a P0 SECURITY (B1 + D2): blocks encoded query wrappers, AMP, 8-digit archive.ph, exhausted nesting, blocked alias expansion, and IDN/trailing-dot rules while admitting public mirrors', () => {
    const blockedUrls = [
        'https://12ft.io/proxy?q=https%3A%2F%2Flocalhost%2Fsample',
        'https://12ft.io/proxy?q=https%3A%2F%2F%5B%3A%3A1%5D%2Fsample',
        'https://12ft.io/proxy?q=',
        'https://12ft.io/https%3A%2F%2Flocalhost%2Fsample',
        'https://example-com.cdn.ampproject.org/c/s/localhost/secret',
        'https://example-com.cdn.ampproject.org/c/example.com/insecure-http',
        'https://archive.ph/20250101/https://localhost/admin',
        'https://web.archive.org/web/20250101000000/https://docs.google.com/document/d/secret',
        'https://web.archive.org/web/20250101000000/https://localhost/admin',
        'https://webcache.googleusercontent.com/search?q=cache:docs.google.com/document/d/1',
        // Four nested Wayback wrappers exceed MAX_WRAPPER_DEPTH and MUST fail closed
        'https://web.archive.org/web/20250101/https://web.archive.org/web/20250102/https://web.archive.org/web/20250103/https://web.archive.org/web/20250104/https://example.com/deep'
    ];
    for (const u of blockedUrls) {
        assert.equal(isSafeForLiveDiscovery(u), false, `Tier 2 gate must reject ${u}`);
        assert.deepEqual(safeLiveDiscoveryCandidates(u), [], `safeLiveDiscoveryCandidates must return [] for ${u}`);
    }

    // Public mirror & direct controls stay green
    for (const allowed of [
        'https://web.archive.org/web/20250101000000/https://example.com/public-story',
        'https://archive.ph/AbC12',
        'https://12ft.io/proxy?q=https%3A%2F%2Fexample.com%2Farticle',
        'https://ghostarchive.org/varchive/dQw4w9WgXcQ'
    ]) {
        assert.equal(isSafeForLiveDiscovery(allowed), true, `public mirror control must remain allowed: ${allowed}`);
    }

    // Blocked raw alias MUST NOT expand to unblocked apex (`www.private.example` blocked -> never emit `private.example`)
    const fromBlockedAlias = safeLiveDiscoveryCandidates('https://example.com/public', ['www.private.example'], {
        rawAliases: ['https://www.private.example/sample', 'https://partner.example.org/mirror#sec']
    });
    assert.ok(fromBlockedAlias.includes('https://example.com/public'));
    assert.ok(fromBlockedAlias.includes('https://partner.example.org/mirror'));
    assert.equal(fromBlockedAlias.some((u) => u.includes('private.example')), false, 'blocked www. alias must NOT expand to unblocked apex');

    // D2: Unicode IDN & trailing DNS dot normalization
    assert.equal(isSafeForLiveDiscovery('https://bücher.example/private', ['bücher.example']), false);
    assert.equal(isSafeForLiveDiscovery('https://sub.bücher.example/private', ['*.bücher.example.']), false);
    assert.equal(isSafeForLiveDiscovery('https://example.org/private', ['example.org.']), false);
});

test('PR #2a P1 (B5): exact publisher YouTube wire i tag round-trips through discoveryUrlCandidates and buildUrlLookupFilters', async () => {
    const rawYt = 'https://youtu.be/abcdef12345?t=95';
    const artEv = await EventBuilder.buildArticleEvent({
        url: rawYt,
        title: 'YouTube Talk',
        markdown: 'Body text',
        content: 'Body text'
    }, [], PK_ALICE);
    const wireWebI = artEv.tags.find((t) => t[0] === 'i' && /^https?:\/\//.test(t[1] || ''))[1];
    assert.equal(wireWebI, rawYt, 'publisher emits exact fragment-free YouTube short URL in i');

    const filters = buildUrlLookupFilters(discoveryUrlCandidates(rawYt));
    assert.equal(filters.length, 2);
    for (const k of [30023, 30040, 30062, 30072, 30073]) {
        assert.ok(HOP1_NIP73_KINDS.includes(k));
        assert.ok(filters[1].kinds.includes(k));
    }
    assert.ok(filters[1]['#i'].includes(wireWebI), '#i filter must include exact publisher YouTube wire i');
    assert.ok(filters[1]['#i'].includes('https://www.youtube.com/watch?v=abcdef12345'), '#i filter must also include canonical watch URL');
    assert.ok(filters[1]['#i'].every((u) => !u.includes('#')), '#i filter must be strictly fragment-free');
});

test('PR #2a P0 (B2 + Hop-2 overfetch + D5): conflicting r/i, outbound-link 30023, rebuttal 30023, synthetic 30023, and non-atom kinds never seed Hop-2 #x; partial filter rejection survives', async () => {
    const targetUrl = 'https://example.com/target-b';
    const otherUrl = 'https://other.example.org/article-a';
    const targetSet = new Set(discoveryUrlCandidates(targetUrl));

    // Real outbound-link 30023 built with `links[].url` (verify secondary r tag is actually emitted!)
    const citingEv = await EventBuilder.buildArticleEvent({
        url: otherUrl,
        title: 'Roundup Citing Target',
        markdown: 'See link.',
        content: 'See link.',
        links: [{ url: targetUrl, title: 'Target' }]
    }, [], PK_ALICE);
    citingEv.id = 'ev_citing_real';
    assert.ok(citingEv.tags.filter((t) => t[0] === 'r').some((t) => t[1] === targetUrl), 'sanity: builder emitted secondary outbound r tag');
    assert.equal(isArticleSnapshotOfUrls(citingEv, targetSet), false, 'outbound-link 30023 must NOT match as snapshot');

    const conflictHash = '5'.repeat(64);
    const overfetchHash = '6'.repeat(64);
    const validHash = '7'.repeat(64);

    const conflicting30023 = {
        id: 'ev_conflict_30023', kind: 30023, pubkey: PK_ALICE, created_at: 200,
        tags: [['d', 'a'], ['r', otherUrl], ['i', targetUrl], ['x', conflictHash]],
        content: 'Body of A'
    };
    const conflicting30040 = {
        id: 'ev_conflict_30040', kind: 30040, pubkey: PK_ALICE, created_at: 201,
        tags: [['d', 'c_a'], ['r', otherUrl], ['i', targetUrl], ['x', conflictHash]],
        content: 'Claim of A'
    };
    const rebut30023 = {
        id: 'ev_rebut', kind: 30023, pubkey: PK_ALICE, created_at: 202,
        tags: [['d', 'reb'], ['r', otherUrl], ['responds-to', targetUrl, 'rebuts'], ['x', overfetchHash]],
        content: 'Rebuttal'
    };
    const synthetic30023 = {
        id: 'ev_synth', kind: 30023, pubkey: PK_ALICE, created_at: 203,
        tags: [['d', 'xray-brief:1'], ['t', 'xray-case-brief'], ['r', targetUrl], ['x', overfetchHash]],
        content: 'Brief'
    };
    // Non-article-seeding kinds carrying raw `x` must NOT trigger extra Hop-2 `#x` overfetch
    const link30055 = {
        id: 'ev_55', kind: 30055, pubkey: PK_ALICE, created_at: 204,
        tags: [['d', 'l1'], ['r', targetUrl], ['r', otherUrl], ['x', overfetchHash]],
        content: '{}'
    };
    const finding30062 = {
        id: 'ev_62', kind: 30062, pubkey: PK_ALICE, created_at: 205,
        tags: [['d', 'f1'], ['r', targetUrl], ['maneuver', 'evasion'], ['x', overfetchHash]],
        content: 'Note'
    };
    const audit30056 = {
        id: 'ev_56', kind: 30056, pubkey: PK_ALICE, created_at: 206,
        tags: [['d', 'a1'], ['r', targetUrl], ['x', overfetchHash]],
        content: '{}'
    };
    const validClaim30040 = {
        id: 'ev_valid_claim', kind: 30040, pubkey: PK_ALICE, created_at: 207,
        tags: [['d', 'c_target'], ['r', targetUrl], ['x', validHash]],
        content: 'Valid target claim'
    };

    const seenHop2Hashes = [];
    const pulled = await pullPageFromRelays({
        url: targetUrl,
        ring: 'everyone',
        configuredRelays: ['wss://relay.example.com'],
        queryRelays: async (filter) => {
            if (filter['#x']) seenHop2Hashes.push(...filter['#x']);
            if (filter['#i']) throw new Error('simulated single-filter rejection');
            if (filter['#r']) {
                return {
                    events: [citingEv, conflicting30023, conflicting30040, rebut30023, synthetic30023, link30055, finding30062, audit30056, validClaim30040],
                    relaysAnswered: 1,
                    relaysFailed: 0
                };
            }
            return { events: [], relaysAnswered: 1, relaysFailed: 0 };
        }
    });
    assert.deepEqual(seenHop2Hashes, [validHash], 'ONLY verified page-matched snapshot/atom hashes may seed Hop-2 #x');
    assert.ok(pulled.events.some((e) => e.id === 'ev_valid_claim'), 'surviving filter preserved when sibling filter rejects (D5)');
    assert.ok(pulled.relaysAnswered + pulled.relaysFailed <= 1, 'one relay cannot count as two distinct relays after partial rejection');
});

test('PR #2a P0/P1 review fixes: trailing DNS dots on mirrors, duplicate q params, blocked YouTube watch host, empty candidates stop, single-x & dedupe Hop-2 budgeting', async () => {
    const page = 'https://example.com/story';
    const other = 'https://other.example.org/other';
    const ytShort = 'https://youtu.be/abcdef12345?t=95';
    const ytWatch = 'https://www.youtube.com/watch?v=abcdef12345';

    // P0 #2: Trailing DNS dots on ALL 6 mirror families still inspect and block unsafe targets
    const trailingDotBlocked = [
        ['https://12ft.io./proxy?q=https%3A%2F%2Flocalhost%2Fsample', []],
        ['https://web.archive.org./web/20250101/https://docs.google.com/file', []],
        ['https://archive.ph./20251111/https://localhost/sample', []],
        ['https://example-com.cdn.ampproject.org./c/s/localhost/sample', []],
        ['https://webcache.googleusercontent.com./search?q=cache:docs.google.com/sample', []],
        ['https://ghostarchive.org./varchive/abcdef12345', ['youtube.com']]
    ];
    for (const [u, bl] of trailingDotBlocked) {
        assert.equal(isSafeForLiveDiscovery(u, bl), false, `trailing-dot mirror MUST be blocked: ${u}`);
        assert.deepEqual(safeLiveDiscoveryCandidates(u, bl), [], `trailing-dot mirror emits zero candidates: ${u}`);
    }

    // P0 #3: Duplicate q params on 12ft & Google Cache fail closed in BOTH parameter orders
    const dupQBlocked = [
        'https://12ft.io/proxy?q=https%3A%2F%2Fexample.com%2Fp&q=https%3A%2F%2Flocalhost%2Fsample',
        'https://12ft.io/proxy?q=https%3A%2F%2Flocalhost%2Fsample&q=https%3A%2F%2Fexample.com%2Fp',
        'https://webcache.googleusercontent.com/search?q=cache:example.com/news&q=cache:localhost/sample',
        'https://webcache.googleusercontent.com/search?q=cache:localhost/sample&q=cache:example.com/news'
    ];
    for (const u of dupQBlocked) {
        assert.equal(isSafeForLiveDiscovery(u), false, `duplicate q param MUST fail closed: ${u}`);
        assert.deepEqual(safeLiveDiscoveryCandidates(u), []);
    }

    // P0 #1: Blocked youtube.com + allowed youtu.be alias NEVER re-injects watch URL; empty [] is stop signal
    const approved = safeLiveDiscoveryCandidates(page, ['youtube.com'], { rawAliases: [ytShort] });
    assert.ok(approved.includes(ytShort) && !approved.includes(ytWatch));
    const sentUrls = [];
    await pullPageFromRelays({
        url: page,
        urlCandidates: approved,
        ring: 'everyone',
        configuredRelays: ['wss://relay.example.com'],
        queryRelays: async (f) => { sentUrls.push(...(f['#r'] || []), ...(f['#i'] || [])); return { events: [], relaysAnswered: 1, relaysFailed: 0 }; }
    });
    assert.equal(sentUrls.includes(ytWatch), false, 'buildUrlLookupFilters MUST NOT re-add blocked YouTube watch URL');

    const blockedSent = [];
    await pullPageFromRelays({
        url: 'https://docs.google.com/document/d/secret',
        urlCandidates: [],
        ring: 'everyone',
        configuredRelays: ['wss://relay.example.com'],
        queryRelays: async (f) => { blockedSent.push(f); return { events: [], relaysAnswered: 1, relaysFailed: 0 }; }
    });
    assert.equal(blockedSent.length, 0, 'explicitly empty urlCandidates: [] must transmit zero filters');

    // P1: Hop-2 dedupes superseded versions, takes single primary x per source (no budget crowding), and gates 30023 when urlCandidates omitted
    const h1 = 'a'.repeat(64);
    const h2 = 'c'.repeat(64);
    const hOld = 'd'.repeat(64);
    const extraXs = Array.from({ length: 19 }, (_, i) => ['x', (i + 1).toString(16).padStart(64, '0')]);
    const oldClaim = { id: 'old_c', kind: 30040, pubkey: PK_ALICE, created_at: 1, tags: [['d', 'same'], ['r', page], ['x', hOld]], content: 'old' };
    const newClaim = { id: 'new_c', kind: 30040, pubkey: PK_ALICE, created_at: 2, tags: [['d', 'same'], ['i', page], ['x', h1]], content: 'new' };
    const spammyQ = { id: 'spam_q', kind: 30072, pubkey: PK_ALICE, created_at: 3, tags: [['d', 'q1'], ['r', page], ['x', h1], ...extraXs], content: '{}' };
    const validQt = { id: 'ok_qt', kind: 30073, pubkey: PK_ALICE, created_at: 4, tags: [['d', 'qt1'], ['r', page], ['x', h2]], content: '{}' };
    const hop2Hashes = buildGraphJoinFilters([oldClaim, newClaim, spammyQ, validQt], { urlCandidates: [page] })
        .flatMap((f) => f['#x'] || []);
    assert.deepEqual(hop2Hashes, [h1, h2], 'superseded hashes and secondary x tags excluded; second source hash preserved');

    const unverified30023 = { id: 'u23', kind: 30023, pubkey: PK_ALICE, created_at: 5, tags: [['d', 'u'], ['r', other], ['r', page], ['x', hOld]], content: 'x' };
    assert.deepEqual(
        buildGraphJoinFilters([unverified30023], { knownHashes: [h1] }).flatMap((f) => f['#x'] || []),
        [h1],
        'standalone buildGraphJoinFilters without urlCandidates keeps only explicitly knownHashes for 30023'
    );
});

test('PR #517 Round 2 regressions: mirror text-fragment suppression, Hop-2 edge guards, and partial relay failure accounting', async () => {
    const page = 'https://example.com/story';
    const h1 = 'a'.repeat(64);
    const h2 = 'c'.repeat(64);

    // 1. Encoded W3C text-fragment selections never survive inside serialized mirror wrappers
    const selection = `${page}#:~:text=PRIVATE-SELECTION`;
    const wrappedVariants = [
        selection,
        `https://12ft.io./proxy?q=${encodeURIComponent(selection)}`,
        `https://webcache.googleusercontent.com./search?q=cache:${encodeURIComponent(selection)}`,
        `https://web.archive.org./web/20250101/${encodeURIComponent(selection)}`
    ];
    for (const u of wrappedVariants) {
        const cands = safeLiveDiscoveryCandidates(u);
        assert.deepEqual(cands.filter((s) => s.includes('PRIVATE-SELECTION')), [], `selection leaked for ${u}`);
        assert.ok(cands.includes(page), `clean original preserved for ${u}`);
    }

    // 2. Equal-time replaceable versions pick deterministic lowest event id independent of input order
    const atom = (kind, hash = h1, id = '1'.repeat(64)) => ({
        id, pubkey: PK_ALICE, kind, created_at: 99,
        tags: [['d', 'item'], ['i', page], ['x', hash]],
        content: JSON.stringify({ verbatim: 'Sample text' })
    });
    const a = atom(30040, h1, '1'.repeat(64));
    const b = atom(30040, h2, '2'.repeat(64));
    const hashes = (evs, opts = { urlCandidates: [page] }) => buildGraphJoinFilters(evs, opts).flatMap((f) => f['#x'] || []);
    assert.deepEqual([hashes([a, b]), hashes([b, a])], [[h1], [h1]], 'equal-time tie chooses lowest event id');

    // 3. Omitted page context refuses atom hashes (30040/30072/30073) and keeps only explicit knownHashes
    assert.deepEqual(
        hashes([atom(30040), atom(30072), atom(30073)], { knownHashes: [h2] }),
        [h2],
        'omitted urlCandidates cannot implicitly vouch for atom hashes'
    );

    // 4. Invalid first x tag aligns between buildGraphJoinFilters and 30072/30073 parsers
    for (const [kind, parse] of [[30072, parseQuestionEvent], [30073, parseQuoteEvent]]) {
        const ev = atom(kind);
        ev.tags.unshift(['x', 'invalid']);
        const parsed = parse(ev);
        assert.ok(parsed);
        assert.deepEqual(hashes([ev]), [parsed.article_hash].filter(Boolean));
    }

    // 5. Partial filter failure preserves answering relay count; all-failed reports outage
    const runPull = async (rejectKey, event = null) => pullPageFromRelays({
        url: page,
        urlCandidates: [page],
        ring: 'everyone',
        configuredRelays: ['wss://relay.example.com'],
        queryRelays: async (f, relays) => {
            if (rejectKey && f[rejectKey]) throw new Error('filter rejected');
            return { events: f['#i'] && event ? [event] : [], relaysAnswered: relays.length, relaysFailed: 0 };
        }
    });
    for (const fail of ['#r', '#x', 'authors']) {
        const res = await runPull(fail, atom(30040));
        assert.equal(res.events.length, 1);
        assert.deepEqual([res.relaysAnswered, res.relaysFailed, res.filterFailures], [1, 0, 1], `partial failure on ${fail}`);
    }
    const outage = await runPull('kinds');
    assert.deepEqual([outage.relaysAnswered, outage.relaysFailed, outage.filterFailures, outage.events.length], [0, 1, 2, 0]);
    const ok = await runPull(null, atom(30040));
    assert.deepEqual([ok.relaysAnswered, ok.relaysFailed, ok.filterFailures, ok.events.length], [1, 0, 0, 1]);
});

test('Mirror cleanup precedes URL expansion and preserves ordinary path and query data', () => {
    const base = 'https://web.archive.org/web/20250101/';
    const proxy = 'https://12ft.io/proxy?q=';
    const original = PRESS_URL + '?section=science';
    const mixed = base + original + '%23:~:text=SAMPLE-SELECTION';
    const nested = proxy + encodeURIComponent(mixed);
    for (const urls of [
        safeLiveDiscoveryCandidates(nested),
        safeLiveDiscoveryCandidates(COURT_URL, [], { rawAliases: [mixed] }),
        safeLiveDiscoveryCandidates(COURT_URL, [], { extraCandidates: [mixed] }),
        safeLiveDiscoveryCandidates('https://web.archive.org/', [], { canonicalHref: mixed })
    ]) {
        assert.ok(urls.includes(original), JSON.stringify(urls));
        assert.ok(!urls.some(u => u.includes('SAMPLE-SELECTION')));
    }
    assert.deepEqual(safeLiveDiscoveryCandidates(nested, ['example.com']), []);
    for (const tail of ['/issue%2312', '?tag=%23node']) {
        const target = PRESS_URL + tail;
        assert.ok(safeLiveDiscoveryCandidates(base + target).includes(target));
    }
    const direct = PRESS_URL + '%23%3A~%3Atext%3Dliteral';
    assert.ok(safeLiveDiscoveryCandidates(direct).includes(direct), 'direct URL path is literal');
});

test('PR #517 Round 4 regressions (F1-F4): combined/multi-directive fragments, unsorted query preservation, ordinary %23 mirror retention, and strict blocklist validation', () => {
    const wayback = 'https://web.archive.org/web/20250101/';
    const today = 'https://archive.ph/newest/';
    const proxy = 'https://12ft.io/proxy?q=';

    // F1: Combined element+text and multi-directive W3C fragments encoded after plain mirror targets never leak
    const f1Cases = [
        wayback + PRESS_URL + encodeURIComponent('#section:~:text=SAMPLE-SELECTION'),
        today + PRESS_URL + encodeURIComponent('#section:~:text=SAMPLE-SELECTION'),
        'https://12ft.io/' + PRESS_URL + encodeURIComponent('#section:~:text=SAMPLE-SELECTION'),
        wayback + PRESS_URL + encodeURIComponent('#:~:foo=1&text=SAMPLE-SELECTION'),
        proxy + encodeURIComponent(wayback + PRESS_URL + encodeURIComponent('#section:~:text=SAMPLE-SELECTION'))
    ];
    for (const u of f1Cases) {
        const cands = safeLiveDiscoveryCandidates(u);
        const out = buildUrlLookupFilters(cands).flatMap((f) => [...(f['#r'] || []), ...(f['#i'] || [])]);
        assert.ok(out.includes(PRESS_URL), `clean original missing for ${u}`);
        assert.deepEqual(out.filter((s) => s.includes('SAMPLE-SELECTION')), [], `selection leaked for ${u}`);
    }

    // F2: Unsorted content query params (?z=9&a=1) survive directive cleanup across direct, alias, extraCandidates, and same-site canonicalHref
    const expectedNorm = `${PRESS_URL}?a=1&z=9`;
    for (const mirror of [wayback, today]) {
        const mixed = `${mirror}${PRESS_URL}?z=9&a=1%23section:~:text=SAMPLE-SELECTION`;
        const mirrorRoot = new URL('/', mirror).href;
        for (const urls of [
            safeLiveDiscoveryCandidates(mixed),
            safeLiveDiscoveryCandidates(COURT_URL, [], { rawAliases: [mixed] }),
            safeLiveDiscoveryCandidates(COURT_URL, [], { extraCandidates: [mixed] }),
            safeLiveDiscoveryCandidates(mirrorRoot, [], { canonicalHref: mixed })
        ]) {
            assert.ok(urls.includes(expectedNorm), `lost content query param for ${mirror}: ${JSON.stringify(urls)}`);
            assert.ok(!urls.some((s) => s.includes('SAMPLE-SELECTION')));
        }
        // Cross-site canonicalHref carrying mirror fragment is still rejected
        const crossSite = safeLiveDiscoveryCandidates(COURT_URL, [], { canonicalHref: mixed });
        assert.equal(crossSite.includes(expectedNorm), false, 'cross-site canonicalHref must remain rejected');
    }

    // F3 + Round 5: Ordinary %23 path/query data inside a mirror retains mirror capture URL, AND survives before a second encoded directive
    for (const [tail, expectedTail] of [
        ['/issue%2312', '/issue%2312'],
        ['?tag=%23node', '?tag=%23node'],
        ['/issue%2312?note=a:~:b', '/issue%2312?note=a%3A~%3Ab']
    ]) {
        const wrapped = wayback + PRESS_URL + tail;
        const cands = safeLiveDiscoveryCandidates(wrapped);
        assert.ok(cands.includes(PRESS_URL + expectedTail), `original missing for ${tail}: ${JSON.stringify(cands)}`);
        assert.ok(cands.some((u) => u.startsWith(wayback)), `mirror capture URL dropped for ${tail}: ${JSON.stringify(cands)}`);
    }
    const encodedDirective = encodeURIComponent('#:~:text=SAMPLE-SELECTION');
    for (const tail of ['/issue%2312', '?tag=%23node']) {
        const cands = safeLiveDiscoveryCandidates(wayback + PRESS_URL + tail + encodedDirective);
        assert.ok(cands.includes(PRESS_URL + tail), `literal %23 before directive truncated for ${tail}: ${JSON.stringify(cands)}`);
        assert.ok(!cands.some((s) => s.includes('SAMPLE-SELECTION')));
    }
    // Persisted normalized mirror alias (query already sorted by recordAlias) retains trailing content params
    const sortedAlias = `${wayback}${PRESS_URL}?a=1${encodedDirective}&z=9`;
    const fromSortedAlias = safeLiveDiscoveryCandidates(COURT_URL, [], { rawAliases: [sortedAlias] });
    assert.ok(fromSortedAlias.includes(`${PRESS_URL}?a=1&z=9`), `sorted alias lost z=9: ${JSON.stringify(fromSortedAlias)}`);
    assert.ok(!fromSortedAlias.some((s) => s.includes('SAMPLE-SELECTION')));

    // Ordering control: raw pre-sort direction separates directive &text= from ordinary preceding ?text=, incl. %74ext=
    const rawDirAfter = `${wayback}${PRESS_URL}?b=2&a=1%23:~:foo=1&text=SAMPLE-SELECTION`;
    const rawDirEncodedKey = `${wayback}${PRESS_URL}?b=2&a=1%23:~:foo=1&%74ext=SAMPLE-SELECTION`;
    const rawContentBefore = `${wayback}${PRESS_URL}?text=SAMPLE-SELECTION&b=2&a=1%23:~:foo=1`;
    assert.ok(safeLiveDiscoveryCandidates(rawDirAfter).every((u) => !u.includes('SAMPLE-SELECTION')));
    assert.ok(safeLiveDiscoveryCandidates(rawDirEncodedKey).every((u) => !u.includes('SAMPLE-SELECTION')));
    assert.ok(safeLiveDiscoveryCandidates(rawContentBefore).includes(`${PRESS_URL}?a=1&b=2&text=SAMPLE-SELECTION`));

    // Persisted alias objects: legacy sorted query-directive fails closed; explicit suppress skips; tampered clean is rejected
    const legacySorted = `${wayback}${PRESS_URL}?text=SAMPLE-SELECTION&z=9%23%3A~%3Afoo%3D1`;
    assert.deepEqual(
        safeLiveDiscoveryCandidates(COURT_URL, [], { rawAliases: [{ raw: legacySorted, clean: null }] }).filter((u) => u.includes('SAMPLE-SELECTION')),
        []
    );
    assert.deepEqual(
        safeLiveDiscoveryCandidates(COURT_URL, [], { rawAliases: [{ raw: legacySorted, clean: '' }] }).filter((u) => u.includes('example.com')),
        []
    );
    assert.deepEqual(
        safeLiveDiscoveryCandidates(COURT_URL, [], { rawAliases: [{ raw: legacySorted, clean: `${PRESS_URL}${encodedDirective}` }] }).filter((u) => u.includes('SAMPLE-SELECTION')),
        []
    );

    // F4 + Round 5: Malformed non-empty blocklist entries (incl. invalid wildcards & Unicode dot) fail closed directly in shared helpers
    for (const bad of [['https://www.example.com'], ['www.example.com/story'], ['*.'], ['...'], ['.example.com'], ['bad host'], ['example.com:8080'], ['*'], ['*example.com'], ['**.example.com'], ['。example.com'], ['example.com..'], null, {}]) {
        assert.equal(isSafeForLiveDiscovery(PRESS_URL, bad), false, `malformed blocklist must fail closed: ${JSON.stringify(bad)}`);
        assert.deepEqual(safeLiveDiscoveryCandidates(PRESS_URL, bad), [], `malformed blocklist must emit []: ${JSON.stringify(bad)}`);
    }
});

test('PR #2b P0/P1 (B4 + v2 rebuild + B2 + B5): v1->v2 upgrade with open v1 handle preserves profiles, offline/partial first sync keeps cursor at 0, and Circle isolates conflicting r/i & outbound citations', async () => {
    assert.equal(CONTEXT_INDEX_DB_VERSION, 4);
    _resetCircleIndexForTests();

    // 1. Delete DB and seed a populated v1 database while keeping a live v1 handle open
    await new Promise((resolve, reject) => {
        const del = globalThis.indexedDB.deleteDatabase(CONTEXT_INDEX_DB);
        del.onsuccess = () => resolve();
        del.onerror = () => reject(del.error);
    });
    const v1Db = await new Promise((resolve, reject) => {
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
        open.onsuccess = () => resolve(open.result);
        open.onerror = () => reject(open.error);
    });
    let v1ClosedOnVersionChange = false;
    v1Db.onversionchange = () => { v1ClosedOnVersionChange = true; v1Db.close(); };

    await new Promise((resolve, reject) => {
        const tx = v1Db.transaction(['events', 'profiles', 'meta'], 'readwrite');
        tx.objectStore('events').put({
            key: `30023:${PK_ALICE}:stale-v1`, id: 'stale_v1', kind: 30023, pubkey: PK_ALICE, created_at: 50,
            urls: ['https://example.org/cited-v1'], hashes: [HASH_DOC], coords: [], entities: [],
            event: { id: 'stale_v1', kind: 30023, pubkey: PK_ALICE, created_at: 50, tags: [['d', 'stale-v1'], ['r', 'https://example.com/other']], content: 'stale' }
        });
        tx.objectStore('profiles').put({ pubkey: PK_ALICE, name: 'alice_kept', display_name: 'Alice Kept', created_at: 50 });
        tx.objectStore('meta').put({ id: 'sync', lastSyncedAt: 1700000000, authorCount: 1, relaysAnswered: 1, relaysFailed: 0 });
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
    });

    // Opening v2 closes v1 handle, purges stale events & meta, and retains profiles
    const metaAfterUpgrade = await getCircleMeta();
    assert.equal(v1ClosedOnVersionChange, true, 'open v1 handle closes cleanly on v2 upgrade');
    assert.equal(metaAfterUpgrade.eventCount, 0, 'stale v1 events purged on v2 upgrade');
    assert.equal(metaAfterUpgrade.lastSyncedAt, 0, 'v1 sync cursor reset on v2 upgrade');

    // 2. B4: First sync after v2 upgrade fails offline (relaysAnswered: 0, relaysFailed: 1) -> cursor MUST stay 0!
    const failedSync = await syncCircleIndex({
        followEntries: [{ pubkey: PK_ALICE }],
        configuredRelays: ['wss://dead.example.com'],
        since: metaAfterUpgrade.lastSyncedAt,
        queryRelays: async () => ({ events: [], relaysAnswered: 0, relaysFailed: 1 })
    });
    assert.equal(failedSync.ok, false);
    assert.equal(failedSync.lastSyncedAt, 0, 'offline sync must NOT advance lastSyncedAt');
    assert.ok(failedSync.lastAttemptAt > 0, 'lastAttemptAt recorded for throttling');
    const metaAfterFail = await getCircleMeta();
    assert.equal(metaAfterFail.lastSyncedAt, 0);
    assert.ok(metaAfterFail.lastAttemptAt > 0);

    // Partial failure (Filter 0 succeeds, Filter 1 throws) MUST ALSO preserve lastSyncedAt === 0
    const partialFail = await syncCircleIndex({
        followEntries: [{ pubkey: PK_ALICE }],
        configuredRelays: ['wss://relay.example.com'],
        since: metaAfterFail.lastSyncedAt,
        queryRelays: async (filter) => {
            if (filter.kinds.includes(30040)) return { events: [], relaysAnswered: 1, relaysFailed: 0 };
            if (filter.kinds.includes(30072)) throw new Error('second query failed');
            return { events: [], relaysAnswered: 1, relaysFailed: 0 };
        }
    });
    assert.equal(partialFail.ok, false);
    assert.equal((await getCircleMeta()).lastSyncedAt, 0, 'partial event-query failure must NOT advance cursor');

    // 3. Retry incrementally with meta.lastSyncedAt (still 0!) recovers historical 30072/30073 + retains Alice profile
    const targetUrl = 'https://example.org/recovery-target';
    const seenSince = [];
    const histQ = {
        id: 'hist_q', kind: 30072, pubkey: PK_ALICE, created_at: 1600000000,
        tags: [['d', 'hq1'], ['i', targetUrl]], content: JSON.stringify({ verbatim: 'Historical question?' })
    };
    const histQt = {
        id: 'hist_qt', kind: 30073, pubkey: PK_ALICE, created_at: 1600000001,
        tags: [['d', 'hqt1'], ['i', targetUrl]], content: JSON.stringify({ verbatim: 'Historical quote.' })
    };
    const recoveredSync = await syncCircleIndex({
        followEntries: [{ pubkey: PK_ALICE }],
        configuredRelays: ['wss://relay.example.com'],
        since: (await getCircleMeta()).lastSyncedAt,
        queryRelays: async (filter) => {
            seenSince.push(filter.since ?? null);
            if (filter.kinds.includes(30072)) return { events: [histQ, histQt], relaysAnswered: 1, relaysFailed: 0 };
            return { events: [], relaysAnswered: 1, relaysFailed: 0 };
        }
    });
    assert.equal(recoveredSync.ok, true);
    assert.ok(seenSince.every((s) => s === null), 'retry after failed sync queries full history (no since cutoff)');
    assert.ok((await getCircleMeta()).lastSyncedAt > 0, 'cursor advances once both required queries succeed');

    const hitRecovered = await queryCircleForUrl(targetUrl);
    assert.ok(hitRecovered.events.some((e) => e.id === 'hist_q'));
    assert.ok(hitRecovered.events.some((e) => e.id === 'hist_qt'));
    assert.equal(hitRecovered.profiles[PK_ALICE].name, 'alice_kept', 'v1 profile preserved across v2 upgrade');

    // 4. B2 + Hop-2 overfetch + B5 YouTube exact wire match inside Circle Index
    const pageB = 'https://example.org/isolated-b';
    const otherA = 'https://example.com/other-a';
    const leakHash = '9'.repeat(64);
    const citing30023 = await EventBuilder.buildArticleEvent(
        { url: otherA, title: 'Other A', markdown: 'Body A', content: 'Body A', links: [{ url: pageB, text: 'cite B' }] },
        [],
        PK_ALICE
    );
    citing30023.id = 'c_citing_real';
    assert.ok(citing30023.tags.some((t) => t[0] === 'r' && t[1] === pageB), 'fixture emits secondary outbound r tag');
    const conflict30023 = {
        id: 'c_cf_23', kind: 30023, pubkey: PK_ALICE, created_at: 200,
        tags: [['d', 'cf23'], ['r', otherA], ['i', pageB], ['x', leakHash], ['title', 'Other']], content: 'Other'
    };
    const conflict30040 = {
        id: 'c_cf_40', kind: 30040, pubkey: PK_ALICE, created_at: 201,
        tags: [['d', 'cf40'], ['r', otherA], ['i', pageB], ['x', leakHash]], content: 'Other claim'
    };
    const rebuttal30023 = {
        id: 'c_rebut', kind: 30023, pubkey: PK_ALICE, created_at: 202,
        tags: [['d', 'reb'], ['r', otherA], ['responds-to', pageB, 'rebuts'], ['x', leakHash], ['title', 'Rebuttal']], content: 'Rebuttal'
    };
    const leakBrief = {
        id: 'c_leak_brief', kind: 30068, pubkey: PK_ALICE, created_at: 203,
        tags: [['d', 'lb'], ['x', leakHash], ['title', 'Unrelated Brief']], content: '{}'
    };
    const ytWireClaim = {
        id: 'c_yt_exact', kind: 30040, pubkey: PK_ALICE, created_at: 204,
        tags: [['d', 'yt1'], ['i', 'https://youtu.be/abcdef12345?t=95']], content: 'YT claim'
    };
    await upsertCircleEvents([citing30023, conflict30023, conflict30040, rebuttal30023, leakBrief, ytWireClaim]);

    const hitB = await queryCircleForUrl(pageB);
    const idsB = new Set(hitB.events.map((e) => e.id));
    assert.equal(idsB.has(citing30023.id), false, 'outbound citation 30023 must NOT index onto page B');
    assert.equal(idsB.has('c_cf_23'), false, 'conflicting r/i 30023 must NOT index onto page B');
    assert.equal(idsB.has('c_cf_40'), false, 'conflicting r/i 30040 must NOT index onto page B');
    assert.equal(idsB.has('c_leak_brief'), false, 'rebuttal/conflicting hashes must NOT seed Hop-2 byHash');
    assert.equal(idsB.has('c_rebut'), true, 'rebuttal 30023 remains discoverable without seeding its hash');

    // B5: YouTube exact wire URL matches both exact short URL and canonical watch URL
    assert.ok((await queryCircleForUrl('https://youtu.be/abcdef12345?t=95')).events.some((e) => e.id === 'c_yt_exact'));
    assert.ok((await queryCircleForUrl('https://www.youtube.com/watch?v=abcdef12345')).events.some((e) => e.id === 'c_yt_exact'));
});

test('PR #2c P0/P1 (B2 + B5 + D4 + outage): archive reconstruction, Reader claim lookup filters, page isolation, deterministic ties, and relay outage merging', async () => {
    const { CASE_BRIEF_MARKER } = await import('../src/shared/corpus-publish.js');
    const { ENTITY_PAGE_MARKER } = await import('../src/shared/entity-page-publish.js');

    // 1. B5: Both archive & Reader claim filters preserve exact publisher YouTube URL AND canonical watch URL in #i and #r
    const rawYt = 'https://youtu.be/abcdef12345?t=95';
    const archYt = buildArchiveReconstructFilters(rawYt);
    const claimYt = buildClaimLookupFilters(rawYt);
    for (const filters of [archYt, claimYt]) {
        assert.equal(filters.length, 2);
        assert.ok(filters[0]['#r'].includes(rawYt));
        assert.ok(filters[0]['#r'].includes('https://www.youtube.com/watch?v=abcdef12345'));
        assert.ok(filters[1]['#i'].includes(rawYt), '#i must retain exact publisher YouTube wire ID');
        assert.ok(filters[1]['#i'].includes('https://www.youtube.com/watch?v=abcdef12345'), '#i must include canonical watch URL');
        assert.ok(filters[1]['#i'].every((u) => !u.includes('#')));
    }
    const fragFilters = buildClaimLookupFilters('https://example.com/story#:~:text=excerpt');
    assert.ok(fragFilters[1]['#i'].every((u) => !u.includes('#')), '#i strips W3C text fragments');

    // 2. B2 + B3 baseline + D4: pickReconstructedArticle rejects outbound links, conflicting r/i, two conflicting web i, rebuttals, and synthetic 30023s
    const urlA = 'https://example.com/source-a';
    const urlB = 'https://example.org/target-b';
    const citing = await EventBuilder.buildArticleEvent(
        { url: urlA, title: 'Citing A', markdown: 'See B', content: 'See B', links: [{ url: urlB, text: 'B' }] },
        [],
        PK_ALICE
    );
    citing.id = 'arch_citing';
    assert.ok(citing.tags.some((t) => t[0] === 'r' && t[1] === urlB), 'fixture emits secondary outbound r tag');

    const conflictRI = {
        id: 'arch_cf_ri', kind: 30023, pubkey: PK_ALICE, created_at: 500,
        tags: [['d', 'cf-ri'], ['r', urlA], ['i', urlB], ['title', 'Wrong A']], content: 'Wrong body A'
    };
    const twoWebI = {
        id: 'arch_cf_i2', kind: 30023, pubkey: PK_ALICE, created_at: 501,
        tags: [['d', 'cf-i2'], ['i', urlA], ['i', urlB], ['title', 'Wrong I2']], content: 'Wrong body I2'
    };
    const syntheticBrief = {
        id: 'arch_syn_b', kind: 30023, pubkey: PK_ALICE, created_at: 502,
        tags: [['d', 'syn-b'], ['r', urlB], ['t', CASE_BRIEF_MARKER], ['title', 'Brief']], content: 'Brief narrative'
    };
    const syntheticEntity = {
        id: 'arch_syn_e', kind: 30023, pubkey: PK_ALICE, created_at: 503,
        tags: [['d', 'syn-e'], ['r', urlB], ['t', ENTITY_PAGE_MARKER], ['title', 'Entity']], content: 'Entity narrative'
    };
    const rebuttal = {
        id: 'arch_rebut', kind: 30023, pubkey: PK_ALICE, created_at: 504,
        tags: [['d', 'reb'], ['r', urlA], ['responds-to', urlB, 'rebuts'], ['title', 'Rebut']], content: 'Rebuttal'
    };
    assert.equal(
        pickReconstructedArticle([citing, conflictRI, twoWebI, syntheticBrief, syntheticEntity, rebuttal], urlB, EventBuilder.reconstructArticleFromEvent),
        null,
        'NONE of outbound citation, conflicting r/i, dual web i, synthetic brief/entity, or rebuttal may win reconstruction'
    );

    // Genuine i-only (with preceding doi: i) + duplicate delivery + D4 deterministic tie-break on equal created_at
    const validHigh = {
        id: 'ffff_higher_id', kind: 30023, pubkey: PK_BOB, created_at: 600,
        tags: [['d', 'cap-b-2'], ['i', 'doi:10.1234/xyz'], ['i', urlB], ['title', 'Capture Bob']], content: 'Bob body'
    };
    const validLow = {
        id: '0000_lower_id', kind: 30023, pubkey: PK_ALICE, created_at: 600,
        tags: [['d', 'cap-b-1'], ['i', 'doi:10.1234/xyz'], ['i', urlB], ['title', 'Capture Alice']], content: 'Alice body'
    };
    const pickOrder1 = pickReconstructedArticle([validHigh, validLow, validLow], urlB, EventBuilder.reconstructArticleFromEvent);
    const pickOrder2 = pickReconstructedArticle([validLow, validHigh, validHigh], urlB, EventBuilder.reconstructArticleFromEvent);
    assert.equal(pickOrder1.pick.id, '0000_lower_id', 'D4: equal created_at breaks deterministically by lowest lexical id');
    assert.equal(pickOrder2.pick.id, '0000_lower_id', 'D4: reversed input order produces identical winner');
    assert.equal(pickOrder1.altCount, 1, 'duplicate deliveries are deduplicated before counting alternatives');

    // 3. B2 Reader claim filter: rejects conflicting r=A, i=B on B; admits genuine i-only claim on B
    const claimConflict = {
        id: 'cl_cf', kind: 30040, pubkey: PK_ALICE, created_at: 700,
        tags: [['d', 'c-cf'], ['r', urlA], ['i', urlB]], content: 'Claim actually about A'
    };
    const claimValidIOnly = {
        id: 'cl_ok', kind: 30040, pubkey: PK_ALICE, created_at: 701,
        tags: [['d', 'c-ok'], ['i', 'doi:10.1234/xyz'], ['i', urlB]], content: 'Genuine web-i-only claim on B'
    };
    const filteredB = filterClaimsForPage([claimConflict, claimValidIOnly, claimValidIOnly], urlB);
    assert.deepEqual(filteredB.map((e) => e.id), ['cl_ok'], 'Reader claim filter must drop conflicting r=A/i=B and deduplicate genuine i-only claims');

    // 4. Relay availability merging: resolved all-failed stats -> allUnreachable: true; partial rejection preserves surviving hit
    const totalOutage = mergeRelayQueryResponses([
        { ok: true, events: [], byRelay: { 'wss://dead.example': { received: 0, eose: true, failed: true, error: 'connect failed' } } },
        { ok: true, events: [], byRelay: { 'wss://dead.example': { received: 0, eose: true, failed: true, error: 'connect failed' } } }
    ]);
    assert.equal(totalOutage.allUnreachable, true, 'all-failed byRelay stats must report allUnreachable instead of false empty');
    assert.equal(totalOutage.relaysAnswered, 0);
    assert.equal(totalOutage.relaysFailed, 1);
    assert.equal(totalOutage.byRelay['wss://dead.example'].failed, true);

    const partialSurvive = mergeRelayQueryResponses([
        { ok: false, error: 'filter rejected' },
        { ok: true, events: [claimValidIOnly], byRelay: { 'wss://live.example': { received: 1, eose: true, failed: false } } }
    ]);
    assert.equal(partialSurvive.allUnreachable, false);
    assert.equal(partialSurvive.relaysAnswered, 1);
    assert.equal(partialSurvive.events.length, 1);

    const genuineEmpty = mergeRelayQueryResponses([
        { ok: true, events: [], byRelay: { 'wss://live.example': { received: 0, eose: true, failed: false } } }
    ]);
    assert.equal(genuineEmpty.allUnreachable, false);
    assert.equal(genuineEmpty.relaysAnswered, 1);
    assert.equal(genuineEmpty.partialFailure, false);
});

test('PR #523 review regressions (B1/B2/F1/F2/F3/M1/M2): post-reconstruction address check, imported docs, code-unit ties, mirror/fragment cleanup, exact-host precedence, strict input validation, and missing-stats/partial-failure reporting', async () => {
    const { syntheticTranscriptUrl } = await import('../src/shared/transcript-article.js');
    const { CASE_BRIEF_MARKER } = await import('../src/shared/corpus-publish.js');
    const urlA = 'https://alpha.example/post';
    const urlB = 'https://beta.example/story';
    const urlW = 'https://www.beta.example/story';

    // B1: newer url=A, source=A, or non-web first r + i=B must NOT displace a genuine B capture or inflate altCount
    const genuineB = {
        id: '1'.repeat(64), kind: 30023, pubkey: PK_ALICE, created_at: 100,
        tags: [['d', 'good-b'], ['i', 'doi:10.1/test'], ['i', 'isbn:123'], ['i', urlB], ['title', 'B']], content: 'Correct B'
    };
    for (const tags of [[['url', urlA], ['i', urlB]], [['source', urlA], ['i', urlB]], [['r', 'doi:10.1/x'], ['i', urlB]]]) {
        const conflicting = {
            id: '2'.repeat(64), kind: 30023, pubkey: PK_BOB, created_at: 200,
            tags: [['d', 'foreign'], ...tags, ['title', 'A']], content: 'Foreign A'
        };
        const chosen = pickReconstructedArticle([genuineB, conflicting], urlB, EventBuilder.reconstructArticleFromEvent);
        assert.equal(chosen.article.url, urlB);
        assert.equal(chosen.article.textContent, 'Correct B');
        assert.equal(chosen.altCount, 0);
        assert.equal(pickReconstructedArticle([conflicting], urlB, EventBuilder.reconstructArticleFromEvent), null);
    }
    // Control: capture-url mirror stays eligible
    const mirror = 'https://archive.ph/AbC12';
    const mirrorEv = {
        id: '3'.repeat(64), kind: 30023, pubkey: PK_ALICE, created_at: 100,
        tags: [['d', 'mir'], ['r', urlA], ['capture-url', mirror], ['r', mirror], ['title', 'Mirror']], content: 'Mirror body'
    };
    const mirrorPick = pickReconstructedArticle([mirrorEv], mirror, EventBuilder.reconstructArticleFromEvent);
    assert.equal(mirrorPick.article.url, urlA);
    assert.equal(mirrorPick.article.capture_url, mirror);

    // B2: bounded synthetic imported documents (transcript, PDF, EPUB) recover exact r-only archive & claims while rejecting arbitrary file:// and secondary citations
    const transcriptUrl = await syntheticTranscriptUrl('Text', 'Fixture');
    for (const importedUrl of [
        transcriptUrl,
        'file:///imported/0123456789abcdef/report.pdf',
        'file:///imported/epub/0123456789abcdef/ch1'
    ]) {
        assert.equal(isImportedDocumentUrl(importedUrl), true);
        const archF = buildArchiveReconstructFilters(importedUrl);
        const claimF = buildClaimLookupFilters(importedUrl);
        assert.deepEqual(archF, [{ kinds: [30023], '#r': [importedUrl], limit: 50 }]);
        assert.deepEqual(claimF, [{ kinds: [30040], '#r': [importedUrl], limit: 200 }]);

        const capture = await EventBuilder.buildArticleEvent({ url: importedUrl, title: 'Imp', markdown: 'Body', content: 'Body' }, [], PK_ALICE);
        const claim = EventBuilder.buildClaimEvent({ id: 'imp-c', text: 'Imported claim', about: [] }, importedUrl, 'Imp', PK_ALICE, {});
        capture.id = '4'.repeat(64);
        claim.id = '5'.repeat(64);
        assert.equal(pickReconstructedArticle([capture], importedUrl, EventBuilder.reconstructArticleFromEvent)?.article.url, importedUrl);
        assert.deepEqual(filterClaimsForPage([claim], importedUrl).map((e) => e.id), [claim.id]);

        // Secondary r citation, synthetic case-brief, and cross-leaking onto web urlB are rejected
        const secondaryRef = { id: '6'.repeat(64), kind: 30023, pubkey: PK_BOB, created_at: 300, tags: [['d', 'sec'], ['r', urlA], ['r', importedUrl]], content: 'Ref' };
        const syntheticImp = { id: '7'.repeat(64), kind: 30023, pubkey: PK_BOB, created_at: 300, tags: [['d', 'syn'], ['r', importedUrl], ['t', CASE_BRIEF_MARKER]], content: 'Brief' };
        assert.equal(pickReconstructedArticle([secondaryRef, syntheticImp], importedUrl, EventBuilder.reconstructArticleFromEvent), null);
        assert.deepEqual(filterClaimsForPage([{ ...secondaryRef, kind: 30040 }], importedUrl), []);
        const impWithWebI = { id: '8'.repeat(64), kind: 30040, pubkey: PK_BOB, created_at: 300, tags: [['d', 'imp-i'], ['r', importedUrl], ['i', urlB]], content: 'Imported' };
        assert.deepEqual(filterClaimsForPage([impWithWebI], urlB), [], 'imported-doc primary r must not leak onto web urlB via i');
    }
    for (const badFile of ['file:///etc/passwd', 'file:///imported/0123456789abcdef/..', 'file:///imported/nothex/doc.pdf']) {
        assert.equal(isImportedDocumentUrl(badFile), false);
        assert.deepEqual(buildArchiveReconstructFilters(badFile), []);
        assert.deepEqual(buildClaimLookupFilters(badFile), []);
    }

    // F1: locale-independent code-unit tie-break ('aa' < 'b0' regardless of locale or case)
    const aaEv = { id: 'aa'.padEnd(64, '0'), kind: 30023, pubkey: PK_ALICE, created_at: 500, tags: [['d', 'd1'], ['r', urlB]], content: 'AA' };
    const b0Ev = { id: 'b0'.padEnd(64, '0'), kind: 30023, pubkey: PK_BOB, created_at: 500, tags: [['d', 'd2'], ['r', urlB]], content: 'B0' };
    assert.equal(pickReconstructedArticle([b0Ev, aaEv], urlB, EventBuilder.reconstructArticleFromEvent).pick.id, aaEv.id);
    assert.equal(pickReconstructedArticle([aaEv, b0Ev], urlB, EventBuilder.reconstructArticleFromEvent).pick.id, aaEv.id);

    // F2: strip W3C text fragments and Wayback-encoded directives before emitting #r/#i, preserving literal %23 paths
    const wayback = 'https://web.archive.org/web/20250101/';
    for (const dirty of [urlB + '#:~:text=SELECTION', wayback + urlB + '%23:~:text=SELECTION']) {
        for (const build of [buildArchiveReconstructFilters, buildClaimLookupFilters]) {
            const [rF, iF] = build(dirty);
            assert.ok(rF['#r'].includes(urlB) && iF['#i'].includes(urlB), `clean URL missing for ${dirty}`);
            assert.ok([...rF['#r'], ...iF['#i']].every((u) => !u.includes('SELECTION')), `SELECTION leaked for ${dirty}`);
        }
    }
    const literalPath = urlB + '/issue%2312';
    assert.ok(buildArchiveReconstructFilters(wayback + literalPath)[0]['#r'].includes(literalPath));

    // F3: exact host capture beats newer guessed www. capture with altCount=0; www. still works as fallback when alone
    const exactOld = { id: 'a'.repeat(64), kind: 30023, pubkey: PK_ALICE, created_at: 100, tags: [['d', 'ex'], ['r', urlB]], content: 'Exact' };
    const wwwNew = { id: 'b'.repeat(64), kind: 30023, pubkey: PK_BOB, created_at: 200, tags: [['d', 'ww'], ['r', urlW]], content: 'WWW' };
    const exactWin = pickReconstructedArticle([wwwNew, exactOld], urlB, EventBuilder.reconstructArticleFromEvent);
    assert.deepEqual([exactWin.article.url, exactWin.altCount], [urlB, 0]);
    const wwwFallback = pickReconstructedArticle([wwwNew], urlB, EventBuilder.reconstructArticleFromEvent);
    assert.deepEqual([wwwFallback.article.url, wwwFallback.altCount], [urlW, 0]);

    // M1 & M2: invalid/non-HTTP(S) inputs emit [] filters; empty byRelay with zero events is allUnreachable; partial failure flagged
    for (const invalid of ['', null, 42, 'not-a-url', 'ftp://example.test/a', 'ftp://youtu.be/abcdef12345', 'javascript:alert(1)']) {
        assert.deepEqual(buildArchiveReconstructFilters(invalid), []);
        assert.deepEqual(buildClaimLookupFilters(invalid), []);
    }
    const missingStats = mergeRelayQueryResponses([{ ok: true, events: [], byRelay: {} }]);
    assert.equal(missingStats.allUnreachable, true);
    assert.equal(missingStats.error, 'no relay responses');
    const partialEmpty = mergeRelayQueryResponses([
        { ok: false, error: 'r failed' },
        { ok: true, events: [], byRelay: { 'wss://live.example': { received: 0, eose: true, failed: false } } }
    ]);
    assert.equal(partialEmpty.allUnreachable, false);
    assert.equal(partialEmpty.partialFailure, true);
});

test('import identity requires the literal first r, even with a second exact r and a web i', () => {
    const url = 'file:///imported/epub/0123456789abcdef/Part%201%2Fch%204%235';
    const web = 'https://example.org/story';
    const event = { id: 'e'.repeat(64), pubkey: PK_ALICE, created_at: 10, content: 'Chapter', kind: 30023 };
    const row = (first) => ({ ...event, tags: [['d', 'chapter'], first, ['r', url], ['i', web]] });
    for (const first of [['r'], ['r', ''], ['r', ' '], ['r', ' ' + url + ' '], ['r', null]]) {
        const capture = row(first);
        assert.equal(pickReconstructedArticle([capture], url, () => assert.fail('ineligible capture rebuilt')), null);
        const claim = { ...capture, kind: 30040 };
        assert.deepEqual(filterClaimsForPage([claim], url), []);
        assert.deepEqual(filterClaimsForPage([claim], web), []);
    }
    const eligible = row(['r', url]);
    assert.equal(pickReconstructedArticle([eligible], url, EventBuilder.reconstructArticleFromEvent)?.article.url, url);
    const claim = { ...eligible, kind: 30040 };
    assert.deepEqual(filterClaimsForPage([claim], url), [claim]);
    assert.deepEqual(filterClaimsForPage([claim], web), []);
    const doi = { ...row(['r', 'doi:10.1/example']), kind: 30040 };
    assert.deepEqual(filterClaimsForPage([doi], web), [doi]);
});

test('import IDs reject URL dot segments and backslashes, preserving encoded chapter IDs', () => {
    for (const dir of ['imported', 'imported/epub']) {
        const prefix = 'file:///' + dir + '/0123456789abcdef/';
        for (const leaf of ['.', '..', '%2e', '%2E%2e', '.%2E', '%2e.', '..\\chapter', 'part\\chapter']) {
            const url = prefix + leaf;
            assert.equal(isImportedDocumentUrl(url), false, url);
            assert.deepEqual(buildArchiveReconstructFilters(url), []);
            assert.deepEqual(buildClaimLookupFilters(url), []);
        }
        for (const leaf of ['Part%201%2Fch%204%235', '1%2E2.pdf', 'chapter%5C1']) {
            assert.equal(isImportedDocumentUrl(prefix + leaf), true);
        }
    }
});

test('a completed sibling filter cannot mask missing or incomplete relay responses', () => {
    const relay = 'wss://one.example', other = 'wss://two.example';
    const done = { received: 0, eose: true };
    const hit = { id: '1'.repeat(64), pubkey: PK_BOB, kind: 30040, tags: [['d', 'one']] };
    const response = (byRelay, events = []) => ({ ok: true, byRelay, events });
    const complete = response({ [relay]: { received: 1, eose: true } }, [hit]);
    for (const sibling of [response({ [relay]: { received: 0, eose: false } }), response({}),
        response(undefined), response({ [relay]: done, [other]: done })]) {
        for (const pair of [[complete, sibling], [sibling, complete]]) {
            const merged = mergeRelayQueryResponses(pair);
            assert.equal(merged.partialFailure, true);
            assert.equal(merged.allUnreachable, false);
            assert.deepEqual(merged.events, [hit]);
        }
    }
    const timedOut = response({ [relay]: { received: 0, eose: false } });
    assert.equal(mergeRelayQueryResponses([timedOut, response({ [relay]: done })]).partialFailure, true);
    assert.equal(mergeRelayQueryResponses([timedOut, timedOut]).allUnreachable, true);
    assert.equal(mergeRelayQueryResponses([response({ [relay]: { received: 1, eose: false } }, [hit])]).partialFailure, true);
    assert.equal(mergeRelayQueryResponses([complete, response({ [relay]: done })]).partialFailure, false);
});
