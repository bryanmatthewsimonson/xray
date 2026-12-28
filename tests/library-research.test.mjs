import test from 'node:test';
import assert from 'node:assert/strict';

globalThis.chrome = { storage: { local: { get(_k, cb) { cb({}); } } } };
const { reviewRows, commentRows } = await import('../src/library/review-model.js');
const { choicesFor, pinFor, editionFor } = await import('../src/library/comparison.js');

const url = 'https://example.org/story';
const second = 'https://example.org/second';
const hash = 'd'.repeat(64);
const entry = { id: 'edition', url, title: 'Field notes', articleHash: hash };
const one = { id: 'claim_a', source_url: url, text: 'The claim', quote: 'What was said', is_key: true,
    source: 'p', anchor: [{ type: 'FragmentSelector', value: 't=95,100' }] };
const two = { id: 'claim_b', source_url: second, text: 'A different claim' };

test('Research matches aliases and shows both sides of local relationships, with assessments scoped to the claim', () => {
    const data = {
        claims: { claim_a: one, claim_b: two }, entities: { p: { name: 'The speaker' } },
        assessments: { assessment: { claim_ref: { claim_id: one.id }, stance: -1, rationale: 'Read the full exchange.' } },
        links: { edge: { source_claim_id: one.id, target_claim_id: two.id, relationship: 'updates', note: 'New figures' } },
        aliases: { 'https://mirror.example/story': url }
    };
    const rows = reviewRows({ ...entry, url: 'https://mirror.example/story' }, data);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].speaker, 'The speaker');
    assert.equal(rows[0].location, '1:35–1:40');
    assert.equal(rows[0].claimId, one.id);
    assert.match(rows[0].details.join(' '), /Disagree.*full exchange/);
    assert.match(rows[0].details.join(' '), /Updates.*different claim.*New figures/);
    const [other] = reviewRows({ ...entry, url: second }, data);
    assert.match(other.details.join(' '), /The claim.*updates this claim/);
    assert.doesNotMatch(other.details.join(' '), /Disagree/);
});

test('Published-only claims, questions and quotes are reviewable, local copies deduplicate and other editions are flagged', () => {
    const event = (kind, id, content, tags = []) => ({
        kind, id, pubkey: 'a'.repeat(64), tags: [['d', id], ['r', url], ...tags], content
    });
    const events = [
        event(30040, one.id, one.text, [['quote', 'A phrase']]),
        event(30073, 'quote', 'The original words', [['speaker', 'A. Smith'], ['x', hash]]),
        event(30072, 'question', JSON.stringify({ verbatim: 'What changed?' }))
    ];
    const rows = reviewRows(entry, { events });
    assert.deepEqual(rows.map(r => r.kind), ['Claim', 'Quote', 'Question']);
    assert.equal(rows[1].speaker, 'A. Smith');
    assert.equal(rows[0].quote, 'A phrase');
    const both = reviewRows(entry, {
        events, claims: { claim_a: { ...one, article_hash: 'b'.repeat(64) } },
        quotes: [{ id: 'quote', source_url: url, verbatim: 'The original words' }]
    });
    assert.equal(both.length, 3);
    assert.equal(both[0].otherEdition, true);
    assert.equal(reviewRows({ url: '' }, { events }).length, 0);
});

test('Research preserves nested replies, author and original date text, and never treats a playback reference as a date', () => {
    const tree = [{ id: '1', author: { name: 'Reader' }, body: 'Parent', children: [
        { id: '2', author: { handle: 'other' }, body: 'At 3:22', dateText: 'a year ago',
            replies: [{ id: '3', author: 'Third', text: 'No.' }] }
    ] }];
    const rows = commentRows({ youtube: { comments: { tree } } }, [{ tags: [['d', '1']] }]);
    assert.deepEqual(rows.map(r => r.speaker), ['Reader', 'other', 'Third']);
    assert.equal(rows[1].location, 'a year ago');
    assert.equal(rows[1].text, 'At 3:22');
    assert.equal(rows[2].text, 'No.');
});

test('Research matches captured comment IDs to relay copies and prefers the original ID', () => {
    const comments = [
        { commentId: 'yt-1', text: 'Local reply' },
        { id: 'primary', commentId: 'other', text: 'Another comment' }
    ];
    const events = ['yt-1', 'primary'].map(id => ({ tags: [['d', id]], content: 'Published copy' }));
    const rows = commentRows({ comments }, events);
    assert.deepEqual(rows.map(r => [r.id, r.text]), [
        ['comment:yt-1', 'Local reply'],
        ['comment:primary', 'Another comment']
    ]);
});

test('Compare requires two distinct claims and an explicit assertion for raw passages', () => {
    assert.equal(pinFor(entry), null);
    assert.equal(pinFor(entry, { kind: 'Source' }), null);
    const left = { ...pinFor(entry, { kind: 'Claim', claimId: one.id, text: one.text }), id: 'first' };
    const right = { ...pinFor({ ...entry, url: second, id: 'another' }, { kind: 'Claim', claimId: two.id, text: two.text }), id: 'second' };
    assert.ok(!('event' in left));
    assert.equal(editionFor(left, [{ ...entry, articleHash: 'changed' }]), undefined);
    assert.equal(editionFor(left, [entry]), entry);
    assert.ok(choicesFor(left, right).includes('contradicts'));
    assert.ok(!choicesFor(left, right).includes('contextualizes'));
    assert.deepEqual(choicesFor({ ...left, kind: 'Source' }, { ...right, kind: 'Source' }), []);
    assert.deepEqual(choicesFor(left, { ...right, url: url + '?utm_source=example' }), []);
    assert.deepEqual(choicesFor(left, left), []);
    const raw = { ...right, kind: 'Passage', quote: 'The original words' };
    assert.deepEqual(choicesFor(left, raw), []);
    assert.ok(choicesFor(left, raw, { second: 'Their assertion' }).includes('updates'));
    assert.deepEqual(choicesFor(left, { ...right, kind: 'Question' }, { second: 'Guess' }), []);
});
