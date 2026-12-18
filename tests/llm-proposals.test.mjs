// LLM-assist proposal-layer tests — Phase 14.5
// (docs/PHASE_14_5_LLM_ASSIST_KICKOFF.md).
//
// Pure validators + quote→anchor resolution + the create()-input
// mapping, plus an end-to-end "mock client" pass: a canned proposal set
// (no network) is funnelled through the real capture models, proving
// every accepted artifact lands tagged `suggested_by: 'llm:<model>'`,
// and that the no-verdict / counter-note discipline holds for findings.
//
// Same chrome.storage.local shim pattern as forensic-model.test.mjs.

import { test } from 'node:test';
import assert from 'node:assert/strict';

const _stateStore = new Map();
globalThis.chrome = {
    storage: {
        local: {
            get(keys, cb) {
                const out = {};
                for (const k of Array.isArray(keys) ? keys : [keys]) {
                    if (_stateStore.has(k)) out[k] = _stateStore.get(k);
                }
                cb(out);
            },
            set(obj, cb) {
                for (const [k, v] of Object.entries(obj)) _stateStore.set(k, v);
                cb && cb();
            },
            remove(keys, cb) {
                for (const k of Array.isArray(keys) ? keys : [keys]) _stateStore.delete(k);
                cb && cb();
            }
        }
    }
};

const { seedPrimary } = await import('./seed-primary.mjs');
const P = await import('../src/shared/llm-proposals.js');
const { resolveModel, DEFAULT_LLM_MODEL, outputBudget, modelOutputCeiling, SAFE_OUTPUT_CEILING } =
    await import('../src/shared/llm-prompts.js');
const { EntityModel } = await import('../src/shared/entity-model.js');
const { ClaimModel } = await import('../src/shared/claim-model.js');
const { AssessmentModel } = await import('../src/shared/assessment-model.js');
const { EvidenceLinker } = await import('../src/shared/evidence-linker.js');
const { ForensicModel, ForensicBaseline } = await import('../src/shared/forensic-model.js');

// Entity creation refuses without a local primary identity (Option C),
// so every reset re-seeds the shared test primary after clearing.
function reset() { _stateStore.clear(); seedPrimary(_stateStore); }

const MODEL = 'claude-opus-4-8';
const SUGGESTED_BY = `llm:${MODEL}`;
const URL = 'https://example.com/article';

// An article body that contains every quote verbatim, so anchoring
// resolves. The mock "LLM response" quotes from exactly this text.
const ARTICLE_TEXT = [
    'Jacob Hansen spoke at length about the controversy.',
    '"I care about the truth, not what the church says," he insisted.',
    'Later he added, "It does not matter whether it happened — it bears good fruit."',
    'The Church declined to comment.'
].join('\n');

// The canned tool output — this stands in for a live API call.
function mockProposals() {
    return [
        { kind: 'entity', ref: 'E1', name: 'Jacob Hansen', entity_type: 'person', mention: 'Jacob Hansen' },
        { kind: 'entity', ref: 'E2', name: 'The Church', entity_type: 'organization', mention: 'The Church' },
        {
            kind: 'claim', ref: 'C1',
            text: 'Hansen cares about truth over institutional approval.',
            quote: '"I care about the truth, not what the church says," he insisted.',
            about: ['E1', 'E2'], is_key: true
        },
        {
            kind: 'claim', ref: 'C2',
            text: 'Whether the event happened does not matter, only its fruits.',
            quote: 'It does not matter whether it happened — it bears good fruit.',
            about: ['E1']
        },
        {
            kind: 'assessment', claim_ref: 'C2', stance: -1,
            labels: [{ label: 'misleading', quote: 'it bears good fruit' }],
            rationale: 'Swaps a truth question for a utility one.'
        },
        {
            kind: 'relationship', source_claim_ref: 'C1', target_claim_ref: 'C2',
            relationship: 'contradicts', note: 'Truth-first vs utility-first.'
        },
        {
            kind: 'revision', source_claim_ref: 'C1', target_claim_ref: 'C2',
            relationship: 'walks-back', note: 'Retreats from the truth framing.'
        },
        {
            kind: 'finding', subject_ref: 'E1', role: 'apologist',
            maneuver: 'defense/usefulness-pivot', basis: 'quoted',
            note: 'Shifts is-it-true to is-it-useful.',
            counter_note: 'He may be conceding utility alongside, not instead of, the truth claim.',
            anchors: [{ quote: 'It does not matter whether it happened — it bears good fruit.' }]
        },
        {
            kind: 'baseline', subject_ref: 'E1',
            note: 'Speaks in measured, rhetorical register throughout.'
        }
    ];
}

// ---------------------------------------------------------------------
// normalizeProposals
// ---------------------------------------------------------------------

test('normalizeProposals: groups by kind, tracks refs + labels', () => {
    const n = P.normalizeProposals(mockProposals());
    assert.equal(n.byKind.entity.length, 2);
    assert.equal(n.byKind.claim.length, 2);
    assert.equal(n.byKind.finding.length, 1);
    assert.ok(n.entityRefs.has('E1') && n.entityRefs.has('E2'));
    assert.ok(n.claimRefs.has('C1') && n.claimRefs.has('C2'));
    assert.equal(n.entityLabelByRef.E1, 'Jacob Hansen');
    // Stable pids assigned in order.
    assert.equal(n.byKind.entity[0].pid, 'p0');
});

test('normalizeProposals: drops unknown kinds', () => {
    const n = P.normalizeProposals([{ kind: 'wormhole', ref: 'X' }, { kind: 'entity', name: 'A', entity_type: 'person' }]);
    assert.equal(n.all.length, 1);
    assert.equal(n.byKind.entity.length, 1);
});

// ---------------------------------------------------------------------
// validateProposal — accepts
// ---------------------------------------------------------------------

test('validateProposal: every kind in the canned set is valid', () => {
    const n = P.normalizeProposals(mockProposals());
    const ctx = { claimRefs: n.claimRefs, entityRefs: n.entityRefs, entityLabelByRef: n.entityLabelByRef };
    for (const item of n.all) {
        const v = P.validateProposal(item, ctx);
        assert.ok(v.ok, `${item.kind} ${item.pid} should be valid: ${v.reason || ''}`);
    }
});

// ---------------------------------------------------------------------
// validateProposal — rejects (the firewall)
// ---------------------------------------------------------------------

test('validateProposal: rejects a bad entity type', () => {
    const v = P.validateProposal({ kind: 'entity', name: 'X', entity_type: 'alien' });
    assert.equal(v.ok, false);
    assert.match(v.reason, /type/i);
});

test('validateProposal: rejects an empty claim', () => {
    const v = P.validateProposal({ kind: 'claim', text: '   ' });
    assert.equal(v.ok, false);
});

test('validateProposal: rejects an assessment with no stance and no labels', () => {
    const ctx = { claimRefs: new Set(['C1']) };
    const v = P.validateProposal({ kind: 'assessment', claim_ref: 'C1', stance: null, labels: [] }, ctx);
    assert.equal(v.ok, false);
});

test('validateProposal: rejects an assessment pointing at an unknown claim', () => {
    const v = P.validateProposal({ kind: 'assessment', claim_ref: 'CZ', stance: 1 }, { claimRefs: new Set(['C1']) });
    assert.equal(v.ok, false);
    assert.match(v.reason, /unknown claim/i);
});

test('validateProposal: rejects a relationship with a bad type or missing endpoint', () => {
    const ctx = { claimRefs: new Set(['C1', 'C2']) };
    assert.equal(P.validateProposal({ kind: 'relationship', relationship: 'rhymes-with', source_claim_ref: 'C1', target_claim_ref: 'C2' }, ctx).ok, false);
    assert.equal(P.validateProposal({ kind: 'relationship', relationship: 'contradicts', source_claim_ref: 'C1', target_claim_ref: 'CZ' }, ctx).ok, false);
    assert.equal(P.validateProposal({ kind: 'relationship', relationship: 'contradicts', source_claim_ref: 'C1', target_claim_ref: 'C1' }, ctx).ok, false);
});

test('validateProposal: a finding WITHOUT a counter-note is rejected', () => {
    const v = P.validateProposal({
        kind: 'finding', subject_label: 'X', role: 'critic',
        maneuver: 'darvo/deny', basis: 'quoted',
        anchors: [{ quote: 'something said' }], counter_note: ''
    });
    assert.equal(v.ok, false);
    assert.match(v.reason, /counter/i);
});

test('validateProposal: a finding WITHOUT a quoted anchor is rejected', () => {
    const v = P.validateProposal({
        kind: 'finding', subject_label: 'X', role: 'critic',
        maneuver: 'darvo/deny', basis: 'structural-inference',
        anchors: [{ quote: '' }], counter_note: 'maybe innocent'
    });
    assert.equal(v.ok, false);
    assert.match(v.reason, /anchor|quote/i);
});

test('validateProposal: a finding with a bad maneuver / role is rejected', () => {
    assert.equal(P.validateProposal({ kind: 'finding', subject_label: 'X', role: 'apologist', maneuver: 'Bad Maneuver!', basis: 'quoted', anchors: [{ quote: 'q' }], counter_note: 'c' }).ok, false);
    assert.equal(P.validateProposal({ kind: 'finding', subject_label: 'X', role: 'wizard', maneuver: 'darvo/deny', basis: 'quoted', anchors: [{ quote: 'q' }], counter_note: 'c' }).ok, false);
});

// ---------------------------------------------------------------------
// quote → anchor
// ---------------------------------------------------------------------

test('resolveQuoteToSelectors: verbatim match yields prefix/suffix TQS + position selector', () => {
    const r = P.resolveQuoteToSelectors('I care about the truth', ARTICLE_TEXT);
    assert.equal(r.found, true);
    assert.equal(r.method, 'exact');
    const tqs = r.selectors.find((s) => s.type === 'TextQuoteSelector');
    assert.ok(tqs && tqs.exact === 'I care about the truth');
    assert.ok(tqs.prefix && tqs.suffix); // surrounding context captured
    const tps = r.selectors.find((s) => s.type === 'TextPositionSelector');
    assert.ok(tps, 'raw offsets recorded');
    assert.equal(ARTICLE_TEXT.slice(tps.start, tps.end), 'I care about the truth');
});

test('resolveQuoteToSelectors: a drifted quote re-anchors to the ARTICLE\'S text', () => {
    // The article has an em-dash; the model "quotes" it with a hyphen.
    const r = P.resolveQuoteToSelectors('It does not matter whether it happened - it bears good fruit.', ARTICLE_TEXT);
    assert.equal(r.found, true);
    assert.equal(r.method, 'normalized');
    const tqs = r.selectors.find((s) => s.type === 'TextQuoteSelector');
    assert.equal(tqs.exact, 'It does not matter whether it happened — it bears good fruit.');
    const tps = r.selectors.find((s) => s.type === 'TextPositionSelector');
    assert.equal(ARTICLE_TEXT.slice(tps.start, tps.end), tqs.exact);
});

test('resolveQuoteToSelectors: a miss still yields a quote-only selector', () => {
    const r = P.resolveQuoteToSelectors('this phrase is absent', ARTICLE_TEXT);
    assert.equal(r.found, false);
    assert.equal(r.method, 'missing');
    const tqs = r.selectors.find((s) => s.type === 'TextQuoteSelector');
    assert.ok(tqs && tqs.exact === 'this phrase is absent');
    assert.ok(!tqs.prefix && !tqs.suffix);
    assert.ok(!r.selectors.some((s) => s.type === 'TextPositionSelector'));
});

test('resolveQuoteToSelectors: empty quote yields no selectors', () => {
    assert.deepEqual(P.resolveQuoteToSelectors('', ARTICLE_TEXT), { selectors: [], found: false });
});

test('resolveQuoteToSelectors: accepts a prebuilt grounding index', async () => {
    const { createGroundingIndex } = await import('../src/shared/quote-grounding.js');
    const index = createGroundingIndex(ARTICLE_TEXT);
    const r = P.resolveQuoteToSelectors('The Church declined to comment.', index);
    assert.equal(r.found, true);
    assert.equal(r.method, 'exact');
});

// ---------------------------------------------------------------------
// The grounding firewall (ctx.grounding armed — the suggest flow)
// ---------------------------------------------------------------------

const { createGroundingIndex } = await import('../src/shared/quote-grounding.js');
const GROUND_CTX = { claimRefs: new Set(['C1']), grounding: createGroundingIndex(ARTICLE_TEXT) };

test('grounding firewall: a claim with no quote is rejected', () => {
    const v = P.validateProposal({ kind: 'claim', text: 'An assertion.' }, GROUND_CTX);
    assert.equal(v.ok, false);
    assert.match(v.reason, /quote/i);
});

test('grounding firewall: a claim whose quote is not in the article is rejected', () => {
    const v = P.validateProposal(
        { kind: 'claim', text: 'An assertion.', quote: 'a sentence the article never says' },
        GROUND_CTX
    );
    assert.equal(v.ok, false);
    assert.match(v.reason, /not found/i);
});

test('grounding firewall: typographic drift in a quote still validates', () => {
    const v = P.validateProposal(
        { kind: 'claim', text: 'An assertion.', quote: '"I care about the truth, not what the church says," he insisted.' },
        GROUND_CTX
    );
    assert.equal(v.ok, true);
});

test('grounding firewall: a finding with an unlocatable evidence quote is rejected', () => {
    const v = P.validateProposal({
        kind: 'finding', subject_label: 'X', role: 'apologist',
        maneuver: 'darvo/deny', basis: 'quoted', counter_note: 'maybe not',
        anchors: [
            { quote: 'It does not matter whether it happened — it bears good fruit.' },
            { quote: 'evidence the article does not contain' }
        ]
    }, GROUND_CTX);
    assert.equal(v.ok, false);
    assert.match(v.reason, /not found/i);
});

test('grounding firewall: without ctx.grounding, legacy validation is unchanged', () => {
    const v = P.validateProposal({ kind: 'claim', text: 'An assertion.' }, { claimRefs: new Set() });
    assert.equal(v.ok, true);
});

test('grounding firewall: an entity needs a locatable verbatim mention', () => {
    const noMention = P.validateProposal(
        { kind: 'entity', name: 'Jacob Hansen', entity_type: 'person' }, GROUND_CTX);
    assert.equal(noMention.ok, false);
    assert.match(noMention.reason, /mention/i);

    const fabricated = P.validateProposal(
        { kind: 'entity', name: 'Jacob Hansen', entity_type: 'person', mention: 'Reverend Hansen of Utah' }, GROUND_CTX);
    assert.equal(fabricated.ok, false);
    assert.match(fabricated.reason, /not found/i);

    // The display name may disambiguate; the mention must be verbatim.
    const ok = P.validateProposal(
        { kind: 'entity', name: 'Jacob Hansen (apologist)', entity_type: 'person', mention: 'Jacob Hansen' }, GROUND_CTX);
    assert.equal(ok.ok, true);
});

// ---------------------------------------------------------------------
// Entity dedupe candidates
// ---------------------------------------------------------------------

test('findEntityMatches: token containment either way, same type only', () => {
    const registry = [
        { id: 'e1', name: 'Elena Vargas', type: 'person' },
        { id: 'e2', name: 'Mayor Elena Vargas', type: 'person' },
        { id: 'e3', name: 'Elena Vargas', type: 'organization' },   // wrong type
        { id: 'e4', name: 'Springfield City Council', type: 'organization' }
    ];
    // Proposed name is MORE specific than an existing row.
    const up = P.findEntityMatches('Mayor Elena Vargas', 'person', registry);
    assert.ok(up.some((e) => e.id === 'e1'));
    assert.ok(up.some((e) => e.id === 'e2'));
    assert.ok(!up.some((e) => e.id === 'e3'), 'type mismatch excluded');

    // Proposed name is LESS specific.
    const down = P.findEntityMatches('Elena Vargas', 'person', registry);
    assert.ok(down.some((e) => e.id === 'e2'));

    // Exact (case/punct-insensitive) match sorts first.
    assert.equal(P.findEntityMatches('elena vargas', 'person', registry)[0].id, 'e1');

    // No token overlap → no candidates.
    assert.deepEqual(P.findEntityMatches('Dana Whitfield', 'person', registry), []);
    assert.deepEqual(P.findEntityMatches('', 'person', registry), []);
});

// ---------------------------------------------------------------------
// Builders honor grounding: anchors carry the article's bytes
// ---------------------------------------------------------------------

test('buildClaimInput: repaired quote → anchor from article bytes + provenance record', () => {
    const HASH = 'd'.repeat(64);
    const input = P.buildClaimInput(
        { text: 'T.', quote: 'It does not matter whether it happened - it bears good fruit.' },
        { articleText: ARTICLE_TEXT, sourceUrl: URL, articleHash: HASH, suggestedBy: SUGGESTED_BY }
    );
    const tqs = input.anchor.find((s) => s.type === 'TextQuoteSelector');
    assert.equal(tqs.exact, 'It does not matter whether it happened — it bears good fruit.');
    assert.equal(input.anchor_provenance.method, 'normalized');
    assert.equal(input.anchor_provenance.proposed_quote,
        'It does not matter whether it happened - it bears good fruit.');
    // First-class text provenance: the ARTICLE's span, plus the version hash.
    assert.equal(input.quote, 'It does not matter whether it happened — it bears good fruit.');
    assert.equal(input.article_hash, HASH);
});

test('buildClaimInput: exact quote → provenance method exact, no proposed_quote', () => {
    const input = P.buildClaimInput(
        { text: 'T.', quote: 'The Church declined to comment.' },
        { articleText: ARTICLE_TEXT, sourceUrl: URL }
    );
    assert.equal(input.anchor_provenance.method, 'exact');
    assert.ok(!('proposed_quote' in input.anchor_provenance));
});

test('buildClaimInput: unlocatable quote → NO anchor, NO fabricated selector', () => {
    const input = P.buildClaimInput(
        { text: 'T.', quote: 'entirely absent words' },
        { articleText: ARTICLE_TEXT, sourceUrl: URL }
    );
    assert.equal(input.anchor, null);
    assert.equal(input.anchor_provenance, null);
});

test('buildAssessmentInput: an unlocatable label quote saves the label WITHOUT an anchor', () => {
    const input = P.buildAssessmentInput(
        { claim_ref: 'C1', stance: -1, labels: [
            { label: 'misleading', quote: 'it bears good fruit' },
            { label: 'unsupported', quote: 'words the article never used' }
        ] },
        { claimIdByRef: { C1: 'claim_x' }, articleText: ARTICLE_TEXT }
    );
    assert.ok(Array.isArray(input.labels[0].anchor));
    assert.equal(input.labels[1].anchor, null);
    assert.equal(input.labels[1].label, 'unsupported');
});

test('captureAutomation defaults OFF — the #xray:capture marker is opt-in (27 K.4)', async () => {
    const { FLAGS_DEFAULTS } = await import('../src/shared/metadata/feature-flags.js');
    assert.equal(FLAGS_DEFAULTS.captureAutomation, false,
        'the navigation-marker capture trigger must be explicitly enabled');
});

// (The prompt-surface pins — findings-retired, extraction-only system
// prompt, quote-contract wording, the propose_capture schema scan, and
// extractProposals — retired in UA.3 with the standalone suggest pass.
// The map pass's equivalents live in tests/corpus-prompts.test.mjs;
// the no-verdict discipline on FINDING INPUTS survives below.)


test('buildFindingInput/buildBaselineInput: subject carries identity_id when the ref resolved (27 F.3)', () => {
    const entityIdByRef = { E1: 'identity_abc123' };
    const base = { role: 'apologist', maneuver: 'darvo/deny', counter_note: 'c',
                   anchors: [{ quote: 'q' }] };
    const joined = P.buildFindingInput(
        { ...base, subject_ref: 'E1' },
        { articleText: ARTICLE_TEXT, sourceRef: { url: URL }, subjectLabel: 'Dr X', entityIdByRef });
    assert.equal(joined.subject_ref.identity_id, 'identity_abc123');
    assert.equal(joined.subject_ref.label, 'Dr X');
    const labelOnly = P.buildFindingInput(
        { ...base, subject_label: 'Someone' },
        { articleText: ARTICLE_TEXT, sourceRef: { url: URL }, subjectLabel: 'Someone', entityIdByRef });
    assert.equal(labelOnly.subject_ref.identity_id, null, 'no ref → label keyspace, honestly');
    const baseline = P.buildBaselineInput(
        { subject_ref: 'E1', note: 'even tone' },
        { sourceRef: { url: URL }, subjectLabel: 'Dr X', entityIdByRef });
    assert.equal(baseline.subject_ref.identity_id, 'identity_abc123');
});

test('buildFindingInput: anchor quotes are re-canonicalized to the article\'s text', () => {
    const input = P.buildFindingInput(
        { role: 'apologist', maneuver: 'darvo/deny', counter_note: 'c',
          anchors: [{ quote: 'It does not matter whether it happened - it bears good fruit.' }] },
        { articleText: ARTICLE_TEXT, sourceRef: { url: URL }, subjectLabel: 'X' }
    );
    assert.equal(input.anchors[0].quote,
        'It does not matter whether it happened — it bears good fruit.');
    assert.ok(input.anchors[0].selector.some((s) => s.type === 'TextPositionSelector'));
});

// ---------------------------------------------------------------------
// No verdict / no intent — by construction
// ---------------------------------------------------------------------

// Provenance: INTERPRETATION (2026-09-26) — expires 2026-12-25
test('finding mapping carries no intent/score/confidence field', () => {
    const input = P.buildFindingInput(
        { role: 'apologist', maneuver: 'darvo/deny', counter_note: 'c', anchors: [{ quote: 'q' }] },
        { articleText: ARTICLE_TEXT, sourceRef: { url: URL }, suggestedBy: SUGGESTED_BY, subjectLabel: 'X' }
    );
    for (const banned of ['intent', 'score', 'confidence', 'lying', 'verdict', 'stance']) {
        assert.ok(!(banned in input), `finding input must not carry "${banned}"`);
    }
});





test('resolveModel defaults unknown ids to the latest capable model', () => {
    assert.equal(resolveModel('totally-made-up'), DEFAULT_LLM_MODEL);
    assert.equal(resolveModel('claude-sonnet-4-6'), 'claude-sonnet-4-6');
});

test('the model picker offers Fable 5.1, Opus 5.5 and Sonnet 5.5 beside their predecessors, and every id resolves', async () => {
    const { LLM_MODELS } = await import('../src/shared/llm-prompts.js');
    const ids = LLM_MODELS.map((m) => m.id);
    // The predecessors stay: dropping one would silently reset every
    // user who picked it to the default.
    assert.deepEqual(ids, [
        'claude-fable-5-2', 'claude-fable-5-1', 'claude-fable-5',
        'claude-opus-5-5', 'claude-opus-5', 'claude-opus-4-8', 'claude-opus-4-7',
        'claude-sonnet-5-5', 'claude-sonnet-5', 'claude-sonnet-4-6',
        'claude-haiku-5-5', 'claude-haiku-4-5',
        'gpt-6.3-astra', 'gpt-6.2-sol', 'gpt-6.1-sol', 'gpt-6.1-terra', 'gpt-6-luna',
        'gpt-5.4', 'gpt-5.4-mini', 'gpt-5.4-nano', 'gpt-5.2', 'gpt-5', 'gpt-5-mini', 'gpt-5-nano', 'o3', 'o4-mini',
        'gemini-4-carbon', 'gemini-4-neon', 'gemini-4-hydrogen',
        'gemini-2.5-pro', 'gemini-2.5-flash', 'gemini-2.5-flash-lite'
    ]);
    // The default is chosen for the dominant workload (long-form
    // transcripts, where input price dominates), not by roster position.
    assert.equal(DEFAULT_LLM_MODEL, 'claude-sonnet-5');
    // Every offered id must survive resolveModel — a picker entry that
    // silently falls back to the default is a lie to the user.
    for (const id of ids) assert.equal(resolveModel(id), id);
    for (const m of LLM_MODELS) assert.ok(m.label && m.label.length > 3, m.id);
    assert.ok(ids.includes(DEFAULT_LLM_MODEL), 'the default is offered');
});

// The clamp is what stops a raised pass cap from becoming a 400 on the
// model with the smallest window. Over-asking kills the call outright;
// under-asking only risks a truncation the pass already reports. So the
// clamp must bind, and an UNKNOWN id must fall to the safe floor rather
// than the optimistic ceiling.
test('outputBudget clamps every pass cap to the model that will serve it', async () => {
    const { LLM_MODELS } = await import('../src/shared/llm-prompts.js');

    // Every offered model declares a ceiling, and none is below the floor.
    for (const m of LLM_MODELS) {
        assert.ok(Number.isInteger(m.max_output) && m.max_output > 0, `${m.id} declares max_output`);
        assert.ok(m.max_output >= SAFE_OUTPUT_CEILING, `${m.id} is not below the safe floor`);
    }

    // SAFE_OUTPUT_CEILING really is the roster minimum — a pass cap at or
    // below it can never 400 on a model switch.
    assert.equal(SAFE_OUTPUT_CEILING, Math.min(...LLM_MODELS.map((m) => m.max_output)));

    // The clamp binds on the smallest window and passes through elsewhere.
    assert.equal(outputBudget(128000, 'claude-haiku-4-5'), 64000, 'clamped to Haiku 4.5');
    assert.equal(outputBudget(128000, 'claude-sonnet-5'), 128000, 'Sonnet 5 takes the full ask');
    assert.equal(outputBudget(8192, 'claude-haiku-4-5'), 8192, 'a cap under the ceiling is untouched');

    // An unknown id (a stale stored preference, a model we retired) must
    // not optimistically assume 128k — that is the request that 400s.
    assert.equal(modelOutputCeiling('claude-from-the-future'), SAFE_OUTPUT_CEILING);
    assert.equal(outputBudget(128000, 'claude-from-the-future'), SAFE_OUTPUT_CEILING);
});

test('every pass asks for a budget that fits the smallest model in the roster', async () => {
    // A cap above SAFE_OUTPUT_CEILING is legal (outputBudget clamps it),
    // but a cap that RELIES on the clamp silently gives Haiku users a
    // different analysis. This pins what each pass asks for so that
    // divergence is a deliberate, visible edit.
    const corpus = await import('../src/shared/corpus-prompts.js');
    const caps = {
        map:       corpus.MAX_MAP_OUTPUT_TOKENS,
        reduce:    corpus.MAX_REDUCE_OUTPUT_TOKENS,
        hypEdges:  corpus.MAX_HYPOTHESIS_EDGE_OUTPUT_TOKENS,
        links:     corpus.MAX_CLAIM_LINKS_OUTPUT_TOKENS
    };
    for (const [name, cap] of Object.entries(caps)) {
        assert.ok(cap <= SAFE_OUTPUT_CEILING,
            `${name} asks ${cap}, above the ${SAFE_OUTPUT_CEILING} every model can serve`);
    }
});

test('a model refusal is its own disclosed state, never a malformed-output error', async () => {
    const { refusalResult } = await import('../src/shared/llm-client.js');
    // Fable 5 declines with HTTP 200 + stop_reason refusal and an empty
    // content array — the shape that would otherwise fall through to
    // "the model did not return a structured extract".
    const refused = refusalResult(
        { stop_reason: 'refusal', stop_details: { type: 'refusal', category: 'bio' }, content: [] },
        'the corpus brief');
    assert.equal(refused.ok, false);
    assert.equal(refused.refused, true);
    assert.equal(refused.code, 'model-refusal');
    assert.equal(refused.category, 'bio');
    assert.match(refused.error, /declined to produce the corpus brief/);
    assert.match(refused.error, /safety category: bio/);
    assert.match(refused.error, /not a key, network, or X-Ray problem/);
    assert.match(refused.error, /switching model/, 'names the actual workaround');
    // stop_details is optional — never assume it is present (it is null
    // for every non-refusal stop reason).
    const bare = refusalResult({ stop_reason: 'refusal' }, 'suggestions');
    assert.equal(bare.category, null);
    assert.doesNotMatch(bare.error, /safety category/);
    // Everything else passes through untouched.
    assert.equal(refusalResult({ stop_reason: 'end_turn' }, 'x'), null);
    assert.equal(refusalResult({ stop_reason: 'max_tokens' }, 'x'), null);
    assert.equal(refusalResult(null, 'x'), null);
});

test('llmAssist flag defaults OFF', async () => {
    const { FLAGS_DEFAULTS } = await import('../src/shared/metadata/feature-flags.js');
    assert.equal(FLAGS_DEFAULTS.llmAssist, false);
});



// ---------------------------------------------------------------------
// End-to-end "mock client" pass through the REAL models
// ---------------------------------------------------------------------

// Mirror the reader's dependency-ordered accept, calling the real models.
async function acceptAll(proposals) {
    const n = P.normalizeProposals(proposals);
    const entityIdByRef = {};
    const claimIdByRef = {};
    const created = { entity: [], claim: [], assessment: [], relationship: [], revision: [], finding: [], baseline: [] };

    for (const p of n.byKind.entity) {
        const e = await EntityModel.create(P.buildEntityInput(p, { suggestedBy: SUGGESTED_BY }));
        if (p.ref) entityIdByRef[p.ref] = e.id;
        created.entity.push(e);
    }
    for (const p of n.byKind.claim) {
        const c = await ClaimModel.create(P.buildClaimInput(p, { entityIdByRef, articleText: ARTICLE_TEXT, sourceUrl: URL, articleHash: 'e'.repeat(64), suggestedBy: SUGGESTED_BY }));
        if (p.ref) claimIdByRef[p.ref] = c.id;
        created.claim.push(c);
    }
    for (const p of n.byKind.assessment) {
        created.assessment.push(await AssessmentModel.create(P.buildAssessmentInput(p, { claimIdByRef, articleText: ARTICLE_TEXT, suggestedBy: SUGGESTED_BY })));
    }
    for (const p of n.byKind.relationship) {
        created.relationship.push(await EvidenceLinker.create(P.buildLinkInput(p, { claimIdByRef, suggestedBy: SUGGESTED_BY })));
    }
    for (const p of n.byKind.revision) {
        created.revision.push(await EvidenceLinker.create(P.buildLinkInput(p, { claimIdByRef, suggestedBy: SUGGESTED_BY })));
    }
    for (const p of n.byKind.finding) {
        const label = P.subjectLabelOf(p, { entityLabelByRef: n.entityLabelByRef });
        created.finding.push(await ForensicModel.create(P.buildFindingInput(p, { articleText: ARTICLE_TEXT, sourceRef: { url: URL, title: 'Test' }, suggestedBy: SUGGESTED_BY, subjectLabel: label })));
    }
    for (const p of n.byKind.baseline) {
        const label = P.subjectLabelOf(p, { entityLabelByRef: n.entityLabelByRef });
        created.baseline.push(await ForensicBaseline.create(P.buildBaselineInput(p, { sourceRef: { url: URL }, subjectLabel: label })));
    }
    return { created, entityIdByRef, claimIdByRef };
}

// Provenance: INTERPRETATION (2026-09-26) — expires 2026-12-25
test('end-to-end: a canned pass creates every artifact tagged llm:<model>', async () => {
    reset();
    const { created, entityIdByRef, claimIdByRef } = await acceptAll(mockProposals());

    assert.equal(created.entity.length, 2);
    assert.equal(created.claim.length, 2);
    assert.equal(created.entity[0].suggested_by, SUGGESTED_BY);

    // Claims carry resolved about-entities + a real anchor + first-class
    // text provenance (the article's own span and the version hash).
    const c1 = created.claim[0];
    assert.equal(c1.suggested_by, SUGGESTED_BY);
    assert.deepEqual(c1.about.sort(), [entityIdByRef.E1, entityIdByRef.E2].sort());
    assert.ok(Array.isArray(c1.anchor) && c1.anchor.some((s) => s.type === 'TextQuoteSelector'));
    // UA.1 guard rail 6: the ARTICLE pass never writes claim.is_key —
    // the mock proposal's is_key:true (deliberately kept in the fixture)
    // must NOT persist. Keyness is case-scoped: the reduce's promotion
    // and the corpus-level human checkbox are the only writers.
    assert.equal(c1.is_key, false);
    assert.equal(c1.quote, '"I care about the truth, not what the church says," he insisted.');
    assert.equal(c1.article_hash, 'e'.repeat(64));

    // Assessment, relationship, revision all tagged + linked.
    assert.equal(created.assessment[0].suggested_by, SUGGESTED_BY);
    assert.equal(created.assessment[0].stance, -1);
    assert.equal(created.assessment[0].labels[0].label, 'misleading');
    assert.equal(created.relationship[0].relationship, 'contradicts');
    assert.equal(created.relationship[0].suggested_by, SUGGESTED_BY);
    assert.equal(created.revision[0].relationship, 'walks-back');

    // Finding: tagged, counter-note present, ≥1 quoted anchor, NO verdict fields.
    const f = created.finding[0];
    assert.equal(f.suggested_by, SUGGESTED_BY);
    assert.ok(f.counter_note.length > 0);
    assert.ok(f.anchors.length >= 1 && f.anchors[0].quote.length > 0);
    assert.equal(f.subject_ref.label, 'Jacob Hansen');
    for (const banned of ['intent', 'score', 'confidence', 'lying', 'verdict', 'stance']) {
        assert.ok(!(banned in f), `stored finding must not carry "${banned}"`);
    }

    // Baseline created, no score.
    assert.ok(created.baseline[0].note.length > 0);
    assert.ok(!('score' in created.baseline[0]));

    // Sanity: the claim ids the linker stored match what we created.
    assert.ok(claimIdByRef.C1 && claimIdByRef.C2);
});

test('end-to-end: a counter-note-less finding is rejected by the model firewall too', async () => {
    reset();
    const bad = P.buildFindingInput(
        { role: 'apologist', maneuver: 'darvo/deny', counter_note: '', anchors: [{ quote: 'x' }] },
        { articleText: ARTICLE_TEXT, sourceRef: { url: URL }, suggestedBy: SUGGESTED_BY, subjectLabel: 'X' }
    );
    await assert.rejects(() => ForensicModel.create(bad), /counter_note/);
});

test('end-to-end: a finding with no quoted anchor is rejected by the model firewall', async () => {
    reset();
    const bad = P.buildFindingInput(
        { role: 'apologist', maneuver: 'darvo/deny', counter_note: 'maybe ok', anchors: [] },
        { articleText: ARTICLE_TEXT, sourceRef: { url: URL }, suggestedBy: SUGGESTED_BY, subjectLabel: 'X' }
    );
    await assert.rejects(() => ForensicModel.create(bad), /anchor/);
});

test('findEntityMatches: alias matches offer the CANONICAL record, deduped by root (E3)', () => {
    const registry = [
        { id: 'e_root',  name: 'Elena Vargas', type: 'person' },
        { id: 'e_alias', name: 'Mayor Elena Vargas', type: 'person', canonical_id: 'e_root' }
    ];
    // A query matching BOTH the alias and the canonical returns one
    // entry — the canonical — not two half-identities.
    const both = P.findEntityMatches('Elena Vargas', 'person', registry);
    assert.deepEqual(both.map((e) => e.id), ['e_root']);

    // A query matching ONLY the alias name still offers the canonical,
    // ranked as an exact hit (exactness scored on the matched name).
    const aliasOnly = P.findEntityMatches('Mayor Elena Vargas', 'person', registry);
    assert.equal(aliasOnly[0].id, 'e_root');
    assert.equal(aliasOnly.length, 1);

    // A dangling canonical_id degrades to the alias record itself.
    const dangling = [{ id: 'e_a', name: 'Jane Roe', type: 'person', canonical_id: 'e_gone' }];
    assert.deepEqual(P.findEntityMatches('Jane Roe', 'person', dangling).map((e) => e.id), ['e_a']);
});

// --- kind: 'fact' — RETIRED (2026-07-20) -------------------------------------

test('fact retirement: kind=fact is invalid, unroutable, and the builder is gone', () => {
    const ctx = { grounding: createGroundingIndex(ARTICLE_TEXT),
                  entityRefs: new Set(['E1']), entityTypeByRef: { E1: 'person' },
                  claimRefs: new Set() };
    const prop = { kind: 'fact', subject_ref: 'E1', field: 'occupation',
                   value: 'apologist', quote: 'Jacob Hansen spoke at length about the controversy.' };
    assert.equal(P.validateProposal(prop, ctx).ok, false, 'no validator accepts kind=fact');
    const norm = P.normalizeProposals([prop]);
    assert.ok(!('fact' in norm.byKind) || norm.byKind.fact === undefined
        || !P.PROPOSAL_ORDER.includes('fact'), 'fact is not a routed kind');
    assert.ok(!P.PROPOSAL_ORDER.includes('fact'), 'fact is out of the accept order');
    assert.ok(!('buildFactInput' in P), 'buildFactInput stays retired');
});

// ---- 22.3: the builders never set `source` -------------------------
// The accept-time default in llm-review.js (turn speaker on a
// transcript, else the article-author entity) is the ONLY source-
// setter. If a builder ever starts emitting `source`, the `!input.source`
// guard would silently disable speaker attribution — pin it.

test('buildClaimInput never sets source (accept-time default owns it)', () => {
    const claim = P.buildClaimInput(
        { text: 'X said Y', quote: 'nonexistent', about: [], is_key: false },
        { articleText: 'irrelevant body text' });
    assert.ok(!('source' in claim), 'buildClaimInput must not emit a source key');
});

test('validateProposal: rejects a `case` entity with the workspace message (CW.1)', () => {
    const v = P.validateProposal({ kind: 'entity', name: 'Miller v. Bonta', entity_type: 'case' });
    assert.equal(v.ok, false);
    assert.match(v.reason, /workspace/i, 'the reason tells the human what a case is');
    assert.match(v.reason, /side panel/i, 'and where to create one');
    assert.match(v.reason, /thing/i, 'and what type a paper/lawsuit takes');
});

test('validateProposal: a `thing` entity (paper / lawsuit) is accepted', () => {
    const v = P.validateProposal({ kind: 'entity', name: 'Proximal Origin paper', entity_type: 'thing' });
    assert.equal(v.ok, true);
});

test('normalizeProposals: missing/unknown entity_type defaults to thing, flagged, original kept (when-in-doubt rule)', () => {
    const n = P.normalizeProposals([
        { kind: 'entity', ref: 'E1', name: 'HPFS' },                          // omitted entirely
        { kind: 'entity', ref: 'E2', name: 'EPIC', entity_type: 'study' },    // model-invented value
        { kind: 'entity', ref: 'E3', name: 'Miller v. Bonta', entity_type: 'case' },   // unsuggestable
        { kind: 'entity', ref: 'E4', name: 'Frank Hu', entity_type: 'Person' }         // valid, just cased
    ]);
    const [e1, e2, e3, e4] = n.byKind.entity;
    assert.equal(e1.entity_type, 'thing');
    assert.equal(e1.type_defaulted, true);
    assert.equal(e1.type_original, null, 'omitted type recorded as null original');
    assert.equal(e2.entity_type, 'thing');
    assert.equal(e2.type_original, 'study', 'the model\'s own value is preserved for display');
    assert.equal(e3.entity_type, 'thing');
    assert.equal(e3.type_original, 'case', 'case coerces to thing — visibly, per the CW.1 rule');
    assert.equal(e4.entity_type, 'person', 'valid types only normalize casing');
    assert.ok(!e4.type_defaulted, 'a normalized valid type is never flagged');
    // Defaulted rows now pass the validator instead of dead-ending the review.
    assert.equal(P.validateProposal(e1, {}).ok, true);
    assert.equal(P.validateProposal(e3, {}).ok, true);
    // Fact validation sees the post-default type.
    assert.equal(n.entityTypeByRef.E1, 'thing');
    assert.equal(n.entityTypeByRef.E4, 'person');
});

test('validateProposal: depends-on is a valid proposed relationship with two refs; a revision value is not a relationship (D.5)', () => {
    const ctx = { claimRefs: new Set(['C1', 'C2']) };
    assert.equal(P.validateProposal({ kind: 'relationship', relationship: 'depends-on', source_claim_ref: 'C1', target_claim_ref: 'C2' }, ctx).ok, true);
    assert.equal(P.validateProposal({ kind: 'relationship', relationship: 'walks-back', source_claim_ref: 'C1', target_claim_ref: 'C2' }, ctx).ok, false);
});
