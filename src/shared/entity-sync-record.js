import { Crypto } from './crypto.js';
import { EntityModel } from './entity-model.js';
import { Storage } from './storage.js';

const hex = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);

// Never replace a legacy ciphertext. It may contain the only backup
// of a historical signing key.
export function syncAddress(entity) {
    return 'xray-subject-v2:' + entity.id;
}

// Explicit allowlist for both directions. Neither legacy key material
// nor local proof / routing instructions belong in a sync record.
function publicFields(entity) {
    return {
        id: entity.id, name: entity.name, type: entity.type,
        description: entity.description || '',
        nip05: entity.nip05 || '',
        canonical_id: entity.canonical_id || null,
        ...(Array.isArray(entity.external_ids) && { external_ids: entity.external_ids.filter(v => typeof v === 'string') }),
        created: entity.created || entity.created_at,
        updated: entity.updated || entity.updated_at,
        publishedAt: entity.publishedAt || null,
        publishedEventId: entity.publishedEventId || null
    };
}

function publicRecord(entity, reference) {
    return { schemaVersion: 2, subject_pubkey: reference, ...publicFields(entity) };
}

export function serializeEntityForSync(entity) {
    if (!entity?.id) throw new Error('serializeEntityForSync: missing entity.id');
    const reference = entity.keypair?.pubkey;
    if (!hex(reference) || entity.foreign_pubkey ||
        (entity.keyName ? entity.keyName !== 'entity:' + entity.id || entity.subject_pubkey
            : entity.subject_pubkey !== reference)) throw new Error('Invalid local subject reference');
    return JSON.stringify(publicRecord(entity, reference));
}

// Validate the legacy pair before discarding the secret. Older userscripts
// used privkey, longer IDs and created_at / updated_at timestamps.
export function deserializeEntityFromSync(payloadJson) {
    try {
        const e = JSON.parse(payloadJson);
        if (!/^entity_[0-9a-f]{8,64}$/.test(e?.id) || !e.name || typeof e.name !== 'string' ||
            !e.type || typeof e.type !== 'string' || e.foreign_pubkey) return null;
        if (e.schemaVersion === 2) {
            return !e.keypair && hex(e.subject_pubkey) ? publicRecord(e, e.subject_pubkey) : null;
        }
        if (e.schemaVersion != null && e.schemaVersion !== 1) return null;
        const secret = (e.keypair?.privateKey || e.keypair?.privkey)?.toLowerCase();
        const pubkey = e.keypair?.pubkey?.toLowerCase();
        if (e.subject_pubkey || !hex(secret) || !hex(pubkey) || Crypto.getPublicKey(secret) !== pubkey) return null;
        return publicRecord(e, pubkey);
    } catch { return null; }
}

export async function mergeSyncRecords(records, out) {
    // Preserve an existing historical slot when its public reference
    // agrees. Never install a secret or silently rebind a missing slot.
    const planned = await EntityModel.readRecordsStrict();
    const keys = await Storage.getStrict('local_keys', {});
    if (!keys || typeof keys !== 'object' || Array.isArray(keys)) throw new Error('Invalid legacy key archive');
    const winners = [];
    for (const record of records) {
        const local = planned[record.id];
        const slot = 'entity:' + record.id;
        const archived = keys[slot];
        const reference = record.subject_pubkey;
        if (!hex(reference) || local?.foreign_pubkey ||
            (archived && archived.pubkey !== reference) ||
            (local && (local.keyName
                ? local.keyName !== slot || archived?.pubkey !== reference
                : local.subject_pubkey !== reference))) {
            if ('malformed' in out) out.malformed++;
            else out.failed++;
            continue;
        }
        if (local && (local.updated || 0) >= (record.updated || 0)) {
            out.unchanged++;
            continue;
        }
        const row = {
            ...publicFields(record),
            ...(local?.keyName ? { keyName: slot } : { origin: 'local', keyName: null, subject_pubkey: reference }),
            // A sync from a different device cannot undo this device's
            // publication history or reviewed reference evidence.
            publishedAt: local?.publishedAt ?? record.publishedAt ?? null,
            publishedEventId: local?.publishedEventId ?? record.publishedEventId ?? null,
            created: local?.created || record.created || Math.floor(Date.now() / 1000),
            updated: record.updated || Math.floor(Date.now() / 1000)
        };
        planned[row.id] = row;
        winners.push({ row, updated: record.updated || 0 });
    }
    if (winners.length) {
        const merged = await EntityModel.mergePulledRows(winners);
        for (const k of ['added', 'updated', 'unchanged']) out[k] += merged[k];
    }
    return out;
}
