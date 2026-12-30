import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseBackupBytes, readBackupFile } from '../src/shared/backup-file.js';
import { matchSavedReferences, reconcileEntityReferences, repairFingerprint } from '../src/shared/entity-reconciliation.js';
import { planEntityRecords } from '../src/shared/entity-publication.js';
import { Storage } from '../src/shared/storage.js';
import { EntityModel } from '../src/shared/entity-model.js';
import { verifyEntityHistory } from '../tools/verify-entity-history.mjs';

const active = '1'.repeat(64), pk = '2'.repeat(64), other = '3'.repeat(64);
const id = 'entity_' + 'a'.repeat(16), sourceId = 'entity_' + 'b'.repeat(16);
const keyName = 'entity:' + id;
const profile = { kind: 0, pubkey: pk, id: '4'.repeat(64), content: '{"name":"Subject"}', tags: [] };
const manifest = { id: '5'.repeat(64), kind: 30069, pubkey: active,
    tags: [['d', 'xray-owned-keys'], ['owned', pk, id, 'Subject']] };
const source = { id: sourceId, name: 'Subject', type: 'person', keyName: null, foreign_pubkey: pk };
const relation = { kind: 32125, id: '6'.repeat(64), pubkey: active, created_at: 42, tags: [
    ['d', id + ':https://example.org:about'], ['r', 'https://example.org'], ['relationship', 'about'],
    ['p', pk, '', 'about'], ['entity-name', 'Subject'], ['entity-type', 'person']
] };

function fixture() {
    return {
        entities: { [id]: { id, name: 'Subject', type: 'person', keyName, derived_from: active,
            publishedProfileEventId: profile.id, canonical_id: sourceId } },
        publicKeys: new Map(), active, articles: [],
        history: { events: new Map([[profile.id, profile], [manifest.id, manifest]]),
            delegated: new Map([[profile.id, active]]) }
    };
}

test('public recovery is immutable and idempotent, retaining the original key slot and history', () => {
    const input = fixture(), original = structuredClone(input);
    const { entities, changes } = reconcileEntityReferences(input);
    assert.deepEqual(input, original);
    assert.deepEqual(changes, [{ id, kind: 'local' }]);
    assert.deepEqual(entities[id], { ...input.entities[id], subject_pubkey: pk, keyName: null,
        origin: 'local', referenceRecovery: { keyName, eventId: profile.id } });
    const again = reconcileEntityReferences({ ...input, entities });
    assert.deepEqual(again.entities, entities);
    assert.equal(again.changes.length, 0);
});

test('the same repair fingerprint requires the same identity and bindings, independent of row order', async () => {
    const first = reconcileEntityReferences(fixture());
    const second = { ...first.entities[id], id: sourceId, subject_pubkey: other };
    const plan = { entities: { ...first.entities, [sourceId]: second },
        changes: [...first.changes, { id: sourceId, kind: 'local' }] };
    const expected = await repairFingerprint(active, plan);
    plan.changes.reverse();
    assert.equal(await repairFingerprint(active, plan), expected);
    assert.notEqual(await repairFingerprint(other, plan), expected);
    second.subject_pubkey = '7'.repeat(64);
    assert.notEqual(await repairFingerprint(active, plan), expected);
});

test('a saved plan selects verified local repairs and cannot supply new bindings or replace a key', async () => {
    const input = fixture();
    const plan = reconcileEntityReferences(input);
    const saved = {
        format: 'xray-reference-plan/1', active, fingerprint: await repairFingerprint(active, plan),
        changes: [{ id, kind: 'local', name: 'Subject', type: 'person', reference: pk, canonicalId: sourceId,
            sourceId: null, eventId: profile.id }]
    };
    const select = (file, local = plan) => matchSavedReferences(file, active, input.entities, local);
    const recovered = await select(saved);
    assert.deepEqual(recovered, plan);
    assert.equal(recovered.entities[id], plan.entities[id]);
    const again = reconcileEntityReferences({ ...input, entities: recovered.entities });
    assert.deepEqual((await matchSavedReferences(saved, active, recovered.entities, again)).changes, []);
    for (const edit of [
        p => { p.active = other; },
        p => { p.changes[0].reference = other; },
        p => { p.changes[0].eventId = manifest.id; },
        p => { p.changes[0].kind = 'foreign'; },
        p => { p.fingerprint = '0'.repeat(64); },
        p => p.changes.push(p.changes[0])
    ]) {
        const file = structuredClone(saved);
        edit(file);
        await assert.rejects(select(file));
    }
    const extra = { ...plan, changes: [...plan.changes, { id: sourceId, kind: 'foreign' }],
        entities: { ...plan.entities, [sourceId]: source } };
    assert.deepEqual(await select(saved, extra), plan);
    input.publicKeys.set(keyName, other);
    await assert.rejects(select(saved, reconcileEntityReferences(input)));
});

test('a stamp, active manifest and matching verified delegation are all needed for a local binding', () => {
    for (const alter of [
        x => x.history.delegated.clear(),
        x => x.history.events.delete(profile.id),
        x => x.history.events.delete(manifest.id),
        x => x.publicKeys.set(keyName, other),
        x => { x.entities[id].keyName = 'xray:user'; },
        x => { x.entities[id].derived_from = other; },
        x => { x.entities[id].name = 'Namesake'; },
        x => { x.active = other; },
        x => x.history.events.set(relation.id, { ...relation, tags: relation.tags.map(t =>
            t[0] === 'p' ? ['p', other, '', 'about'] : t) })
    ]) {
        const input = fixture();
        alter(input);
        assert.deepEqual(reconcileEntityReferences(input).changes, []);
    }
});

test('an existing foreign profile remains foreign and preserves an explicit alias target', () => {
    const input = fixture();
    delete input.entities[id].derived_from;
    input.entities[sourceId] = source;
    input.history.events.delete(manifest.id);
    input.history.delegated.clear();
    const { entities } = reconcileEntityReferences(input);
    assert.equal(entities[id].foreign_pubkey, pk);
    assert.equal(entities[id].canonical_id, sourceId);
    assert.equal(entities[id].referenceRecovery.sourceId, sourceId);
    assert.equal(entities[id].subject_pubkey, undefined);
    assert.equal(entities[sourceId], source);
});

test('an absent article id requires a matching active relationship and an existing foreign subject', () => {
    const input = fixture();
    input.entities = { [sourceId]: source };
    input.articles = [{ article: { entities: [{ entity_id: id, type: 'person', name: 'Subject' }] } }];
    const events = input.history.events = new Map();
    assert.equal(reconcileEntityReferences(input).changes.length, 0);
    events.set(relation.id, { ...relation, pubkey: other });
    assert.equal(reconcileEntityReferences(input).changes.length, 0);
    events.set(relation.id, relation);
    const { entities } = reconcileEntityReferences(input);
    assert.equal(entities[id].foreign_pubkey, pk);
    assert.equal(entities[id].keyName, null);
    assert.equal(entities[id].referenceRecovery.eventId, relation.id);
    input.articles[0].article.entities[0].type = 'case';
    assert.equal(reconcileEntityReferences(input).changes.length, 0);
});

test('damaged signatures and journal metadata fail before reconciliation', async () => {
    const row = { kind: 0, event: { ...profile, created_at: 1, sig: '0'.repeat(128) }, eventId: profile.id, pubkey: pk };
    await assert.rejects(verifyEntityHistory([row]), /signature/);
    await assert.rejects(verifyEntityHistory([{ ...row, pubkey: other }]), /metadata/);
});

test('a reviewed repair changes only the registry, refuses stale data and never writes twice', async t => {
    const input = fixture();
    const data = {
        entities: input.entities, local_keys: {}, preferences: { signing_method: 'local' },
        local_primary_identity: { pubkey: active }
    };
    t.mock.method(Storage, 'getStrict', async k => structuredClone(data[k]));
    const writes = [];
    t.mock.method(Storage, 'set', async (k, v) => {
        writes.push(k);
        data[k] = structuredClone(v);
        return true;
    });
    const run = review => EntityModel.reviewReferences({ ...input, review });
    assert.equal((await run(() => false)).applied, 0);
    await assert.rejects(run(() => { data.local_primary_identity.pubkey = other; return true; }), /identity changed/);
    data.local_primary_identity.pubkey = active;
    await assert.rejects(run(() => { data.entities[id].updated = 2; return true; }), /registry or keys changed/);
    await assert.rejects(run(() => { data.local_keys[keyName] = { pubkey: other }; return true; }), /registry or keys changed/);
    delete data.local_keys[keyName];
    assert.equal(writes.length, 0);
    let shown;
    const result = await run(({ fingerprint }) => { shown = fingerprint; return true; });
    assert.equal(result.applied, 1);
    assert.match(shown, /^[0-9a-f]{64}$/);
    assert.equal(result.fingerprint, shown);
    assert.equal(data.entities[id].updated, 2);
    assert.equal(data.entities[id].subject_pubkey, pk);
    assert.equal((await run(() => assert.fail('No repeat review'))).applied, 0);
    assert.deepEqual(writes, ['entities']);
});

test('missing and cyclic canonical links cannot create partial replacement records', async () => {
    const a = { id, type: 'person', canonical_id: sourceId, keypair: { pubkey: pk } };
    const b = { id: sourceId, type: 'person', canonical_id: id, keypair: { pubkey: other } };
    for (const entities of [{ [id]: a }, { [id]: a, [sourceId]: b }]) {
        const plan = await planEntityRecords({ ids: [id], entities, pubkey: active, relays: ['wss://example.org'] });
        assert.equal(plan.records.length, 0);
        assert.ok(plan.unresolved.includes(id));
    }
});

test('row-wise backup reader preserves escaped strings, unicode, null stores and nested content', async () => {
    const backup = { format: 'xray-backup/1', storage: { nested: '{"databases":{},"text":"🕊"}' }, databases: {
        archive: { articles: [{ tags: [['a', '],{'], ['r', 'foo"\\bar']] }, { name: '☀' }], source_documents: null },
        journal: { empty: [], events: [relation, manifest] }
    } };
    const bytes = Buffer.from(JSON.stringify(backup));
    assert.deepEqual(parseBackupBytes(bytes).backup, backup);
    assert.deepEqual(await readBackupFile(new Blob([bytes])), backup);
    assert.throws(() => parseBackupBytes(bytes.subarray(0, -5)));
    assert.throws(() => parseBackupBytes(Buffer.from('{"storage":{},"databases":{"db":{"a":[{},]}}}')));
});
