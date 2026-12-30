// Entity IDs and public subject references are independent of Signing.
// Legacy rows resolve through their original keyName. New subjects only
// store a public reference. Foreign references stay read-only.

import { setWikidata, wikidataId } from './identity/wikidata.js';
import { Storage } from './storage.js';
import { Crypto } from './crypto.js';
import { Utils } from './utils.js';
import { LocalKeyManager, withStoreLock, lockedReadModifyWrite, storeRefusal, STORE_LOCKS } from './local-key-manager.js';
import { isValidSuggestedBy } from './assessment-taxonomy.js';
// Authored-field validation (Phase 19 §4) reads the field registry;
// entity-field-schemas.js is dependency-free, so no cycle.
import { getFieldDef } from './entity-field-schemas.js';
import { inactive, readCaseStates } from './case-status.js';

// Phase 24.1 — the domain-separation label for entity child-key
// derivation (docs/ENTITY_IDENTITY_DESIGN.md). Versioned: changing the
// derivation recipe means a NEW domain, never a silent change to this
// one — every previously-derived pubkey depends on it.
export const ENTITY_KEY_DOMAIN = 'xray-entity-v1';

// `case` (Phase 11.1; redefined by Phase 19's field schema and all of
// Phase 20) is the RESEARCHER's investigation workspace — the project
// folder that articles, claims, entities, and judgments accumulate
// around. It carries only AUTHORED fields (entity-field-schemas.js:
// scope question / status / opened / closed) and is created by a human
// in the side panel, never extracted from an article — the LLM suggest
// pass may not propose one (llm-prompts.js SUGGESTABLE_ENTITY_TYPES).
// Real-world named subjects that read like "cases" — court cases,
// scientific papers, reports — are `thing`s (thing_type / creator /
// custom:* carry their metadata). `case` stays in ENTITY_TYPES because
// the type is wire-visible (adopt-entity.js parses it from published
// kind-0 `about` text); removing or renaming it would orphan every
// published case profile.
export const ENTITY_TYPES = ['person', 'organization', 'place', 'thing', 'case'];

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
 * Emoji icon for each entity type. Used by the tagger popover and the
 * side-panel browser. Kept as a single source of truth so adding a new
 * type later (unlikely) touches one map.
 */
export const ENTITY_ICONS = {
    person:       '👤',
    organization: '🏢',
    place:        '📍',
    thing:        '🔷',
    case:         '🗂️'
};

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

/**
 * Exact-name lookup across every entity type — the deterministic id
 * makes this two hashes and one registry read, no substring scan.
 * Returns the first existing merged record in ENTITY_TYPES order
 * (person before organization when a name exists as both), or null.
 * Used to resolve an article's byline to its entity ("W.H.O." → the
 * organization record) so claim capture can default the speaker.
 */
export async function findEntityByName(name) {
    if (!normalizeName(name)) return null;
    const ids = await Promise.all(ENTITY_TYPES.map((t) => generateEntityId(t, name)));
    const all = await EntityModel.getAll();
    for (const id of ids) {
        if (all[id]) return all[id];
    }
    return null;
}

/**
 * Validate an authored-fields map for an entity of `type` (Phase 19
 * §4): every key must be a registry field with provenance 'authored'
 * for that type (v1: case fields only), values are trimmed non-empty
 * strings ({[field]: {value, updated}}), enum fields checked against
 * their enum. Returns the cleaned map, or null when nothing remains.
 */
function cleanAuthoredFields(type, given) {
    if (given === null || given === undefined) return null;
    if (typeof given !== 'object' || Array.isArray(given)) {
        throw new Error('authored_fields must be an object map');
    }
    const out = {};
    for (const [field, slot] of Object.entries(given)) {
        const def = getFieldDef(type, field);
        if (!def || def.provenance !== 'authored') {
            throw new Error(`"${field}" is not an authored field for ${type} entities`);
        }
        const value = String((slot && slot.value) ?? '').trim();
        if (!value) continue;   // empty = clear this field
        if (def.value_type === 'enum' && !(def.enum_values || []).includes(value)) {
            throw new Error(`authored_fields.${field}: "${value}" is not one of ${(def.enum_values || []).join(', ')}`);
        }
        out[field] = {
            value,
            updated: Number.isFinite(slot && slot.updated) ? Math.floor(slot.updated) : Math.floor(Date.now() / 1000)
        };
    }
    return Object.keys(out).length > 0 ? out : null;
}

function assertValidType(type) {
    if (!ENTITY_TYPES.includes(type)) {
        throw new Error(`Invalid entity type: ${type} (expected one of ${ENTITY_TYPES.join(', ')})`);
    }
}

function assertValidName(name) {
    const trimmed = String(name || '').trim();
    if (!trimmed) throw new Error('Entity name is required');
    if (trimmed.length > 200) throw new Error('Entity name too long (max 200 chars)');
    return trimmed;
}

// Provenance seam ('user' | 'llm:<model>'). Phase 14.5 LLM-assist stamps
// 'llm:<model>' on suggested entities; this is a LOCAL record field only
// — the kind-0 profile wire format is unchanged.
function cleanSuggestedBy(value) {
    const v = value === undefined || value === null ? 'user' : value;
    return isValidSuggestedBy(v) ? v : 'user';
}

// Compatibility for tag builders and graph readers. No secret is
// recoverable from a reference-only row. Never mask a missing legacy key
// with a newly minted reference.
function publicReference(record) {
    const pubkey = record.foreign_pubkey || record.subject_pubkey;
    if (record.keyName || !/^[0-9a-f]{64}$/.test(pubkey)) return null;
    return { pubkey, privateKey: null, npub: Crypto.hexToNpub(pubkey), nsec: null };
}

// ONE REGISTRY, MANY PAGES (JOURNAL 2026-09-25): every write a locked read-modify-write of a FRESH strict
// read (`xray.entities`), async work first; wholesale writers elsewhere take withEntityStoreLock.
const ORIGIN_WHAT = 'EntityModel: the entity registry';
export const withEntityStoreLock = (fn) => withStoreLock(STORE_LOCKS.entities, fn, ORIGIN_WHAT);
const mutateRegistry = (apply) => lockedReadModifyWrite({ key: 'entities', label: 'EntityModel', what: ORIGIN_WHAT, apply });

async function readRegistryStrict(key = 'entities') {   // `local_keys`: judge "is a key installed?" from storage, never the Map
    let all;
    try { all = await Storage.getStrict(key, {}); } catch (err) { throw storeRefusal('EntityModel', `reading ${key} failed`, err); }
    if (!all || typeof all !== 'object' || Array.isArray(all)) throw storeRefusal('EntityModel', `stored ${key} is not an object`);
    return all;
}

// Also used by read-only clients that have no local entity store.
export function isForeignEntity(record) {
    return !!(record && !record.keyName && record.foreign_pubkey);
}

export const EntityModel = {
    /**
     * Return the merged entity record for `id`, or null if not found.
     * Merges the persisted entity row with its LocalKeyManager keypair
     * so callers see:
     *   { id, name, type, canonical_id, keypair: { pubkey, privkey,
     *     npub, nsec }, nip05, description, created, updated, keyName }
     */
    get: async (id) => {
        if (!id) return null;
        const all = await Storage.get('entities', {});
        const record = all[id];
        if (!record) return null;
        const key = record.keyName ? LocalKeyManager.getKey(record.keyName) : null;
        return {
            ...record,
            keypair: key ? {
                pubkey:     key.pubkey,
                privateKey: key.privateKey,
                npub:       key.npub,
                nsec:       key.nsec
            } : publicReference(record)
        };
    },

    getAll: async () => {
        const all = await Storage.get('entities', {});
        const out = {};
        for (const [id, record] of Object.entries(all)) {
            const key = record.keyName ? LocalKeyManager.getKey(record.keyName) : null;
            out[id] = {
                ...record,
                keypair: key ? {
                    pubkey:     key.pubkey,
                    privateKey: key.privateKey,
                    npub:       key.npub,
                    nsec:       key.nsec
                } : publicReference(record)
            };
        }
        return out;
    },

    readRecordsStrict: () => readRegistryStrict(),   // the stored records, read STRICTLY — to plan a write

    /**
     * Create a new entity. Allocate a public subject reference and a hash-based
     * id. Returns the full merged record (same shape as `get`). Throws
     * if an entity already exists at the derived id — the caller should
     * either reuse it or create an alias.
     *
     * @param {{name: string, type: string, description?: string, nip05?: string, canonical_id?: string, wikidata?: string}} fields
     */
    create: async (fields) => {
        const name = assertValidName(fields.name);
        const type = fields.type;
        assertValidType(type);

        const id = await generateEntityId(type, name);
        const identity = { type };
        setWikidata(identity, fields.wikidata);
        const checkExisting = existing => {
            if (fields.wikidata && wikidataId(existing.external_ids) !== fields.wikidata) {
                throw new Error('This name already exists. Review its Wikidata link in the side panel.');
            }
        };
        const all = await readRegistryStrict();
        if (all[id]) {
            const existing = all[id];
            // If somebody is creating the *same* entity twice, that's
            // idempotent — return the existing record rather than
            // surprising the caller with an error.
            if (existing.type === type && normalizeName(existing.name) === normalizeName(name)) {
                checkExisting(existing);
                return await EntityModel.get(id);
            }
            throw new Error(`Id collision: entity_${id.slice(7, 15)}… already exists with different type/name`);
        }

        // Validate canonical_id if supplied — must point at an existing entity
        // of the same type. Cycle detection is EntityModel.linkAlias's job;
        // on create we're always a fresh node so no cycle is possible yet.
        if (fields.canonical_id) {
            const canonical = all[fields.canonical_id];
            if (!canonical) throw new Error(`canonical_id not found: ${fields.canonical_id}`);
            if (canonical.type !== type) throw new Error(`canonical_id points to a ${canonical.type} entity; this entity is a ${type}`);
        }

        // A partial restore can leave a key without its registry row. Its
        // deterministic id alone cannot identify the subject with certainty.
        if ((await readRegistryStrict('local_keys'))['entity:' + id]) {
            throw new Error('An archived key already exists for this ID. Restore the original entity before creating it again.');
        }

        // Mint once, independently of any signing profile. The transient
        // scalar is discarded immediately. Only the public point is stored.
        const subject = Crypto.getPublicKey(Crypto.generatePrivateKey());
        const now = Math.floor(Date.now() / 1000);
        const record = {
            id,
            name,
            ...identity,
            description:  fields.description || '',
            nip05:        fields.nip05 || '',
            canonical_id: fields.canonical_id || null,
            keyName: null,
            origin: 'local',
            subject_pubkey: subject,
            suggested_by: cleanSuggestedBy(fields.suggested_by),
            created: now,
            updated: now
        };

        // A concurrent creator's public reference always wins.
        await mutateRegistry((fresh) => {
            const other = fresh[id];   // the same entity made meanwhile is kept as it is
            if (other && other.type === type && normalizeName(other.name) === normalizeName(name)) {
                checkExisting(other);
                return { write: false };
            }
            if (other) throw new Error(`Id collision: entity_${id.slice(7, 15)}… already exists with different type/name`);
            fresh[id] = record;
            return { write: true };
        });
        Utils.log('Created entity:', id, name, type);
        return await EntityModel.get(id);
    },

    /**
     * Recover only keys whose recorded derivation root matches. An
     * unstamped legacy key may have been random or from a different
     * profile. Rebuilding it blindly would silently change every join.
     */
    restoreDerivedKeys: async () => {
        const primary = await Storage.primaryIdentity.get();
        if (!primary || !primary.privateKey) {
            throw new Error('restoreDerivedKeys: no primary identity to derive from');
        }
        const primaryPubkey = primary.pubkey || Crypto.getPublicKey(primary.privateKey);
        // "Present" is judged against STORAGE, not this page's Map: an
        // empty or stale Map made this re-derive keys that existed —
        // re-keying legacy random-keyed entities (JOURNAL 2026-09-24).
        await LocalKeyManager.refresh();
        const all = await readRegistryStrict();   // unreadable is an error, never "nothing to restore"
        const restored = [];
        const skipped = [];
        for (const record of Object.values(all)) {
            // Foreign/reference entities carry no key of ours.
            if (!record || !record.keyName) continue;
            if (LocalKeyManager.getKey(record.keyName)) continue;   // present — leave it
            if (record.derived_from !== primaryPubkey || record.keyName !== 'entity:' + record.id) {
                skipped.push({ id: record.id, name: record.name, derived_from: record.derived_from });
                continue;
            }
            const child = await Crypto.deriveChildKey(primary.privateKey, ENTITY_KEY_DOMAIN, record.id);
            // One locked write per key — never hold the (non-reentrant)
            // keystore lock across this loop. A key another page
            // installed since the refresh is present: leave it.
            let installed;
            try {
                installed = await LocalKeyManager.installDerivedKey(record.keyName, child, {
                    entityId: record.id, entityName: record.name, entityType: record.type, restored: true
                });
            } catch (err) {
                if (/Key conflict/.test(String(err && err.message))) continue;
                throw err;
            }
            restored.push({ id: record.id, name: record.name, keyName: record.keyName, pubkey: installed.pubkey, verified: true });
        }
        return { restored, skipped };
    },

    /**
     * Upsert an entity record AS GIVEN — id included (Phase 11.8).
     * Unlike `create`, the id is NOT re-derived from (type, name):
     * collaboration bundles must preserve the exporter's id, which can
     * diverge from sha(type:name) after renames, and the id is what
     * `keyName` and claim `about` refs point at. Existing records are
     * patched (name/description/nip05/canonical_id/keyName); missing
     * ones are written whole. Keypair installation is the caller's job
     * (LocalKeyManager.importKey) — this only writes the record.
     */
    importRecord: async (row) => {
        if (!row || typeof row.id !== 'string' || !/^entity_[0-9a-f]{16}$/.test(row.id)) {
            throw new Error('importRecord: row.id must be an entity id');
        }
        const name = assertValidName(row.name);
        assertValidType(row.type);
        // SECURITY: keyName is ALWAYS derived from the id — never taken
        // from the row. A caller-supplied keyName could bind the record
        // to the reserved `xray:user` primary-identity slot.
        const derivedKeyName = `entity:${row.id}`;
        const keys = await readRegistryStrict('local_keys');

        await mutateRegistry((all) => {
        const existing = all[row.id];
        // Foreign keyless rows (KS.3): a row carrying a foreign_pubkey
        // imports keyless — unless a local key is already installed
        // under this id (never downgrade a keyed entity to foreign).
        // An EXISTING foreign record also keeps its wire pubkey when
        // the row lacks the field (a bundle round-tripped through a
        // pre-KS.3 build must not strip the binding).
        const rowForeign = (typeof row.foreign_pubkey === 'string'
            && /^[0-9a-f]{64}$/i.test(row.foreign_pubkey))
            ? row.foreign_pubkey.toLowerCase() : null;
        const existingForeign = (existing && !existing.keyName && existing.foreign_pubkey) || null;
        const incoming = row.subject_pubkey;
        if (incoming && (!/^[0-9a-f]{64}$/.test(incoming) || rowForeign)) throw new Error('Invalid subject reference');
        const stored = existing?.subject_pubkey || existingForeign || keys[derivedKeyName]?.pubkey;
        if (stored && (incoming || rowForeign) && stored !== (incoming || rowForeign)) {
            throw new Error('Subject reference conflict. Kept the original record.');
        }
        const localSubject = existing?.subject_pubkey || (!existing && !keys[derivedKeyName] && incoming);
        if (existing?.keyName && !stored && (incoming || rowForeign)) throw new Error('Missing original key. Kept the existing record.');
        const reference = localSubject ? { subject_pubkey: localSubject, origin: 'local' } : {};
        if (Array.isArray(row.external_ids)) reference.external_ids = row.external_ids.filter(v => typeof v === 'string');
        const foreignPubkey = !localSubject && !keys[derivedKeyName]
            ? (rowForeign || existingForeign) : null;
        const keyName = foreignPubkey || localSubject ? null : derivedKeyName;
        const now = Math.floor(Date.now() / 1000);
        if (existing) {
            all[row.id] = {
                ...existing,
                name,
                type:         row.type,
                description:  row.description || existing.description || '',
                nip05:        row.nip05 || existing.nip05 || '',
                canonical_id: row.canonical_id || existing.canonical_id || null,
                keyName,
                foreign_pubkey: foreignPubkey,
                ...reference,
                updated:      now
            };
        } else {
            all[row.id] = {
                id:           row.id,
                name,
                type:         row.type,
                description:  row.description || '',
                nip05:        row.nip05 || '',
                canonical_id: row.canonical_id || null,
                keyName,
                foreign_pubkey: foreignPubkey,
                ...reference,
                created:      now,
                updated:      now
            };
        }
        return { write: true };
        });
        return await EntityModel.get(row.id);
    },

    /** True when the record is a foreign keyless entity (KS.3). */
    isForeign: isForeignEntity,

    /**
     * The alias FAMILY of an entity: every entity whose canonical
     * chain resolves to the same root. Pure in-memory walk over a
     * single registry snapshot (pass `records` to reuse one you
     * already hold) — resolveAlias-per-candidate would cost a full
     * chrome.storage read per hop.
     */
    aliasFamily: async (entityId, records = null) => {
        const all = records || await Storage.get('entities', {});
        const me = all[entityId];
        if (!me) return { rootId: null, ids: [] };
        const rootId = canonicalIdOf(entityId, all);
        const ids = Object.values(all)
            .filter((rec) => rec && rec.id && canonicalIdOf(rec.id, all) === rootId)
            .map((rec) => rec.id);
        return { rootId, ids };
    },

    /**
     * Resolve an entity ID to its canonical (root) RECORD — the E3
     * per-call convenience over resolveAlias. Publish/tag/suggest
     * call sites that hold only an id use this; bulk loops that
     * already hold a registry snapshot should use the pure
     * canonicalIdOf instead (one storage read per hop here).
     */
    resolveCanonical: async (entityId) => {
        const me = await EntityModel.get(entityId);
        if (!me) return null;
        return await EntityModel.resolveAlias(me);
    },

    /**
     * Adopt a FOREIGN entity — another user's entity pubkey — as a
     * local keyless record (Knowledge Sharing KS.3, adopt-on-sight).
     *
     * The id derives from the PUBKEY (`sha256('foreign:'+pk)`),
     * deliberately not from (type, name): a foreign "Donald Trump"
     * must never silently collide with the user's own — the adopt-time
     * name-collision prompt owns that merge decision (pass
     * `canonicalId` to adopt-as-alias). Re-adopting the same pubkey
     * refreshes the displayable fields. If the pubkey already belongs
     * to a locally KEYED entity, that entity is returned — never
     * shadow yourself.
     *
     * @param {{name: string, type: string, pubkey: string,
     *          description?: string, canonicalId?: string|null,
     *          adoptedFrom?: {pubkey?: string}|null}} fields
     */
    importForeign: async ({ name, type, pubkey, description = '', canonicalId = null, adoptedFrom = null } = {}) => {
        const cleanName = assertValidName(name);
        assertValidType(type);
        if (typeof pubkey !== 'string' || !/^[0-9a-f]{64}$/i.test(pubkey)) {
            throw new Error('importForeign: pubkey must be 64 hex chars');
        }
        const pk = pubkey.toLowerCase();
        const hash = await Crypto.sha256('foreign:' + pk);
        const id = `entity_${hash.slice(0, 16)}`;
        const keys = await readRegistryStrict('local_keys');

        const keyedId = await mutateRegistry((all) => {
        for (const record of Object.values(all)) {
            if (record.subject_pubkey === pk) return { write: false, result: record.id };
            if (!record.keyName) continue;
            const key = keys[record.keyName];
            if (key && key.pubkey === pk) return { write: false, result: record.id };
        }

        if (canonicalId) {
            const canonical = all[canonicalId];
            if (!canonical) throw new Error(`canonical_id not found: ${canonicalId}`);
            if (canonical.type !== type) throw new Error(`canonical_id points to a ${canonical.type} entity; this entity is a ${type}`);
        }

        const existing = all[id];
        const now = Math.floor(Date.now() / 1000);
        all[id] = {
            id,
            name:         cleanName,
            type,
            description:  description || (existing && existing.description) || '',
            nip05:        '',
            canonical_id: canonicalId || (existing && existing.canonical_id) || null,
            keyName:      null,
            origin:       'foreign',
            foreign_pubkey: pk,
            adopted_from: (adoptedFrom && adoptedFrom.pubkey)
                ? { pubkey: adoptedFrom.pubkey, at: now }
                : (existing && existing.adopted_from) || { pubkey: null, at: now },
            suggested_by: 'user',
            created:      (existing && existing.created) || now,
            updated:      now
        };
        return { write: true, result: null };
        });
        if (keyedId) return await EntityModel.get(keyedId);
        Utils.log('Adopted foreign entity:', id, cleanName, type, pk.slice(0, 8) + '…');
        return await EntityModel.get(id);
    },

    /**
     * Patch an existing entity. Keypair and id are immutable. Name and
     * type changes don't rederive the id — this is intentional: the id
     * is the stable identifier for relay-published kind-0 events.
     */
    update: async (id, updates, validate) => {
        await mutateRegistry((all) => {
        const record = all[id];
        if (!record) throw new Error(`Entity not found: ${id}`);

        validate?.(record, all);
        const patched = { ...record };
        if (updates.name != null)        patched.name = assertValidName(updates.name);
        if (updates.type != null)      { assertValidType(updates.type); patched.type = updates.type; }
        if (updates.description != null) patched.description = updates.description;
        if (updates.nip05 != null)       patched.nip05 = updates.nip05;
        if ('canonical_id' in updates)   patched.canonical_id = updates.canonical_id || null;
        // E2 external identifiers ('wikidata:Q42', 'url:https://…') —
        // published as NIP-39 `i` tags on the entity's kind-0.
        // Whole-array replace, deduped; empty clears.
        if ('external_ids' in updates) {
            const list = Array.isArray(updates.external_ids)
                ? [...new Set(updates.external_ids.filter((v) => typeof v === 'string' && v.trim()).map((v) => v.trim()))]
                : [];
            if (list.length > 0) patched.external_ids = list.sort();
            else delete patched.external_ids;
        }
        setWikidata(patched, updates.wikidata);
        // Authored fields (Phase 19 §4): the user's OWN framing — case
        // scope/status in v1. Never presented as sourced facts, never
        // riding claims (claims require a source). Whole-map replace;
        // null clears.
        if ('authored_fields' in updates) {
            const cleaned = cleanAuthoredFields(patched.type, updates.authored_fields);
            if (cleaned) patched.authored_fields = cleaned;
            else delete patched.authored_fields;
        }
        patched.updated = Math.floor(Date.now() / 1000);

        all[id] = patched;
        return { write: true };
        });
        return await EntityModel.get(id);
    },

    // The side panel rechecks references while holding the Library
    // lock. A retired case never takes its signing key or aliases with it.
    retireEmptyCase: (id, checkReferences) => withEntityStoreLock(async () => {
        const records = await readRegistryStrict();
        const root = records[id];
        if (!root || root.type !== 'case' || root.canonical_id || EntityModel.isForeign(root) ||
            root.publishedAt || root.publishedEventId || Object.values(records).some(e => e.canonical_id === id)) {
            throw new Error('This case cannot be permanently deleted.');
        }
        await checkReferences(root);
        delete records[id];
        if (!await Storage.set('entities', records)) throw new Error('Could not remove this case.');
    }),

    /**
     * Delete an entity and its keypair. Any other entity aliased to this
     * one loses its canonical link (set to null) rather than being
     * orphan-deleted — cascading deletes on a knowledge graph are rude.
     */
    delete: async (id) => {
        let unlinkedAliases = 0;
        const record = await mutateRegistry((all) => {
        const record = all[id];
        if (!record) return { write: false, result: null };
        // Check the current type under the registry lock. A panel can
        // still show a generic entity after another tab made it a case.
        if (record.type === 'case') throw new Error('Use case Trash to remove a case.');

        // Unlink aliases that pointed here.
        for (const [otherId, other] of Object.entries(all)) {
            if (other.canonical_id === id) {
                other.canonical_id = null;
                other.updated = Math.floor(Date.now() / 1000);
                unlinkedAliases++;
            }
        }

        delete all[id];
        return { write: true, result: record };
        });
        if (!record) return false;

        // Delete the keypair too — the entity no longer signs for
        // anything. The relay-published kind-0 stays, of course.
        if (record.keyName) {
            try { await LocalKeyManager.deleteKey(record.keyName); } catch (_) { /* best-effort */ }
        }

        if (unlinkedAliases > 0) {
            Utils.log('Deleted entity', id, '— unlinked', unlinkedAliases, 'alias(es)');
        }
        return true;
    },

    /**
     * Substring search, case-insensitive, over names. For the tagger's
     * autocomplete. Returns the merged records so callers can render the
     * type icon + name directly. Sorted: exact match first, then
     * prefix match, then anywhere-in-name, then by name.
     */
    search: async (query, { limit = 20, activeCasesOnly = false } = {}) => {
        const q = normalizeName(query);
        if (!q) return [];
        const all = await EntityModel.getAll();

        const scored = [];
        const states = activeCasesOnly ? await readCaseStates() : null;
        for (const entity of Object.values(all)) {
            if (states && entity.type === 'case' && inactive(states, canonicalIdOf(entity.id, all))) continue;
            const n = normalizeName(entity.name);
            let score = -1;
            if (n === q)                 score = 3;
            else if (n.startsWith(q))    score = 2;
            else if (n.includes(q))      score = 1;
            if (score >= 0) scored.push({ entity, score });
        }
        scored.sort((a, b) => b.score - a.score || a.entity.name.localeCompare(b.entity.name));
        return scored.slice(0, limit).map((s) => s.entity);
    },

    /**
     * Follow the canonical_id chain from `entity` and return the
     * ultimate canonical entity (the one whose canonical_id is null).
     * Guards against cycles by hard-capping chain depth.
     *
     * Returns the entity itself if it has no canonical_id.
     */
    resolveAlias: async (entity) => {
        if (!entity) return null;
        let current = entity;
        const MAX_DEPTH = 8;
        const seen = new Set([current.id]);
        for (let i = 0; i < MAX_DEPTH && current.canonical_id; i++) {
            const next = await EntityModel.get(current.canonical_id);
            if (!next) break;                         // dangling link
            if (seen.has(next.id)) break;             // cycle
            seen.add(next.id);
            current = next;
        }
        return current;
    },

    /**
     * Set entity `aliasId`'s canonical_id to `canonicalId`. Validates:
     *   - both entities exist
     *   - they share a type (can't alias a place to a person)
     *   - does not introduce a cycle
     *   - canonicalId isn't itself aliased further (resolve to root)
     *
     * Returns the updated alias record.
     */
    linkAlias: async (aliasId, canonicalId, validate) => {
        if (aliasId === canonicalId) throw new Error('Cannot alias an entity to itself');

        await mutateRegistry((all) => {
        const alias = all[aliasId];
        const canonical = all[canonicalId];
        if (!alias)     throw new Error(`Alias entity not found: ${aliasId}`);
        if (!canonical) throw new Error(`Canonical entity not found: ${canonicalId}`);
        validate?.(alias, canonical);
        if (alias.type !== canonical.type) {
            throw new Error(`Type mismatch: alias is ${alias.type}, canonical is ${canonical.type}`);
        }

        // Cycle check — walk canonicalId's alias chain, ensure we never
        // reach aliasId. If `canonical` is itself aliased, we follow to
        // its root and use *that* as the real canonical, so the graph
        // stays shallow.
        const MAX = 16;
        let cursor = canonical;
        const visited = new Set([aliasId]);
        for (let i = 0; i < MAX && cursor.canonical_id; i++) {
            if (visited.has(cursor.canonical_id)) {
                throw new Error(`Cycle detected linking ${aliasId} → ${canonicalId}`);
            }
            visited.add(cursor.canonical_id);
            const next = all[cursor.canonical_id];
            if (!next) break;
            cursor = next;
        }
        // cursor is now the deepest canonical we can reach. Point alias at it.
        alias.canonical_id = cursor.id;
        alias.updated = Math.floor(Date.now() / 1000);
        all[aliasId] = alias;
        return { write: true };
        });
        return await EntityModel.get(aliasId);
    },

    /**
     * Convenience: clear an alias link (make an aliased entity canonical
     * again).
     */
    unlinkAlias: async (id) => {
        return await EntityModel.update(id, { canonical_id: null });
    },

    // Preserve legacy stamps. Only a matching 30071 revision confirmed by
    // a specific relay under the same author can suppress a new write.
    markPublished: async (id, eventId, confirmation = null) => {
        const found = await mutateRegistry((all) => {
        const record = all[id];
        if (!record) return { write: false, result: false };
        if (confirmation) {
            const { pubkey, revision, createdAt, urls } = confirmation;
            if (!record.recordConfirmations && record.publishedEventId && record.publishedEventId !== eventId) {
                record.previousPublication = { eventId: record.publishedEventId, publishedAt: record.publishedAt };
            }
            const authors = record.recordConfirmations ??= {};
            const byRelay = authors[pubkey] ??= {};
            for (const url of urls) {
                if (byRelay[url]?.createdAt > createdAt) continue;
                byRelay[url] = { eventId, revision, createdAt };
            }
        }
        record.publishedAt = Math.floor(Date.now() / 1000);
        if (eventId) record.publishedEventId = eventId;
        all[id] = record;
        return { write: true, result: true };
        });
        return found ? await EntityModel.get(id) : null;
    },

    /**
     * Stamp the 19.7 corpus-publishing state — the profile content hash
     * (computed by entity-profile.js) plus event id. Bypasses update()
     * for the same reason markPublished does: stamping a publish must
     * not bump `updated`, or every publish would look like a local
     * edit and re-trigger itself forever. (The fact-sheet stamps
     * retired 2026-07-20 with kind 30067; legacy
     * publishedFactSheet* fields on stored records are inert.)
     */
    markProfilePublished: async (id, { profileEventId = null, profileHash = null } = {}) => {
        const found = await mutateRegistry((all) => {
        const record = all[id];
        if (!record) return { write: false, result: false };
        record.profilePublishedAt = Math.floor(Date.now() / 1000);
        if (profileEventId)   record.publishedProfileEventId = profileEventId;
        if (profileHash)      record.publishedProfileHash = profileHash;
        all[id] = record;
        return { write: true, result: true };
        });
        return found ? await EntityModel.get(id) : null;
    },

    /** The pull's write: each `{ row, updated }` (PULLED stamp, 0 if none) replaces only a staler record. */
    mergePulledRows: (entries) => mutateRegistry((all) => {
        const counts = { added: 0, updated: 0, unchanged: 0 };
        for (const { row, updated } of entries) {
            const local = all[row.id];
            if (local && (local.updated || 0) >= (updated || 0)) { counts.unchanged++; continue; }
            if (local && (local.keyName !== row.keyName || local.subject_pubkey !== row.subject_pubkey ||
                local.foreign_pubkey)) { counts.unchanged++; continue; }
            all[row.id] = { ...local, ...row };
            if (local) counts.updated++;
            else       counts.added++;
        }
        return { write: counts.added + counts.updated > 0, result: counts };
    })
};

/**
 * Merge two tagged-entity ref lists (the reader's `article.entities`
 * shape: {entity_id, type, name, context}). Dedupe key is
 * entity_id+context — the same rule the reader's onTag uses — and the
 * CURRENT list wins on duplicates, so an in-session re-tag is never
 * shadowed by an older archived copy. Order: current refs first,
 * then archived refs not already present.
 */
export function mergeEntityRefs(current, archived) {
    const out = Array.isArray(current) ? current.filter((r) => r && r.entity_id) : [];
    const seen = new Set(out.map((r) => `${r.entity_id}\u0000${r.context || ''}`));
    for (const ref of Array.isArray(archived) ? archived : []) {
        if (!ref || !ref.entity_id) continue;
        const key = `${ref.entity_id}\u0000${ref.context || ''}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(ref);
    }
    return out;
}

// Swap Storage.entities stub for a real implementation that matches the
// shape event-builder consumes. The stub at storage.js:206–212 just
// returns null and throws on save; this replaces it with a pass-through
// that delegates to EntityModel. Safe to call on module import because
// both modules are singletons.
export function installEntityStorageBridge() {
    Storage.entities = {
        get:     async (id) => await EntityModel.get(id),
        getAll:  async ()   => await EntityModel.getAll(),
        save:    async (id, data) => {
            // Back-compat with v4 callers that expected a save(id, data)
            // shape. In our model, creation is split from update for
            // validation clarity — adapt here.
            const existing = await EntityModel.get(id);
            if (existing) return await EntityModel.update(id, data);
            return await EntityModel.create({ ...data });
        },
        delete:  async (id) => await EntityModel.delete(id)
    };
}
