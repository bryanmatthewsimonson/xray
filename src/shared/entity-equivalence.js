// Entity equivalence — Knowledge Sharing KS.4 (rendezvous rung R5,
// docs/KNOWLEDGE_SHARING_DESIGN.md §2/§4).
//
// A reader's view of "this entity" spans several wire pubkeys: the
// locally minted entity key, the keys of alias-family members
// (including adopted foreign keyless entities, KS.3), and the
// deterministic platform-account pubkeys of every account linked to
// the family. This module computes that per-reader equivalence set —
// reader-local data, never published; there is no global registry.

import { EntityModel, isForeignEntity } from './entity-model.js';
import { Storage } from './storage.js';
import { ENTITY_RECORD_KIND, parseEntityRecordEvent } from './identity-builders.js';
import { dedupeReplaceable } from './nostr-events.js';
import { wikidataId } from './identity/wikidata.js';

export function wikidataFilter(entity) {
    const id = wikidataId(entity?.external_ids);
    if (!id || entity.type === 'case' || isForeignEntity(entity)) return null;
    return { kinds: [ENTITY_RECORD_KIND], '#i': ['wikidata:' + id], limit: 50 };
}

// Signature-verified relay results only. A shared ID is an assertion by
// the signer, not proof they control the subject key. Do not follow any
// other identifiers, aliases or p tags on the returned records.
export function wikidataMatches(entity, events, known = []) {
    const filter = wikidataFilter(entity);
    if (!filter) return [];
    const candidates = events.filter(e => e?.kind === ENTITY_RECORD_KIND && /^[0-9a-f]{64}$/.test(e.pubkey)
        && Array.isArray(e.tags) && e.tags.every(t => Array.isArray(t) && t.every(v => typeof v === 'string')));
    const results = [];
    for (const event of dedupeReplaceable(candidates)) {
        const record = parseEntityRecordEvent(event);
        if (!record?.entityPubkey || !record.name.trim() || record.type !== entity.type
            || known.includes(record.entityPubkey) || record.entityPubkey === event.pubkey
            || 'wikidata:' + wikidataId(record.externalIds) !== filter['#i'][0]) continue;
        const refs = event.tags.filter(t => t[0] === 'p' && t[3] === 'entity');
        if (refs.length !== 1 || refs[0][1] !== record.entityPubkey) continue;
        let body;
        try { body = JSON.parse(event.content); } catch { continue; }
        if (!body || (body.entity_pubkey != null && body.entity_pubkey !== record.entityPubkey)
            || event.tags.filter(t => t[0] === 'd').length !== 1
            || (!body.type && !event.tags.some(t => t[0] === 'entity-type'))
            || event.tags.some(t => t[0] === 'entity-type' && t[1] !== entity.type)) continue;
        results.push({ event, key: record.entityPubkey, signer: event.pubkey, name: record.name.slice(0, 100) });
        if (results.length === 10) break;
    }
    return results;
}

/**
 * Compute the equivalence pubkey set for an entity.
 *
 * Family = every entity whose alias chain resolves to the same root
 * as `entityId` (EntityModel.aliasFamily — one registry snapshot,
 * in-memory walk). Pubkeys = each family member's wire pubkey (minted
 * local or foreign) plus the deterministic account pubkeys of
 * accounts linked to any member.
 *
 * @param {string} entityId
 * @param {object} [selected] One verified record explicitly selected for this read.
 * @returns {Promise<{rootId: string|null, pubkeys: string[],
 *   breakdown: {self: string|null, aliasPubkeys: string[],
 *               foreignPubkeys: string[], accountPubkeys: string[], wikidata?: object}}>}
 */
export async function equivalencePubkeys(entityId, selected) {
    const breakdown = { self: null, aliasPubkeys: [], foreignPubkeys: [], accountPubkeys: [] };
    const empty = { rootId: null, pubkeys: [], breakdown };
    if (!entityId) return empty;

    const all = await EntityModel.getAll();   // one read, keypairs merged
    if (!all[entityId]) return empty;
    const { rootId, ids } = await EntityModel.aliasFamily(entityId, all);
    const familyIds = new Set(ids);

    const pubkeys = [];
    const push = (pk, bucket) => {
        if (!pk || pubkeys.includes(pk)) return;
        pubkeys.push(pk);
        if (bucket) bucket.push(pk);
    };

    for (const id of ids) {
        const member = all[id];
        const pk = member && member.keypair && member.keypair.pubkey;
        if (!pk) continue;
        if (member.id === entityId) {
            breakdown.self = pk;
            push(pk, null);
        } else if (EntityModel.isForeign(member)) {
            push(pk, breakdown.foreignPubkeys);
        } else {
            push(pk, breakdown.aliasPubkeys);
        }
    }

    const accounts = await Storage.platformAccounts.getAll();   // one read
    for (const acct of Object.values(accounts || {})) {
        if (acct && acct.accountPubkey && acct.linkedEntityId && familyIds.has(acct.linkedEntityId)) {
            push(acct.accountPubkey, breakdown.accountPubkeys);
        }
    }

    if (selected) {
        const [match] = wikidataMatches(all[entityId], [selected], pubkeys);
        if (match) {
            push(match.key);
            breakdown.wikidata = match;
        }
    }
    return { rootId, pubkeys, breakdown };
}
