import test from 'node:test';
import assert from 'node:assert/strict';
import 'fake-indexeddb/auto';

const storage = {};
globalThis.chrome = { storage: { local: {
    get(key, cb) { cb({ [key]: storage[key] }); },
    set(patch, cb) { Object.assign(storage, patch); cb(); }
} } };
const { planCase, analyzeCase, caseThreads, recordDecision, liveCitation, questionKey } =
    await import('../src/library/case-analysis.js');
const { projectList, setCaseQuestion } = await import('../src/library/projects.js');
const { EntityModel } = await import('../src/shared/entity-model.js');
const project = { id: 'river', family: new Set(['river', 'tributary']), name: 'River', focus: 'How did oxygen change?' };
const a = { title: 'Survey', articleHash: 'a'.repeat(64), url: 'https://example.com/1', local: true };
const b = { title: 'Interview', articleHash: 'b'.repeat(64), url: 'https://example.com/2',
    event: { content: 'HEADER We replaced a sensor.' }, start: 7 };
const quote = 'We counted eight stations.';
const item = { claimId: 'claim_0000000000000001', text: 'Eight stations', quote, location: '0:15',
    anchor: [{ type: 'FragmentSelector', value: 't=15' }] };
const evidence = { article_hash: a.articleHash, quote };
const config = { model: 'test-model', provider: 'unit', enabled: true, hasKey: true };
const extraction = { position: { summary: 'A field survey' }, key_assertions: [
    { quote, load_bearing: true }, { quote: 'Invented text.', load_bearing: true }
] };
const io = {
    text: async s => s === b ? s.event.content.slice(s.start) : quote + ' Twice. Twice.',
    cache: async () => null,
    candidates: async () => [
        { entry: a, item }, { entry: b, item: { ...item, articleHash: a.articleHash } },
        { entry: a, item: { ...item, quote: 'Absent.' } }, { entry: { ...a, claimOnly: true }, item }
    ]
};

test('case scope comes from the authored field only and editing keeps other fields', async t => {
    const entity = { id: 'c', type: 'case', name: 'Case', description: 'Context' };
    assert.equal(projectList({ c: entity }, [])[0].focus, '');
    entity.authored_fields = { scope_question: { value: '  Was it sampled? ' }, status: { value: 'active' } };
    assert.equal(projectList({ c: entity }, [])[0].focus, 'Was it sampled?');
    t.mock.method(EntityModel, 'get', async () => entity);
    const update = t.mock.method(EntityModel, 'update', async () => {});
    await assert.rejects(setCaseQuestion('c', 'New?', ''), /changed/);
    await setCaseQuestion('c', ' New? ', 'Was it sampled?');
    const fields = update.mock.calls[0].arguments[1].authored_fields;
    assert.deepEqual(fields.scope_question, { value: 'New?' });
    assert.deepEqual(fields.status, { value: 'active' });
});

test('analysis counts identical editions once, reads published bodies, and fingerprints scope and claim changes', async () => {
    const plan = await planCase(project, [a, { ...a }, b, { title: 'No hash' }], [], io);
    assert.equal(plan.members.length, 2);
    assert.equal(plan.claims.length, 1);
    assert.deepEqual(plan.missing, ['No hash']);
    assert.equal(plan.members[0].claims[0].item, item);
    assert.equal(liveCitation(plan, { ...evidence, quote: 'Twice.' }), false);
    const published = await planCase(project, [b], [], { cache: io.cache, candidates: async () => [] });
    assert.equal(published.members[0].text, 'We replaced a sensor.');
    const source = [a, b, { title: 'No hash' }];
    assert.equal((await planCase(project, source, [], io)).stamp, plan.stamp);
    assert.notEqual((await planCase({ ...project, focus: 'Different?' }, source, [], io)).stamp, plan.stamp);
    assert.notEqual((await planCase(project, source, [], { ...io, candidates: async () => [] })).stamp, plan.stamp);
});

function runner() {
    const saved = [], messages = [];
    const ops = {
        config: async () => config, get: async () => ({ triage: { previous: 'accepted' } }),
        save: async record => saved.push(record),
        extract: async args => args.articleHash === a.articleHash
            ? { extract: extraction, status: 'cached', partial: true } : { error: 'Unavailable' },
        send: async msg => {
            messages.push(msg);
            if (msg.type.endsWith(':start')) return { ok: true, jobId: 'job' };
            if (msg.type.endsWith(':status')) return { ok: true, status: 'done', result: { ok: true,
                briefInput: { summary: 'Compare surveys', cruxes: [{ question: 'Same stations?', evidence_refs: [
                    evidence, { article_hash: b.articleHash, quote: 'We replaced a sensor.' },
                    { ...evidence, quote: 'We counted nine stations.' }
                ] }] } } };
            return { ok: true };
        }
    };
    return { saved, messages, ops };
}

test('analysis omits failed members and invented quotes, stamps partial coverage and releases only a saved result', async () => {
    const plan = await planCase(project, [a, b], [], io);
    const { saved, messages, ops } = runner();
    await analyzeCase(plan, config, null, () => {}, () => true, ops);
    const { request } = messages[0];
    assert.equal(request.scopeQuestion, project.focus);
    assert.equal(request.extracts.length, 1);
    assert.doesNotMatch(JSON.stringify(request), /Invented|replaced a sensor/);
    assert.equal(request.extracts[0].extract.key_assertions[0].claim_ref, item.claimId);
    assert.equal(saved[0].analyzed, 1);
    assert.equal(saved[0].failed, 1);
    assert.deepEqual(saved[0].limited, [a.title]);
    assert.equal(saved[0].triage.previous, 'accepted');
    assert.deepEqual(saved[0].brief.cruxes[0].evidence_refs, [evidence]);
    assert.deepEqual(saved[0].grounding, { checked: 3, dropped: 2 });
    assert.equal(messages.at(-1).type, 'xray:llm:job:ack');
    messages.length = 0;
    await assert.rejects(analyzeCase(plan, config, null, () => {}, () => true,
        { ...ops, save: async () => { throw new Error('disk'); } }), /disk/);
    assert.equal(messages.at(-1).type, 'xray:llm:job:status');
});

test('a changed model or inactive project stops the run before sending evidence', async () => {
    const plan = await planCase(project, [a], [], io);
    const { messages, ops } = runner();
    await assert.rejects(analyzeCase(plan, { ...config, model: 'changed' }, null, () => {}, () => true, ops), /settings/);
    await assert.rejects(analyzeCase(plan, config, null, () => {}, () => false, ops), /changed/);
    assert.deepEqual(messages, []);
});

test('a crux has its own analysis, explicit cited resolution, stale-write protection and immutable reopening history', async () => {
    const plan = await planCase(project, [a], [], io);
    const q = 'Same stations?';
    const read = async () => (await caseThreads(project)).get(questionKey('same  STATIONS'));
    const { messages, saved, ops } = runner();
    await recordDecision(plan, q, null, { state: 'open', criterion: 'Match locations', refs: [evidence] });
    const first = await read();
    await assert.rejects(recordDecision(plan, q, null, { state: 'open' }), /Another review/);
    await analyzeCase(plan, config, first, () => {}, () => true, ops);
    assert.equal(messages[0].request.scopeQuestion, q);
    assert.equal(saved.length, 0);
    const followup = await read();
    assert.equal(followup.latest.state, 'investigating');
    assert.equal(followup.review.brief.summary, 'Compare surveys');
    const decision = { state: 'closed', refs: [evidence], reason: 'Checked locations.' };
    await assert.rejects(recordDecision(plan, q, first.latest, decision), /Another review/);
    for (const patch of [{ reason: '' }, { refs: [] }, { refs: [{ ...evidence, quote: 'Twice.' }] }]) {
        await assert.rejects(recordDecision(plan, q, followup.latest, { ...decision, ...patch }), /evidence/);
    }
    await recordDecision(plan, q, followup.latest, decision);
    await recordDecision(plan, q, (await read()).latest, { state: 'open' });
    const thread = await read();
    assert.deepEqual(thread.events.map(e => e.state), ['open', 'investigating', 'closed', 'open']);
    assert.equal(thread.events[2].reason, decision.reason);
    assert.equal(thread.origin.criterion, 'Match locations');
    assert.equal((await caseThreads({ family: new Set(['other']) })).size, 0);
});
