import { createLegacyEntity } from './seed-primary.mjs';
// Deterministic child-key derivation — Phase 24.1
// (docs/ENTITY_IDENTITY_DESIGN.md). The durability layer: same primary
// + same entity id ⇒ the same key, forever. The pinned vector is the
// load-bearing test — if it moves, every previously-derived entity
// pubkey silently changes.

import { test } from 'node:test';
import assert from 'node:assert/strict';

const _store = new Map();
globalThis.chrome = {
    storage: {
        local: {
            get(keys, cb) { const out = {}; for (const k of Array.isArray(keys) ? keys : [keys]) if (_store.has(k)) out[k] = _store.get(k); cb(out); },
            set(obj, cb) { for (const [k, v] of Object.entries(obj)) _store.set(k, v); cb && cb(); },
            remove(keys, cb) { for (const k of Array.isArray(keys) ? keys : [keys]) _store.delete(k); cb && cb(); }
        }
    }
};

const { Crypto } = await import('../src/shared/crypto.js');
const { LocalKeyManager } = await import('../src/shared/local-key-manager.js');
const { EntityModel, ENTITY_KEY_DOMAIN } = await import('../src/shared/entity-model.js');
const { Storage } = await import('../src/shared/storage.js');

const PARENT = '11'.repeat(32);

// ---- scalarFromHash -------------------------------------------------

test('scalarFromHash: in-range bytes pass through; zero and n reduce to null', () => {
    const one = new Uint8Array(32); one[31] = 1;
    assert.equal(Crypto.scalarFromHash(one), '0'.repeat(63) + '1');

    assert.equal(Crypto.scalarFromHash(new Uint8Array(32)), null, 'zero scalar rejected');

    // Exactly the curve order n ⇒ 0 mod n ⇒ null.
    const N_HEX = 'fffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141';
    assert.equal(Crypto.scalarFromHash(Crypto.hexToBytes(N_HEX)), null, 'n reduces to zero');

    // n+1 reduces to 1.
    const nPlus1 = 'fffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364142';
    assert.equal(Crypto.scalarFromHash(Crypto.hexToBytes(nPlus1)), '0'.repeat(63) + '1');
});

// ---- deriveChildKey -------------------------------------------------

test('deriveChildKey: PINNED VECTOR — the derivation recipe must never silently change', async () => {
    const child = await Crypto.deriveChildKey(PARENT, ENTITY_KEY_DOMAIN, 'entity_0123456789abcdef');
    assert.equal(child, '371e815da8353f5c282970386ad62112b7471d3e468e52979120e4d71624bc81');
    assert.equal(Crypto.getPublicKey(child),
        'e33d5f6465e0182b3549ef75345ac0b5208a7aa37fe796057aac3f6d416885be');
});

test('deriveChildKey: deterministic; independent across info and domain', async () => {
    const a1 = await Crypto.deriveChildKey(PARENT, ENTITY_KEY_DOMAIN, 'entity_a');
    const a2 = await Crypto.deriveChildKey(PARENT, ENTITY_KEY_DOMAIN, 'entity_a');
    const b = await Crypto.deriveChildKey(PARENT, ENTITY_KEY_DOMAIN, 'entity_b');
    const otherDomain = await Crypto.deriveChildKey(PARENT, 'xray-entity-v2', 'entity_a');
    const otherParent = await Crypto.deriveChildKey('22'.repeat(32), ENTITY_KEY_DOMAIN, 'entity_a');
    assert.equal(a1, a2, 'same inputs ⇒ same child');
    assert.notEqual(a1, b, 'different entity ids ⇒ independent keys');
    assert.notEqual(a1, otherDomain, 'different domain ⇒ independent keys');
    assert.notEqual(a1, otherParent, 'different parent ⇒ independent keys');
    // Every derived key is a valid signing key.
    for (const k of [a1, b, otherDomain, otherParent]) Crypto.getPublicKey(k);
});

test('deriveChildKey: rejects a malformed parent key', async () => {
    await assert.rejects(() => Crypto.deriveChildKey('nope', ENTITY_KEY_DOMAIN, 'x'), /64 hex/);
});

// ---- entity lifecycle: historical lookup only --

async function reset() {
    _store.clear();
    LocalKeyManager.keys.clear();
}

test('legacy entity slots are public-only views and survive registry deletion', async () => {
    await reset();
    await Storage.primaryIdentity.set(PARENT);
    const e = await createLegacyEntity({ name: 'Legacy', type: 'person' });
    const entry = LocalKeyManager.getKey(e.keyName);
    assert.equal(entry.pubkey, e.keypair.pubkey);
    assert.equal(entry.privateKey, undefined);
    assert.equal(e.keypair.privateKey, null);
    assert.equal((await EntityModel.getAll())[e.id].keypair.nsec, null);
    const saved = _store.get('local_keys');
    await EntityModel.delete(e.id);
    assert.ok(saved && saved === _store.get('local_keys'));
    await assert.rejects(EntityModel.create(e), /archived key/);
});

test('new subjects have a stable reference without requiring a primary or installing a key', async () => {
    await reset();
    const e = await EntityModel.create({ name: 'Keyless Era', type: 'person' });
    assert.equal(e.keyName, null);
    assert.equal(e.subject_pubkey, e.keypair.pubkey);
    assert.equal(LocalKeyManager.keys.size, 0);
    await Storage.primaryIdentity.set(PARENT);
    assert.equal(EntityModel.restoreDerivedKeys, undefined);
    assert.equal((await EntityModel.get(e.id)).keypair.pubkey, e.subject_pubkey);
    assert.equal(LocalKeyManager.keys.size, 0);
});

test('neither a matching nor a different primary automatically replaces a missing slot', async () => {
    await reset();
    await Storage.primaryIdentity.set(PARENT);
    const e = await createLegacyEntity({ name: 'Missing', type: 'person' });
    _store.delete('local_keys');
    await LocalKeyManager.refresh();
    for (const identity of [PARENT, '22'.repeat(32)]) {
        await Storage.primaryIdentity.set(identity);
        assert.equal((await EntityModel.get(e.id)).keypair, null);
        assert.equal(_store.has('local_keys'), false);
    }
    for (const method of ['signEvent', 'installDerivedKey', 'createKey', 'importKey', 'upsertKeys', 'deleteKey']) {
        assert.equal(LocalKeyManager[method], undefined);
    }
});
