// Unit tests for Slice J.3 (semantic entity resolution & classification)
// and Slice J.4 (registry hygiene pairs).

import { test } from 'node:test';
import assert from 'node:assert/strict';

globalThis.chrome = globalThis.chrome || {
    storage: { local: { get(_k, cb) { cb({}); }, set(_o, cb) { if (cb) cb(); }, remove(_k, cb) { if (cb) cb(); } } }
};

const { generateEntityId } = await import('../src/shared/entity-model.js');
const {
    rankEntityCandidates, mergeSemanticCandidates, defaultEntityChoice, rungLabel, RESOLUTION_RUNGS
} = await import('../src/shared/entity-resolution.js');
const { validateJevQuestions } = await import('../src/shared/jev-config.js');
const {
    shortlistRegistryCandidates,
    buildEntityResolutionRequest,
    interpretEntityResolution,
    buildEntityClassifyRequest,
    interpretEntityClassification,
    buildRegistryHygienePairs,
    compactHygienePairs,
    pendingHygienePairs,
    buildHygieneBatchRequest,
    interpretHygieneBatch
} = await import('../src/shared/jev-entity.js');

async function registryOf(rows) {
    const out = {};
    for (const r of rows) {
        const id = r.id || await generateEntityId(r.type, r.name);
        out[id] = { ...r, id };
    }
    return out;
}

test('shortlistRegistryCandidates recalls acronyms, aliases, and cross-type matches while excluding cases', async () => {
    const whoId = await generateEntityId('organization', 'World Health Organization');
    const rfkId = await generateEntityId('person', 'Robert F. Kennedy Jr.');
    const whId = await generateEntityId('place', 'White House');
    const reg = await registryOf([
        { id: whoId, name: 'World Health Organization', type: 'organization', description: 'UN health agency' },
        { id: rfkId, name: 'Robert F. Kennedy Jr.', type: 'person' },
        { name: 'RFK', type: 'person', canonical_id: rfkId },
        { id: whId, name: 'White House', type: 'place' },
        { name: 'WHO Investigation', type: 'case' }
    ]);

    const whoHits = shortlistRegistryCandidates({ name: 'WHO', type: 'organization' }, reg);
    assert.ok(whoHits.some((c) => c.id === whoId), 'acronym WHO should shortlist World Health Organization');
    assert.ok(whoHits.every((c) => c.type !== 'case'), 'case entities must never be shortlisted');

    const whHits = shortlistRegistryCandidates({ name: 'White House', type: 'organization' }, reg);
    assert.ok(whHits.some((c) => c.id === whId), 'cross-type match should still appear in shortlist');
});

test('buildEntityResolutionRequest & interpretEntityResolution detect semantic matches and homonyms', async () => {
    const candidates = [
        { id: 'ent_who', name: 'World Health Organization', type: 'organization', aliases: [], description: 'UN agency' },
        { id: 'ent_band', name: 'The Who', type: 'organization', aliases: [], description: 'Rock band' }
    ];
    const req = buildEntityResolutionRequest({
        mention: 'WHO',
        proposedType: 'organization',
        contextSnippet: 'The WHO updated its pandemic guidance on Monday.',
        candidates
    });
    assert.equal(validateJevQuestions(req.questions).ok, true);

    const parsed = interpretEntityResolution({
        entity_type: { choice: 'organization', probabilities: { organization: 0.96, person: 0.01, place: 0.01, thing: 0.02 } },
        match_0: { type: 'noul', noul: 0.94 },
        match_1: { type: 'noul', noul: 0.04 }
    }, candidates);

    assert.deepEqual(parsed.matchedIds, ['ent_who']);
    assert.deepEqual(parsed.unlikelyIds, ['ent_band']);
    assert.equal(parsed.suggestedType, 'organization');
});

test('GUARD (Art. 6): mergeSemanticCandidates carries zero numeric fields and never auto-selects', async () => {
    const whoId = await generateEntityId('organization', 'World Health Organization');
    const reg = await registryOf([
        { id: whoId, name: 'World Health Organization', type: 'organization' },
        { name: 'W.H.O.', type: 'organization', canonical_id: whoId }
    ]);

    const det = await rankEntityCandidates({ name: 'WHO', type: 'organization' }, reg);
    assert.equal(det.length, 0);

    const merged = mergeSemanticCandidates(det, [whoId], reg);
    assert.equal(merged.length, 1);
    assert.equal(merged[0].rung, 'semantic-candidate');
    assert.ok(RESOLUTION_RUNGS.includes(merged[0].rung));
    assert.match(rungLabel('semantic-candidate'), /review before linking/i);
    for (const [k, v] of Object.entries(merged[0])) {
        assert.notEqual(typeof v, 'number', `candidate must never carry numeric field "${k}"`);
    }
    assert.equal(defaultEntityChoice(merged), 'new', 'semantic-candidate must never pre-select over "new"');
});

test('buildEntityClassifyRequest & interpretEntityClassification handle metonymy disambiguation', () => {
    const req = buildEntityClassifyRequest({
        selectedText: 'White House',
        contextSnippet: 'The White House announced new export controls on Thursday.',
        candidates: [{ id: 'ent_1', name: 'White House', type: 'organization', aliases: [], description: '' }]
    });
    assert.equal(validateJevQuestions(req.questions).ok, true);

    const parsed = interpretEntityClassification({
        entity_type: { choice: 'place', probabilities: { place: 0.55, organization: 0.42, person: 0.01, thing: 0.02 } },
        subtype: { choice: 'gov-agency' },
        is_institutional_metonym: { type: 'noul', noul: 0.88 },
        match_0: { type: 'noul', noul: 0.91 }
    }, req.candidates);

    assert.equal(parsed.suggestedType, 'organization', 'high-confidence institutional metonym flips place -> organization');
    assert.equal(parsed.isMetonym, true);
    assert.equal(parsed.subtype, 'gov-agency');
    assert.deepEqual(parsed.matchedIds, ['ent_1']);
});

test('buildRegistryHygienePairs & hygiene batch flag acronym duplicates and respect dismissals', async () => {
    const idA = await generateEntityId('organization', 'World Health Organization');
    const idB = await generateEntityId('organization', 'WHO');
    const reg = await registryOf([
        { id: idA, name: 'World Health Organization', type: 'organization' },
        { id: idB, name: 'WHO', type: 'organization' }
    ]);

    const pairs = buildRegistryHygienePairs(reg);
    assert.equal(pairs.length, 1);

    const req = buildHygieneBatchRequest(pairs);
    assert.equal(validateJevQuestions(req.questions).ok, true);
    const flagged = interpretHygieneBatch({ same_0: { type: 'noul', noul: 0.95 } }, req.pairs);
    assert.equal(flagged.length, 1);
    assert.equal(flagged[0].prob, 0.95);

    const dismissed = new Set([[idA, idB].sort().join('|')]);
    assert.equal(buildRegistryHygienePairs(reg, { dismissedKeys: dismissed }).length, 0);
});

test('one Jev scan follows alias decisions, dismissals and undo without changing the scored pairs', () => {
    const [a, b, c, d, e] = ['a', 'b', 'c', 'd', 'e'].map(id => ({ id, name: id, type: 'person' }));
    const flagged = [
        { a, b, prob: 0.99 },
        { a, b: c, prob: 0.95 },
        { a: d, b: e, prob: 0.91 },
        { a: c, b, prob: 0.88 }
    ];
    const linked = { a: { ...a, canonical_id: b.id }, b, c, d, e };
    const pending = pendingHygienePairs(flagged, linked);
    assert.deepEqual(pending, [
        { a: b, b: c, suggestion: flagged[1] },
        { a: d, b: e, suggestion: flagged[2] }
    ], 'keep the highest-ranked evidence once per remaining family pair');
    assert.equal(pending[0].suggestion.a.id, 'a', 'Jev scored the original name');
    assert.deepEqual(pendingHygienePairs(flagged, linked, new Set(['b|c'])), [pending[1]]);
    assert.deepEqual(pendingHygienePairs(flagged, { ...linked, e: undefined }), [pending[0]]);
    assert.equal(pendingHygienePairs(flagged, { a, b, c, d, e }).length, 4, 'undo restores the scan');
});

test('saved reviews keep only the scored names, types and IDs, and ignore stale or malformed pairs', () => {
    const a = { id: 'a', name: 'WHO', type: 'organization' };
    const b = { id: 'b', name: 'World Health Organization', type: 'organization' };
    const pair = { a, b, prob: 0.93 };
    const saved = compactHygienePairs([
        null, {}, { ...pair, a: null }, { ...pair, prob: '93%' },
        { ...pair, a: { ...a, description: 'private', aliases: ['another name'] }, extra: 'unused' }
    ]);
    assert.deepEqual(saved, [pair]);
    assert.deepEqual(compactHygienePairs('corrupt'), []);
    assert.equal(compactHygienePairs(Array(60).fill(pair)).length, 24);
    assert.equal(pendingHygienePairs(saved, { a, b }).length, 1);
    assert.equal(pendingHygienePairs(saved, { a: { ...a, name: 'The Who' }, b }).length, 0);
    assert.equal(pendingHygienePairs(saved, { a, b: { ...b, type: 'place' } }).length, 0);
    assert.equal(pendingHygienePairs(saved, { b }).length, 0);
});
