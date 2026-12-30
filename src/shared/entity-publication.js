// A subject's public reference is stable across descriptions. Only the
// configured researcher signs the addressable record. Plan before review
// so aliases, claim-only roots and optional details are counted once.
import { Crypto } from './crypto.js';
import { canonicalIdOf, EntityModel } from './entity-model.js';
import { buildProfileAbout } from './entity-profile.js';
import { buildEntityRecordEvent } from './identity-builders.js';

export async function planEntityRecords({ ids, entities, pubkey, relays, enriched = false, force = false }) {
    const seen = new Set(), resolved = new Set(), records = [], subjects = [], unresolved = [];
    const families = new Map();
    if (enriched) {
        for (const e of Object.values(entities)) {
            if (!e?.canonical_id || EntityModel.isForeign(e)) continue;
            const root = canonicalIdOf(e.id, entities);
            if (!families.has(root)) families.set(root, []);
            families.get(root).push({ name: e.name, relation: 'alias' });
        }
    }

    async function visit(id) {
        if (!id || seen.has(id)) return;
        seen.add(id);
        const entity = entities[id];
        if (entity?.canonical_id) await visit(entity.canonical_id);
        const subject = entity?.keypair?.pubkey;
        if (!subject || !/^[a-f0-9]{64}$/.test(subject)) {
            unresolved.push(entity?.name || id);
            return;
        }
        const foreign = EntityModel.isForeign(entity);
        subjects.push({ name: entity.name, type: entity.type, subject, foreign });
        // A missing/cyclic canonical chain must not cause a partial replacement
        // that drops the signed refers_to link. Retry after reconciliation.
        const parent = entities[entity.canonical_id];
        if (entity.canonical_id && (!resolved.has(entity.canonical_id) || parent?.type !== entity.type)) {
            if (!foreign) unresolved.push(entity.name || id);
            return;
        }
        resolved.add(id);
        if (foreign) return;
        if (subject === pubkey) throw new Error('The signing identity cannot be its own subject reference.');
        const canonicalNpub = parent ? Crypto.hexToNpub(parent.keypair.pubkey) : null;
        const about = enriched && !entity.canonical_id ? buildProfileAbout({
            subject: entity,
            identity: { family: families.get(id) || [] }
        }, { maintainerNpub: Crypto.hexToNpub(pubkey) }) : null;
        const event = buildEntityRecordEvent({ entity, userPubkey: pubkey, canonicalNpub, about });
        const revision = await Crypto.sha256(JSON.stringify([event.tags, event.content]));
        const prior = entity.recordConfirmations?.[pubkey] || {};
        const targets = relays.filter(url => force || prior[url]?.revision !== revision);
        if (targets.length) records.push({
            entity, event, revision, targets,
            ledger: { model: 'entity', localId: id, extra: { revision } }
        });
    }
    for (const id of ids) await visit(id);
    return { subjects, records, unresolved };
}

export async function confirmEntityRecord(item, signed, results) {
    const urls = (results?.results || []).filter(r => r.success && !r.assumed && item.targets.includes(r.url))
        .map(r => r.url);
    if (!urls.length || signed?.kind !== 30071 || signed.pubkey !== item.event.pubkey) return;
    await EntityModel.markPublished(item.entity.id, signed.id, {
        pubkey: signed.pubkey, createdAt: signed.created_at, revision: item.revision, urls
    });
}
