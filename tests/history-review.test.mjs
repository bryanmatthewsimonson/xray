import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Crypto } from '../src/shared/crypto.js';
import { generateEntityId, entityForSource, claimEntityId } from '../src/shared/entity-id.js';
import { EntityModel } from '../src/shared/entity-model.js';
import { Storage } from '../src/shared/storage.js';
import { HISTORY_FORMAT, planHistoryReview, matchHistoryReview } from '../src/shared/history-review.js';

const seed = '11'.repeat(32), original = '12'.repeat(32), subject = '13'.repeat(32);
const author = Crypto.getPublicKey(original), active = Crypto.getPublicKey(seed), pk = Crypto.getPublicKey(subject);
const name = 'Local newspaper', type = 'organization', id = await generateEntityId(type, name);
const address = 'entity_' + 'a'.repeat(64), url = 'https://example.org/story';
const sign = (priv, kind, tags, content = '') => Crypto.signEvent({
    pubkey: Crypto.getPublicKey(priv), kind, tags, content, created_at: 17
}, priv);

async function fixture(scoped = false) {
    const current = scoped ? { [id]: { id, name, type, keyName: 'entity:' + id } } : {};
    const publicKeys = new Map(scoped ? [['entity:' + id, author]] : []);
    const plan = { changes: [], held: scoped ? [] : [{ id, reason: 'no evidence' }], entities: current };
    const signedArticles = new Map(), events = new Map();
    for (const priv of [original, seed]) {
        const article = await sign(priv, 30023, [['r', url], ['p', pk, '', 'publication'], ['org', name, 'publication']]);
        const edge = await sign(priv, 32125, [['d', address + ':' + url + ':publication'], ['r', url],
            ['relationship', 'publication'], ['p', pk, '', 'publication'], ['entity-name', name], ['entity-type', type]]);
        signedArticles.set(article.id, article);
        events.set(edge.id, edge);
    }
    const eventId = signedArticles.keys().next().value;
    const articles = [{ url, publishedEventId: eventId, article: { entities: [{ entity_id: id, name, type, context: 'publication' }] } }];
    return { current, publicKeys, plan, active, history: { events }, signedArticles, articles, requests: [{ id, eventId }] };
}

test('paired signed copies recover a read-only article ID once and retain both relationship witnesses', async () => {
    const args = await fixture(), before = structuredClone(args);
    const one = await planHistoryReview(args);
    assert.deepEqual(args, before);
    assert.equal(one.entities[id].foreign_pubkey, pk);
    assert.equal(one.entities[id].keyName, null);
    assert.equal(one.historical.relationships, 2);
    assert.equal(one.held.length, 0);
    const saved = { active, format: HISTORY_FORMAT, requests: args.requests, fingerprint: one.historical.fingerprint };
    const two = await matchHistoryReview({ ...args, saved, plan: one, current: one.entities });
    assert.deepEqual(two.changes, []);
    assert.deepEqual(two.entities, one.entities);
    await assert.rejects(matchHistoryReview({ ...args, saved: { ...saved, active: author } }));
    await assert.rejects(matchHistoryReview({ ...args, saved: { ...saved, fingerprint: pk } }));
});

test('a source-only repair does not overwrite either keyed ID or affect a different article', async t => {
    const args = await fixture(true);
    args.current[address] = { name, type, id: address, keyName: 'entity:' + address };
    args.publicKeys.set('entity:' + address, author);
    const one = await planHistoryReview(args);
    assert.equal(one.entities[id], args.current[id]);
    assert.equal(one.entities[address], args.current[address]);
    const entry = one.entities[one.changes[0].id];
    assert.equal(entry.foreign_pubkey, pk);
    assert.equal(entry.id, 'entity_' + (await Crypto.sha256('foreign:' + pk)).slice(0, 16));
    t.mock.method(Storage, 'get', async () => structuredClone(one.entities));
    const registry = await EntityModel.getAll();
    for (const candidate of [registry[id], registry[address], await EntityModel.get(id)]) {
        assert.equal(entityForSource(candidate, url + '?utm_source=x').keypair.pubkey, pk);
        assert.equal(entityForSource(candidate, url).keypair.privateKey, null);
        assert.equal(entityForSource(candidate, url + '/different'), candidate);
    }
    const again = await planHistoryReview({ ...args, plan: one, current: one.entities });
    assert.equal(again.changes.length, 0);
});

test('conflicting tags, wrong author, changed URL, missing signature or disputed relationships stop review', async () => {
    const args = await fixture();
    for (const change of [
        x => { x.active = pk; },
        x => { x.articles[0].url += '/other'; },
        x => { x.articles[0].article.entities[0].context = 'author'; },
        x => { x.signedArticles.values().next().value.sig = '0'.repeat(128); },
        x => { x.history.events.values().next().value.tags[3][1] = author; },
        x => { x.publicKeys.set('entity:' + id, active); },
        x => { x.requests.push(x.requests[0]); }
    ]) {
        const x = structuredClone(args);
        change(x);
        await assert.rejects(planHistoryReview(x), /Historical evidence/);
        assert.deepEqual(x.current, {});
    }
});

test('a signed sync snapshot yields the original public subject only, with no key installation', async () => {
    const row = { name, type, id, created: 16, keyName: 'entity:' + id };
    const record = { ...row, keypair: { privateKey: subject, pubkey: pk } };
    const payload = await Crypto.nip44Encrypt(JSON.stringify(record), await Crypto.nip44GetConversationKey(original, author));
    const event = await sign(original, 30078, [['d', id], ['L', 'xray/entity-sync']], payload);
    const args = await fixture();
    args.current[id] = row;
    args.history.events.clear();
    args.requests = [{ id, eventId: event.id }];
    args.readEvent = async () => ({ event, kind: event.kind, eventId: event.id, pubkey: author });
    args.readProfile = async () => ({ pubkey: author, privateKey: original });
    const result = await planHistoryReview(args);
    assert.equal(result.entities[id].foreign_pubkey, pk);
    assert.equal(result.entities[id].keyName, null);
    assert.equal(JSON.stringify(result).includes(subject), false);
    assert.equal(JSON.stringify(result).includes(original), false);
    assert.equal(args.publicKeys.size, 0);
    await assert.rejects(planHistoryReview({ ...args, readProfile: async () => null }));
    args.current[id].created++;
    await assert.rejects(planHistoryReview(args));
});

test('only the witnessed claim can retain the historical alias instead of the canonical ID', () => {
    const row = { id, foreign_pubkey: pk, canonical_id: address, referenceRecovery: {
        method: 'history-review', claims: [{ id: 'claim_one', url, role: 'about' }]
    } };
    const registry = { [id]: row, [address]: { id: address } };
    assert.equal(claimEntityId(id, registry, 'claim_one', url, 'about'), id);
    assert.equal(claimEntityId(id, registry, 'claim_two', url, 'about'), address);
    assert.equal(claimEntityId(id, registry, 'claim_one', url, 'source'), address);
    assert.equal(claimEntityId(id, registry, 'claim_one', url + '/2', 'about'), address);
});
