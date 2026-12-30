import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Crypto } from '../src/shared/crypto.js';
import { generateEntityId, entityForSource } from '../src/shared/entity-id.js';
import { reviewDecisions, unlinkedFingerprint, DECISIONS_FORMAT } from '../src/shared/entity-decisions.js';
import { EventBuilder } from '../src/shared/event-builder.js';
import { repairFingerprint } from '../src/shared/entity-reconciliation.js';

const key = '14'.repeat(32), active = Crypto.getPublicKey(key);
const reference = Crypto.getPublicKey('15'.repeat(32)), alternate = Crypto.getPublicKey('16'.repeat(32));
const type = 'organization', name = 'Example Council', id = await generateEntityId(type, name);
const url = 'https://example.org/one', other = 'https://example.org/two';
const sign = (kind, tags, content = '') => Crypto.signEvent({ created_at: 7, pubkey: active, kind, tags, content }, key);
const stamp = 'a'.repeat(64), hash = 'b'.repeat(64);
const ref = { entity_id: id, type, name, context: 'reported' };
const date = '2020-01-02', quote = 'Air quality was sampled on January 2, 2020.';
const anchor = [{ type: 'TextQuoteSelector', exact: quote }];
const fingerprint = async saved => {
    saved.fingerprint = await Crypto.sha256(JSON.stringify([saved.active, saved.items, saved.correction]));
    return saved;
};

async function fixture(fresh = false) {
    const item = { id, reference, mode: fresh ? 'fresh' : 'foreign', profileEventId: fresh ? null : stamp,
        claimIds: ['claim_one'], articles: [], overrides: [] };
    const current = { [id]: { id, name, type, keyName: 'entity:' + id } };
    const history = { events: new Map(), delegated: new Map() };
    const claim = { id: 'claim_one', about: [id], source_url: url, text: 'Test claim' };
    const articleTags = [['r', url]], claimTags = [['d', claim.id], ['r', url]];
    if (fresh) {
        Object.assign(claim, { text: 'created_date: ' + date, fact: { field: 'created_date', value: date },
            article_hash: hash, anchor, quote });
        claimTags.push(['x', hash], ['anchor', JSON.stringify(anchor)], ['quote', quote]);
    } else {
        current[id].publishedEventId = stamp;
        history.events.set(stamp, { kind: 0, pubkey: reference, tags: [], content: JSON.stringify({ name }) });
        for (const pk of [reference, alternate]) {
            const uid = 'entity_' + pk;
            current[uid] = { id: uid, type, name, keyName: null, foreign_pubkey: pk };
        }
        articleTags.push(['p', alternate, '', ref.context], ['org', name, ref.context]);
        claimTags.push(['p', alternate, '', 'about'], ['entity', name, 'about']);
    }
    const article = await sign(30023, articleTags), event = await sign(30040, claimTags, claim.text);
    claim.publishedEventId = event.id;
    item.articles.push(article.id);
    if (!fresh) item.overrides.push({ eventId: article.id, reference: alternate });
    const correction = fresh ? { claimId: claim.id, eventId: event.id, entityId: id, field: 'sampling_date',
        value: date, text: 'The date was the sampling date.' } : null;
    const saved = await fingerprint({ format: DECISIONS_FORMAT, active, items: [item], correction });
    const plan = { entities: { ...current, extra: {} }, held: [{ id, reason: fresh ? 'no evidence' : 'conflict' }],
        changes: [{ id: 'extra', kind: 'local' }] };
    return { active, plan, current, history, saved, publicKeys: new Map(), claims: { [claim.id]: claim },
        articles: [{ url, articleHash: hash, publishedEventId: article.id, article: { entities: [{ ...ref }] } }],
        signedArticles: new Map([[article.id, article]]), signedClaims: new Map([[event.id, event]]) };
}

async function articleOnly() {
    const args = await fixture(true);
    const otherName = 'Separate record', idle = await generateEntityId(type, otherName);
    const row = { name: otherName, type, id: idle, keyName: 'entity:' + idle, created: 8, updated: 10 };
    args.current[id].created = 6;
    args.current[id].updated = 7;
    args.current[idle] = args.plan.entities[idle] = row;
    args.plan.held.push({ id: idle, reason: 'no evidence' });
    args.articles[0].urlHash = 'url-one';
    args.claims = {};
    args.signedClaims.clear();
    args.saved.correction = null;
    const item = args.saved.items[0];
    item.claimIds = [];
    item.unlinkedHash = await unlinkedFingerprint(args.current[id], args.articles);
    args.saved.items.push({ ...item, mode: 'dormant', id: idle, reference: null, articles: [],
        unlinkedHash: await unlinkedFingerprint(row, args.articles) });
    await fingerprint(args.saved);
    return { args, idle };
}

test('a signed article with no linked claims gets a fresh reference while dormant rows stay identical', async () => {
    const { args, idle } = await articleOnly();
    const before = structuredClone(args);
    const result = await reviewDecisions(args);
    assert.deepEqual(args, before);
    assert.deepEqual(result.changes, [{ kind: 'fresh', id }]);
    assert.equal(result.entities[id].subject_pubkey, reference);
    assert.equal(result.entities[id].keyName, null);
    assert.equal(result.entities[idle], args.current[idle]);
    assert.deepEqual(result.held, [{ id: idle, reason: 'dormant' }]);
    assert.deepEqual(result.decisions.dormant, ['Separate record']);
    assert.equal(result.decisions.correction, null);
    const again = await reviewDecisions({ ...args, current: result.entities,
        plan: { ...args.plan, entities: result.entities, changes: [] } });
    assert.deepEqual(again.changes, []);
    assert.deepEqual(again.entities, result.entities);
});

test('a dormant hold cannot conceal new links and article-only approval cannot drift to a new context', async () => {
    const { args, idle } = await articleOnly();
    for (const change of [
        x => { x.claims.new = { id: 'new', about: [idle] }; },
        x => { x.articles[0].article.entities.push({ ...ref, entity_id: idle }); },
        x => { x.plan.entities.extra.canonical_id = idle; },
        x => { x.publicKeys.set('entity:' + idle, alternate); },
        x => { x.saved.items[1].reference = alternate; },
        x => { x.articles[0].article.entities[0].context = 'another context'; },
        x => { x.articles[0].articleHash = 'changed'; },
        x => { x.current[id].updated++; },
        x => { delete x.saved.items[0].unlinkedHash; }
    ]) {
        const x = structuredClone(args);
        change(x);
        await fingerprint(x.saved);
        await assert.rejects(reviewDecisions(x), /do not match/);
    }
});

test('review selects only approved IDs and preserves alternate subjects for this source in all three event types', async () => {
    const args = await fixture(), before = structuredClone(args);
    const plan = await reviewDecisions(args);
    assert.deepEqual(args, before);
    assert.equal(plan.skipped, 1);
    assert.equal(plan.entities.extra, undefined);
    const row = { ...plan.entities[id], keypair: { pubkey: reference } };
    const registry = { [id]: row };
    assert.equal(entityForSource(row, other), row);
    assert.equal(entityForSource(row, url + '?utm_source=x').foreign_pubkey, alternate);
    for (const [source, desired] of [[url, alternate], [other, reference]]) {
        const c = { ...args.claims.claim_one, source_url: source, source: id };
        const article = await EventBuilder.buildArticleEvent({ url: source, title: 'Test', markdown: 'text' },
            [ref], active, [], null, registry);
        const claim = EventBuilder.buildClaimEvent(c, source, '', active, registry);
        const relationship = EventBuilder.buildEntityRelationshipEvent(row, source, 'about', active, c.id);
        assert.deepEqual(claim.tags.filter(t => t[0] === 'p').map(t => t[1]), [desired, desired]);
        for (const event of [article, claim, relationship]) {
            assert.equal(event.pubkey, active);
            assert.equal(event.tags.find(t => t[0] === 'p')[1], desired);
        }
        assert.equal(relationship.tags[0][1], id + ':' + source + ':about');
    }
    const changed = structuredClone(plan);
    changed.entities[id].referenceRecovery.sources.length = 0;
    assert.notEqual(await repairFingerprint(active, changed), await repairFingerprint(active, plan));
    assert.equal(row.keypair.pubkey, reference);
});

test('a fresh public reference and a private correction leave the signed original and claim intact on both passes', async () => {
    const args = await fixture(true), before = structuredClone(args);
    const one = await reviewDecisions(args), row = one.entities[id];
    assert.deepEqual(args, before);
    assert.equal(row.subject_pubkey, reference);
    assert.equal(row.keyName, null);
    assert.equal(one.corrections.claim_one.correctsEventId, args.claims.claim_one.publishedEventId);
    assert.equal(one.corrections.claim_one.field, 'sampling_date');
    const event = EventBuilder.buildClaimEvent(args.claims.claim_one, url, '', active, { [id]: row });
    assert.equal(event.content, 'created_date: ' + date);
    assert.equal(JSON.stringify(event).includes(one.corrections.claim_one.text), false);
    const again = await reviewDecisions({ ...args, current: one.entities, plan: { ...one, changes: [] },
        corrections: one.corrections });
    assert.deepEqual(again.changes, []);
    assert.deepEqual(again.corrections, one.corrections);
});

test('review fails closed on signer, signature, provenance, source, key, claim or correction drift', async () => {
    const example = await fixture(), fresh = await fixture(true);
    for (const change of [
        x => { x.active = alternate; },
        x => { x.publicKeys.set('entity:' + id, active); },
        x => { x.current[id].canonical_id = 'entity_' + alternate; },
        x => { x.saved.items[0].overrides[0].reference = reference; },
        x => { x.signedArticles.values().next().value.sig = '0'.repeat(128); },
        x => { x.signedClaims.values().next().value.content = 'edited'; },
        x => { x.claims.claim_one.source_url = other; },
        x => { x.articles[0].article.entities[0].context = 'other'; },
        x => { x.current['entity_' + alternate].name = 'Someone else'; }
    ]) {
        const x = structuredClone(example);
        change(x);
        await fingerprint(x.saved);
        await assert.rejects(reviewDecisions(x), /do not match/);
    }
    for (const change of [
        x => { x.saved.items[0].reference = active; },
        x => { x.publicKeys.set('other', reference); },
        x => { x.saved.correction.value = '2000-01-01'; },
        x => { x.claims.claim_one.quote = 'other'; },
        x => { x.corrections = { claim_one: { text: 'existing' } }; }
    ]) {
        const x = structuredClone(fresh);
        change(x);
        await fingerprint(x.saved);
        await assert.rejects(reviewDecisions(x), /do not match/);
    }
});
