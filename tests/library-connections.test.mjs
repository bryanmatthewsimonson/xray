import test from 'node:test';
import assert from 'node:assert/strict';
import 'fake-indexeddb/auto';
import { readFileSync } from 'node:fs';

const storage = {};
globalThis.chrome = {
    runtime: {
        id: 'test', getURL: path => 'chrome-extension://test/' + path,
        async sendMessage(message) {
            assert.equal(message.type, 'xray:capture:getPubkey');
            return { ok: true, method: 'local', pubkey: (await Storage.primaryIdentity.get()).pubkey };
        }
    },
    storage: { local: {
        get(_keys, cb) { cb({ ...storage }); },
        set(rows, cb) { Object.assign(storage, rows); cb?.(); },
        remove(keys, cb) { for (const k of [keys].flat()) delete storage[k]; cb?.(); }
    } }
};

const { Storage } = await import('../src/shared/storage.js');
const { Crypto } = await import('../src/shared/crypto.js');
const { ClaimModel } = await import('../src/shared/claim-model.js');
const { EvidenceLinker } = await import('../src/shared/evidence-linker.js');
const { buildPageContext } = await import('../src/shared/context/projection.js');
const { EventBuilder } = await import('../src/shared/event-builder.js');
const { saveArticle, getArticle } = await import('../src/shared/archive-cache.js');
const { clear, listAll } = await import('../src/shared/event-journal.js');
const { prepareConnection, publishConnection, linkLocally } = await import('../src/library/connection.js');
const { publishReviewed, respondCompare } = await import('../src/background/compare-handlers.js');
const { prepareDispute } = await import('../src/shared/audit/disputes.js');
const { speakerNames } = await import('../src/library/speakers.js');
const { reviewRows } = await import('../src/library/review-model.js');
const { pinFor } = await import('../src/library/comparison.js');
const { claimCandidates, publishedCandidate } = await import('../src/library/claim-picker.js');
const { deviceRows } = await import('../src/library/browse-model.js');

const relay = 'wss://relay.example.test';
const flags = enabled => Storage.set('xray:flags', { assessmentPublishing: enabled });
const sent = [];
let signer, a, b, input;
const response = assumed => ({ successful: 1, results: [{ url: relay, success: true, assumed }] });
const send = msg => publishReviewed(msg, async (relays, event) => {
    assert.deepEqual(relays, [relay]);
    assert.equal(await Crypto.verifySignature(event), true);
    sent.push(event);
    return response(false);
});
const query = async (_, filter) => ({
    complete: true, events: sent.filter(e => filter.ids ? filter.ids.includes(e.id) : filter['#d'].includes(e.tags[0][1]))
});
const run = (plan, opts) => publishConnection(plan, 'Compare the sampling dates.', { send, query, progress() {}, ...opts });
const circle = url => buildPageContext(url, {
    selfPubkeys: [], foreign: { circleEvents: sent, followSet: [signer.pubkey] }
});

async function source(title, suffix, content) {
    const url = 'https://news.example.test/' + suffix;
    await saveArticle({ article: { title, url, content, _contentIsMarkdown: true } });
    return deviceRows([await getArticle(url)])[0];
}

test.beforeEach(async () => {
    for (const k of Object.keys(storage)) delete storage[k];
    await clear();
    sent.length = 0;
    signer = await Storage.primaryIdentity.generate();
    await Storage.preferences.set({ signing_method: 'local', default_relays: [relay] });
    await flags(true);
    a = await source('Interview', 'interview', 'Eight sites passed.');
    b = await source('Baseline', 'baseline', 'Five passed.');
    const first = { ...pinFor(a, {
        kind: 'Passage', speaker: 'Ava Reed', quote: 'Eight sites passed.', anchor: [
            { type: 'TextQuoteSelector', exact: 'Eight sites passed.', prefix: 'PRIVATE SURROUNDINGS' },
            { type: 'FragmentSelector', value: 't=15.5,19' }
        ]
    }), id: 'first' };
    const second = { ...pinFor(b, { kind: 'Quote', quote: 'Five passed.' }), id: 'second' };
    input = { a: first, b: second, relationship: 'updates',
        assertions: { first: 'Eight sites passed in 2025.', second: 'Five passed in 2024.' }, reasoning: 'PRIVATE DRAFT' };
});

test('selective review leaves no pending objects, then signs a timed claim, a second claim and their public link', async () => {
    const other = await ClaimModel.create({ source_url: a.url, text: 'PRIVATE unrelated claim' });
    const plan = await prepareConnection(input, []);
    assert.deepEqual(Object.keys(await ClaimModel.getAll()), [other.id]);
    assert.deepEqual(await EvidenceLinker.getAll(), {});
    assert.equal((await listAll()).length, 0);
    assert.deepEqual(await run(plan), { verified: true, warnings: [] });
    assert.deepEqual(sent.map(e => e.kind), [30040, 30040, 30055]);
    assert.doesNotMatch(JSON.stringify(sent), /PRIVATE/);
    assert.equal(sent[2].content, 'Compare the sampling dates.');
    assert.deepEqual(sent[2].tags.filter(t => t[0] === 'e').map(t => t[1]), sent.slice(0, 2).map(e => e.id));
    assert.match(JSON.stringify(sent[0].tags), /Ava Reed.*t=15.5,19/);
    assert.equal(Object.values(await EvidenceLinker.getAll())[0].publishedEventId, sent[2].id);
    assert.equal((await ClaimModel.get(other.id)).publishedEventId, null);
    for (const [url, direction] of [[a.url, 'outgoing'], [b.url, 'incoming']]) {
        const item = circle(url).items.find(i => i.kind === 'claim');
        assert.equal(item.ring, 'circle');
        const [link] = item.detail.links;
        assert.equal(link.relationship, 'updates');
        assert.equal(link.direction, direction);
        assert.equal(link.note, sent[2].content);
        assert.equal(link.counterpart.url, url === a.url ? b.url : a.url);
    }
    await assert.rejects(prepareConnection(input, []), /already published/);
});

test('unconfirmed endpoint holds the link back and retry reuses only confirmed claims', async () => {
    const plan = await prepareConnection(input, []);
    await assert.rejects(run(plan, { send: msg => sent.length ? publishReviewed(msg, async () => response(true)) : send(msg) }), /No relay confirmed/);
    assert.equal(sent.length, 1);
    assert.equal(Object.keys(await ClaimModel.getAll()).length, 1);
    assert.deepEqual(await EvidenceLinker.getAll(), {});
    const retry = await prepareConnection(input, []);
    assert.equal(retry.steps[0].reuse, true);
    assert.ok(!retry.steps[1].reuse);
    await assert.rejects(run(retry, { query: async (url, filter) => filter.ids ? { events: [], complete: true } : query(url, filter) }), /both signed claims/);
    assert.equal(sent.length, 2);
    const last = await prepareConnection(input, []);
    assert.equal(last.steps.filter(s => s.reuse).length, 2);
    const result = await run(last, { query: async (...args) => sent.length === 3 ? { events: [] } : query(...args) });
    assert.equal(result.verified, false);
    assert.deepEqual(sent.map(e => e.kind), [30040, 30040, 30055]);
});

test('store-first publication preserves the signed attempt and prevents competing writes to a pending address', async () => {
    await Storage.set('xray:flags', { assessmentPublishing: true, storeFirstPublish: true });
    const plan = await prepareConnection(input, []);
    await assert.rejects(run(plan, {
        send: msg => publishReviewed(msg, async () => ({ successful: 0, results: [{ url: relay, success: false }] }))
    }), /No relay confirmed/);
    const [row] = await listAll();
    assert.equal(row.flush.state, 'pending');
    assert.equal(row.event.id, plan.steps[0].id);
    assert.deepEqual(await ClaimModel.getAll(), {});
    await assert.rejects(prepareConnection(input, []), /awaiting relay confirmation/);
});

test('review and worker enforce settings, event digest, active author, write relays and Library origin', async () => {
    await flags(false);
    const plan = await prepareConnection(input, []);
    await assert.rejects(run(plan), /Enable/);
    const msg = { ...plan.steps[0], method: plan.method, relays: [relay], storeFirst: false };
    await assert.rejects(send(msg), /disabled/);
    await flags(true);
    assert.equal(plan.method, 'local');
    await assert.rejects(send({ ...msg, method: 'nsecbunker' }), /settings changed/);
    await assert.rejects(send({ ...msg, relays: ['wss://other.test'] }), /settings changed/);
    await assert.rejects(send({ ...msg, event: { ...msg.event, content: 'modified' } }), /Invalid comparison/);
    await Storage.primaryIdentity.generate();
    await assert.rejects(send(msg), /settings changed/);
    const refused = await new Promise(resolve => respondCompare(msg, { id: 'test', url: 'https://example.test' }, resolve, send));
    assert.equal(refused.ok, false);
    assert.deepEqual(sent, []);
});

test('legacy whole-source pins cannot create or publish relationships even for a shared verb', async () => {
    const pair = { a: { ...input.a, kind: 'Source' }, b: { ...input.b, kind: 'Source' }, relationship: 'supports' };
    await assert.rejects(prepareConnection(pair, []), /two claims/);
    await assert.rejects(linkLocally(pair), /two claims/);
    const event = await EventBuilder.buildArticleEvent({ title: 'A', url: a.url, content: 'Words',
        respondsTo: [{ target: b.url, relationship: 'supports' }] }, [], signer.pubkey);
    await assert.rejects(send({ event, id: await Crypto.getEventHash(event), relays: [relay], storeFirst: false }), /Invalid comparison/);
    assert.deepEqual(sent, []);
});

test('local linking promotes only the chosen claims and deduplicates symmetric pairs without signing', async () => {
    await flags(false);
    await Storage.primaryIdentity.clear();
    const first = await linkLocally({ ...input, relationship: 'contradicts' });
    const second = await linkLocally({ ...input, a: input.b, b: input.a, relationship: 'contradicts' });
    assert.equal(first.id, second.id);
    assert.equal(Object.keys(await ClaimModel.getAll()).length, 2);
    assert.equal(Object.keys(await EvidenceLinker.getAll()).length, 1);
    assert.doesNotMatch(JSON.stringify(first), /PRIVATE/);
    assert.deepEqual(await listAll(), []);
});

test('reviewing a local link publishes it once and keeps one searchable copy of each claim', async () => {
    const link = await linkLocally(input);
    const plan = await prepareConnection(input, []);
    assert.deepEqual(await run(plan), { verified: true, warnings: [] });
    const saved = await EvidenceLinker.get(link.id);
    assert.equal(saved.publishedEventId, sent[2].id);
    assert.equal(saved.note, 'Compare the sampling dates.');
    assert.equal(Object.keys(await EvidenceLinker.getAll()).length, 1);
    assert.doesNotMatch(JSON.stringify(sent), /PRIVATE/);
    const all = await claimCandidates([a, b], sent);
    assert.equal(all.length, 2);
    const [only] = await claimCandidates([a, b], sent, input.b);
    assert.equal(only.item.speaker, 'Ava Reed');
    assert.equal(only.item.location, '0:15–0:19');
    assert.equal(only.entry.id, a.id);
    assert.equal(publishedCandidate(sent[0], [{ ...a, articleHash: 'changed' }]).entry.claimOnly, true);
    const published = publishedCandidate(sent[0], []);
    assert.equal(published.item.eventId, sent[0].id);
    assert.equal(published.item.claimId, '30040:' + signer.pubkey + ':' + saved.source_claim_id);
});

test('reply worker rechecks the Library sender, public profile, flag, exact payload, signer and relays', async () => {
    const target = JSON.parse(readFileSync(new URL('./fixtures/wire/30040-claim.json', import.meta.url))).event;
    const filing = { target, summary: 'Correction', contested: ['$.content'],
        evidence: [{ kind: 'url', value: 'https://example.com/record' }] };
    const event = await prepareDispute(filing, signer.pubkey);
    const msg = { event, id: await Crypto.getEventHash(event), filing, method: 'local', relays: [relay], storeFirst: false };
    await assert.rejects(send(msg), /disabled/);
    await Storage.set('xray:flags', { epistemicAuditing: true });
    await Storage.set('xray:sharing-profile', 'private');
    await assert.rejects(send(msg), /Public sharing is off/);
    await Storage.set('xray:sharing-profile', 'public');
    const sender = { id: 'test', url: globalThis.chrome.runtime.getURL('src/sidepanel/index.html') };
    const refused = await new Promise(resolve => respondCompare(msg, sender, resolve, assert.fail));
    assert.equal(refused.ok, false);
    await assert.rejects(send({ ...msg, filing: { ...filing, evidence: [] } }), /evidence/);
    await assert.rejects(send({ ...msg, filing: { ...filing, target: { ...target, content: 'fake' } } }), /signature/);
    const changed = { ...event, content: 'Switch summary' };
    await assert.rejects(send({ ...msg, event: changed, id: await Crypto.getEventHash(changed) }), /Invalid/);
    await assert.rejects(send({ ...msg, relays: ['wss://other.test'] }), /settings changed/);
    await assert.rejects(send({ ...msg, method: 'nip07' }), /settings changed/);
    await assert.rejects(send({ ...msg, event: { ...event, created_at: 1 } }), /expired/);
    assert.deepEqual(sent, []);
    const result = await send(msg);
    assert.equal(result.confirmedOk, true);
    assert.deepEqual(result.signed, sent[0]);
    assert.deepEqual((await listAll()).map(row => row.event.id), [msg.id]);
});

test('the picker excludes other claims about the same YouTube video across URL forms', async () => {
    await ClaimModel.create({ source_url: 'https://youtu.be/rmJwmIbFpQk', text: 'Another assertion.' });
    const rows = await claimCandidates([], [], { url: 'https://www.youtube.com/watch?v=rmJwmIbFpQk&t=12s' });
    assert.equal(rows.length, 0);
});

test('an assessed claim without a local article links offline and reuses the original signature at review', async t => {
    const key = Crypto.generatePrivateKey();
    const pubkey = Crypto.getPublicKey(key);
    const original = await Crypto.signEvent({ ...(await prepareConnection(input, [])).steps[1].event, pubkey }, key);
    const d = original.tags.find(t => t[0] === 'd')[1];
    const coord = '30040:' + pubkey + ':' + d;
    await Storage.set('claim_assessments', { checked: { claim_ref: {
        coord, url: b.url, text: input.assertions.second, author_pubkey: pubkey, event_id: original.id
    } } });
    const [snapshot] = await claimCandidates([], [], input.a);
    assert.equal(snapshot.entry.claimOnly, true);
    assert.equal(snapshot.item.assessed, true);
    const pair = { ...input, b: pinFor(snapshot.entry, snapshot.item) };
    const linked = await linkLocally(pair);
    assert.equal(linked.target_claim_id, coord);
    assert.equal(Object.keys(await ClaimModel.getAll()).length, 1);
    assert.equal(sent.length, 0);
    const originalSend = globalThis.chrome.runtime.sendMessage;
    t.mock.method(globalThis.chrome.runtime, 'sendMessage', async msg => {
        if (msg.type !== 'xray:relay:query') return originalSend(msg);
        assert.deepEqual(msg.filter, { kinds: [30040], authors: [pubkey], '#d': [d] });
        return { ok: true, events: [original], byRelay: { [relay]: { eose: true } } };
    });
    const review = await prepareConnection(pair, []);
    assert.equal(review.steps[1].reuse, true);
    assert.equal(review.steps[1].event.id, original.id);
    await assert.rejects(prepareConnection({ ...pair, b: { ...pair.b, eventId: 'changed' } }, []), /changed/);
});

test('stale pins and conflicting publications on a relay block writes', async () => {
    const pair = input;
    const plan = await prepareConnection(pair, []);
    await assert.rejects(run(plan, { query: async () => ({
        complete: true, events: [{ ...plan.steps[0].event, id: 'unknown' }]
    }) }), /already exists/);
    await source('Changed', 'interview', 'Another edition.');
    await assert.rejects(prepareConnection(pair, []), /changed/);
    assert.deepEqual(sent, []);
});

test('diarized speaker names resolve from saved refs and signed tags without assuming order', async () => {
    const event = { kind: 30023, content: '## Transcript — local\n\n**Speaker 2:** Yes.\n\n**Speaker 1:** No.',
        tags: [['r', a.url], ['transcript_meta', 'diarized:2:2'], ['person', 'Ava Reed', 'Speaker 1']] };
    const article = EventBuilder.reconstructArticleFromEvent(event);
    assert.deepEqual(article.transcript_meta.speakers, ['Speaker 2', 'Speaker 1']);
    assert.deepEqual([...speakerNames(null, event)], [['Speaker 1', 'Ava Reed']]);
    article.entities = [{ type: 'person', context: 'Speaker 1', entity_id: 'ava' }];
    assert.equal(speakerNames(article, event, { ava: { name: 'Ava Jones' } }).get('Speaker 1'), 'Ava Jones');
    assert.equal(speakerNames(article, event).has('Speaker 2'), false);
});

test('a published-only claim uses its exact signed coordinate, even from another identity', async () => {
    const key = Crypto.generatePrivateKey();
    const pubkey = Crypto.getPublicKey(key);
    const signed = await Crypto.signEvent(EventBuilder.buildClaimEvent({
        id: 'other-edition', text: 'An assertion', quote: 'Eight sites passed.', article_hash: a.articleHash
    }, a.url, a.title, pubkey), key);
    const [claim] = reviewRows(a, { events: [signed] });
    const plan = await prepareConnection({ ...input, a: pinFor(a, claim) }, [signed]);
    assert.equal(plan.steps[0].reuse, true);
    assert.equal(plan.steps[0].coord, '30040:' + pubkey + ':other-edition');
    assert.equal(plan.steps[0].id, signed.id);
});
