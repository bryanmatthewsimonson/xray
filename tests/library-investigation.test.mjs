import test from 'node:test';
import assert from 'node:assert/strict';
import 'fake-indexeddb/auto';

const storage = {};
globalThis.chrome = { storage: { local: {
    get(_keys, cb) { cb({ ...storage }); },
    set(values, cb) { Object.assign(storage, values); cb?.(); },
    remove(keys, cb) { for (const key of [keys].flat()) delete storage[key]; cb?.(); }
} } };
const { groundBatch, evidenceBatch, requestFor, validateLeads, runInvestigation } =
    await import('../src/library/investigation-model.js');
const { claimsForEdition } = await import('../src/library/source-compare.js');
const { ClaimModel } = await import('../src/shared/claim-model.js');
const { claimCandidates } = await import('../src/library/claim-picker.js');
const { runClaimLinksPass } = await import('../src/shared/llm-client.js');
const { investigationPayload, INVESTIGATION_VERSION, INVESTIGATION_LIMIT } = await import('../src/shared/llm-investigation.js');
const { llmJobRequestHash } = await import('../src/shared/llm-jobs.js');
const config = { model: 'claude-sonnet-4-6', provider: 'anthropic' };
function side(letter, index) {
    const entry = { id: letter, articleHash: String(index).repeat(64),
        url: 'https://example.test/' + letter, title: 'Source ' + letter, local: true };
    const claim = { id: 'claim_' + String(index).repeat(16), side: letter,
        text: 'The contract has ' + index + ' clauses.', quote: 'We have signed ' + index + ' clauses.',
        date: '2025-01-0' + index, speaker: 'Person ' + index, title: entry.title };
    return { claim, row: { entry, item: { ...claim, kind: 'Claim', claimId: claim.id } } };
}
const a = side('A', 1), b = side('B', 2);
const lead = {
    a: a.claim.id, b: b.claim.id, quote_a: a.claim.quote, quote_b: b.claim.quote,
    pattern: 'tension', observation: 'The stated counts differ.',
    alternative: 'A later clause may have been added.', check: 'Which contract versions were signed?'
};
test('pinning narrows by work and edition while keeping the Library claim selection separate', () => {
    const changed = { ...a.row, item: { ...a.row.item, articleHash: 'old-edition' } };
    const alias = { ...a.row, entry: { ...a.row.entry, url: a.row.entry.url + '?utm_source=test' } };
    const result = claimsForEdition([alias, changed, b.row], a.row.entry);
    assert.equal(result.length, 1);
    assert.equal(result[0].entry, a.row.entry);
    assert.equal(result[0].item.claimId, a.claim.id);
});

test('every A/B pairing is covered once across bounded analysis batches including a single seed', () => {
    for (const [m, n] of [[1, 50], [55, 2], [17, 29], [12, 12]]) {
        const ids = len => Array.from({ length: len }, (_, i) => i);
        const pairs = [];
        for (let p = 0; ; p++) {
            const { groups: [x, y], pages } = evidenceBatch(ids(m), ids(n), p);
            assert.ok(x.length + y.length <= INVESTIGATION_LIMIT);
            for (const i of x) for (const j of y) pairs.push(i + '-' + j);
            if (p + 1 === pages) break;
        }
        assert.equal(pairs.length, m * n);
        assert.equal(new Set(pairs).size, m * n);
    }
});

test('grounding re-reads the specific edition and current claim and excludes unavailable, changed and unlocated claims', async () => {
    const source = a.row.entry;
    const local = await ClaimModel.create({ text: a.claim.text, source_url: source.url, quote: a.claim.quote, article_hash: source.articleHash });
    const [row] = await claimCandidates([source], []);
    const match = async entry => {
        assert.equal(entry, source);
        return item => ({ quote: item.quote, speaker: item.speaker });
    };
    const check = async (r, lookup = match) => groundBatch([[r], []], [source], [], lookup);
    assert.equal((await check(row)).evidence[0].claim.id, local.id);
    assert.equal((await check(row, async () => () => '')).evidence.length, 0);
    assert.equal((await check({ ...row, entry: { ...source, articleHash: 'other' } })).evidence.length, 0);
    assert.equal((await check({ ...row, item: { ...row.item, text: 'Rewritten.' } })).evidence.length, 0);
    assert.equal((await check({ ...row, item: { ...row.item, quote: 'Fabricated.' } })).evidence.length, 0);
    await ClaimModel.update(local.id, { source: 'New speaker' });
    assert.equal((await check(row)).evidence.length, 0);
});

test('only exact, cross-source, two-sided citations with a counter-reading and check survive', () => {
    const invalid = [
        { a: b.claim.id }, { b: 'invented' }, { quote_a: b.claim.quote },
        { quote_b: b.claim.quote.slice(1) }, { quote_b: b.claim.quote.toUpperCase() },
        { alternative: '' }, { alternative: lead.observation }, { check: '' },
        { pattern: 'verdict' }, { score: 99 }, { observation: 'They lied.' },
        { observation: 'He said "this never happened".' }
    ];
    const { accepted, rejected } = validateLeads({
        leads: [...invalid.map(patch => ({ ...lead, ...patch })), lead, lead]
    }, [a, b]);
    assert.equal(accepted.length, 1);
    assert.equal(rejected.length, invalid.length + 1);
    assert.equal(accepted[0].a, a);
    assert.equal(accepted[0].b, b);
    assert.throws(() => validateLeads({}, [a, b]), /unreadable/);
    const later = { ...lead, pattern: 'later_disclosure' };
    assert.equal(validateLeads({ leads: [later] }, [a, b]).accepted.length, 1);
    assert.equal(validateLeads({ leads: [later] }, [a, { ...b, claim: { ...b.claim, date: '' } }]).accepted.length, 0);
    const clone = { ...b, row: { ...b.row, entry: { ...b.row.entry, articleHash: a.row.entry.articleHash } } };
    assert.equal(validateLeads({ leads: [lead] }, [a, clone]).accepted.length, 0);
});

test('the gated corpus worker takes a versioned, bounded request and excludes private material', async () => {
    const request = requestFor([a, b], config);
    const payload = investigationPayload({ ...request, claims: request.claims.map(c => ({ ...c, reasoning: 'PRIVATE', body: 'PRIVATE' })) }, config);
    assert.equal(payload.tools[0].name, 'investigate_claims');
    assert.deepEqual(JSON.parse(payload.messages[0].content), [a.claim, b.claim]);
    assert.doesNotMatch(JSON.stringify(payload), /PRIVATE/);
    assert.throws(() => investigationPayload(request, { ...config, model: 'other' }), /changed/);
    assert.throws(() => requestFor([a], config), /both sides/);
    assert.throws(() => requestFor([{ ...a, claim: { ...a.claim, quote: 'x'.repeat(31000) } }, b], config), /Narrow/);
    assert.equal((await runClaimLinksPass(request)).ok, false);
    const messages = [];
    const result = await runInvestigation(request, async m => {
        messages.push(m);
        return m.type.endsWith(':start') ? { ok: true, jobId: 'job' } :
            { ok: true, status: 'done', result: { ok: true, linksInput: { leads: [lead] } } };
    });
    assert.equal(messages[0].pass, 'corpus-links');
    assert.equal(messages[0].scopeKey, INVESTIGATION_VERSION + ':' + await llmJobRequestHash(request));
    assert.equal(result.linksInput.leads.length, 1);
    assert.equal(messages.length, 2);
    await result.dismiss();
    assert.deepEqual(messages.at(-1), { type: 'xray:llm:job:ack', jobId: 'job' });
});
