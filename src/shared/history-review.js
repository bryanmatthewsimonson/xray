// Explicit, scoped follow-up for historical IDs. The file selects journal
// evidence, never keys, URLs, subject fields or replacement registry rows.
import { Crypto } from './crypto.js';
import { normalize } from './metadata/url-normalizer.js';
import { generateEntityId } from './entity-id.js';
import { signedArticlePairs } from './archive-reprocess.js';
import { repairFingerprint } from './entity-reconciliation.js';

export const HISTORY_FORMAT = 'xray-history-review/1';
const first = (e, key) => e.tags.find(t => t[0] === key)?.[1];
const hex = s => typeof s === 'string' && /^[0-9a-f]{64}$/.test(s);
const same = (a, b) => a?.name === b.name && a.type === b.type;
const tagUrl = e => normalize(first(e, 'r') || '');
function check(ok) {
    if (!ok) throw new Error('Historical evidence differs from the reviewed archive. No changes made.');
}

// Only open a specifically selected, self-encrypted backup with its own
// saved profile. Return one public reference. Never hydrate a key store.
async function syncReference(row, eventId, readEvent, readProfile) {
    const entry = await readEvent(eventId), e = entry?.event;
    check(e?.kind === 30078 && entry.kind === e.kind && entry.eventId === eventId && e.id === eventId &&
        entry.pubkey === e.pubkey && first(e, 'L') === 'xray/entity-sync' && first(e, 'd') === row.id &&
        await Crypto.verifySignature(e));
    const profile = await readProfile(e.pubkey);
    check(profile?.pubkey === e.pubkey && profile.privateKey && Crypto.getPublicKey(profile.privateKey) === e.pubkey);
    try {
        const conversation = await Crypto.nip44GetConversationKey(profile.privateKey, e.pubkey);
        const record = JSON.parse(await Crypto.nip44Decrypt(e.content, conversation));
        check(record.id === row.id && same(record, row) && row.created && record.created === row.created &&
            hex(record.keypair?.pubkey) && Crypto.getPublicKey(record.keypair.privateKey) === record.keypair.pubkey);
        return record.keypair.pubkey;
    } catch {
        throw new Error('Could not verify the selected historical sync record. No changes made.');
    }
}

// Older releases used long relationship IDs. Bind only the signed URL,
// role and subject, including the named alternate when a short ID is an
// alias. Never change the canonical chain or redirect an unrelated URL.
async function verifyAlias({ row, key, history, active, claims, signedClaims, current, publicKeys, proof }) {
    const profile = history.events.get(row.publishedProfileEventId || row.publishedEventId);
    check(profile?.kind === 0 && profile.pubkey === key && JSON.parse(profile.content).name === row.name &&
        current[row.canonical_id]?.type === row.type);
    const ownClaims = Object.values(claims).filter(c => c.about?.includes(row.id) || c.source === row.id);
    const matched = new Set();
    for (const e of history.events.values()) {
        if (e.kind !== 32125 || !first(e, 'd')?.startsWith(row.id + ':')) continue;
        const role = first(e, 'relationship'), pk = first(e, 'p'), claimId = first(e, 'claim-ref');
        const c = claims[claimId];
        check(first(e, 'entity-name') === row.name && first(e, 'entity-type') === row.type &&
            role === 'about' && c?.id === claimId && tagUrl(e) === normalize(c.source_url));
        if (pk === key) {
            check(c.about?.includes(row.id));
        } else {
            check(!c.about?.includes(row.id) && c.about?.some(id => {
                const other = current[id];
                return same(other, row) && !other.canonical_id && !other.keyName &&
                    !publicKeys.has('entity:' + id) && other.foreign_pubkey === pk;
            }));
        }
        if (e.pubkey !== active) continue;
        const witness = [...signedClaims.values()].filter(q => q.pubkey === active && first(q, 'd') === claimId &&
            q.content === c.text && tagUrl(q) === tagUrl(e));
        check(witness.length);
        for (const q of witness) {
            const keys = q.tags.flatMap((t, i, ts) => t[0] === 'entity' && t[1] === row.name && t[2] === role &&
                ts[i - 1]?.[0] === 'p' && ts[i - 1][3] === role ? [ts[i - 1][1]] : []);
            check(keys.length === 1 && keys[0] === pk && await Crypto.verifySignature(q));
            proof.witnesses.push(q.id);
        }
        proof.witnesses.push(e.id);
        if (pk === key) {
            matched.add(claimId);
            proof.claims.push({ id: claimId, url: tagUrl(e), role });
        }
    }
    check(ownClaims.length && ownClaims.every(c => matched.has(c.id)));
    proof.claims.sort((a, b) => a.id.localeCompare(b.id));
}

function verifyRelationships({ history, active, ref, url, key, proof, current }) {
    const edges = [...history.events.values()].filter(e => e.kind === 32125 &&
        tagUrl(e) === url && first(e, 'relationship') === ref.context &&
        first(e, 'entity-name') === ref.name && first(e, 'entity-type') === ref.type);
    if (!edges.length) return;
    const addresses = new Set(edges.map(e => first(e, 'd').split(':')[0]));
    const [address] = addresses;
    check(addresses.size === 1 && /^entity_[a-f0-9]{64}$/.test(address) &&
        edges.every(e => first(e, 'p') === key) && edges.some(e => e.pubkey === active) &&
        edges.some(e => e.pubkey !== active) && (!current[address] || same(current[address], ref)));
    proof.relationships.push(...edges.map(e => e.id));
    proof.bindings.push({ url, id: ref.entity_id, address, role: ref.context });
}

// Every occurrence must agree with the archived article and the selected
// signer's own signed copy. Missing signed copies or tied tags fail closed.
async function articleReference({ id, eventId, articles, signedArticles, history, active, current, proof, scoped }) {
    const occurrences = [];
    for (const article of articles) {
        if (scoped && article.publishedEventId !== eventId) continue;
        for (const ref of article.article?.entities || []) {
            if (ref.entity_id === id) occurrences.push({ article, ref });
        }
    }
    check(occurrences.some(o => o.article.publishedEventId === eventId));
    const label = occurrences[0].ref;
    check(label.name && ['person', 'organization', 'place', 'thing', 'case'].includes(label.type) &&
        await generateEntityId(label.type, label.name) === id);
    let key;
    for (const { article, ref } of occurrences) {
        const original = signedArticles.get(article.publishedEventId), url = normalize(article.url);
        check(url && original?.kind === 30023 && tagUrl(original) === url && same(ref, label));
        const evidence = new Set();
        for (const e of signedArticles.values()) {
            if (tagUrl(e) !== url) continue;
            const pairs = signedArticlePairs(e, ref);
            check(pairs);
            if (!pairs.length) continue;
            check(pairs.length === 1 && pairs[0].context === (ref.context || '') &&
                (!key || pairs[0].key === key) && await Crypto.verifySignature(e));
            key = pairs[0].key;
            proof.witnesses.push(e.id);
            evidence.add(e.pubkey);
            if (original.id === e.id) evidence.add('archived');
        }
        check(evidence.has('archived') && evidence.has(active) && evidence.size >= 3);
        if (['publication', 'author'].includes(ref.context)) {
            verifyRelationships({ history, active, ref, url, key, proof, current });
        }
    }
    if (scoped) check(proof.bindings.length === 1 && occurrences.length === 1);
    return { key, label, original: signedArticles.get(eventId) };
}

export async function planHistoryReview({ requests, active, current, plan, publicKeys, history, articles, signedArticles,
    signedClaims, claims, readEvent, readProfile, dismissals = {}, includePrevious = false }) {
    check(hex(active) && Array.isArray(requests) && requests.length && requests.length <= 256);
    const entities = { ...(includePrevious ? plan.entities : current) };
    const held = new Map(plan.held.map(h => [h.id, h.reason]));
    const pending = [], selected = [], done = new Set();
    const used = new Map();
    for (const r of Object.values(current)) {
        if (r.referenceRecovery?.method === 'history-review') continue;
        const pk = r.foreign_pubkey || r.subject_pubkey || publicKeys.get(r.keyName);
        if (pk) used.set(pk, used.has(pk) ? null : r);
    }
    let relationships = 0;
    for (const request of requests) {
        const { id, eventId } = request;
        check(/^entity_[a-f0-9]{16}$/.test(id) && hex(eventId) && !done.has(id));
        done.add(id);
        const row = current[id], sync = !signedArticles.has(eventId);
        const prior = row?.referenceRecovery?.method === 'history-review';
        const resolved = plan.entities[id];
        const bound = resolved?.foreign_pubkey || resolved?.subject_pubkey || publicKeys.get(resolved?.keyName);
        const scoped = !sync && !prior && !!row && !!bound;
        const proof = { method: 'history-review', eventId, witnesses: [], relationships: [], bindings: [], claims: [] };
        let target = id, label = row, original, key;
        if (sync) {
            check(row && (prior || ['no evidence', 'conflict'].includes(held.get(id))) &&
                await generateEntityId(row.type, row.name) === id);
            key = await syncReference(row, eventId, readEvent, readProfile);
            if (row.canonical_id) {
                await verifyAlias({ row, key, history, active, claims, signedClaims, current, publicKeys, proof });
            } else check(!row.publishedProfileEventId && !row.publishedEventId &&
                ![...history.events.values()].some(e => e.kind === 32125 && first(e, 'd')?.startsWith(id + ':')));
        } else {
            check(prior || scoped || held.get(id) === 'no evidence');
            ({ key, label, original } = await articleReference({
                id, eventId, articles, signedArticles, history, active, current, proof, scoped
            }));
            check(!row || (same(row, label) && (!row.canonical_id || prior && label.type === 'case')));
            if (scoped) {
                check(bound !== key && !used.has(key));
                target = 'entity_' + (await Crypto.sha256('foreign:' + key)).slice(0, 16);
            }
        }
        const existing = current[target], previous = existing?.referenceRecovery;
        check(hex(key) && key !== active && !publicKeys.has('entity:' + target) &&
            !selected.some(c => c.id === target || entities[c.id].foreign_pubkey === key));
        const owner = used.get(key);
        if (used.has(key)) {
            check(same(owner, label) && !owner.canonical_id && !dismissals[[target, owner.id].sort().join('|')]);
            proof.sourceId = owner.id;
        }
        if ([...publicKeys.values()].includes(key)) check(owner?.keyName && publicKeys.get(owner.keyName) === key);
        if (label.type === 'case') check(owner?.foreign_pubkey === key && !owner.keyName &&
            (!existing || existing.canonical_id === owner.id));
        if (existing && !previous) {
            check(!scoped && existing.keyName === 'entity:' + id && !existing.subject_pubkey &&
                !existing.foreign_pubkey && !existing.derived_from);
        }
        if (previous) check(previous.method === 'history-review' && previous.eventId === eventId &&
            existing.foreign_pubkey === key && !existing.keyName && same(existing, label));
        if (existing?.keyName || previous?.keyName) proof.keyName = 'entity:' + target;
        proof.witnesses.sort();
        proof.relationships.sort();
        proof.bindings.sort((a, b) => a.url.localeCompare(b.url));
        const kind = scoped ? 'historicalSource' : sync ? 'historicalSync' : 'historicalArticle';
        const change = { id: target, kind };
        selected.push(change);
        if (previous) {
            check(JSON.stringify(previous) === JSON.stringify(proof));
            continue;
        }
        const base = existing || { id: target, name: label.name, type: label.type,
            canonical_id: label.type === 'case' ? owner.id : null, suggested_by: 'nostr:' + original.pubkey,
            created: original.created_at, updated: original.created_at };
        entities[target] = { ...base, origin: 'foreign', foreign_pubkey: key, keyName: null, referenceRecovery: proof };
        relationships += proof.relationships.length;
        pending.push(change);
    }
    const fingerprint = await repairFingerprint(active, { entities, changes: selected });
    return { ...plan, entities, changes: [...(includePrevious ? plan.changes : []), ...pending],
        held: plan.held.filter(h => !done.has(h.id)), skipped: includePrevious ? 0 : plan.changes.length,
        historical: { fingerprint, relationships, selected, pending: pending.length } };
}

export async function matchHistoryReview(args) {
    const { saved, active } = args;
    check(saved?.format === HISTORY_FORMAT && saved.active === active);
    const result = await planHistoryReview({ ...args, requests: saved.requests });
    check(result.historical.fingerprint === saved.fingerprint);
    return result;
}
