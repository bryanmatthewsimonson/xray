import test from 'node:test';
import assert from 'node:assert/strict';
import { Crypto } from '../src/shared/crypto.js';
import { EntityModel, generateEntityId, ENTITY_KEY_DOMAIN } from '../src/shared/entity-model.js';
import { reconcileEntityReferences } from '../src/shared/entity-reconciliation.js';
import { archiveEvidence, indexSignedArticles, reprocessArchive } from '../src/shared/archive-reprocess.js';
import { Storage } from '../src/shared/storage.js';

const privateKey = '13'.repeat(32), active = Crypto.getPublicKey(privateKey);
const primary = { privateKey, pubkey: active };
const history = { events: new Map(), delegated: new Map() };
const id = await generateEntityId('person', 'Test Person');
const ref = { entity_id: id, type: 'person', name: 'Test Person', context: 'speaker' };
const text = 'A saved statement from an interview.';

function fixture() {
    const r = { id, type: ref.type, name: ref.name, keyName: 'entity:' + id, derived_from: active };
    const a = { urlHash: 'a', articleHash: 'new', source: 'capture', url: 'https://example.com/a',
        article: { markdown: 'Transcript fetch failed', entities: [{ ...ref }] },
        priorVersions: [{ articleHash: 'old', article: { markdown: text } }] };
    const b = { urlHash: 'b', articleHash: 'other', source: 'capture', url: 'https://example.com/b',
        article: { markdown: 'Unrelated', entities: [] } };
    const claims = { c: { id: 'c', source: id, source_url: a.url + '/', quote: text, article_hash: 'old' } };
    const articles = [b, a];
    return { entities: { [id]: r }, publicKeys: new Map(), history, primary, active, articles, claims,
        readArticle: key => articles.find(x => x.urlHash === key), signedArticles: new Map() };
}
const run = x => reprocessArchive({ ...x, plan: reconcileEntityReferences(x) });

test('critical records run first, prior text can support a stamped subject without installing a key', async () => {
    const input = fixture();
    const before = structuredClone({ ...input, readArticle: null });
    const result = await run(input);
    const expected = Crypto.getPublicKey(await Crypto.deriveChildKey(privateKey, ENTITY_KEY_DOMAIN, id));
    assert.deepEqual(result.scan.sources.map(s => s.slot), ['a', 'b']);
    assert.deepEqual(result.scan.sources[0].matches, [{ id: 'c', hash: 1, quote: 1 }]);
    assert.deepEqual(result.changes, [{ id, kind: 'derived' }]);
    assert.equal(result.entities[id].subject_pubkey, expected);
    assert.equal(result.entities[id].keyName, null);
    assert.equal(result.entities[id].referenceRecovery.keyName, 'entity:' + id);
    assert.equal(JSON.stringify(result).includes(privateKey), false);
    assert.deepEqual({ ...input, readArticle: null }, before);
    assert.deepEqual((await run({ ...input, entities: result.entities })).changes, []);
});

test('text alone cannot supply a reference, replace a key or resolve contradictory history', async () => {
    for (const alter of [
        x => { delete x.entities[id].derived_from; },
        x => { x.entities[id].derived_from = 'e'.repeat(64); },
        x => { x.entities[id].publishedEventId = '3'.repeat(64); },
        x => { x.entities[id].keyName = 'user'; },
        x => { x.entities[id].name = 'Namesake'; },
        x => { x.publicKeys.set('entity:' + id, '4'.repeat(64)); },
        x => { x.articles[1].article.entities = []; },
        x => { x.articles[1].priorVersions = []; },
        x => { x.articles[1].source = 'relay'; },
        x => { x.articles[1].priorVersions[0].article.entities = [{ ...ref, name: 'Other' }]; },
        x => { x.signedArticles.set('v', { tags: [['p', '8'.repeat(64)], ['person', ref.name]] }); }
    ]) {
        const input = fixture();
        alter(input);
        assert.deepEqual((await run(input)).changes, []);
    }
    await assert.rejects(run({ ...fixture(), primary: { pubkey: active, privateKey: '23'.repeat(32) } }), /unavailable/);
    await assert.rejects(run({ ...fixture(), readArticle: () => null }), /changed/);
});

async function imported() {
    const x = fixture();
    const pk = '5'.repeat(64), sourceId = 'entity_' + 'b'.repeat(16);
    x.entities = { [sourceId]: { id: sourceId, name: ref.name, type: ref.type, foreign_pubkey: pk } };
    const a = x.articles[1];
    a.source = 'relay';
    const event = await Crypto.signEvent({ kind: 30023, pubkey: active, created_at: 33, content: text,
        tags: [['r', a.url], ['p', pk, '', ref.context], ['person', ref.name, ref.context]] }, privateKey);
    a.publishedEventId = a.article._nostrEventId = event.id;
    a.article._nostrPubkey = active;
    x.signedArticles = indexSignedArticles([{ kind: 30023, pubkey: active, eventId: event.id, event }]);
    return x;
}

test('import recovery requires the signed coordinate, typed pair, context and a unique existing read-only subject', async () => {
    const x = await imported();
    const plan = await run(x);
    assert.deepEqual(plan.changes, [{ id, kind: 'imported' }]);
    assert.equal(plan.entities[id].foreign_pubkey, '5'.repeat(64));
    assert.ok(EntityModel.isForeign(plan.entities[id]));
    assert.equal(plan.entities[id].referenceRecovery.eventId, x.articles[1].publishedEventId);
    assert.deepEqual((await run({ ...x, entities: plan.entities })).changes, []);
    for (const alter of [
        a => { a.article._nostrPubkey = '2'.repeat(64); },
        a => { a.article._nostrEventId = '3'.repeat(64); },
        a => { a.url = 'https://example.com/other'; },
        a => { a.article.entities[0].context = 'author'; },
        (a, input) => { input.publicKeys.set('user', '5'.repeat(64)); },
        (a, input) => { input.entities = {}; },
        (a, input) => { input.signedArticles.set('v', { tags: [['p', '9'.repeat(64)], ['person', ref.name]] }); },
        (a, input) => { input.articles[0].article.entities = [{ ...ref }]; }
    ]) {
        const input = await imported();
        alter(input.articles[1], input);
        assert.deepEqual((await run(input)).changes, []);
    }
    x.signedArticles.values().next().value.sig = '0'.repeat(128);
    await assert.rejects(run(x), /signature/);
    assert.throws(() => indexSignedArticles([{ kind: 30023, event: { kind: 30023 } }]), /history/);
});

test('the archive review only saves the registry after confirmation and refuses stale keys or mixed modes', async t => {
    const x = fixture();
    const data = { entities: x.entities, local_keys: {}, local_primary_identity: primary, preferences: { signing_method: 'local' } };
    const writes = [];
    t.mock.method(Storage, 'getStrict', async k => structuredClone(data[k]));
    t.mock.method(Storage, 'set', async (k, v) => { data[k] = structuredClone(v); writes.push(k); return true; });
    const review = (confirm, savedPlan) => EntityModel.reviewReferences({ ...x, archive: x, review: confirm, savedPlan });
    await assert.rejects(review(() => true, {}), /separately/);
    const preview = await review(() => false);
    assert.equal(preview.applied, 0);
    assert.equal(preview.evidence.checkedClaims, 1);
    assert.equal(preview.evidence.quoteEvidence.prior, 1);
    await assert.rejects(review(() => { data.local_keys.test = { pubkey: active }; return true; }), /keys changed/);
    assert.deepEqual(writes, []);
    assert.equal((await review(() => true)).applied, 1);
    assert.equal((await review(() => assert.fail('repeat confirmation'))).applied, 0);
    assert.deepEqual(writes, ['entities']);
});

test('a signed saved passage can corroborate a quote without assigning an unsupported local subject', async () => {
    const x = fixture();
    x.articles[1].priorVersions = [];
    const event = await Crypto.signEvent({ kind: 30023, pubkey: active, created_at: 31, content: text,
        tags: [['r', x.articles[1].url]] }, privateKey);
    x.signedArticles.set(event.id, event);
    const result = await run(x);
    assert.equal(archiveEvidence(result.scan).quoteEvidence.journal, 1);
    assert.deepEqual(result.changes, []);
    event.content = 'Altered ' + text;
    await assert.rejects(run(x), /signature/);
});

test('claim coverage counts one passage once across versions and keeps unconfirmed passages separate', () => {
    const report = archiveEvidence({ verified: 0, sources: [
        { matches: [{ id: 'a', quote: 2 }, { id: 'b', quote: -1 }] },
        { matches: [{ id: 'a', quote: 0 }, { id: 'c', quote: 1 }] }
    ] });
    assert.equal(report.checkedClaims, 3);
    assert.deepEqual(report.quoteEvidence, { current: 1, prior: 1, journal: 0, unconfirmed: 1 });
});
