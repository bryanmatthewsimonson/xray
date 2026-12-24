import test from 'node:test';
import assert from 'node:assert/strict';
import 'fake-indexeddb/auto';

const storage = {};
globalThis.chrome = { storage: { local: {
    get(_key, cb) { cb({ ...storage }); },
    set(patch, cb) { Object.assign(storage, patch); cb(); },
    remove(key, cb) { delete storage[key]; cb(); }
} } };
const { publishedReference, localizePublishedClaim, caseJudgments } = await import('../src/library/claim-review.js');
const { reviewRows } = await import('../src/library/review-model.js');
const { ClaimModel, generateClaimId } = await import('../src/shared/claim-model.js');
const { AssessmentModel } = await import('../src/shared/assessment-model.js');

const url = 'https://example.org/check';
const text = 'The target changed.';
const quote = 'Our annual target has changed.';
const id = await generateClaimId(url, text);
const hash = 'd'.repeat(64);
const entry = { url, articleHash: hash };
const event = { kind: 30040, id: 'a'.repeat(64), pubkey: 'b'.repeat(64), content: text,
    tags: [['d', id], ['r', url], ['quote', quote], ['x', hash], ['p', '3'.repeat(64), '', 'about']] };
const events = [event];

test('A published claim requires its exact event, public key, edition and text', async () => {
    const [item] = reviewRows(entry, { events });
    assert.deepEqual(publishedReference(item, events).ref, {
        coord: '30040:' + event.pubkey + ':' + id, url, text, event_id: event.id, about_pubkeys: ['3'.repeat(64)]
    });
    assert.throws(() => publishedReference(item, []), /changed/);
    assert.throws(() => publishedReference(item, [{ ...event, pubkey: '5'.repeat(64) }]), /changed/);
    for (const patch of [{ text: 'Wrong' }, { hash: 'c'.repeat(64) }, { otherEdition: true }]) {
        assert.throws(() => publishedReference({ ...item, ...patch }, events), /changed/);
    }
    await assert.rejects(localizePublishedClaim(item, [{ ...event, tags: [['d', 'legacy'], ...event.tags] }], () => true));
    assert.equal(await localizePublishedClaim(item, events, () => false), null);
    assert.equal(await ClaimModel.get(id), null);
});

test('Assessment follows a published claim into adjudication without duplicating the claim or replacing a local record', async () => {
    const [item] = reviewRows(entry, { events });
    const { ref } = publishedReference(item, events);
    const assessment = await AssessmentModel.create({ claim_ref: ref, stance: 1, rationale: 'Matches the report.' });
    const claim = await localizePublishedClaim(item, events, () => true);
    assert.equal(claim.publishedEventId, event.id);
    assert.equal(claim.publishedPubkey, event.pubkey);
    assert.equal(claim.article_hash, hash);
    assert.equal(claim.quote, quote);
    const rows = reviewRows(entry, { events, claims: { [id]: claim }, assessments: await AssessmentModel.getAll() });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].claimId, id);
    assert.equal(rows[0].assessedLocally, true);
    assert.match(rows[0].details.join(' '), /Matches the report/);
    const updates = await caseJudgments([{ id }, { id: 'other' }]);
    assert.deepEqual([...updates.keys()], [id]);
    assert.equal(updates.get(id)[0].at, assessment.updated * 1000);
    await assert.rejects(localizePublishedClaim(item, events, () => true), /unique local claim/);
});

test('The research card distinguishes pending, interpretive and actively ruled propositions', () => {
    const claims = { [id]: { id, source_url: url, text, quote } };
    const propositions = {
        p1: { id: 'p1', claim_id: id, proposition_class: 'event-fact' },
        p2: { id: 'p2', claim_id: id, proposition_class: 'interpretation' }
    };
    const [pending] = reviewRows(entry, { claims, propositions });
    assert.equal(pending.hasRuling, false);
    assert.match(pending.details.join(' '), /Awaiting ruling.*Outside factual adjudication/);
    const verdicts = {
        v1: { id: 'v1', proposition_id: 'p1', verdict: 'unresolved', superseded_by: 'v2', caveats: ['Old caveat'] },
        v2: { id: 'v2', proposition_id: 'p1', verdict: 'unresolved', standard_of_proof: 'preponderance', caveats: ['Missing data'] }
    };
    const [reviewed] = reviewRows(entry, { claims, propositions, verdicts });
    assert.equal(reviewed.hasRuling, true);
    assert.match(reviewed.details.join(' '), /Unresolved.*Preponderance of the evidence.*Missing data/);
    assert.doesNotMatch(reviewed.details.join(' '), /Old caveat|Awaiting ruling/);
});
