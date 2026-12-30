import { Crypto } from './crypto.js';
import { OWNED_KEYS_D, parseOwnedKeysManifest, recordForSubject, verifyDelegationTag } from './identity-builders.js';

const isKey = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const isId = id => /^entity_(?:[a-f0-9]{16}|[a-f0-9]{64})$/.test(id);
const tag = (event, key) => {
    const matches = event.tags.filter(t => t[0] === key);
    return matches.length === 1 ? matches[0][1] : null;
};

export const historyKinds = [0, 30069, 30071, 32125];

// Compare a backup plan with a live preview without copying the archive.
// Sort by historical id so cursor order cannot change the result.
export async function repairFingerprint(active, { entities, changes }) {
    const rows = changes.map(({ id, kind }) => {
        const row = entities[id];
        const proof = row.referenceRecovery;
        return [id, kind, row.subject_pubkey || row.foreign_pubkey, row.canonical_id || null,
            proof.sourceId || null, proof.eventId,
            ...(proof.method === 'reviewed-decision' ? [proof.fingerprint, proof.sources] : []),
            ...(proof.method === 'history-review' ? [proof.witnesses, proof.relationships, proof.bindings, proof.claims] : [])];
    });
    rows.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
    return Crypto.sha256(JSON.stringify([active, rows]));
}

// A file can only narrow the locally verified set. Never import entity
// fields from it, even if a matching fingerprint is supplied.
export async function matchSavedReferences(saved, active, current, plan) {
    if (saved?.format !== 'xray-reference-plan/1' || saved.active !== active ||
        !Array.isArray(saved.changes) || !saved.changes.length) {
        throw new Error('Choose a reference plan for this local signing identity.');
    }
    const allowed = new Set(), entities = { ...current };
    const available = new Map(plan.changes.map(change => [change.id, change.kind]));
    for (const entry of saved.changes) {
        const id = entry?.id;
        const row = plan.entities[id];
        const recovery = row?.referenceRecovery;
        const kind = available.get(id) || (row?.subject_pubkey ? 'local' : recovery?.keyName ? 'foreign' : 'missingId');
        if (!isId(id) || allowed.has(id) || !recovery || kind !== entry.kind ||
            row.name !== entry.name || row.type !== entry.type || (row.canonical_id || null) !== entry.canonicalId ||
            (row.subject_pubkey || row.foreign_pubkey) !== entry.reference ||
            (recovery.sourceId || null) !== entry.sourceId || recovery.eventId !== entry.eventId) {
            throw new Error('The saved matches differ from the local archive. No references changed.');
        }
        allowed.add(id);
        entities[id] = row;
    }
    if (await repairFingerprint(active, { entities, changes: saved.changes }) !== saved.fingerprint) {
        throw new Error('The reference plan fingerprint does not match. No references changed.');
    }
    return { entities, changes: plan.changes.filter(c => allowed.has(c.id)), held: plan.held };
}

export function indexEntityHistory(rows) {
    const events = new Map();
    for (const { event, kind, eventId, pubkey } of rows) {
        if (!historyKinds.includes(kind) && !historyKinds.includes(event?.kind)) continue;
        if (kind !== event?.kind || eventId !== event.id || pubkey !== event.pubkey || events.has(eventId)) {
            throw new Error('Inconsistent entity journal metadata');
        }
        events.set(eventId, event);
    }
    return events;
}

export async function verifyHistoryBatch(batch, progress) {
    const delegated = [];
    let n = 0;
    for (const event of batch) {
        if (!await Crypto.verifySignature(event)) throw new Error('Invalid entity history signature');
        if (event.kind === 0 && event.tags.some(t => t[0] === 'delegation')) {
            const result = await verifyDelegationTag(event);
            if (result.ok) delegated.push([event.id, result.delegator]);
        }
        if (progress && ++n % 25 === 0) progress(n);
    }
    return delegated;
}

// Pure transformation of an entity registry. history contains verified
// journal events and verified NIP-26 delegators, never private keys.
// All authors contribute *conflicts*. Only the selected researcher's
// signed evidence can establish a new local binding.
export function reconcileEntityReferences({ entities, publicKeys, articles, active, history }) {
    if (!isKey(active)) throw new Error('Missing active signing identity');
    const { events, delegated } = history;
    const candidates = new Map(), owned = new Set(), relations = new Map();
    const foreign = new Map(), profiles = new Map(), articleRefs = new Map();
    const result = { ...entities };
    const changes = [], held = [];
    const installed = new Set(publicKeys.values());

    function observe(id, pk) {
        if (!isId(id) || !isKey(pk)) throw new Error('Malformed entity reference');
        if (!candidates.has(id)) candidates.set(id, new Set());
        candidates.get(id).add(pk);
    }

    for (const [id, row] of Object.entries(entities)) {
        if (row.id !== id || !isId(id)) throw new Error('Invalid registry id');
        if (row.subject_pubkey) installed.add(row.subject_pubkey);
        if (row.foreign_pubkey && !row.keyName && !row.referenceRecovery?.sourceId) {
            // Ambiguous reverse lookup is never resolved by insertion order.
            const key = row.foreign_pubkey;
            foreign.set(key, foreign.has(key) ? null : row);
        }
        for (const stamp of [row.publishedProfileEventId, row.publishedEventId]) {
            const profile = events.get(stamp);
            if (profile?.kind !== 0) continue;
            observe(id, profile.pubkey);
            profiles.set(id, profile);
        }
    }
    for (const event of events.values()) {
        if (event.kind === 30069 && tag(event, 'd') === OWNED_KEYS_D) {
            for (const { id, pubkey } of parseOwnedKeysManifest(event).owned) {
                observe(id, pubkey);
                if (event.pubkey === active) owned.add(id);
            }
        } else if (event.kind === 30071) {
            const pk = tag(event, 'p');
            if (!recordForSubject(event, pk)) throw new Error('Inconsistent entity record');
            observe(tag(event, 'd'), pk);
        } else if (event.kind === 32125) {
            const d = tag(event, 'd'), url = tag(event, 'r'), role = tag(event, 'relationship');
            const id = d?.split(':')[0], pk = tag(event, 'p');
            if (!url || !role || d !== id + ':' + url + ':' + role ||
                !event.tags.some(t => t[0] === 'p' && t[3] === role)) {
                throw new Error('Inconsistent relationship coordinate');
            }
            observe(id, pk);
            if (event.pubkey === active) {
                if (!relations.has(id)) relations.set(id, []);
                relations.get(id).push(event);
            }
        }
    }
    for (const { article } of articles) {
        for (const ref of article.entities || []) {
            if (!isId(ref.entity_id) || entities[ref.entity_id]) continue;
            if (!articleRefs.has(ref.entity_id)) articleRefs.set(ref.entity_id, []);
            articleRefs.get(ref.entity_id).push(ref);
        }
    }

    for (const id of [...Object.keys(entities), ...articleRefs.keys()]) {
        const row = entities[id];
        if (row?.subject_pubkey || row?.foreign_pubkey || (row?.keyName && publicKeys.has(row.keyName))) continue;
        const hold = reason => held.push({ id, reason, absent: !row });
        const refs = candidates.get(id);
        if (!refs?.size) { hold('no evidence'); continue; }
        if (refs.size !== 1) { hold('conflict'); continue; }
        const [pk] = refs;
        const keyName = 'entity:' + id;
        if (pk === active || installed.has(pk) || publicKeys.has(keyName) || (row && row.keyName !== keyName)) {
            hold('protected binding');
            continue;
        }
        const source = foreign.get(pk);
        const sameSubject = ref => source && source.type === ref.type && source.name === ref.name;
        if (!row) {
            // Preserve the historical id (and therefore its relationship
            // addresses). Do not rewrite any claim, article or alias.
            const links = relations.get(id);
            if (!links?.length || !articleRefs.get(id).every(sameSubject) ||
                !links.every(e => tag(e, 'entity-name') === source.name && tag(e, 'entity-type') === source.type)) {
                hold('unconfirmed article reference');
                continue;
            }
            const proof = links.reduce((a, b) => a.id < b.id ? a : b);
            result[id] = {
                id, name: source.name, type: source.type, keyName: null, canonical_id: null,
                origin: 'foreign', foreign_pubkey: pk, suggested_by: 'nostr:' + active,
                created: proof.created_at, updated: proof.created_at,
                referenceRecovery: { eventId: proof.id, sourceId: source.id }
            };
            changes.push({ id, kind: 'missingId' });
            continue;
        }
        const profile = profiles.get(id);
        if (!profile || profile.pubkey !== pk || JSON.parse(profile.content)?.name !== row.name) {
            hold('unconfirmed profile');
            continue;
        }
        const creator = delegated.get(profile.id);
        const local = row.derived_from === active && owned.has(id) && creator === active && !foreign.has(pk);
        const external = !row.derived_from && (foreign.has(pk) ? sameSubject(row) : creator && creator !== active);
        if (!local && !external) { hold('unconfirmed provenance'); continue; }
        result[id] = {
            ...row, keyName: null,
            ...(local ? { origin: 'local', subject_pubkey: pk } : { origin: 'foreign', foreign_pubkey: pk }),
            referenceRecovery: { keyName, eventId: profile.id, ...(source ? { sourceId: source.id } : {}) }
        };
        changes.push({ id, kind: local ? 'local' : 'foreign' });
    }
    return { entities: result, changes, held };
}
