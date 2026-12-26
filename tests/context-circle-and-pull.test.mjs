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
    pullPageFromRelays
} = await import('../src/shared/context/relay-pull.js');
const { discoveryUrlCandidates } = await import('../src/shared/context/anchor-resolve.js');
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
});
