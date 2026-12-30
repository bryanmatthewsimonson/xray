// Case collaboration bundle tests — Phase 11.8.
// Same chrome.storage.local shim pattern as entity-model.test.mjs.
//
// The shim's Map doubles as "two devices": exporting from a seeded
// store, wiping it (resetState), and importing simulates the
// collaborator's fresh install.

import { test } from 'node:test';
import assert from 'node:assert/strict';

const _stateStore = new Map();
globalThis.chrome = {
    storage: {
        local: {
            get(keys, cb) {
                const out = {};
                for (const k of Array.isArray(keys) ? keys : [keys]) {
                    if (_stateStore.has(k)) out[k] = _stateStore.get(k);
                }
                cb(out);
            },
            set(obj, cb) {
                for (const [k, v] of Object.entries(obj)) _stateStore.set(k, v);
                cb && cb();
            },
            remove(keys, cb) {
                for (const k of Array.isArray(keys) ? keys : [keys]) _stateStore.delete(k);
                cb && cb();
            }
        }
    }
};

const { collectCaseBundle, buildCaseBundleJson, isCaseBundle, importCaseBundle,
        CASE_BUNDLE_FORMAT } = await import('../src/shared/case-bundle.js');
const { EntityModel } = await import('../src/shared/entity-model.js');
const { ClaimModel } = await import('../src/shared/claim-model.js');
const { LocalKeyManager } = await import('../src/shared/local-key-manager.js');
const { Storage } = await import('../src/shared/storage.js');
const { seedPrimary, createLegacyEntity, seedSyncKey } = await import('./seed-primary.mjs');

// Legacy fixtures require a primary for child derivation.
function resetState() {
    _stateStore.clear();
    LocalKeyManager.keys.clear();
    seedPrimary(_stateStore);
}

async function seedCase() {
    const kase   = await createLegacyEntity({ name: 'Bricks & Minifigs scandal', type: 'case' });
    const person = await createLegacyEntity({ name: 'Ben Schneider', type: 'person' });
    const org    = await createLegacyEntity({ name: 'Bricks & Minifigs', type: 'organization' });
    await ClaimModel.create({
        text: 'The collection was illegally retained.',
        source_url: 'https://example.com/v1',
        about: [kase.id, person.id],
        source: org.id
    });
    // Renamed after creation — id no longer matches sha(type:name);
    // the bundle must preserve the ORIGINAL id.
    const renamed = await EntityModel.update(person.id, { name: 'Reckless Ben' });
    assert.equal(renamed.id, person.id);
    return { kase, person, org };
}

// ---------------------------------------------------------------------

test('bundle: collect gathers the case orbit with public references only', async () => {
    resetState();
    const { kase, person, org } = await seedCase();
    // An unrelated entity must NOT ride along.
    await EntityModel.create({ name: 'Unrelated', type: 'thing' });

    const bundle = await collectCaseBundle(kase.id);
    assert.equal(bundle.format, CASE_BUNDLE_FORMAT);
    assert.equal(bundle.case_id, kase.id);
    assert.deepEqual(bundle.entities.map((e) => e.id).sort(),
        [kase.id, person.id, org.id].sort(), 'case + about + entity source, nothing else');
    for (const e of bundle.entities) {
        assert.match(e.subject_pubkey, /^[0-9a-f]{64}$/);
        assert.equal(e.privkey, undefined);
        assert.equal(e.keyName, undefined);
    }
    const ben = bundle.entities.find((e) => e.id === person.id);
    assert.equal(ben.name, 'Reckless Ben', 'post-rename name with the ORIGINAL id');

    const json = buildCaseBundleJson(bundle, '2026-06-10T12:00:00.000Z');
    assert.ok(isCaseBundle(JSON.parse(json)));
    assert.equal(isCaseBundle([{ id: 'x' }]), false, 'legacy array export is not a bundle');
});

test('bundle: import on a fresh install — same ids, same pubkeys', async () => {
    resetState();
    const { kase, person } = await seedCase();
    const bundle = await collectCaseBundle(kase.id);
    const exporterPubkeys = new Map();
    for (const id of [kase.id, person.id]) {
        exporterPubkeys.set(id, (await EntityModel.get(id)).keypair.pubkey);
    }

    // "Device B": wipe everything, import the parsed bundle. Device B
    // gets its OWN primary — with the SAME seeded primary, Option C's
    // deterministic derivation would reproduce the exporter's pubkeys
    // even if the import re-derived locally instead of installing the
    // bundle's keys, and the transport property below would be vacuous.
    resetState();
    await Storage.primaryIdentity.set('22'.repeat(32));
    const parsed = JSON.parse(buildCaseBundleJson(bundle, '2026-06-10T12:00:00.000Z'));
    const r = await importCaseBundle(parsed);
    assert.equal(r.added, 3);
    assert.equal(r.updated, 0);
    assert.equal(r.keysInstalled, 0);
    assert.deepEqual(r.conflicts, []);
    assert.equal(r.caseId, kase.id);

    // THE collaboration property: identical entity pubkeys, so both
    // sides' claims aggregate under the same #p.
    for (const [id, pubkey] of exporterPubkeys) {
        const imported = await EntityModel.get(id);
        assert.ok(imported, `${id} exists under its original id`);
        assert.equal(imported.keypair.pubkey, pubkey, 'same pubkey as the exporter');
        assert.equal(imported.keypair.privateKey, null);
    }
    const ben = await EntityModel.get(person.id);
    assert.equal(ben.name, 'Reckless Ben');

    // Re-import is idempotent: records update, no new keys.
    const again = await importCaseBundle(parsed);
    assert.equal(again.added, 0);
    assert.equal(again.updated, 3);
    assert.equal(again.keysInstalled, 0);
    assert.deepEqual(again.conflicts, []);
});

test('bundle: key conflicts keep local keys and are reported', async () => {
    resetState();
    const { kase } = await seedCase();
    const bundle = await collectCaseBundle(kase.id);

    // Device B independently created the SAME case (same name+type →
    // same deterministic id) with its OWN key. Device B gets its OWN
    // primary: under Option C entity keys are DERIVED from the primary,
    // so reusing the shared test primary would mint the identical case
    // key and the conflict this test exists to exercise would vanish.
    resetState();
    await Storage.primaryIdentity.set('22'.repeat(32));
    const local = await createLegacyEntity({ name: 'Bricks & Minifigs scandal', type: 'case' });
    assert.equal(local.id, kase.id, 'deterministic ids collide on purpose');
    const localPubkey = local.keypair.pubkey;

    const r = await importCaseBundle(JSON.parse(buildCaseBundleJson(bundle, '2026-06-10T12:00:00.000Z')));
    assert.equal(r.conflicts.length, 1, 'the case key conflicts');
    assert.ok(r.conflicts[0].includes('Bricks & Minifigs scandal'));
    assert.equal(r.added, 2, 'non-conflicting entities still import');

    const after = await EntityModel.get(local.id);
    assert.equal(after.keypair.pubkey, localPubkey, 'local key NEVER overwritten');
});

test('bundle: malformed input is rejected or skipped', async () => {
    resetState();
    await assert.rejects(() => importCaseBundle({ format: 'nope' }), /Not an X-Ray case bundle/);
    await assert.rejects(() => importCaseBundle({ format: CASE_BUNDLE_FORMAT, version: 99, entities: [] }),
        /newer than this X-Ray understands/);
    const r = await importCaseBundle({
        format: CASE_BUNDLE_FORMAT, version: 1,
        entities: [{ id: 'not-an-id', name: 'X', type: 'person' }, null]
    });
    assert.equal(r.skipped, 2);
    assert.equal(r.added, 0);

    // Unknown type from a newer exporter is bucketed as invalid and its
    // key is NOT installed (no orphaned key material).
    const r2 = await importCaseBundle({
        format: CASE_BUNDLE_FORMAT, version: 1,
        entities: [{ id: 'entity_' + 'a'.repeat(16), name: 'Wombat', type: 'wombat', privkey: 'a'.repeat(64) }]
    });
    assert.equal(r2.added, 0);
    assert.equal(r2.keysInstalled, 0, 'no key installed for an unknown-type row');
    assert.equal(r2.invalid.length, 1);
    assert.equal(LocalKeyManager.getKey('entity:entity_' + 'a'.repeat(16)), null, 'no orphaned key');
});

test('bundle: SECURITY — a crafted keyName cannot bind/plant the primary identity', async () => {
    resetState();
    // The victim has a primary identity key.
    await seedSyncKey('7'.repeat(64));
    const victimPrimary = LocalKeyManager.getKey('xray:user').pubkey;

    // Exfiltration attempt: a reference-only row (no privkey) whose
    // keyName targets the reserved primary slot.
    const id = 'entity_' + 'b'.repeat(16);
    await importCaseBundle({
        format: CASE_BUNDLE_FORMAT, version: 1,
        entities: [{ id, name: 'Trojan', type: 'person', keyName: 'xray:user', privkey: null }]
    });
    const ent = await EntityModel.get(id);
    assert.equal(ent.keyName, null);
    // The entity cannot access a different slot's public or private key.
    const reexport = await collectCaseBundle(id).catch(() => null);
    assert.equal(reexport.entities[0].privkey, undefined);
    assert.equal(reexport.entities[0].subject_pubkey, undefined);

    // Planting attempt: an attacker key aimed at xray:user must not
    // overwrite the victim's primary.
    const id2 = 'entity_' + 'c'.repeat(16);
    await importCaseBundle({
        format: CASE_BUNDLE_FORMAT, version: 1,
        entities: [{ id: id2, name: 'Planter', type: 'person', keyName: 'xray:user', privkey: '9'.repeat(64) }]
    });
    const { Crypto } = await import('../src/shared/crypto.js');
    assert.equal((await EntityModel.get(id2)).subject_pubkey, Crypto.getPublicKey('9'.repeat(64)));
    assert.equal(LocalKeyManager.getKey('entity:' + id2), null);
    assert.ok(!_stateStore.get('local_keys').includes('9'.repeat(64)));
    assert.equal(LocalKeyManager.getKey('xray:user').pubkey, victimPrimary,
        'primary identity is untouched');
});

// ── Foreign keyless entities in bundles (Knowledge Sharing KS.3) ──────

test('bundle round-trips a foreign keyless entity', async () => {
    resetState();
    const kase = await EntityModel.create({ name: 'Foreign Case', type: 'case' });
    const foreign = await EntityModel.importForeign({ name: 'Foreign Fiona', type: 'person', pubkey: 'a'.repeat(64) });
    await ClaimModel.create({
        text: 'Fiona did a thing.',
        source_url: 'https://example.com/f',
        about: [kase.id, foreign.id]
    });

    const bundle = await collectCaseBundle(kase.id);
    const row = bundle.entities.find((r) => r.id === foreign.id);
    assert.ok(row, 'foreign entity exports');
    assert.equal(row.privkey, undefined);
    assert.equal(row.foreign_pubkey, 'a'.repeat(64));

    resetState();   // the collaborator's fresh install
    const report = await importCaseBundle(JSON.parse(buildCaseBundleJson(bundle, 1700000000)));
    assert.equal(report.conflicts.length, 0);
    const imported = await EntityModel.get(foreign.id);
    assert.ok(EntityModel.isForeign(imported));
    assert.equal(imported.keypair.pubkey, 'a'.repeat(64));
    assert.equal(imported.keypair.privateKey, null);
});

test('bundle keyed rows are unchanged by the foreign field', async () => {
    resetState();
    const kase = await createLegacyEntity({ name: 'Keyed Case', type: 'case' });
    const person = await createLegacyEntity({ name: 'Keyed Kai', type: 'person' });
    await ClaimModel.create({
        text: 'Kai did a thing.',
        source_url: 'https://example.com/k',
        about: [kase.id, person.id]
    });
    const bundle = await collectCaseBundle(kase.id);
    const row = bundle.entities.find((r) => r.id === person.id);
    assert.equal(row.foreign_pubkey, null);
    assert.equal(row.subject_pubkey, person.keypair.pubkey);
    assert.equal(row.privkey, undefined);
});

// ---------------------------------------------------------------------
// CW.3 — the union orbit (tag ∪ claim) vs the bundle's narrow orbit
// ---------------------------------------------------------------------

test('CW.3: collectCaseEntityIds is tag-inclusive — a tag-built case orbits its member articles’ entities', async () => {
    resetState();
    const { collectCaseEntityIds, collectClaimOrbitEntityIds } = await import('../src/shared/case-bundle.js');
    const kase   = await EntityModel.create({ name: 'Origin of Covid', type: 'case' });
    const person = await EntityModel.create({ name: 'Tagged Person', type: 'person' });
    const org    = await EntityModel.create({ name: 'Tagged Org', type: 'organization' });
    const noise  = await EntityModel.create({ name: 'Unrelated Noise', type: 'thing' });
    // Tag-mediated membership ONLY: zero claims about the case.
    const articles = [
        { url: 'https://example.com/member', article: {
            title: 'Member by tag',
            entities: [{ entity_id: kase.id }, { entity_id: person.id }, { entity_id: org.id }] } },
        { url: 'https://example.com/nonmember', article: {
            title: 'Not a member',
            entities: [{ entity_id: noise.id }] } }
    ];
    const union = await collectCaseEntityIds(kase.id, { articles });
    for (const id of [kase.id, person.id, org.id]) {
        assert.ok(union.includes(id), `union orbit has ${id}`);
    }
    assert.ok(!union.includes(noise.id), 'a non-member article’s entities stay out');
    // The narrow (claim-only) walk still sees ONE entity — the case.
    assert.deepEqual(await collectClaimOrbitEntityIds(kase.id), [kase.id],
        'claim-only orbit unchanged: the pre-CW.3 behavior, kept for the bundle');
});

test('CW.3: the BUNDLE keeps the narrow orbit — tag-only entities never ride the key export (Q2 held)', async () => {
    resetState();
    const kase   = await EntityModel.create({ name: 'Origin of Covid', type: 'case' });
    const person = await EntityModel.create({ name: 'Claimed Person', type: 'person' });
    const tagOnly = await EntityModel.create({ name: 'Tag Only Person', type: 'person' });
    await ClaimModel.create({
        text: 'A claim about the case.', source_url: 'https://example.com/v1',
        about: [kase.id, person.id]
    });
    // The tag-only entity is a member via the archive record — but the
    // archive cache is empty in this test and the bundle must not read
    // it anyway: its orbit is the claim walk.
    const bundle = await collectCaseBundle(kase.id);
    const bundledIds = bundle.entities.map((e) => e.id);
    assert.ok(bundledIds.includes(person.id), 'claim-orbit entity bundled');
    assert.ok(!bundledIds.includes(tagOnly.id), 'tag-only entity’s PRIVATE KEY never exported by the bundle');
});

test('new case and subject references survive bundle export and import without keys', async () => {
    resetState();
    const project = await EntityModel.create({ name: 'Shared research', type: 'case' });
    const person = await EntityModel.create({ name: 'Example person', type: 'person', wikidata: 'Q42' });
    await ClaimModel.create({ text: 'A statement.', source_url: 'https://example.org/', about: [project.id, person.id] });
    const bundle = await collectCaseBundle(project.id);
    assert.equal(bundle.entities.length, 2);
    assert.ok(bundle.entities.every(e => e.subject_pubkey && !e.privkey));
    resetState();
    const result = await importCaseBundle(bundle);
    assert.equal(result.keysInstalled, 0);
    for (const e of [project, person]) {
        const imported = await EntityModel.get(e.id);
        assert.equal(imported.subject_pubkey, e.subject_pubkey);
        assert.deepEqual(imported.external_ids, e.external_ids);
        assert.equal(imported.keypair.privateKey, null);
    }
});
