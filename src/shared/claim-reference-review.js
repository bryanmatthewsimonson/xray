// A legacy 32125 address can reuse the same deterministic id across
// archives. A verified claim joins it to a particular local record via
// claim id, source URL, text and role. Never break a tie by frequency.
import { Crypto } from './crypto.js';
import { normalize } from './metadata/url-normalizer.js';
import { canonicalIdOf, entityTypeToTag, generateEntityId } from './entity-id.js';
import { OWNED_KEYS_D } from './identity-builders.js';
import { repairFingerprint } from './entity-reconciliation.js';

function one(e, key) {
    const tags = e.tags.filter(t => t[0] === key);
    return tags.length === 1 ? tags[0][1] : null;
}

function references(e, name) {
    const result = [];
    for (let i = 1; i < e.tags.length; i++) {
        const tag = e.tags[i], p = e.tags[i - 1];
        if (tag[1] !== name || p[0] !== 'p') continue;
        if (tag[0] === 'entity' && tag[2] === 'about' && p[3] === 'about' ||
            tag[0] === 'source' && p[3] === 'source') result.push({ role: p[3], key: p[1] });
    }
    return result;
}

const coordinate = (url, role, key) => JSON.stringify([normalize(url), role, key]);

// The caller has verified the profile, delegation, manifests and
// relationships. The signed claim proofs are checked here before use.
export async function reviewClaimConflicts({ plan, active, history, publicKeys, claims, signedClaims,
    observations, tagsById, dismissals, derive, pending }) {
    const candidates = plan.held.filter(h => !h.absent && h.reason === 'conflict' && pending.has(h.id));
    if (!candidates.length) return plan;
    const entities = { ...plan.entities }, changes = [...plan.changes], done = new Set();
    const local = new Set([active, ...publicKeys.values()]);
    const foreign = new Map(), byClaim = new Map();
    for (const row of Object.values(entities)) {
        if (row.subject_pubkey) local.add(row.subject_pubkey);
        if (row.foreign_pubkey && !row.keyName && !row.referenceRecovery) {
            foreign.set(row.foreign_pubkey, foreign.has(row.foreign_pubkey) ? null : row);
        }
    }
    for (const c of Object.values(claims)) {
        if (!c?.id || byClaim.has(c.id)) throw new Error('Inconsistent claim registry.');
        byClaim.set(c.id, c);
    }
    for (const { id } of candidates) {
        const row = entities[id], keyName = 'entity:' + id;
        if (!row || row.keyName !== keyName || row.canonical_id || row.referenceRecovery ||
            row.subject_pubkey || row.foreign_pubkey || publicKeys.has(keyName) ||
            !['person', 'organization', 'thing', 'place'].includes(row.type) ||
            !row.name || await generateEntityId(row.type, row.name) !== id) continue;
        const same = other => other?.type === row.type && other.name === row.name;
        const refs = tagsById.get(id);
        if (!refs?.length || !refs.every(same)) continue;
        const stamps = new Set([row.publishedProfileEventId, row.publishedEventId].filter(Boolean));
        if (stamps.size !== 1) continue;
        const profile = history.events.get([...stamps][0]);
        if (profile?.kind !== 0 || JSON.parse(profile.content)?.name !== row.name) continue;
        const pk = profile.pubkey;
        if (local.has(pk)) continue;
        const articleKeys = observations.get(JSON.stringify([entityTypeToTag(row.type), row.name])) || [];
        if (articleKeys.some(k => k !== pk)) continue;

        let blocked = false, owned = false;
        const links = new Map(), competing = new Set();
        for (const event of history.events.values()) {
            if (event.kind === 30069 && one(event, 'd') === OWNED_KEYS_D) {
                for (const t of event.tags) if (t[0] === 'owned' && t[2] === id) {
                    if (t[1] !== pk) blocked = true;
                    if (event.pubkey === active && t[1] === pk) owned = true;
                }
            }
            if (event.kind === 30071 && one(event, 'd') === id && one(event, 'p') !== pk) blocked = true;
            if (event.kind !== 32125 || !one(event, 'd')?.startsWith(id + ':')) continue;
            if (one(event, 'entity-name') !== row.name || one(event, 'entity-type') !== row.type) blocked = true;
            const key = one(event, 'p'), role = one(event, 'relationship');
            const addr = coordinate(one(event, 'r'), role, key);
            if (key !== pk) competing.add(addr);
            else if (event.pubkey === active && (!links.has(addr) || links.get(addr).id > event.id)) links.set(addr, event);
        }
        if (blocked || !links.size || !competing.size) continue;
        const creator = history.delegated.get(profile.id), source = foreign.get(pk);
        const isLocal = row.origin !== 'foreign' && row.derived_from === active && owned && creator === active && !foreign.has(pk);
        const isForeign = !row.derived_from && !owned && creator !== active && same(source) && !source.canonical_id &&
            !dismissals[[source.id, id].sort().join('|')];
        if (!isLocal && !isForeign) continue;

        let witness = null;
        const alternatives = new Map();
        for (const event of signedClaims.values()) {
            const pairs = references(event, row.name);
            if (!pairs.length) continue;
            const c = byClaim.get(one(event, 'd'));
            for (const { role, key } of pairs) {
                const ids = role === 'source' ? [c?.source] : c?.about || [];
                const refers = ids.some(i => canonicalIdOf(i, entities) === id);
                if (refers && key !== pk) blocked = true;
                if (event.pubkey !== active || !c || !c.source_url || !c.text || c.text !== event.content ||
                    normalize(c.source_url) !== normalize(one(event, 'r'))) continue;
                const addr = coordinate(c.source_url, role, key);
                if (refers && ids.includes(id) && key === pk && links.has(addr) &&
                    (!witness || event.id < witness.event.id)) witness = { event, relation: links.get(addr) };
                // Competing references must already be accounted for at
                // this URL and role by an independent, read-only subject.
                const other = foreign.get(key);
                if (!refers && competing.has(addr) && !local.has(key) && same(other) &&
                    !other.canonical_id && ids.includes(other.id) &&
                    (!alternatives.has(addr) || event.id < alternatives.get(addr).id)) alternatives.set(addr, event);
            }
        }
        if (blocked || !witness || alternatives.size !== competing.size) continue;
        for (const event of [witness.event, ...alternatives.values()]) {
            if (!await Crypto.verifySignature(event)) throw new Error('Invalid signed claim evidence.');
        }
        if (isLocal && await derive(id) !== pk) continue;
        if (isLocal) local.add(pk);
        entities[id] = { ...row, keyName: null,
            ...(isLocal ? { origin: 'local', subject_pubkey: pk } : { origin: 'foreign', foreign_pubkey: pk }),
            referenceRecovery: {
                method: 'signed-claim', keyName, eventId: profile.id, claimEventId: witness.event.id,
                relationshipEventId: witness.relation.id, alternateClaimIds: [...alternatives.values()].map(e => e.id).sort(),
                ...(isForeign ? { sourceId: source.id } : {})
            }
        };
        done.add(id);
        changes.push({ id, kind: isLocal ? 'claimLocal' : 'claimForeign' });
    }
    return { ...plan, entities, changes, held: plan.held.filter(h => !done.has(h.id)) };
}

// An offline review can only narrow the result of a fresh local check.
// The file contains proof IDs, never replacement registry fields.
export async function matchClaimReview(saved, active, current, plan) {
    if (saved?.format !== 'xray-claim-review/1' || saved.active !== active ||
        !Array.isArray(saved.changes) || !saved.changes.length) throw new Error('Invalid claim review for this identity.');
    const selected = new Set(), entities = { ...current };
    const pending = new Map(plan.changes.map(c => [c.id, c.kind]));
    for (const entry of saved.changes) {
        const id = entry?.id;
        const row = plan.entities[id], proof = row?.referenceRecovery;
        const kind = row?.subject_pubkey ? 'claimLocal' : 'claimForeign';
        if (!/^entity_[0-9a-f]{16}$/.test(id) || selected.has(id) || proof?.method !== 'signed-claim' ||
            entry.kind !== kind || (pending.has(id) && pending.get(id) !== kind) ||
            proof.eventId !== entry.profile || proof.claimEventId !== entry.claim ||
            proof.relationshipEventId !== entry.relationship ||
            JSON.stringify(proof.alternateClaimIds) !== JSON.stringify(entry.alternatives)) {
            throw new Error('Signed claim evidence differs from the saved review. No changes made.');
        }
        selected.add(id);
        entities[id] = row;
    }
    if (await repairFingerprint(active, { entities, changes: saved.changes }) !== saved.fingerprint) {
        throw new Error('Claim review fingerprint changed. No changes made.');
    }
    const changes = plan.changes.filter(c => selected.has(c.id));
    return { ...plan, changes, entities, skipped: plan.changes.length - changes.length };
}
