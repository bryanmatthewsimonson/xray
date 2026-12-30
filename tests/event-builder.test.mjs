// EventBuilder tests — issue #9.
//
// Covers the small/synchronous builders. The big one
// (buildArticleEvent) does enough storage-touching work that it
// already gets exercised end-to-end in the smoke test; pinning
// every tag here would be high-maintenance churn. Focus instead
// on the wire-shape contracts that other clients depend on:
// kind-30078 entity-sync events and kind-10002 NIP-65 relay lists.

import { test } from 'node:test';
import assert from 'node:assert/strict';

// EventBuilder transitively imports Storage which probes
// `chrome.storage.local` at module-load time. Stub a minimal
// chrome global before importing.
globalThis.chrome = globalThis.chrome || {
    storage: { local: { get(_k, cb) { cb({}); }, set(_o, cb) { cb && cb(); }, remove(_k, cb) { cb && cb(); } } }
};

const { EventBuilder, nip73WebId } = await import('../src/shared/event-builder.js');
const { Storage } = await import('../src/shared/storage.js');
const { parseClaimEvent } = await import('../src/shared/claim-model.js');
const { normalize: normalizeUrl } = await import('../src/shared/metadata/url-normalizer.js');

const PUBKEY = '4ba5145ddce7322c3422096997fdf9d5cf9198312d7567b0dda275e580654a9f';

test('buildEntitySyncEvent has the d/L/l tags the pull filter expects', () => {
    const ev = EventBuilder.buildEntitySyncEvent('entity_abc', 'CIPHERTEXT', 'person', PUBKEY);
    assert.equal(ev.kind, 30078);
    assert.equal(ev.pubkey, PUBKEY);
    assert.equal(ev.content, 'CIPHERTEXT');
    const dTag = ev.tags.find((t) => t[0] === 'd');
    const LTag = ev.tags.find((t) => t[0] === 'L');
    const lTag = ev.tags.find((t) => t[0] === 'l');
    const tTag = ev.tags.find((t) => t[0] === 'entity-type');
    assert.deepEqual(dTag, ['d', 'entity_abc']);
    assert.deepEqual(LTag, ['L', 'xray/entity-sync']);
    assert.deepEqual(lTag, ['l', 'v1', 'xray/entity-sync']);
    assert.deepEqual(tTag, ['entity-type', 'person']);
});

test('buildClaimEvent (thin) — about p-tags, source, key; text in content', () => {
    const entities = {
        entity_p: { id: 'entity_p', name: 'Jane Roe',  type: 'person',       keypair: { pubkey: 'a'.repeat(64) } },
        entity_o: { id: 'entity_o', name: 'Acme Corp', type: 'organization', keypair: { pubkey: 'b'.repeat(64) } }
    };
    const claim = {
        id: 'claim_0123456789abcdef',
        text: 'Jane Roe runs Acme Corp.',
        about: ['entity_p', 'entity_o'],
        source: 'entity_p',
        is_key: true
    };
    const ev = EventBuilder.buildClaimEvent(claim, 'https://x.test/a', 'A Title', PUBKEY, entities);

    assert.equal(ev.kind, 30040);
    assert.equal(ev.content, 'Jane Roe runs Acme Corp.', 'claim text is the content');
    assert.deepEqual(ev.tags.find((t) => t[0] === 'd'), ['d', 'claim_0123456789abcdef']);
    assert.deepEqual(ev.tags.find((t) => t[0] === 'r'), ['r', 'https://x.test/a']);

    // About entities → p-tag (queryable) + human-readable entity name.
    const aboutPs = ev.tags.filter((t) => t[0] === 'p' && t[3] === 'about').map((t) => t[1]);
    assert.deepEqual(aboutPs.sort(), ['a'.repeat(64), 'b'.repeat(64)]);
    const aboutNames = ev.tags.filter((t) => t[0] === 'entity' && t[2] === 'about').map((t) => t[1]);
    assert.deepEqual(aboutNames.sort(), ['Acme Corp', 'Jane Roe']);

    // Source entity → p-tag(source) + source name.
    assert.deepEqual(ev.tags.find((t) => t[0] === 'p' && t[3] === 'source'), ['p', 'a'.repeat(64), '', 'source']);
    assert.deepEqual(ev.tags.find((t) => t[0] === 'source'), ['source', 'Jane Roe']);

    assert.deepEqual(ev.tags.find((t) => t[0] === 'key'), ['key', 'true']);
    assert.deepEqual(ev.tags.find((t) => t[0] === 'client'), ['client', 'xray']);

    // No legacy structured tags.
    for (const dead of ['claim-text', 'claim-type', 'crux', 'confidence', 'attribution', 'subject', 'object', 'predicate', 'claimant']) {
        assert.equal(ev.tags.find((t) => t[0] === dead), undefined, `no legacy ${dead} tag`);
    }
});

test('buildClaimEvent (thin) — free-text source, no source p-tag, no key when absent', () => {
    const claim = { id: 'claim_x', text: 'A.', about: [], source: 'An unnamed official', is_key: false };
    const ev = EventBuilder.buildClaimEvent(claim, 'https://x.test/a', '', PUBKEY, {});
    assert.deepEqual(ev.tags.find((t) => t[0] === 'source'), ['source', 'An unnamed official']);
    assert.equal(ev.tags.find((t) => t[0] === 'p' && t[3] === 'source'), undefined, 'free-text source gets no p-tag');
    assert.equal(ev.tags.find((t) => t[0] === 'key'), undefined, 'no key tag when not a key claim');
    assert.equal(ev.tags.find((t) => t[0] === 'title'), undefined, 'empty title omitted');
});

test('buildClaimEvent (thin) — anchor selectors serialize to an anchor tag', () => {
    const anchor = [{ type: 'TextQuoteSelector', exact: 'a passage', prefix: 'before ', suffix: ' after' }];
    const claim = { id: 'claim_a', text: 'A passage claim.', about: [], source: null, is_key: false, anchor };
    const ev = EventBuilder.buildClaimEvent(claim, 'https://x.test/a', '', PUBKEY, {});
    const anchorTag = ev.tags.find((t) => t[0] === 'anchor');
    assert.ok(anchorTag, 'anchor tag present when claim.anchor is set');
    assert.deepEqual(JSON.parse(anchorTag[1]), anchor, 'anchor tag round-trips the selector array');

    // No anchor tag when the claim has none.
    const bare = EventBuilder.buildClaimEvent({ id: 'claim_b', text: 'X', about: [] }, 'https://x.test/a', '', PUBKEY, {});
    assert.equal(bare.tags.find((t) => t[0] === 'anchor'), undefined);
});

test('buildRelayListEvent emits one r-tag per relay, kind 10002', () => {
    const relays = [
        'wss://relay.damus.io',
        'wss://nos.lol',
        'wss://relay.nostr.band'
    ];
    const ev = EventBuilder.buildRelayListEvent(relays, PUBKEY);
    assert.equal(ev.kind, 10002);
    assert.equal(ev.pubkey, PUBKEY);
    assert.equal(ev.content, '');
    const rTags = ev.tags.filter((t) => t[0] === 'r');
    assert.equal(rTags.length, 3);
    assert.deepEqual(rTags.map((t) => t[1]), relays);
});

test('buildRelayListEvent ignores non-string and empty entries', () => {
    const ev = EventBuilder.buildRelayListEvent(
        ['wss://a.example', null, '', undefined, 42, 'wss://b.example'],
        PUBKEY
    );
    const rTags = ev.tags.filter((t) => t[0] === 'r');
    assert.deepEqual(rTags.map((t) => t[1]), ['wss://a.example', 'wss://b.example']);
});

test('buildArticleEvent surfaces evidence hashes as tags when present', async () => {
    const article = {
        url: 'https://www.facebook.com/x/posts/1',
        title: 'Test',
        markdown: '# x',
        domain: 'facebook.com',
        evidence: {
            screenshotHash:    'a'.repeat(64),
            screenshotUrl:     'https://blossom.example/x.png',
            htmlSnapshotHash:  'b'.repeat(64)
        }
    };
    const ev = await EventBuilder.buildArticleEvent(article, [], PUBKEY, []);
    assert.ok(ev.tags.some((t) => t[0] === 'screenshot_sha256' && t[1] === 'a'.repeat(64)));
    assert.ok(ev.tags.some((t) => t[0] === 'screenshot_url' && t[1] === 'https://blossom.example/x.png'));
    assert.ok(ev.tags.some((t) => t[0] === 'html_snapshot_sha256' && t[1] === 'b'.repeat(64)));
});

test('buildArticleEvent omits evidence tags when article.evidence is absent', async () => {
    const article = { url: 'https://x', title: 'Test', markdown: '# x', domain: 'x' };
    const ev = await EventBuilder.buildArticleEvent(article, [], PUBKEY, []);
    assert.ok(!ev.tags.some((t) => t[0].startsWith('screenshot_') || t[0] === 'html_snapshot_sha256'));
});

test('buildArticleEvent coerces Instagram numeric pk to string tag value', async () => {
    // Regression: relays reject events with non-string tag values
    // ("invalid: tag val was not a string"). Instagram's REST API
    // gives us a numeric `pk`; downstream emission must stringify.
    const article = {
        url: 'https://www.instagram.com/p/ABC/',
        title: 'Test',
        markdown: '# x',
        domain: 'instagram.com',
        platform: 'instagram',
        instagram: {
            shortcode: 'ABC',
            postKind: 'post',
            author: {
                handle: 'reasonmagazine',
                pk: 507869549,                   // number, not string
                verified: true,
                followerCount: 151000
            }
        }
    };
    const ev = await EventBuilder.buildArticleEvent(article, [], PUBKEY, []);
    for (const t of ev.tags) {
        for (const v of t) {
            assert.equal(typeof v, 'string',
                `tag ${JSON.stringify(t)} has non-string value ${JSON.stringify(v)}`);
        }
    }
    const idTag = ev.tags.find((t) => t[0] === 'author_id');
    assert.deepEqual(idTag, ['author_id', '507869549']);
});

// --- Phase 21 podcast identity tags ---------------------------------

const PODCAST_ARTICLE = {
    url: 'https://pod.example/ep1',
    title: 'Origins Debate',
    markdown: '## Transcript\n\n**Alice:** hi',
    contentType: 'transcript',
    platform: 'podcast',
    podcast: {
        show: 'The Show',
        feed_guid: 'ABC-DEF-123',
        episode_guid: 'Ep-GUID-Case-Sensitive',
        feed_url: 'https://pod.example/rss.xml',
        itunes_id: 1600000000,           // number — must stringify
        episode_url: 'https://pod.example/ep1'
    },
    transcript_meta: { format: 'srt', turn_count: 42, speaker_count: 3, speakers: ['Alice', 'Bob', 'Host'] }
};

test('buildArticleEvent: podcast identity tags + NIP-73 i-forms, all string-coerced', async () => {
    const ev = await EventBuilder.buildArticleEvent(PODCAST_ARTICLE, [], PUBKEY, []);
    for (const t of ev.tags) for (const v of t) assert.equal(typeof v, 'string', `non-string in ${JSON.stringify(t)}`);
    const has = (k, v) => assert.ok(ev.tags.some((t) => t[0] === k && t[1] === v), `missing ${k}=${v}`);
    has('show', 'The Show');
    has('podcast_guid', 'ABC-DEF-123');
    has('i', 'podcast:guid:abc-def-123');                        // feed GUID lowercased in i form
    has('podcast_episode_guid', 'Ep-GUID-Case-Sensitive');
    has('i', 'podcast:item:guid:Ep-GUID-Case-Sensitive');       // episode GUID case preserved
    has('feed_url', 'https://pod.example/rss.xml');
    has('itunes_id', '1600000000');                             // coerced
    has('transcript_meta', 'srt:42:3');
    has('content_format', 'transcript');
    has('platform', 'podcast');
    // feed_url co-emitted as a second r AFTER the primary (article url first).
    const rTags = ev.tags.filter((t) => t[0] === 'r').map((t) => t[1]);
    assert.equal(rTags[0], 'https://pod.example/ep1', 'primary r stays first');
    assert.ok(rTags.includes('https://pod.example/rss.xml'), 'feed_url co-emitted as r');
});

test('buildArticleEvent: no podcast/transcript_meta tags when the fields are absent', async () => {
    const ev = await EventBuilder.buildArticleEvent(
        { url: 'https://x/y', title: 'T', markdown: '# a' }, [], PUBKEY, []);
    for (const k of ['show', 'podcast_guid', 'podcast_episode_guid', 'feed_url', 'itunes_id', 'transcript_meta']) {
        assert.ok(!ev.tags.some((t) => t[0] === k), `unexpected ${k} tag`);
    }
});

test('reconstructArticleFromEvent: podcast + transcript_meta round-trip', async () => {
    const ev = await EventBuilder.buildArticleEvent(PODCAST_ARTICLE, [], PUBKEY, []);
    const back = EventBuilder.reconstructArticleFromEvent(ev);
    assert.equal(back.contentType, 'transcript');
    assert.equal(back.platform, 'podcast');
    assert.equal(back.podcast.feed_guid, 'ABC-DEF-123');
    assert.equal(back.podcast.episode_guid, 'Ep-GUID-Case-Sensitive');
    assert.equal(back.podcast.feed_url, 'https://pod.example/rss.xml');
    assert.equal(back.podcast.itunes_id, '1600000000');
    assert.equal(back.podcast.show, 'The Show');
    assert.equal(back.transcript_meta.turn_count, 42);
    assert.equal(back.transcript_meta.speaker_count, 3);
    assert.equal(back.transcript_meta.speakers, null, 'names live in the body, not the manifest');
});

// --- Phase 22 user-declared media tag --------------------------------

test('buildArticleEvent: media tag emits for the two known values only', async () => {
    for (const v of ['podcast', 'video']) {
        const ev = await EventBuilder.buildArticleEvent(
            { url: 'https://x/y', title: 'T', markdown: '# a', media: v }, [], PUBKEY, []);
        assert.deepEqual(ev.tags.find((t) => t[0] === 'media'), ['media', v]);
    }
    // Absent field and unknown value both emit nothing.
    for (const article of [
        { url: 'https://x/y', title: 'T', markdown: '# a' },
        { url: 'https://x/y', title: 'T', markdown: '# a', media: 'hologram' }
    ]) {
        const ev = await EventBuilder.buildArticleEvent(article, [], PUBKEY, []);
        assert.ok(!ev.tags.some((t) => t[0] === 'media'), 'unexpected media tag');
    }
});

test('reconstructArticleFromEvent: media round-trips; unknown value reads as absent', async () => {
    const ev = await EventBuilder.buildArticleEvent(
        { url: 'https://x/y', title: 'T', markdown: '# a', media: 'podcast' }, [], PUBKEY, []);
    assert.equal(EventBuilder.reconstructArticleFromEvent(ev).media, 'podcast');

    // A hand-forged unknown value must not survive read-back.
    const forged = { ...ev, tags: ev.tags.map((t) => (t[0] === 'media' ? ['media', 'hologram'] : t)) };
    assert.equal(EventBuilder.reconstructArticleFromEvent(forged).media, null);

    const plain = await EventBuilder.buildArticleEvent(
        { url: 'https://x/y', title: 'T', markdown: '# a' }, [], PUBKEY, []);
    assert.equal(EventBuilder.reconstructArticleFromEvent(plain).media, null);
});

// --- Phase 23.1 user-declared source type ----------------------------

test('buildArticleEvent: source-type tag emits for known values only', async () => {
    for (const v of ['primary-record', 'primary-research', 'reporting', 'analysis', 'reference']) {
        const ev = await EventBuilder.buildArticleEvent(
            { url: 'https://x/y', title: 'T', markdown: '# a', source_type: v }, [], PUBKEY, []);
        assert.deepEqual(ev.tags.find((t) => t[0] === 'source-type'), ['source-type', v]);
    }
    for (const article of [
        { url: 'https://x/y', title: 'T', markdown: '# a' },
        { url: 'https://x/y', title: 'T', markdown: '# a', source_type: 'gossip' }
    ]) {
        const ev = await EventBuilder.buildArticleEvent(article, [], PUBKEY, []);
        assert.ok(!ev.tags.some((t) => t[0] === 'source-type'), 'unexpected source-type tag');
    }
});

test('reconstructArticleFromEvent: source_type round-trips; unknown value reads as absent', async () => {
    const ev = await EventBuilder.buildArticleEvent(
        { url: 'https://x/y', title: 'T', markdown: '# a', source_type: 'primary-research' }, [], PUBKEY, []);
    assert.equal(EventBuilder.reconstructArticleFromEvent(ev).source_type, 'primary-research');

    const forged = { ...ev, tags: ev.tags.map((t) => (t[0] === 'source-type' ? ['source-type', 'gossip'] : t)) };
    assert.equal(EventBuilder.reconstructArticleFromEvent(forged).source_type, null);

    const plain = await EventBuilder.buildArticleEvent(
        { url: 'https://x/y', title: 'T', markdown: '# a' }, [], PUBKEY, []);
    assert.equal(EventBuilder.reconstructArticleFromEvent(plain).source_type, null);
});

// --- Phase 23.1b per-link evidence role ------------------------------

const ROLED_LINKS = {
    url: 'https://blog.example/post', title: 'T', markdown: '# a',
    links: [
        { url: 'https://nature.com/proximal-origins', text: 'the paper', internal: false, role: 'disputes' },
        { url: 'https://who.int/report', text: 'WHO report', internal: false, role: 'evidence' },
        { url: 'https://blog.example/other', text: 'related', internal: false },              // no role
        { url: 'https://blog.example/bad', text: 'x', internal: false, role: 'nonsense' }     // invalid role
    ]
};

test('buildArticleEvent: link tags carry a 4th-positional evidence role for known values only', async () => {
    const ev = await EventBuilder.buildArticleEvent(ROLED_LINKS, [], PUBKEY, []);
    const links = ev.tags.filter((t) => t[0] === 'link');
    const byUrl = (u) => links.find((t) => t[1] === u);
    assert.deepEqual(byUrl('https://nature.com/proximal-origins'),
        ['link', 'https://nature.com/proximal-origins', 'the paper', 'disputes']);
    assert.deepEqual(byUrl('https://who.int/report'),
        ['link', 'https://who.int/report', 'WHO report', 'evidence']);
    // No role → the 3-element form (no empty 4th slot).
    assert.equal(byUrl('https://blog.example/other').length, 3);
    // Invalid role → dropped, back to the plain form.
    assert.equal(byUrl('https://blog.example/bad').length, 3);
});

test('reconstructArticleFromEvent: link roles round-trip; unknown reads as absent', async () => {
    const ev = await EventBuilder.buildArticleEvent(ROLED_LINKS, [], PUBKEY, []);
    const back = EventBuilder.reconstructArticleFromEvent(ev);
    const byUrl = (u) => back.links.find((l) => l.url === u);
    assert.equal(byUrl('https://nature.com/proximal-origins').role, 'disputes');
    assert.equal(byUrl('https://who.int/report').role, 'evidence');
    assert.ok(!('role' in byUrl('https://blog.example/other')), 'roleless link has no role key');

    // A hand-forged unknown role must not survive read-back.
    const forged = { ...ev, tags: ev.tags.map((t) =>
        (t[0] === 'link' && t[1] === 'https://who.int/report') ? ['link', t[1], t[2], 'hologram'] : t) };
    assert.ok(!('role' in EventBuilder.reconstructArticleFromEvent(forged).links.find((l) => l.url === 'https://who.int/report')));
});

test('buildRelayListEvent stamps created_at to a recent unix second', () => {
    const before = Math.floor(Date.now() / 1000);
    const ev = EventBuilder.buildRelayListEvent(['wss://a'], PUBKEY);
    const after = Math.floor(Date.now() / 1000);
    assert.ok(ev.created_at >= before && ev.created_at <= after,
        `created_at ${ev.created_at} outside [${before}, ${after}]`);
});

// --- Tag sanitization: relays reject any non-string tag value with
// "invalid: tag val was not a string". Article metadata harvested from a
// page's JSON-LD can be an array (articleSection) or an object
// (inLanguage), so buildArticleEvent must coerce before emitting. ---

test('coerceTagAtom reduces JSON-LD shapes to strings or null', () => {
    assert.equal(EventBuilder.coerceTagAtom('hi'), 'hi');
    assert.equal(EventBuilder.coerceTagAtom(42), '42');
    assert.equal(EventBuilder.coerceTagAtom(true), 'true');
    assert.equal(EventBuilder.coerceTagAtom(['History', 'Religion']), 'History, Religion');
    assert.equal(EventBuilder.coerceTagAtom({ '@type': 'Language', name: 'en' }), 'en');
    assert.equal(EventBuilder.coerceTagAtom({ '@value': 'fr' }), 'fr');
    assert.equal(EventBuilder.coerceTagAtom(null), null);
    assert.equal(EventBuilder.coerceTagAtom({ shape: 'unknown' }), null);
});

test('sanitizeTags keeps valid tags untouched and drops valueless ones', () => {
    const tags = [
        ['d', 'abc'],
        ['p', PUBKEY, '', 'author'],   // empty marker slot must survive
        ['t', 'article']
    ];
    assert.deepEqual(EventBuilder.sanitizeTags(tags), tags);

    // A section that collapsed to null (e.g. unstringifiable object) is dropped.
    const dropped = EventBuilder.sanitizeTags([['section', { weird: true }], ['t', 'ok']]);
    assert.deepEqual(dropped, [['t', 'ok']]);
});

test('buildArticleEvent stringifies array section and object language', async () => {
    const article = {
        url: 'https://www.josephsmithpapers.org/intro/x',
        title: 'Intro',
        domain: 'josephsmithpapers.org',
        excerpt: 'An introduction.',
        wordCount: 5000,
        section: ['History', 'Religion'],                       // JSON-LD array
        language: { '@type': 'Language', name: 'en' },          // JSON-LD object
        keywords: ['council', 'nauvoo'],
        structuredData: { type: 'Article' }
    };
    const ev = await EventBuilder.buildArticleEvent(article, [], PUBKEY, []);

    // Nothing in the event may be a non-string tag value.
    for (const t of ev.tags) {
        for (const v of t) {
            assert.equal(typeof v, 'string',
                `tag ${JSON.stringify(t)} has non-string value ${JSON.stringify(v)}`);
        }
    }
    assert.deepEqual(ev.tags.find((t) => t[0] === 'section'), ['section', 'History, Religion']);
    assert.deepEqual(ev.tags.find((t) => t[0] === 'lang'), ['lang', 'en']);
});

// ------------------------------------------------------------------
// parseCommentEvent — Phase 12.1 read-back (inverse of buildCommentEvent)
// ------------------------------------------------------------------

const FULL_COMMENT = {
    id: 'cmt:substack:98765',
    text: 'This completely contradicts what he said last week.',
    authorName: 'Jane Reader',
    authorHandle: 'janereader',
    authorUrl: 'https://substack.com/@janereader',
    platform: 'substack',
    timestamp: 1749500000000,    // ms — builder normalizes to seconds
    replyTo: 'cmt:substack:98000',
    reactionCount: 12,
    restacks: 3
};
const ACCOUNT_PUBKEY = 'c'.repeat(64);

test('parseCommentEvent round-trips buildCommentEvent field-for-field', () => {
    const ev = EventBuilder.buildCommentEvent(
        FULL_COMMENT, 'https://example.substack.com/p/post', 'The Post', PUBKEY, ACCOUNT_PUBKEY);
    const c = EventBuilder.parseCommentEvent(ev);
    assert.ok(c, 'parser must accept its own builder output');
    assert.equal(c.id, FULL_COMMENT.id);
    assert.equal(c.text, FULL_COMMENT.text);
    assert.equal(c.author, FULL_COMMENT.authorName);
    assert.equal(c.platform, 'substack');
    assert.equal(c.authorHandle, FULL_COMMENT.authorHandle);
    assert.equal(c.authorUrl, FULL_COMMENT.authorUrl);
    assert.equal(c.commentDate, 1749500000); // ms → s happened at build time
    assert.equal(c.replyTo, FULL_COMMENT.replyTo);
    assert.equal(c.reactionCount, 12);
    assert.equal(c.restackCount, 3);
    assert.equal(c.commenterPubkey, ACCOUNT_PUBKEY);
    assert.equal(c.url, 'https://example.substack.com/p/post');
    assert.equal(c.title, 'The Post');
    assert.equal(c.pubkey, PUBKEY);
});

test('parseCommentEvent: minimal comment degrades to nulls and zeros', () => {
    const ev = EventBuilder.buildCommentEvent(
        { id: 'cmt:youtube:1', text: 'short', platform: 'youtube' },
        'https://youtube.com/watch?v=x', 'Video', PUBKEY, null);
    const c = EventBuilder.parseCommentEvent(ev);
    assert.equal(c.author, 'Unknown');
    assert.equal(c.authorHandle, null);
    assert.equal(c.authorUrl, null);
    assert.equal(c.commentDate, null);
    assert.equal(c.replyTo, null);
    assert.equal(c.reactionCount, 0);
    assert.equal(c.restackCount, 0);
    assert.equal(c.commenterPubkey, null);
});

test('parseCommentEvent rejects wrong kinds and textless events', () => {
    assert.equal(EventBuilder.parseCommentEvent(null), null);
    assert.equal(EventBuilder.parseCommentEvent({ kind: 30040, tags: [], content: 'x' }), null);
    assert.equal(EventBuilder.parseCommentEvent({ kind: 30041, tags: [['d', 'x']], content: '' }), null);
});

test('parseCommentEvent tolerates a foreign ms-precision comment-date', () => {
    const c = EventBuilder.parseCommentEvent({
        kind: 30041,
        tags: [['d', 'x'], ['comment-text', 'hi'], ['comment-date', '1749500000000']],
        content: 'hi'
    });
    assert.equal(c.commentDate, 1749500000);
});

test('buildCommentEvent tag vocabulary is pinned (parser contract)', () => {
    const ev = EventBuilder.buildCommentEvent(
        FULL_COMMENT, 'https://example.substack.com/p/post', 'The Post', PUBKEY, ACCOUNT_PUBKEY);
    const names = [...new Set(ev.tags.map((t) => t[0]))].sort();
    assert.deepEqual(names, [
        'author-handle', 'author-url', 'client', 'comment-author',
        'comment-date', 'comment-text', 'd', 'p', 'platform',
        'r', 'reaction-count', 'reply-to', 'restack-count', 'title'
    ]);
});

test('buildClaimEvent — text-provenance tags round-trip through parseClaimEvent', async () => {
    const { parseClaimEvent } = await import('../src/shared/claim-model.js');
    const HASH = 'c'.repeat(64);
    const claim = {
        id: 'claim_prov', text: 'The audit never arrived.',
        about: [], source: null, is_key: false,
        quote: 'We never received the audit — not once…',
        article_hash: HASH,
        anchor: [{ type: 'TextQuoteSelector', exact: 'We never received the audit — not once…', prefix: 'said: “', suffix: '” and' },
                 { type: 'TextPositionSelector', start: 34, end: 74 }],
        created: 1751500000
    };
    const ev = EventBuilder.buildClaimEvent(claim, 'https://x.test/a', 'T', PUBKEY, {});

    assert.deepEqual(ev.tags.find((t) => t[0] === 'quote'), ['quote', claim.quote]);
    assert.deepEqual(ev.tags.find((t) => t[0] === 'x'), ['x', HASH]);
    assert.deepEqual(ev.tags.find((t) => t[0] === 'captured_at'), ['captured_at', '1751500000']);

    // The inverse read recovers the full provenance chain.
    const parsed = parseClaimEvent(ev);
    assert.equal(parsed.quote, claim.quote);
    assert.equal(parsed.articleHash, HASH);
    assert.equal(parsed.capturedAt, 1751500000);
    assert.ok(Array.isArray(parsed.anchor));
    assert.equal(parsed.anchor.find((s) => s.type === 'TextPositionSelector').start, 34);
});

test('buildClaimEvent — provenance tags are absent when the claim has none (no empty tags)', () => {
    const claim = { id: 'claim_bare', text: 'A.', about: [], source: null, is_key: false };
    const ev = EventBuilder.buildClaimEvent(claim, 'https://x.test/a', '', PUBKEY, {});
    for (const name of ['quote', 'x', 'captured_at', 'anchor', 'fact', 'valid_from', 'valid_to', 'observed_at']) {
        assert.equal(ev.tags.find((t) => t[0] === name), undefined, `no ${name} tag`);
    }
});

// --- Canonical p-tags (Phase 17A E3) -----------------------------------------

test('buildClaimEvent — alias about-entity emits the CANONICAL pubkey p-tag', () => {
    const CANON_PK = 'f'.repeat(64);
    const dict = {
        entity_root:  { id: 'entity_root', name: 'Elena Vargas', type: 'person',
                        keypair: { pubkey: CANON_PK } },
        entity_alias: { id: 'entity_alias', name: 'Mayor Elena Vargas', type: 'person',
                        canonical_id: 'entity_root', keypair: { pubkey: '1'.repeat(64) } }
    };
    const claim = { id: 'claim_e3a', text: 'A.', about: ['entity_alias'], source: 'entity_alias', is_key: false };
    const ev = EventBuilder.buildClaimEvent(claim, 'https://x.test/a', '', PUBKEY, dict);

    assert.deepEqual(ev.tags.filter((t) => t[0] === 'p' && t[3] === 'about').map((t) => t[1]),
        [CANON_PK], 'about p-tag targets the canonical identity');
    assert.deepEqual(ev.tags.find((t) => t[0] === 'entity'), ['entity', 'Elena Vargas', 'about']);
    assert.deepEqual(ev.tags.find((t) => t[0] === 'p' && t[3] === 'source'),
        ['p', CANON_PK, '', 'source'], 'source resolves canonically too');
});

test('buildClaimEvent — alias + canonical both in about collapse to ONE p-tag pair', () => {
    const CANON_PK = 'f'.repeat(64);
    const dict = {
        entity_root:  { id: 'entity_root', name: 'Elena Vargas', type: 'person', keypair: { pubkey: CANON_PK } },
        entity_alias: { id: 'entity_alias', name: 'Mayor Elena Vargas', type: 'person',
                        canonical_id: 'entity_root', keypair: { pubkey: '1'.repeat(64) } }
    };
    const claim = { id: 'claim_e3b', text: 'A.', about: ['entity_alias', 'entity_root'], source: null, is_key: false };
    const ev = EventBuilder.buildClaimEvent(claim, 'https://x.test/a', '', PUBKEY, dict);
    assert.equal(ev.tags.filter((t) => t[0] === 'p' && t[3] === 'about').length, 1);
    assert.equal(ev.tags.filter((t) => t[0] === 'entity').length, 1);
});

test('buildClaimEvent — canonical missing from dict falls back to the alias record', () => {
    const ALIAS_PK = '1'.repeat(64);
    const dict = {
        entity_alias: { id: 'entity_alias', name: 'Mayor Elena Vargas', type: 'person',
                        canonical_id: 'entity_root', keypair: { pubkey: ALIAS_PK } }
    };
    const claim = { id: 'claim_e3c', text: 'A.', about: ['entity_alias'], source: null, is_key: false };
    const ev = EventBuilder.buildClaimEvent(claim, 'https://x.test/a', '', PUBKEY, dict);
    assert.deepEqual(ev.tags.find((t) => t[0] === 'p' && t[3] === 'about'),
        ['p', ALIAS_PK, '', 'about'], 'best effort: reference survives rather than vanishing');
});

// --- Fact layer tags: RETIRED (2026-07-20) -----------------------------------

test('buildClaimEvent — a legacy fact field is NOT serialized (the fact tag family is retired)', () => {
    const SUBJ_PK = 'd'.repeat(64);
    const entities = {
        entity_w: { id: 'entity_w', name: 'W.H.O.', type: 'organization', keypair: { pubkey: SUBJ_PK } }
    };
    // A stored record from before the retirement still carries `fact`
    // — the builder must ignore it entirely: no fact tag, no validity
    // slots, and the claim otherwise publishes exactly as before.
    const claim = {
        id: 'claim_legacy_fact', text: 'Founded in April 1948.', about: ['entity_w'],
        source: null, is_key: false, created: 1751500000,
        fact: {
            entity_id: 'entity_w', field: 'founded', value: '1948', value_ref: null,
            valid_from: Date.UTC(1948, 3, 1) / 1000, valid_from_precision: 'month',
            valid_to: null, valid_to_precision: null,
            observed_at: 1751000000, observed_precision: 'exact'
        }
    };
    const ev = EventBuilder.buildClaimEvent(claim, 'https://x.test/a', '', PUBKEY, entities);
    for (const name of ['fact', 'valid_from', 'valid_to', 'observed_at']) {
        assert.equal(ev.tags.find((t) => t[0] === name), undefined, `no ${name} tag, ever`);
    }
    assert.ok(ev.tags.find((t) => t[0] === 'p' && t[3] === 'about'), 'the claim itself is intact');
});

// --- capture-url extension (url-identity; docs/NIP_DRAFT.md) -----------------

test('buildArticleEvent emits capture-url + a mirror r AFTER the primary r', async () => {
    const article = {
        url: 'https://example.com/story',
        capture_url: 'https://archive.ph/AbC12',
        title: 'Test', markdown: '# x', domain: 'example.com'
    };
    const ev = await EventBuilder.buildArticleEvent(article, [], PUBKEY, []);

    const capTags = ev.tags.filter((t) => t[0] === 'capture-url');
    assert.equal(capTags.length, 1, 'at most one capture-url');
    assert.deepEqual(capTags[0], ['capture-url', 'https://archive.ph/AbC12']);

    // First-r invariant: readers take the FIRST r as the article URL;
    // the mirror co-emit must come after it.
    const rValues = ev.tags.filter((t) => t[0] === 'r').map((t) => t[1]);
    assert.equal(rValues[0], 'https://example.com/story', 'primary r stays first');
    assert.ok(rValues.includes('https://archive.ph/AbC12'), 'mirror co-emitted for #r queries');
});

test('buildArticleEvent omits capture-url when absent or equal to the identity URL', async () => {
    const plain = await EventBuilder.buildArticleEvent(
        { url: 'https://example.com/a', title: 'T', markdown: '# x', domain: 'example.com' },
        [], PUBKEY, []);
    assert.ok(!plain.tags.some((t) => t[0] === 'capture-url'));

    const same = await EventBuilder.buildArticleEvent(
        { url: 'https://example.com/a', capture_url: 'https://example.com/a', title: 'T', markdown: '# x', domain: 'example.com' },
        [], PUBKEY, []);
    assert.ok(!same.tags.some((t) => t[0] === 'capture-url'),
        'no self-referential capture-url noise');
    assert.equal(same.tags.filter((t) => t[0] === 'r').length, 1);
});

test('reconstructArticleFromEvent: first r is the identity, capture-url reads back', async () => {
    const article = {
        url: 'https://example.com/story',
        capture_url: 'https://web.archive.org/web/2020/https://example.com/story',
        title: 'Test', markdown: '# Test\n\nBody.', domain: 'example.com'
    };
    const ev = await EventBuilder.buildArticleEvent(article, [], PUBKEY, []);
    const back = EventBuilder.reconstructArticleFromEvent({ ...ev, id: 'e'.repeat(64) });
    assert.ok(back);
    assert.equal(back.url, 'https://example.com/story',
        'identity = first r, never the mirror');
    assert.equal(back.capture_url, 'https://web.archive.org/web/2020/https://example.com/story');
});

// --- link extension (outbound links; docs/NIP_DRAFT.md) ----------------------

test('buildArticleEvent emits link tags for external links only, r co-emits capped at 25', async () => {
    const links = [];
    for (let i = 0; i < 30; i++) {
        links.push({ url: `https://site${String(i).padStart(2, '0')}.org/x`, text: `source ${i}`, count: 1, internal: false });
    }
    links.push({ url: 'https://example.com/nav', text: 'home', count: 3, internal: true });
    const article = {
        url: 'https://example.com/story', title: 'T', markdown: '# x',
        domain: 'example.com', links
    };
    const ev = await EventBuilder.buildArticleEvent(article, [], PUBKEY, []);

    const linkTags = ev.tags.filter((t) => t[0] === 'link');
    assert.equal(linkTags.length, 30, 'every EXTERNAL link emitted; internal never');
    assert.deepEqual(linkTags[0], ['link', 'https://site00.org/x', 'source 0'], 'document order + anchor text');
    assert.equal(ev.tags.filter((t) => t[0] === 'cites').length, 0, 'the pre-rename cites tag is never emitted');

    const rValues = ev.tags.filter((t) => t[0] === 'r').map((t) => t[1]);
    assert.equal(rValues[0], 'https://example.com/story', 'primary r stays FIRST');
    assert.equal(rValues.length, 1 + 25, 'r co-emits capped at 25');
    assert.ok(!rValues.includes('https://site29.org/x'), 'target 30 gets a link tag but no r');
    assert.ok(!rValues.includes('https://example.com/nav'), 'internal links never co-emit');
});

test('buildArticleEvent link tags: anchor text bounded to 120, empty text omitted, r deduped', async () => {
    const article = {
        url: 'https://example.com/story', title: 'T', markdown: '# x', domain: 'example.com',
        capture_url: 'https://archive.ph/AbC12',
        links: [
            { url: 'https://other.org/long', text: 'z'.repeat(300), count: 1, internal: false },
            { url: 'https://other.org/bare', text: '', count: 1, internal: false },
            // Already co-emitted as the capture-url mirror — no second r.
            { url: 'https://archive.ph/AbC12', text: 'self-archive', count: 1, internal: false }
        ]
    };
    const ev = await EventBuilder.buildArticleEvent(article, [], PUBKEY, []);
    const linkTags = ev.tags.filter((t) => t[0] === 'link');
    assert.equal(linkTags[0][2].length, 120, 'anchor text truncated to 120');
    assert.equal(linkTags[1].length, 2, 'no empty third element for bare links');
    const archiveRs = ev.tags.filter((t) => t[0] === 'r' && t[1] === 'https://archive.ph/AbC12');
    assert.equal(archiveRs.length, 1, 'r co-emits dedupe against existing r tags');
});

test('reconstructArticleFromEvent reads link tags back as links; null when absent', async () => {
    const article = {
        url: 'https://example.com/story', title: 'T', markdown: '# Test\n\nBody.', domain: 'example.com',
        links: [
            { url: 'https://other.org/paper', text: 'the study', count: 2, internal: false },
            { url: 'https://example.com/nav', text: 'home', count: 1, internal: true }
        ]
    };
    const ev = await EventBuilder.buildArticleEvent(article, [], PUBKEY, []);
    const back = EventBuilder.reconstructArticleFromEvent({ ...ev, id: 'e'.repeat(64) });
    assert.deepEqual(back.links, [{ url: 'https://other.org/paper', text: 'the study', count: 1, internal: false }],
        'external links round-trip; internal were never published');

    const plain = await EventBuilder.buildArticleEvent(
        { url: 'https://example.com/a', title: 'T', markdown: '# x', domain: 'example.com' }, [], PUBKEY, []);
    const backPlain = EventBuilder.reconstructArticleFromEvent({ ...plain, id: 'f'.repeat(64) });
    assert.equal(backPlain.links, null, 'pre-extension events read back null, not []');
});

test('reconstructArticleFromEvent dual-reads the legacy cites tag (pre-rename window)', async () => {
    const article = {
        url: 'https://example.com/story', title: 'T', markdown: '# Test\n\nBody.', domain: 'example.com',
        links: [{ url: 'https://other.org/paper', text: 'the study', count: 1, internal: false }]
    };
    const ev = await EventBuilder.buildArticleEvent(article, [], PUBKEY, []);
    // Rewrite the emitted link tags to the pre-rename name — same positions.
    const legacy = {
        ...ev,
        id: 'e'.repeat(64),
        tags: ev.tags.map((t) => (t[0] === 'link' ? ['cites', ...t.slice(1)] : t))
    };
    const back = EventBuilder.reconstructArticleFromEvent(legacy);
    assert.deepEqual(back.links, [{ url: 'https://other.org/paper', text: 'the study', count: 1, internal: false }],
        'events published in the brief cites window still reconstruct');
});

test('r co-emits share ONE dedupe: no duplicate r tags across responds-to/capture-url/link', async () => {
    const article = {
        url: 'https://example.com/story', title: 'T', markdown: '# x', domain: 'example.com',
        capture_url: 'https://archive.ph/AbC12',
        respondsTo: [
            { target: 'https://example.com/story', relationship: 'extends' },   // = primary r
            { target: 'https://archive.ph/AbC12', relationship: 'rebuts' },     // = capture_url mirror
            { target: 'https://other.org/piece', relationship: 'rebuts' },
            { target: 'https://other.org/piece', relationship: 'extends' }      // repeated target
        ],
        links: [
            { url: 'https://other.org/piece', text: 'cited too', count: 1, internal: false },
            { url: 'https://fresh.example/x', text: 'fresh', count: 1, internal: false }
        ]
    };
    const ev = await EventBuilder.buildArticleEvent(article, [], PUBKEY, []);
    const rValues = ev.tags.filter((t) => t[0] === 'r').map((t) => t[1]);
    assert.equal(new Set(rValues).size, rValues.length, 'no duplicate r tags');
    assert.equal(rValues[0], 'https://example.com/story', 'primary r stays first');
    assert.deepEqual(new Set(rValues), new Set([
        'https://example.com/story', 'https://archive.ph/AbC12',
        'https://other.org/piece', 'https://fresh.example/x'
    ]));
});

const { buildProfileEvent } = await import('./tools/legacy-identity.mjs');
// --- buildProfileEvent (Phase 19.7 — the FIRST profile-event tests) -----------

test('buildProfileEvent — boilerplate back-compat + enriched about + i tags', () => {
    const entity = {
        id: 'entity_pp', name: 'W.H.O.', type: 'organization', nip05: '',
        keypair: { pubkey: 'a'.repeat(64) }
    };
    // Pre-19.7 call shape: unchanged boilerplate.
    const plain = buildProfileEvent(entity, null);
    assert.equal(plain.kind, 0);
    assert.equal(plain.pubkey, 'a'.repeat(64));
    assert.equal(JSON.parse(plain.content).about, 'organization entity created by X-Ray');
    assert.deepEqual(plain.tags, []);

    // Enriched about replaces the boilerplate; refers_to + i tags ride.
    const enriched = buildProfileEvent(entity, 'npub1canonical',
        'organization entity. Global health agency.\nheadquarters: Geneva (per who-times.test)',
        ['wikidata:Q7817']);
    const content = JSON.parse(enriched.content);
    assert.match(content.about, /per who-times\.test/);
    assert.deepEqual(enriched.tags.find((t) => t[0] === 'refers_to'), ['refers_to', 'npub1canonical']);
    assert.deepEqual(enriched.tags.find((t) => t[0] === 'i'), ['i', 'wikidata:Q7817', '']);
});

// --- nostr-article-capture (v1.x–v4.2) reconstruction compatibility ---------

test('extractArticleUrl & reconstructArticleFromEvent handle nostr-article-capture v1–v4 and header fallbacks', () => {
    // 1. NAC v1.x article: no metadata header, client: nostr-article-capture.
    const nacV1 = {
        id: '1'.repeat(64),
        kind: 30023,
        pubkey: PUBKEY,
        created_at: 1738400000,
        tags: [
            ['d', 'abcdef0123456789'],
            ['title', 'Early v1 Capture'],
            ['published_at', '1738300000000'], // ms tolerance
            ['client', 'nostr-article-capture'],
            ['r', 'https://example.org/v1-story'],
            ['author', 'Jane Reporter']
        ],
        content: '# Early v1 Capture\n\nBody text captured in v1.12.'
    };
    const r1 = EventBuilder.reconstructArticleFromEvent(nacV1);
    assert.equal(r1.url, 'https://example.org/v1-story');
    assert.equal(r1.title, 'Early v1 Capture');
    assert.equal(r1.byline, 'Jane Reporter');
    assert.equal(r1.publishedAt, 1738300000, 'millisecond published_at normalized to seconds');
    assert.equal(r1._clientTag, 'nostr-article-capture');
    assert.match(r1.textContent, /Body text captured in v1\.12\./);

    // 2. Legacy article missing `r` / `title` / `author` / `site_name` tags,
    // rescued from the NAC v2.8–v4.2 `---` metadata header (CRLF tolerant).
    const headerOnly = {
        id: '2'.repeat(64),
        kind: 30023,
        pubkey: PUBKEY,
        created_at: 1742000000,
        tags: [
            ['d', 'fedcba9876543210'],
            ['client', 'nostr-article-capture']
        ],
        content: '---\r\n**Source**: [Header Rescued Title](https://example.com/from-header)\r\n'
            + '**Publisher**: Example Gazette | **Author**: John Doe\r\n'
            + '**Archived**: March 15, 2026\r\n---\r\n\r\nParagraph body.'
    };
    assert.equal(EventBuilder.extractArticleUrl(headerOnly), 'https://example.com/from-header');
    const r2 = EventBuilder.reconstructArticleFromEvent(headerOnly);
    assert.equal(r2.url, 'https://example.com/from-header');
    assert.equal(r2.domain, 'example.com');
    assert.equal(r2.title, 'Header Rescued Title');
    assert.equal(r2.siteName, 'Example Gazette');
    assert.equal(r2.byline, 'John Doe');
    assert.equal(r2.textContent, 'Paragraph body.');

    // 3. Fallback tags: url / source / http(s) d-tag.
    assert.equal(EventBuilder.extractArticleUrl({ kind: 30023, tags: [['url', 'https://a.test/1']], content: '' }), 'https://a.test/1');
    assert.equal(EventBuilder.extractArticleUrl({ kind: 30023, tags: [['d', 'https://b.test/2']], content: '' }), 'https://b.test/2');
});

// --- NIP-73 i/k convergence on 30023 & 30040 -----------------------------

test('nip73WebId strips all fragments (including W3C text fragments) and rejects invalid, credentialed, or non-web URLs', () => {
    // Ordinary, W3C text, and combined fragments are all stripped on wire `i`.
    assert.equal(nip73WebId('https://example.com/story#section'), 'https://example.com/story');
    assert.equal(nip73WebId('https://example.com/story#:~:text=excerpt'), 'https://example.com/story');
    assert.equal(nip73WebId('https://example.com/story#p:~:text=excerpt'), 'https://example.com/story');
    assert.equal(
        nip73WebId('HTTPS://Example.COM/story/?utm_source=x&b=2&a=1#:~:text=foo'),
        'https://example.com/story?a=1&b=2'
    );

    // Existing shared url-normalizer still preserves W3C text fragments (unchanged contract).
    assert.equal(
        normalizeUrl('https://example.com/story#:~:text=excerpt'),
        'https://example.com/story#:~:text=excerpt'
    );

    // Invalid, credential-bearing, control-char, and non-web URLs are strictly rejected.
    for (const bad of [
        null, undefined, '', '   ', 'not a url',
        'https://bad host', 'http://',
        'https://user:pass@example.com/story',
        'https://user@example.com/story',
        'https://example.com/story\ninjected',
        'https://example.com/story\tfoo',
        'ftp://example.com/file',
        'urn:isbn:9780140449136',
        'javascript:alert(1)'
    ]) {
        assert.equal(nip73WebId(bad), null, `expected null for ${JSON.stringify(bad)}`);
    }
});

test('two raw URL variants produce equal NIP-73 web i tags while preserving distinct historical d and verbatim r', async () => {
    const rawA = 'HTTPS://Example.COM/story/?utm_source=newsletter&b=2&a=1#section';
    const rawB = 'https://example.com/story?a=1&b=2#:~:text=excerpt';
    const expectedWebI = 'https://example.com/story?a=1&b=2';

    const artA = await EventBuilder.buildArticleEvent({ url: rawA, title: 'S', markdown: 'Body.' }, [], PUBKEY, []);
    const artB = await EventBuilder.buildArticleEvent({ url: rawB, title: 'S', markdown: 'Body.' }, [], PUBKEY, []);

    assert.deepEqual(artA.tags.find((t) => t[0] === 'r'), ['r', rawA]);
    assert.deepEqual(artB.tags.find((t) => t[0] === 'r'), ['r', rawB]);
    assert.notEqual(
        artA.tags.find((t) => t[0] === 'd')[1],
        artB.tags.find((t) => t[0] === 'd')[1],
        'historical d derivation stays over raw url'
    );
    assert.deepEqual(artA.tags.filter((t) => t[0] === 'i'), [['i', expectedWebI]]);
    assert.deepEqual(artB.tags.filter((t) => t[0] === 'i'), [['i', expectedWebI]]);
    assert.deepEqual(artA.tags.filter((t) => t[0] === 'k'), [['k', 'web']]);
    assert.deepEqual(artB.tags.filter((t) => t[0] === 'k'), [['k', 'web']]);

    const claimA = EventBuilder.buildClaimEvent({ id: 'claim_a', text: 'T', about: [] }, rawA, 'S', PUBKEY, {});
    const claimB = EventBuilder.buildClaimEvent({ id: 'claim_b', text: 'T', about: [] }, rawB, 'S', PUBKEY, {});
    assert.deepEqual(claimA.tags.find((t) => t[0] === 'r'), ['r', rawA]);
    assert.deepEqual(claimB.tags.find((t) => t[0] === 'r'), ['r', rawB]);
    assert.deepEqual(claimA.tags.filter((t) => t[0] === 'i'), [['i', expectedWebI]]);
    assert.deepEqual(claimB.tags.filter((t) => t[0] === 'i'), [['i', expectedWebI]]);
    assert.deepEqual(claimA.tags.filter((t) => t[0] === 'k'), [['k', 'web']]);
    assert.deepEqual(claimB.tags.filter((t) => t[0] === 'k'), [['k', 'web']]);

    // Invalid / credentialed / non-web URLs emit no i/k tags on 30023 or 30040.
    for (const badUrl of ['https://bad host', 'https://u:p@example.com/a', 'urn:isbn:9780140449136']) {
        const badArt = await EventBuilder.buildArticleEvent({ url: badUrl, title: 'B', markdown: 'Body.' }, [], PUBKEY, []);
        assert.equal(badArt.tags.some((t) => t[0] === 'i' || t[0] === 'k'), false, `30023 skips i/k for ${badUrl}`);
        const badClaim = EventBuilder.buildClaimEvent({ id: 'claim_bad', text: 'T', about: [] }, badUrl, '', PUBKEY, {});
        assert.equal(badClaim.tags.some((t) => t[0] === 'i' || t[0] === 'k'), false, `30040 skips i/k for ${badUrl}`);
    }
});

test('buildArticleEvent pairs native DOI/podcast i tags with k tags and rejects empty payloads', async () => {
    const ev = await EventBuilder.buildArticleEvent({
        url: 'https://example.com/paper',
        title: 'Native Scholar + Podcast',
        markdown: 'Body.',
        scholar: { doi: '10.1000/XYZ-123' },
        podcast: { feed_guid: 'AAA-BBB-CCC', episode_guid: 'Ep-Case-42' }
    }, [], PUBKEY, []);

    const iVals = ev.tags.filter((t) => t[0] === 'i').map((t) => t[1]);
    const kVals = ev.tags.filter((t) => t[0] === 'k').map((t) => t[1]);
    assert.deepEqual(iVals, [
        'https://example.com/paper',
        'doi:10.1000/xyz-123',
        'podcast:guid:aaa-bbb-ccc',
        'podcast:item:guid:Ep-Case-42'
    ]);
    assert.deepEqual(kVals, ['web', 'doi', 'podcast:guid', 'podcast:item:guid']);

    // Whitespace-only payloads never emit dangling empty NIP-73 identifiers.
    const blank = await EventBuilder.buildArticleEvent({
        url: 'https://example.com/ep',
        title: 'Blank IDs',
        markdown: 'Body.',
        scholar: { doi: '   ' },
        podcast: { feed_guid: '  ', episode_guid: '   ' }
    }, [], PUBKEY, []);
    assert.deepEqual(blank.tags.filter((t) => t[0] === 'i'), [['i', 'https://example.com/ep']]);
    assert.deepEqual(blank.tags.filter((t) => t[0] === 'k'), [['k', 'web']]);
});

test('entity external_ids NEVER pollute 30023 or 30040 i/k tags, and alias order produces identical tags', async () => {
    const entities = {
        entity_canon: {
            id: 'entity_canon',
            name: 'Study Alpha',
            type: 'thing',
            keypair: { pubkey: 'a'.repeat(64) },
            external_ids: ['doi:10.1234/abc', 'wikidata:Q1']
        },
        entity_alias: {
            id: 'entity_alias',
            name: 'Alpha Paper',
            type: 'thing',
            canonical_id: 'entity_canon',
            keypair: { pubkey: 'b'.repeat(64) },
            external_ids: ['wikidata:Q2', 'isbn:9780765382030']
        },
        entity_src: {
            id: 'entity_src',
            name: 'Dr. Source',
            type: 'person',
            keypair: { pubkey: 'c'.repeat(64) },
            external_ids: ['orcid:0000-0002-1825-0097']
        }
    };

    // 1. Ordinary news article mentioning a study entity with a DOI must NOT emit doi i/k.
    const origEntities = Storage.entities;
    Storage.entities = { get: async (id) => entities[id] || null };
    try {
        const newsArt = await EventBuilder.buildArticleEvent(
            { url: 'https://news.example/story', title: 'News Story', markdown: 'Reports on Study Alpha.' },
            [{ entity_id: 'entity_alias', context: 'subject' }],
            PUBKEY,
            []
        );
        assert.deepEqual(newsArt.tags.filter((t) => t[0] === 'i'), [['i', 'https://news.example/story']]);
        assert.deepEqual(newsArt.tags.filter((t) => t[0] === 'k'), [['k', 'web']]);
        assert.ok(newsArt.tags.some((t) => t[0] === 'p' && t[1] === 'a'.repeat(64)), 'canonical entity p-tag still emitted');
    } finally {
        Storage.entities = origEntities;
    }

    // 2. Claims with [canonical, alias] vs [alias, canonical] and a source entity produce identical
    // tags and emit ONLY the source article's web i/k (never entity external_ids or alias leakage).
    const c1 = EventBuilder.buildClaimEvent(
        { id: 'claim_perm', text: 'Study Alpha found X.', about: ['entity_canon', 'entity_alias'], source: 'entity_src' },
        'https://news.example/story#:~:text=Study',
        'News Story',
        PUBKEY,
        entities
    );
    const c2 = EventBuilder.buildClaimEvent(
        { id: 'claim_perm', text: 'Study Alpha found X.', about: ['entity_alias', 'entity_canon'], source: 'entity_src' },
        'https://news.example/story#:~:text=Study',
        'News Story',
        PUBKEY,
        entities
    );
    assert.deepEqual(c1.tags, c2.tags, 'alias permutation order must produce identical claim tags');
    assert.deepEqual(c1.tags.filter((t) => t[0] === 'i'), [['i', 'https://news.example/story']]);
    assert.deepEqual(c1.tags.filter((t) => t[0] === 'k'), [['k', 'web']]);
});

test('historical 30023 and 30040 events without NIP-73 i/k tags remain readable', () => {
    const legacyArticle = {
        id: '3'.repeat(64),
        kind: 30023,
        pubkey: PUBKEY,
        created_at: 1700000000,
        tags: [
            ['d', 'ab116c15d8ac8b52'],
            ['title', 'Pre-NIP73 Article'],
            ['published_at', '1699913600'],
            ['r', 'https://example.com/legacy'],
            ['client', 'xray']
        ],
        content: '# Pre-NIP73 Article\n\nStill readable without i/k.'
    };
    const art = EventBuilder.reconstructArticleFromEvent(legacyArticle);
    assert.equal(art.url, 'https://example.com/legacy');
    assert.equal(art.title, 'Pre-NIP73 Article');

    const legacyClaim = {
        id: '4'.repeat(64),
        kind: 30040,
        pubkey: PUBKEY,
        created_at: 1700000000,
        tags: [
            ['d', 'claim_legacy0000000001'],
            ['r', 'https://example.com/legacy'],
            ['title', 'Pre-NIP73 Article'],
            ['client', 'xray']
        ],
        content: 'A historical claim with no i/k tags.'
    };
    const claim = parseClaimEvent(legacyClaim);
    assert.equal(claim.id, 'claim_legacy0000000001');
    assert.equal(claim.url, 'https://example.com/legacy');
    assert.equal(claim.text, 'A historical claim with no i/k tags.');
});


