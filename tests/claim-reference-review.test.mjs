import test from 'node:test';
import assert from 'node:assert/strict';
import { Crypto } from '../src/shared/crypto.js';
import { generateEntityId } from '../src/shared/entity-id.js';
import { indexSignedClaims } from '../src/shared/archive-reprocess.js';
import { reconcileEntityReferences, repairFingerprint } from '../src/shared/entity-reconciliation.js';
import { matchClaimReview, reviewClaimConflicts } from '../src/shared/claim-reference-review.js';

const seed = '17'.repeat(32), active = Crypto.getPublicKey(seed);
const pk = '1'.repeat(64), other = '2'.repeat(64);
const name = 'Joint Name', type = 'organization', id = await generateEntityId(type, name);
const sourceId = 'entity_' + '3'.repeat(16), otherId = 'entity_' + '4'.repeat(16);
const keyName = 'entity:' + id;
const url = 'https://example.org/article';
const profile = { kind: 0, id: 'a'.repeat(64), pubkey: pk, content: JSON.stringify({ name }) };
const relationship = (key, author, letter) => ({ kind: 32125, id: letter.repeat(64), pubkey: author,
    tags: [['d', id + ':' + url + ':about'], ['r', url], ['relationship', 'about'],
        ['p', key, '', 'about'], ['entity-name', name], ['entity-type', type]] });
const primaryLink = relationship(pk, active, 'b'), competingLink = relationship(other, other, 'c');
const original = { name, type, id, keyName, publishedEventId: profile.id };
const localClaim = { id: 'claim_first', text: 'First statement', about: [id], source_url: url };
const otherClaim = { id: 'claim_other', text: 'Second statement', about: [otherId], source_url: url };
const makeClaim = (c, key) => Crypto.signEvent({ kind: 30040, created_at: 123, pubkey: active, content: c.text,
    tags: [['d', c.id], ['r', c.source_url], ['p', key, '', 'about'], ['entity', name, 'about']] }, seed);
const first = await makeClaim(localClaim, pk), second = await makeClaim(otherClaim, other);
const journal = event => ({ eventId: event.id, kind: event.kind, pubkey: event.pubkey, event });

function fixture(isLocal = false) {
    const entities = { [id]: { ...original }, [otherId]: { name, type, id: otherId, foreign_pubkey: other } };
    const events = [profile, primaryLink, competingLink];
    const delegated = new Map();
    if (isLocal) {
        entities[id].derived_from = active;
        events.push({ id: 'd'.repeat(64), kind: 30069, pubkey: active,
            tags: [['d', 'xray-owned-keys'], ['owned', pk, id, name]] });
        delegated.set(profile.id, active);
    } else {
        entities[sourceId] = { name, type, id: sourceId, foreign_pubkey: pk };
    }
    const history = { events: new Map(events.map(e => [e.id, e])), delegated };
    const publicKeys = new Map();
    const plan = reconcileEntityReferences({ entities, publicKeys, active, history, articles: [] });
    assert.equal(plan.held[0].reason, 'conflict');
    return { plan, active, history, publicKeys, claims: structuredClone([localClaim, otherClaim]),
        signedClaims: indexSignedClaims(structuredClone([journal(first), journal(second)])),
        pending: new Set([id]), observations: new Map(), tagsById: new Map([[id, [{ name, type }]]]),
        dismissals: {}, derive: async () => pk };
}

test('an existing profile plus distinct signed claim coordinates recovers a read-only subject without merging', async () => {
    const x = fixture(), before = structuredClone(x.plan);
    const result = await reviewClaimConflicts(x);
    assert.deepEqual(x.plan, before);
    assert.deepEqual(result.changes, [{ id, kind: 'claimForeign' }]);
    assert.deepEqual(result.held, []);
    assert.equal(result.entities[id].foreign_pubkey, pk);
    assert.equal(result.entities[id].subject_pubkey, undefined);
    assert.equal(result.entities[id].publishedEventId, profile.id);
    assert.equal(result.entities[otherId], x.plan.entities[otherId]);
    assert.equal(result.entities[sourceId], x.plan.entities[sourceId]);
    assert.deepEqual(result.entities[id].referenceRecovery, { method: 'signed-claim', keyName,
        eventId: profile.id, claimEventId: first.id, relationshipEventId: primaryLink.id,
        alternateClaimIds: [second.id], sourceId });
    const again = reconcileEntityReferences({ ...x, articles: [], entities: result.entities });
    assert.deepEqual(again.changes, []);
    assert.deepEqual((await reviewClaimConflicts({ ...x, plan: again })).changes, []);
});

test('local recovery requires the existing root, profile delegation, ownership and actual public derivation', async () => {
    const result = await reviewClaimConflicts(fixture(true));
    assert.deepEqual(result.changes, [{ id, kind: 'claimLocal' }]);
    assert.equal(result.entities[id].subject_pubkey, pk);
    assert.equal(result.entities[id].keyName, null);
    for (const change of [
        x => x.history.delegated.clear(),
        x => x.history.events.delete('d'.repeat(64)),
        x => { x.derive = async () => other; },
        x => { x.plan.entities[id].derived_from = other; },
        x => x.publicKeys.set(keyName, other)
    ]) {
        const x = fixture(true);
        change(x);
        assert.deepEqual((await reviewClaimConflicts(x)).changes, []);
    }
});

test('neither a name match nor a majority can overrule competing evidence or a prior dismissal', async () => {
    for (const change of [
        x => x.pending.clear(),
        x => { delete x.plan.entities[id].publishedEventId; },
        x => { x.plan.entities[id].canonical_id = otherId; },
        x => { x.plan.entities[otherId].canonical_id = id; },
        x => { x.dismissals[[id, sourceId].sort().join('|')] = {}; },
        x => x.observations.set(JSON.stringify(['org', name]), [pk, pk, other]),
        x => x.tagsById.get(id).push({ name, type: 'person' }),
        x => x.publicKeys.set('other', pk),
        x => x.history.events.delete(primaryLink.id),
        x => { x.claims[0].text = 'Edited'; },
        x => { x.claims[1].source_url += '/other'; },
        x => { x.claims[1].about.push(id); },
        x => x.signedClaims.delete(first.id),
        x => x.signedClaims.delete(second.id),
        x => { x.plan.entities[sourceId].name = 'Different subject'; },
        x => { x.claims[1].about = []; x.claims[1].source = otherId; }
    ]) {
        const x = fixture();
        change(x);
        assert.deepEqual((await reviewClaimConflicts(x)).changes, []);
    }
});

test('corrupt signed evidence and inconsistent claim journal metadata fail closed', async () => {
    for (const event of [first, second]) {
        const x = fixture();
        x.signedClaims.get(event.id).sig = '0'.repeat(128);
        await assert.rejects(reviewClaimConflicts(x), /Invalid signed claim/);
    }
    assert.throws(() => indexSignedClaims([{ ...journal(first), eventId: second.id }]), /history/);
    assert.throws(() => indexSignedClaims([journal(first), journal(first)]), /history/);
});

test('a saved claim review can only narrow local matches and cannot supply a new binding', async () => {
    const x = fixture(), current = x.plan.entities;
    const plan = await reviewClaimConflicts(x);
    const saved = { format: 'xray-claim-review/1', active, fingerprint: await repairFingerprint(active, plan),
        changes: [{ id, kind: 'claimForeign', profile: profile.id, claim: first.id,
            relationship: primaryLink.id, alternatives: [second.id], subject_pubkey: other }] };
    const select = (file, p = plan) => matchClaimReview(file, active, current, p);
    const result = await select(saved, { ...plan,
        entities: { ...plan.entities, extra: {} }, changes: [...plan.changes, { id: 'extra', kind: 'local' }] });
    assert.equal(result.skipped, 1);
    assert.deepEqual(result.entities, plan.entities);
    assert.deepEqual(result.changes, plan.changes);
    const again = await matchClaimReview(saved, active, plan.entities, { ...plan, changes: [] });
    assert.equal(again.changes.length, 0);
    for (const edit of [
        s => { s.active = other; },
        s => { s.fingerprint = other; },
        s => { s.changes[0].kind = 'claimLocal'; },
        s => { s.changes[0].claim = other; },
        s => { s.changes[0].profile = other; },
        s => { s.changes[0].alternatives = []; },
        s => { s.changes[0].relationship = other; },
        s => s.changes.push(s.changes[0])
    ]) {
        const file = structuredClone(saved);
        edit(file);
        await assert.rejects(select(file));
    }
    await assert.rejects(select(saved, x.plan));
});
