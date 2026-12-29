// Creator-binding wire — Phase 24.2 (docs/ENTITY_IDENTITY_DESIGN.md §4).
//
// Historically, two artifacts bound entity keys to their creator's primary identity:
//
//   1. the kind-30069 OwnedKeys MANIFEST — a replaceable event signed
//      by the primary listing every owned entity pubkey. Revocation is
//      republish-without-the-key; rotation is republish-under-the-new-
//      primary. Works with ordinary author filters.
//   2. a NIP-26-format `delegation` tag on entity-signed events — the
//      strongest SELF-CONTAINED proof the primary authorized this key.
//      X-Ray mints and verifies these itself; no relay support is
//      assumed (the ecosystem objections to NIP-26 are about others
//      having to implement it — X-Ray is its own primary consumer).
//
// Verification rule: creator-bound = manifest-listed AND token-valid;
// either alone is "partial"; neither is unbound. Pure module — no
// chrome, no DOM; signing stays with the callers.

import { Crypto } from './crypto.js';
import { wikidataId } from './identity/wikidata.js';

export const OWNED_KEYS_KIND = 30069;
export const OWNED_KEYS_D = 'xray-owned-keys';
export const ENTITY_RECORD_KIND = 30071;

function nowSeconds() { return Math.floor(Date.now() / 1000); }

// NIP-32 identity assertion. Both subjects are entity keys, never the
// researchers who happen to have published the associated records.
export function buildSameAsLabelEvent({ left, right, reason, createdAt = nowSeconds() }) {
    const tags = [['L', 'xray/same-as'], ['l', 'sameAs', 'xray/same-as'],
        ...[left, right].sort().map(pk => ['p', pk, '', 'entity'])];
    const event = { kind: 1985, tags, created_at: createdAt, content: typeof reason === 'string' ? reason.trim() : '' };
    if (!parseSameAsLabelEvent(event)) throw new Error('Two distinct entity keys and a reason (1–500 characters) are required.');
    return event;
}

export function parseSameAsLabelEvent(event) {
    if (event?.kind !== 1985 || !Array.isArray(event.tags) || event.tags.length !== 4
        || !event.tags.every(t => Array.isArray(t) && t.every(v => typeof v === 'string')) || typeof event.content !== 'string'
        || !event.content.trim() || event.content.length > 500) return null;
    const tags = name => event.tags.filter(t => Array.isArray(t) && t[0] === name);
    const ns = tags('L'), labels = tags('l'), subjects = tags('p');
    if (ns.length !== 1 || ns[0].length !== 2 || ns[0][1] !== 'xray/same-as' || labels.length !== 1 || labels[0].length !== 3
        || labels[0][1] !== 'sameAs' || labels[0][2] !== 'xray/same-as'
        || subjects.length !== 2 || subjects[0][1] === subjects[1][1]
        || subjects.some(t => t.length !== 4 || t[2] || t[3] !== 'entity' || !/^[a-f0-9]{64}$/.test(t[1]))) return null;
    return { keys: subjects.map(t => t[1]), reason: event.content.trim(), signer: event.pubkey };
}

// ------------------------------------------------------------------
// The OwnedKeys manifest (kind 30069)
// ------------------------------------------------------------------

/**
 * Build the unsigned manifest. `entities` = [{pubkey, id, name}] for
 * every OWNED entity (foreign/reference entities have no key of ours
 * and never appear). Deterministic order (by pubkey) so republish
 * comparisons are stable.
 */
export function buildOwnedKeysManifest({ entities = [], createdAt = nowSeconds() } = {}) {
    const rows = [...entities]
        .filter((e) => e && e.pubkey)
        .sort((a, b) => (a.pubkey < b.pubkey ? -1 : a.pubkey > b.pubkey ? 1 : 0));
    const tags = [
        ['d', OWNED_KEYS_D],
        ['client', 'xray']
    ];
    for (const e of rows) {
        tags.push(['p', e.pubkey, '', 'owned']);
        tags.push(['owned', e.pubkey, String(e.id || ''), String(e.name || '')]);
    }
    return { kind: OWNED_KEYS_KIND, created_at: createdAt, tags, content: '' };
}

/** Parse a (signature-verified) 30069 back to its owned-key rows. */
export function parseOwnedKeysManifest(event) {
    if (!event || event.kind !== OWNED_KEYS_KIND) return null;
    const owned = (event.tags || [])
        .filter((t) => t[0] === 'owned' && t[1])
        .map((t) => ({ pubkey: t[1], id: t[2] || null, name: t[3] || null }));
    return {
        creatorPubkey: event.pubkey || null,
        createdAt: event.created_at || 0,
        owned,
        ownedPubkeys: new Set(owned.map((o) => o.pubkey))
    };
}

// ------------------------------------------------------------------
// Researcher-signed addressable EntityRecord (kind 30071)
// ------------------------------------------------------------------

/**
 * Build an unsigned researcher-signed addressable EntityRecord (kind 30071).
 *
 * Addressable by `d = entity.id` and authored by the user's primary/active
 * pubkey so 100% of an operator's entity registry syncs under ONE pubkey
 * on strict single-pubkey private relays. When the entity holds a derived
 * or legacy reference pubkey, it is carried via `['p', pubkey, '', 'entity']`
 * and `content.entity_pubkey` so claim/article/finding p-tag joins continue
 * to resolve without needing per-entity `kind 0` events.
 */
export function buildEntityRecordEvent({
    entity,
    userPubkey = null,
    canonicalNpub = null,
    about = null,
    externalIds = null,
    createdAt = nowSeconds()
} = {}) {
    if (!entity || !entity.id) throw new Error('buildEntityRecordEvent: entity.id required');
    const entityPubkey = (entity.keypair && entity.keypair.pubkey) || entity.subject_pubkey || entity.entity_pubkey || null;
    const extList = Array.isArray(externalIds) ? externalIds : (Array.isArray(entity.external_ids) ? entity.external_ids : []);
    const tags = [
        ['d', String(entity.id)],
        ['name', String(entity.name || '')],
        ['entity-type', String(entity.type || 'person')]
    ];
    if (entityPubkey && /^[0-9a-f]{64}$/i.test(entityPubkey)) {
        tags.push(['p', entityPubkey.toLowerCase(), '', 'entity']);
    }
    if (canonicalNpub) tags.push(['refers_to', String(canonicalNpub)]);
    if (entity.canonical_id) tags.push(['canonical', String(entity.canonical_id)]);
    for (const extId of extList) {
        if (extId) tags.push(['i', String(extId), '']);
    }
    if (wikidataId(extList)) tags.push(['k', 'wikidata']);
    tags.push(['client', 'xray']);

    const payload = {
        name: String(entity.name || ''),
        type: String(entity.type || 'person'),
        about: about || entity.description || `${entity.type || 'person'} entity created by X-Ray`,
        description: String(entity.description || ''),
        nip05: String(entity.nip05 || ''),
        entity_pubkey: entityPubkey ? entityPubkey.toLowerCase() : null,
        canonical_id: entity.canonical_id || null
    };

    const ev = {
        kind: ENTITY_RECORD_KIND,
        created_at: createdAt,
        tags,
        content: JSON.stringify(payload)
    };
    if (userPubkey) ev.pubkey = userPubkey;
    return ev;
}

/**
 * Parse a (signature-verified) kind-30071 EntityRecord event back into a
 * normalized entity descriptor. Tolerant on read; returns null if malformed.
 */
export function parseEntityRecordEvent(event) {
    if (!event || event.kind !== ENTITY_RECORD_KIND) return null;
    const tagVal = (name) => {
        const t = (event.tags || []).find((x) => Array.isArray(x) && x[0] === name);
        return t && t[1] ? String(t[1]) : '';
    };
    const id = tagVal('d');
    if (!id || !/^entity_[0-9a-f]{8,64}$/.test(id)) return null;

    let body = {};
    try {
        const parsed = JSON.parse(event.content || '{}');
        if (parsed && typeof parsed === 'object') body = parsed;
    } catch (_) { /* tolerate non-JSON content */ }

    const entityPTag = (event.tags || []).find((t) => Array.isArray(t) && t[0] === 'p' && t[3] === 'entity' && t[1]);
    const rawEntityPk = (entityPTag && entityPTag[1]) || body.entity_pubkey || null;
    const entityPubkey = (typeof rawEntityPk === 'string' && /^[0-9a-f]{64}$/i.test(rawEntityPk))
        ? rawEntityPk.toLowerCase() : null;

    const externalIds = (event.tags || [])
        .filter((t) => Array.isArray(t) && t[0] === 'i' && t[1])
        .map((t) => String(t[1]));

    return {
        id,
        name: String(body.name || tagVal('name') || ''),
        type: String(body.type || tagVal('entity-type') || 'person'),
        description: String(body.description || ''),
        about: String(body.about || body.description || ''),
        nip05: String(body.nip05 || ''),
        entityPubkey,
        canonicalId: body.canonical_id || tagVal('canonical') || null,
        refersTo: tagVal('refers_to') || null,
        externalIds,
        creatorPubkey: event.pubkey || null,
        createdAt: event.created_at || 0,
        eventId: event.id || null
    };
}

// ------------------------------------------------------------------
// Only accept a subject identified consistently by the tag and payload.
// Callers supply verified events. Different authors can describe one subject.
export function recordForSubject(event, pubkey) {
    if (!Array.isArray(event?.tags) || !event.tags.every(Array.isArray)) return null;
    const refs = event.tags.filter(t => t[0] === 'p' && t[3] === 'entity');
    if (refs.length !== 1 || refs[0][1] !== pubkey || event.pubkey === pubkey) return null;
    try {
        const body = JSON.parse(event.content);
        if (!body || (body.entity_pubkey != null && body.entity_pubkey !== pubkey)) return null;
        const record = parseEntityRecordEvent(event);
        return record?.entityPubkey === pubkey && record.name.trim() ? record : null;
    } catch { return null; }
}

// NIP-26 delegation tokens
// ------------------------------------------------------------------

/**
 * The NIP-26 conditions string for X-Ray entity keys: the kinds
 * entities actually sign, plus a bounded created_at window.
 * Deterministic field order (kinds sorted, then window).
 */
export function entityDelegationConditions({ kinds = [0], from, until } = {}) {
    const parts = [...kinds].sort((a, b) => a - b).map((k) => `kind=${k}`);
    if (from != null) parts.push(`created_at>${from}`);
    if (until != null) parts.push(`created_at<${until}`);
    return parts.join('&');
}

/** The exact NIP-26 string the token signs. */
export function delegationString(delegateePubkey, conditions) {
    return `nostr:delegation:${delegateePubkey}:${conditions}`;
}

/**
 * Mint a NIP-26 delegation tag: the primary signs
 * sha256("nostr:delegation:<delegatee>:<conditions>").
 * Returns ['delegation', <delegator pubkey>, <conditions>, <token>].
 */
export async function mintDelegationTag(primaryPrivHex, delegateePubkey, conditions) {
    const delegatorPubkey = Crypto.getPublicKey(primaryPrivHex);
    const hash = await Crypto.sha256(delegationString(delegateePubkey, conditions));
    const token = await Crypto.schnorrSignHash(hash, primaryPrivHex);
    return ['delegation', delegatorPubkey, conditions, token];
}

/**
 * Verify a delegation tag against the event that carries it:
 *   - the token is a valid BIP-340 signature by tag[1] (the delegator)
 *     over the NIP-26 string recomputed from the EVENT's pubkey (the
 *     delegatee) + tag[2] (the conditions), and
 *   - the event actually satisfies every condition (kind whitelist,
 *     created_at window).
 * Fails closed on anything malformed.
 */
export async function verifyDelegationTag(event, { expectedDelegator = null } = {}) {
    try {
        const tag = (event.tags || []).find((t) => t[0] === 'delegation');
        if (!tag || !tag[1] || !tag[3]) return { ok: false, reason: 'no delegation tag' };
        const [, delegator, conditions = '', token] = tag;
        if (expectedDelegator && delegator !== expectedDelegator) {
            return { ok: false, reason: 'unexpected delegator' };
        }

        // Conditions must hold for THIS event.
        const kinds = [];
        for (const part of conditions.split('&').filter(Boolean)) {
            let m;
            if ((m = /^kind=(\d+)$/.exec(part))) {
                kinds.push(parseInt(m[1], 10));
            } else if ((m = /^created_at>(\d+)$/.exec(part))) {
                if (!(event.created_at > parseInt(m[1], 10))) return { ok: false, reason: 'created_at below window' };
            } else if ((m = /^created_at<(\d+)$/.exec(part))) {
                if (!(event.created_at < parseInt(m[1], 10))) return { ok: false, reason: 'created_at above window' };
            } else {
                return { ok: false, reason: `unknown condition: ${part}` };
            }
        }
        if (kinds.length && !kinds.includes(event.kind)) {
            return { ok: false, reason: 'kind outside delegation' };
        }

        const hash = await Crypto.sha256(delegationString(event.pubkey, conditions));
        const valid = await Crypto.schnorrVerifyHash(hash, delegator, token);
        return valid ? { ok: true, delegator } : { ok: false, reason: 'bad token signature' };
    } catch (_) {
        return { ok: false, reason: 'malformed' };
    }
}

// ------------------------------------------------------------------
// Creator-binding classification (portal ingest)
// ------------------------------------------------------------------

/**
 * Classify entity pubkeys against a creator's manifest + their events'
 * delegation tags. `records` are relay records ({event}) ALREADY
 * signature-verified on ingest (the KS posture). Returns
 * Map<entityPubkey, 'full'|'partial'> — absent means unbound.
 *
 * full    = manifest-listed AND at least one entity-signed event
 *           carries a valid token from the creator
 * partial = exactly one of the two
 */
export async function computeCreatorBinding(records, creatorPubkey) {
    // Latest manifest by the creator wins (replaceable semantics).
    let manifest = null;
    for (const r of records || []) {
        const ev = r && r.event;
        if (!ev || ev.kind !== OWNED_KEYS_KIND || ev.pubkey !== creatorPubkey) continue;
        const dTag = ((ev.tags || []).find((t) => t[0] === 'd') || [])[1];
        if (dTag !== OWNED_KEYS_D) continue;
        if (!manifest || (ev.created_at || 0) > (manifest.createdAt || 0)) {
            manifest = parseOwnedKeysManifest(ev);
        }
    }
    const listed = manifest ? manifest.ownedPubkeys : new Set();

    // Token validity per entity pubkey, over their own signed events.
    const tokenOk = new Set();
    for (const r of records || []) {
        const ev = r && r.event;
        if (!ev || !ev.pubkey || tokenOk.has(ev.pubkey)) continue;
        if (!(ev.tags || []).some((t) => t[0] === 'delegation')) continue;
        const res = await verifyDelegationTag(ev, { expectedDelegator: creatorPubkey });
        if (res.ok) tokenOk.add(ev.pubkey);
    }

    const out = new Map();
    for (const pk of new Set([...listed, ...tokenOk])) {
        const both = listed.has(pk) && tokenOk.has(pk);
        out.set(pk, both ? 'full' : 'partial');
    }
    return out;
}
