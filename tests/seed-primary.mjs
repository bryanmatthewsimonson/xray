// Shared test fixture — NOT a test file (node --test only picks up
// *.test.mjs).
//
// Existing archives may contain local keys derived before the transition
// to public subject references. Keep a real legacy fixture for recovery.
import { Crypto } from '../src/shared/crypto.js';

export const TEST_PRIMARY_HEX = '11'.repeat(32);
export const TEST_PRIMARY_PUBKEY = Crypto.getPublicKey(TEST_PRIMARY_HEX);
export const TEST_PRIMARY_JSON = JSON.stringify({
    privateKey: TEST_PRIMARY_HEX,
    pubkey: TEST_PRIMARY_PUBKEY,
    npub: Crypto.hexToNpub(TEST_PRIMARY_PUBKEY)
});

/** Plant the primary into a raw store map (chrome.storage.local stub). */
export function seedPrimary(stateStore) {
    stateStore.set('local_primary_identity', TEST_PRIMARY_JSON);
}

export async function createLegacyEntity(fields) {
    const { Storage } = await import('../src/shared/storage.js');
    const { EntityModel, ENTITY_KEY_DOMAIN } = await import('../src/shared/entity-model.js');
    const { LocalKeyManager } = await import('../src/shared/local-key-manager.js');
    const { id } = await EntityModel.create(fields);
    const primary = await Storage.primaryIdentity.get();
    const records = await Storage.getStrict('entities', {});
    const row = records[id];
    delete row.subject_pubkey;
    delete row.origin;
    row.keyName = 'entity:' + id;
    row.derived_from = primary.pubkey;
    const child = await Crypto.deriveChildKey(primary.privateKey, ENTITY_KEY_DOMAIN, id);
    await LocalKeyManager.installDerivedKey(row.keyName, child, { entityId: id, derived: true });
    await Storage.set('entities', records);
    return EntityModel.get(id);
}
