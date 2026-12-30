// Pure subject identity helpers shared by archive recovery and the registry.
import { Crypto } from './crypto.js';
import { normalize } from './metadata/url-normalizer.js';

// Project a reviewed public reference for a single source. The registry ID
// (including its 32125 address) and the default subject remain unchanged.
export function entityForSource(row, url) {
    const proof = row?.referenceRecovery;
    const decisions = proof?.method === 'reviewed-decision' ? proof.sources : null;
    if (!url || (!decisions?.length && !row?.historicalSources?.length)) return row;
    const source = normalize(url);
    const entry = decisions?.find(s => s.url === source) || row.historicalSources?.find(s => s.url === source);
    if (!entry) return row;
    const pubkey = entry.reference;
    return { ...row, origin: 'foreign', keyName: null, subject_pubkey: null, foreign_pubkey: pubkey,
        keypair: { pubkey, privateKey: null, nsec: null, npub: Crypto.hexToNpub(pubkey) } };
}

// Preserve an alias's original signed claim coordinate only for that
// claim and role. All other lookups keep using the existing alias chain.
export function claimEntityId(id, entities, claimId, url, role) {
    const row = entities[id], proof = row?.referenceRecovery;
    if (row?.canonical_id && row.foreign_pubkey && proof?.method === 'history-review' &&
        proof.claims?.some(c => c.id === claimId && c.role === role && c.url === normalize(url))) return id;
    return canonicalIdOf(id, entities);
}

// Phase 24.1 — the domain-separation label for entity child-key
// derivation (docs/ENTITY_IDENTITY_DESIGN.md). Versioned: changing the
// derivation recipe means a NEW domain, never a silent change to this
// one — every previously-derived pubkey depends on it.
export const ENTITY_KEY_DOMAIN = 'xray-entity-v1';

/**
 * Map entity type → tag name used in kind-30023 article events.
 * Matches the shape event-builder.js:121 already produces.
 */
export function entityTypeToTag(type) {
    switch (type) {
        case 'person':       return 'person';
        case 'organization': return 'org';
        case 'place':        return 'place';
        case 'thing':        return 'thing';
        case 'case':         return 'case';
        default:             return 'thing';
    }
}

/**
 * Normalize a display name for ID derivation. Aggressive trim +
 * casefold + whitespace collapse so "Donald J. Trump  " and
 * "donald j. trump" hash to the same id — the alias mechanism handles
 * the *intentional* disambiguation cases.
 */
export function normalizeName(name) {
    return String(name || '').trim().replace(/\s+/g, ' ').toLowerCase();
}

/**
 * The canonical (root) entity id for `entityId` under a registry
 * SNAPSHOT — pure, no storage reads (E3/Phase 17A). Follows the
 * canonical_id chain depth-capped at 8 with a cycle guard; a dangling
 * chain stops at the last resolvable record; an unknown id returns
 * itself (callers holding ids the snapshot doesn't cover — e.g. a
 * just-deleted entity — must not explode).
 */
export function canonicalIdOf(entityId, records) {
    const all = records || {};
    let cur = all[entityId];
    if (!cur) return entityId;
    const seen = new Set([cur.id]);
    for (let i = 0; i < 8 && cur.canonical_id; i++) {
        const next = all[cur.canonical_id];
        if (!next || seen.has(next.id)) break;
        seen.add(next.id);
        cur = next;
    }
    return cur.id;
}

/**
 * Derive a deterministic id from {type, name}. Async because Crypto.sha256
 * uses crypto.subtle. 16-hex-char truncation gives a 64-bit space, way
 * more than enough for entity collisions under a single user's registry.
 */
export async function generateEntityId(type, name) {
    const key = `${type}:${normalizeName(name)}`;
    const hash = await Crypto.sha256(key);
    return `entity_${hash.slice(0, 16)}`;
}
