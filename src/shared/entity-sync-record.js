import { Crypto } from './crypto.js';
import { EntityModel } from './entity-model.js';
import { LocalKeyManager } from './local-key-manager.js';
import { Utils } from './utils.js';

// Never replace legacy ciphertext (which can hold the only recovery
// copy of a random key) with a public-reference-only backup.
export function syncAddress(entity) {
    return entity.subject_pubkey ? 'xray-subject-v2:' + entity.id : entity.id;
}

/**
 * Pack an entity (merged form, with keypair) into the JSON payload we
 * encrypt into the kind-30078 content. Includes schemaVersion so we
 * can evolve the format without breaking pulls from older senders.
 */
export function serializeEntityForSync(entity) {
    if (!entity || !entity.id) throw new Error('serializeEntityForSync: missing entity.id');
    const reference = entity.subject_pubkey;
    if (EntityModel.isForeign(entity) || (reference && (reference !== entity.keypair?.pubkey || entity.keyName))) {
        throw new Error('Invalid local subject reference');
    }
    if (!reference && !entity.keypair?.privateKey) {
        throw new Error('serializeEntityForSync: entity is missing a local keypair — cannot sync an entity we don\'t own the keys for');
    }
    return JSON.stringify({
        schemaVersion:     reference ? 2 : 1,
        ...(reference ? { subject_pubkey: reference } : {}),
        ...(entity.derived_from ? { derived_from: entity.derived_from } : {}),
        ...(entity.external_ids ? { external_ids: entity.external_ids } : {}),
        id:                entity.id,
        name:              entity.name,
        type:              entity.type,
        description:       entity.description || '',
        nip05:             entity.nip05       || '',
        canonical_id:      entity.canonical_id || null,
        created:           entity.created || Math.floor(Date.now() / 1000),
        updated:           entity.updated || Math.floor(Date.now() / 1000),
        publishedAt:       entity.publishedAt || null,
        publishedEventId:  entity.publishedEventId || null,
        keypair: reference ? undefined : {
            privateKey: entity.keypair.privateKey,
            pubkey:     entity.keypair.pubkey,
            npub:       entity.keypair.npub,
            nsec:       entity.keypair.nsec
        }
    });
}

/**
 * Inverse of serializeEntityForSync. Does minimal validation — enough
 * to reject obvious garbage. Bad records don't throw; they return null
 * so the pull loop can count-and-continue.
 *
 * Compat notes: the userscript that originally pushed many of these
 * events uses different field names than X-Ray. We normalize on
 * input so the rest of the pull loop only sees X-Ray's canonical
 * shape. Differences observed in userscript-pushed payloads:
 *   - `keypair.privkey` instead of `keypair.privateKey`
 *   - `entity_<64-hex>` ids instead of `entity_<16-hex>`
 *   - missing `npub` / `nsec` (we recompute if absent)
 */
export function deserializeEntityFromSync(payloadJson) {
    let parsed;
    try { parsed = JSON.parse(payloadJson); }
    catch (_) { return null; }
    if (!parsed || typeof parsed !== 'object') return null;
    if (!parsed.id || !/^entity_[0-9a-f]{8,64}$/.test(parsed.id)) return null;
    if (!parsed.name || typeof parsed.name !== 'string') return null;
    if (!parsed.type || typeof parsed.type !== 'string') return null;
    if (parsed.schemaVersion === 2) {
        return !parsed.keypair && /^[0-9a-f]{64}$/.test(parsed.subject_pubkey) ? parsed : null;
    }
    if (parsed.subject_pubkey || !parsed.keypair || typeof parsed.keypair !== 'object') return null;

    // Normalize keypair field names: userscript uses `privkey`, X-Ray
    // uses `privateKey`. Accept either; emit the canonical name.
    const kp = parsed.keypair;
    const privateKey = kp.privateKey || kp.privkey;
    const pubkey     = kp.pubkey;
    if (!isInstallablePrivateKey(privateKey) || Crypto.getPublicKey(privateKey) !== String(pubkey).toLowerCase()) return null;
    parsed.keypair = {
        privateKey: privateKey.toLowerCase(),
        pubkey: pubkey.toLowerCase(),
        npub: kp.npub || null,
        nsec: kp.nsec || null
    };
    return parsed;
}

export async function mergeSyncRecords(records, out) {
    // Phase 2 — plan against a fresh registry read: which records win
    // (last-write-wins by payload.updated; a later duplicate is judged
    // against the earlier winner, as the old single loop did) and the
    // key name each installs. That name is ALWAYS `entity:<the pulled
    // record's own id>`: a stored record whose keyName says anything
    // else (the reserved `xray:user` sync slot, another entity's slot)
    // is refused — a pull never overwrites a key it does not own.
    const planned = { ...(await EntityModel.readRecordsStrict()) };
    const winners = [];
    for (const record of records) {
        const local = planned[record.id];
        const reference = record.subject_pubkey;
        if ((!reference && !isInstallablePrivateKey(record.keypair?.privateKey)) ||
            (local && (local.subject_pubkey !== reference || local.foreign_pubkey))) {
            if ('malformed' in out) out.malformed++;
            else out.failed++;
            continue;
        }
        if (local && (local.updated || 0) >= (record.updated || 0)) {
            out.unchanged++;
            continue;
        }
        const keyName = `entity:${record.id}`;
        if (local && local.keyName && local.keyName !== keyName) {
            if ('malformed' in out) out.malformed++;
            else out.failed++;
            Utils.error('pull: entity', record.id, 'has a stored keyName other than its own entity:<id> slot — refused, no key installed');
            continue;
        }
        // The entity row, without the keypair (LocalKeyManager owns that).
        const row = {
            id:                record.id,
            name:              record.name,
            type:              record.type,
            description:       record.description || '',
            nip05:             record.nip05 || '',
            canonical_id:      record.canonical_id || null,
            keyName: reference ? null : keyName,
            ...(reference ? { origin: 'local', subject_pubkey: reference } : {}),
            ...(record.derived_from ? { derived_from: record.derived_from } : {}),
            ...(Array.isArray(record.external_ids) ? { external_ids: record.external_ids } : {}),
            created:           record.created || record.created_at || Math.floor(Date.now() / 1000),
            updated:           record.updated || record.updated_at || Math.floor(Date.now() / 1000),
            publishedAt:       record.publishedAt      || null,
            publishedEventId:  record.publishedEventId || null
        };
        planned[record.id] = row;
        winners.push({ record, row });
    }
    if (winners.length === 0) return out;

    // Install legacy keys without replacing any existing key. Public
    // references never create keystore entries.
    try {
        await LocalKeyManager.upsertKeys(winners.filter(w => w.row.keyName).map(({ record, row }) => ({
            name:       row.keyName,
            privateKey: record.keypair.privateKey,
            metadata:   { entityId: record.id, entityType: record.type, entityName: record.name, source: 'sync' },
            created:    record.created || undefined
        })), { preserveExisting: true });
    } catch (err) {
        out.failed += winners.length;
        Utils.error('pull: installing pulled keys failed — no entity records written', err);
        return out;
    }

    const merged = await EntityModel.mergePulledRows(winners.map(({ record, row }) => ({ row, updated: record.updated || 0 })));
    for (const k of ['added', 'updated', 'unchanged']) out[k] += merged[k];
    return out;
}

// 64 hex that secp256k1 accepts as a private key (0 < k < n).
function isInstallablePrivateKey(value) {
    const hex = String(value || '').toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(hex)) return false;
    try { Crypto.getPublicKey(hex); return true; } catch (_) { return false; }
}
