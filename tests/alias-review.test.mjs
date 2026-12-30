import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ALIAS_FORMAT, aliasFingerprint, matchAliasReview } from '../src/shared/alias-review.js';
import { EntityModel, canonicalIdOf } from '../src/shared/entity-model.js';
import { Storage } from '../src/shared/storage.js';

const active = 'f'.repeat(64);
const [a, b, c, d, e] = ['1', '2', '3', '4', '5'].map(n => 'entity_' + n.repeat(16));
const keys = new Map([['entity:' + a, '1'.repeat(64)]]);

async function fixture() {
    const rows = [[a, b, null], [b, null, a], [c, d, null], [d, null, null], [e, d, d]]
        .map(([id, before, after], i) => ({
            id, name: 'Subject ' + i, reference: String(i + 1).repeat(64),
            type: i < 2 ? 'organization' : 'person', before, after
        }));
    const current = Object.fromEntries(rows.map(({ id, name, reference, type, before }) => [id, {
        id, name, type, canonical_id: before, updated: 1, publishedEventId: 'preserved',
        ...(id === a ? { keyName: 'entity:' + a } : { subject_pubkey: reference })
    }]));
    const file = { format: ALIAS_FORMAT, active, rows, fingerprint: await aliasFingerprint(active, rows) };
    return { file, current };
}

test('an alias reversal, separation and confirmed link preserve identities and are idempotent', async () => {
    const { file, current } = await fixture();
    const original = structuredClone(current);
    const { entities, changes } = await matchAliasReview(file, active, current, keys);
    assert.deepEqual(current, original);
    assert.deepEqual(changes.map(row => row.id), [a, b, c]);
    assert.equal(canonicalIdOf(b, entities), a);
    assert.equal(canonicalIdOf(c, entities), c);
    assert.equal(canonicalIdOf(e, entities), d);
    for (const { id, after } of file.rows) {
        assert.deepEqual(entities[id], { ...original[id], canonical_id: after, updated: entities[id].updated });
    }
    assert.equal(entities[d], current[d]);
    assert.equal(entities[e], current[e]);
    assert.equal((await matchAliasReview(file, active, entities, keys)).changes.length, 0);
});

test('reject invalid alias reviews even when the supplied fingerprint matches', async () => {
    for (const mutate of [
        (r, reg) => { reg[b].subject_pubkey = active; },
        (r, reg) => { reg[c].foreign_pubkey = reg[c].subject_pubkey; },
        (r, reg) => { reg[a].keyName = 'xray:user'; },
        (r, reg) => { reg[a].canonical_id = null; },
        (r, reg) => { reg[e].canonical_id = null; },
        (r, reg) => { reg.extra = { id: 'extra', canonical_id: b }; },
        r => { r[0].after = b; }, // cycle
        r => { r[0].after = a; },
        r => { r[2].after = a; }, // wrong type
        r => { r[0].name = 'Different'; },
        r => { r.splice(3, 1); }, // missing target
        r => { r.push(r[0]); }
    ]) {
        const { file, current } = await fixture();
        mutate(file.rows, current);
        file.fingerprint = await aliasFingerprint(active, file.rows);
        await assert.rejects(matchAliasReview(file, active, current, keys), /alias/i);
    }
    const { file, current } = await fixture();
    await assert.rejects(matchAliasReview(file, '0'.repeat(64), current, keys), /identity/);
    file.fingerprint = '0'.repeat(64);
    await assert.rejects(matchAliasReview(file, active, current, keys), /fingerprint/);
});

test('saved matches preview all links, refuse a stale snapshot and commit just the registry once', async t => {
    const { file, current } = await fixture();
    const data = { entities: current, local_keys: { ['entity:' + a]: { pubkey: keys.get('entity:' + a) } },
        local_primary_identity: { pubkey: active }, preferences: { signing_method: 'local' } };
    const writes = [];
    t.mock.method(Storage, 'getStrict', async k => structuredClone(data[k]));
    t.mock.method(Storage, 'set', async (k, v) => {
        writes.push(k);
        data[k] = structuredClone(v);
        return true;
    });
    const run = review => EntityModel.reviewReferences({ savedPlan: file, active, review, articles: [],
        history: { events: new Map(), delegated: new Map() } });
    assert.equal((await run(() => false)).applied, 0);
    await assert.rejects(run(() => { current[a].updated++; return true; }), /registry or keys changed/);
    assert.equal(writes.length, 0);
    const result = await run(({ aliases, fingerprint }) => {
        assert.equal(aliases.length, 5);
        assert.equal(aliases.filter(x => x.changed).length, 3);
        assert.equal(fingerprint, file.fingerprint);
        return true;
    });
    assert.equal(result.applied, 3);
    assert.equal((await run(() => assert.fail('unexpected second prompt'))).applied, 0);
    assert.deepEqual(writes, ['entities']);
});
