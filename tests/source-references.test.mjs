import test from 'node:test';
import assert from 'node:assert/strict';
import 'fake-indexeddb/auto';

const storage = {};
globalThis.chrome = { storage: { local: {
    get(keys, cb) { cb(Object.fromEntries([keys].flat().map(k => [k, storage[k]]))); },
    set(rows, cb) { Object.assign(storage, rows); cb?.(); },
    remove(key, cb) { delete storage[key]; cb?.(); }
} } };
const { listSourceReferences, saveSourceReference, removeSourceReference, manualReferenceRows } =
    await import('../src/shared/source-references.js');
const { EventBuilder } = await import('../src/shared/event-builder.js');
const { articleHash } = await import('../src/shared/audit/article-hash.js');
const { memberIndexFromRecords, corpusSourcesForRecord, gatherCorpusSources, MAX_SOURCE_EXCERPT_CHARS } =
    await import('../src/shared/audit/corpus-sources.js');
const { buildCorpusSourcesSection } = await import('../src/shared/audit/audit-prompt.js');
const { groundSourceChecks } = await import('../src/shared/audit/corpus-checks.js');
const { comparisonModule, planCorpusAudit, appendAuditDraft, loadAuditDraft, reusableAuditModules } =
    await import('../src/shared/audit/corpus-audit.js');
const { buildReferencesModel } = await import('../src/portal/references-block.js');
const { caseSourceRecords } = await import('../src/portal/case-source-records.js');
const { assembleAudit } = await import('../src/shared/audit/assemble.js');
const { importAuditJson } = await import('../src/shared/audit/import.js');
const { AuditRunModel } = await import('../src/shared/audit/audit-model.js');

async function record(path, title, content, extra = {}) {
    const url = 'https://example.test/' + path;
    const article = { url, title, content, _contentIsMarkdown: true, ...extra };
    return { url, article, articleHash: await articleHash(EventBuilder.assembleArticleBody(article)) };
}

const quote = 'The survey covered five sites.';
const interview = await record('interview', 'An interview about the river study',
    'Introduction. '.repeat(800) + quote + ' The rest. '.repeat(500), { contentType: 'transcript' });
const release = await record('release', 'Statement on the interview', 'The guest said five sites were surveyed.');
const episode = await record('episode', 'Commentary', 'The statement describes five sites.', { source_type: 'analysis' });
const reply = await record('reply', 'Listener response', 'The host discussed the statement.');
const records = [interview, release, episode, reply];
const normalizeUrl = url => url;
const assembleBody = EventBuilder.assembleArticleBody;
const sources = (rec, references, scope = records) => corpusSourcesForRecord(rec, {
    ...memberIndexFromRecords(scope, normalizeUrl), references, assembleBody, normalizeUrl,
    resolveWithMapFn: (_, url) => url
});
const link = (from, to, extra) => saveSourceReference({ from, to, relationship: 'responds to', ...extra });
test.beforeEach(() => { for (const k of Object.keys(storage)) delete storage[k]; });

test('an unlinked interview, release, episode and reply keep distinct direct citations on both audit paths', async () => {
    const originals = structuredClone(records);
    const first = await link(release, interview);
    const updated = await link(release, interview, { relationship: 'quotes', passage: quote });
    assert.equal(updated.id, first.id);
    await link(episode, release);
    await link(episode, interview);
    await link(reply, episode);
    const refs = await listSourceReferences();
    assert.equal(refs.length, 4);
    assert.deepEqual(records, originals);
    assert.deepEqual(Object.keys(storage), ['source_references']);
    assert.deepEqual(sources(interview, refs), [], 'no backflow');
    assert.deepEqual(sources(episode, refs).map(e => e.member_url), [interview.url, release.url]);
    assert.deepEqual(sources(reply, refs).map(e => e.member_url), [episode.url], 'no transitive evidence');
    const gathered = await gatherCorpusSources({ article: release.article, selfHash: release.articleHash, io: {
        listArticles: async () => records, getArticleExtraction: async () => null, listSourceReferences,
        loadAliasMap: async () => ({}), resolveWithMap: (_, url) => url, normalizeUrl, assembleBody
    } });
    assert.deepEqual(gathered.entries, sources(release, refs));
    const [entry] = gathered.entries;
    assert.equal(entry.match, 'manual');
    assert.equal(entry.truncated, true);
    assert.equal(entry.excerpt.length, MAX_SOURCE_EXCERPT_CHARS);
    assert.ok(entry.excerpt.includes(quote));
    assert.ok(interview.article.content.includes(entry.excerpt));
    const section = buildCorpusSourcesSection(gathered.entries);
    assert.match(section, /identified by researcher/);
    assert.doesNotMatch(section, /cited as|identity matched mechanically/);
    await removeSourceReference(first.id);
    assert.deepEqual(sources(release, await listSourceReferences()), []);
});

test('no self links, unsupported verbs, unrelated captures, invisible edition changes or invented locators', async () => {
    await assert.rejects(link(release, release), /different/);
    await assert.rejects(link(release, interview, { relationship: 'proves' }), /relationship/);
    const r = await link(release, interview);
    assert.equal(manualReferenceRows([r], { ...release, url: release.url + '?utm_source=test' }, records).length, 1);
    assert.deepEqual(sources(release, [r], [episode]), []);
    assert.deepEqual(sources(release, [r], [{ ...interview, articleHash: '1'.repeat(64) }]), []);
    assert.deepEqual(sources({ ...release, articleHash: '2'.repeat(64) }, [r]), []);
    assert.deepEqual(sources(release, [{ ...r, passage: 'made up' }]), []);
    assert.deepEqual(sources(release, [{ ...r, passage: 'Introduction' }]), []);
    assert.deepEqual(manualReferenceRows([null, {}, { ...r, relationship: 'supports' }], release, records), []);
});

test('manual references take priority within the cap and do not duplicate a hyperlink', async () => {
    const r = await link(release, interview);
    const others = await Promise.all([1, 2, 3, 4].map(i => record(String(i), 'Paper ' + i, 'Body ' + i)));
    const scope = [...records, ...others];
    const links = [...others, interview].map(x => ({ url: x.url, internal: false }));
    const inputs = sources({ ...release, article: { ...release.article, links } }, [r], scope);
    assert.equal(inputs.length, 4);
    assert.equal(inputs[0].member_url, interview.url);
    assert.equal(new Set(inputs.map(e => e.member_url)).size, 4);
});

test('a title suggestion or unknown mention can be identified for one citing edition without resolving another', async () => {
    const units = records.map(r => ({ article_hash: r.articleHash, url: r.url, title: r.article.title }));
    const hint = 'the recorded interview';
    const args = { units, extractionByHash: new Map([
        [release.articleHash, { sources: [{ target_hint: hint }] }],
        [reply.articleHash, { sources: [{ target_hint: hint }] }],
        [episode.articleHash, { sources: [{ target_hint: interview.article.title }] }]
    ]) };
    const initial = buildReferencesModel(args);
    assert.equal(initial.suggested.length, 1);
    assert.equal(initial.unknown[0].sources.length, 2);
    await link(release, interview, { mention: hint });
    await link(episode, interview, { mention: interview.article.title });
    const after = buildReferencesModel({ ...args, references: await listSourceReferences() });
    assert.equal(after.suggested.length, 0);
    assert.deepEqual(after.unknown[0].citedBy, [reply.article.title]);
    assert.deepEqual(after.resolved.map(r => r.match), ['manual', 'manual']);
});

test('case comparison hydrates only tagged and claim-linked members, including transcripts', async () => {
    const data = {
        case: { id: 'case' }, wire: { articles: [] }, orbit: { claims: [{ source_url: release.url }] },
        articles: records.map((r, i) => ({ ...r, urlHash: String(i),
            article: { title: r.article.title, entities: i === 0 ? [{ entity_id: 'case' }] : [] } }))
    };
    const reads = [];
    const hydrated = await caseSourceRecords(data, { read: async i => { reads.push(i); return records[i]; } });
    assert.deepEqual(reads.sort(), ['0', '1']);
    const references = [await link(release, interview, { passage: quote }), await link(release, reply)];
    const plan = await planCorpusAudit({ records: hydrated, sourcesFor: rec => sources(rec, references, hydrated) });
    assert.equal(plan.pending.length, 2);
    const { corpusSources } = plan.pending.find(m => m.url === release.url);
    assert.deepEqual(corpusSources.map(e => e.member_url), [interview.url]);
    assert.ok(corpusSources[0].excerpt.includes(quote));
});

test('only grounded checks survive, with source and article quotations assigned to the right documents', () => {
    const base = { member_url: interview.url, cited_as: 'the guest', characterization: 'accurate',
        evidence_quote: release.article.content, source_quote: quote.toLowerCase() };
    const findings = { corpus_source_checks: [base, { ...base, member_url: reply.url },
        { ...base, evidence_quote: quote }, { ...base, source_quote: 'Invented words.' },
        { ...base, source_quote: null, characterization: 'cannot_determine' }] };
    groundSourceChecks(findings, release.article.content, [{
        member_url: interview.url, excerpt: quote, match: 'manual', member_hash: interview.articleHash
    }]);
    assert.equal(findings.corpus_source_checks.length, 2);
    assert.equal(findings.corpus_source_checks[0].source_quote, quote);
    assert.equal(findings.corpus_source_checks[0].member_hash, interview.articleHash);
    assert.equal(findings.corpus_source_checks[1].characterization, 'cannot_determine');
    assert.equal(findings.auditor_caveats.length, 1);
    groundSourceChecks(findings, release.article.content, []);
    assert.deepEqual(findings.corpus_source_checks, [], 'no Quick or unsupplied comparisons');
});

test('opinion comparison survives import, unchanged input is cached, changed sources invalidate only the dependent draft module', async () => {
    const references = [await link(episode, release)];
    const plan = runs => planCorpusAudit({ records: [episode], runs, sourcesFor: rec => sources(rec, references) });
    const { pending: [m] } = await plan([{ articleHash: episode.articleHash }]);
    assert.equal(m.referencesChanged, true);
    assert.equal(comparisonModule(m.family), 'premise_accuracy');
    const findings = {
        score: 75, confidence: 0.8, auditor_caveats: [], premises: [],
        summary: { total_premises: 0, load_bearing_count: 0, load_bearing_verifiable_count: 0,
            unsupported_load_bearing: 0, contradicted_load_bearing: 0 },
        corpus_source_checks: [{ cited_as: 'statement', member_url: release.url, characterization: 'accurate',
            evidence_quote: episode.article.content, source_quote: release.article.content }]
    };
    groundSourceChecks(findings, m.markdown, m.corpusSources);
    const audit = await assembleAudit({ toolInput: { modules: { premise_accuracy: findings } }, family: m.family,
        model: 'fixture', markdown: m.markdown, metadata: m.metadata });
    await importAuditJson(audit, { localArticleHash: m.localHash, source: 'background', sourceKey: m.sourceKey });
    const runs = await AuditRunModel.getByArticleHash(m.localHash);
    assert.equal((await plan(runs)).audited.length, 1);
    assert.equal(runs[0].moduleResults[0].findings.corpus_source_checks[0].matched_by, 'manual');
    await appendAuditDraft(m.localHash, 'premise_accuracy', findings, 'fixture', m.sourceKey);
    await appendAuditDraft(m.localHash, 'logical_validity', { saved: true }, 'fixture');
    const draft = await loadAuditDraft(m.localHash);
    assert.equal(Object.keys(reusableAuditModules(draft, m.family, m.sourceKey)).length, 2);
    references.push(await link(episode, interview));
    const { pending: [changed] } = await plan(runs);
    assert.notEqual(changed.sourceKey, m.sourceKey);
    assert.deepEqual(reusableAuditModules(draft, m.family, changed.sourceKey), { logical_validity: { saved: true } });
    references.length = 0;
    assert.equal((await plan(runs)).pending[0].referencesChanged, true);
});

test('picker ranks real URLs, titles, aliases, authors, channels, and excerpt matches without linking', async () => {
    const { createCaptureSearch } = await import('../src/shared/reference-search.js');
    const video = await record('video', 'Original interview — river basin', 'Text', {
        videoMeta: { channelName: 'Field Notes' }, byline: 'José Miranda'
    });
    video.url = 'https://www.youtube.com/watch?v=G2h_JFpPz00';
    video.captureUrl = 'https://mirror.test/clip';
    const reaction = await record('reaction', 'A reaction', 'Another', { excerpt: 'Original interview — river basin' });
    const search = createCaptureSearch([reaction, video, ...records], { 'https://example.test/original': video.url });
    const pick = (q, args = {}) => search(q, { from: release, ...args }).map(x => x.record);
    for (const query of ['river original', 'field notes', 'Jose Miranda', 'https://youtu.be/G2h_JFpPz00?t=25',
        'youtube.com/shorts/G2h_JFpPz00', 'https://mirror.test/clip?utm_source=foo', 'https://example.test/original']) {
        assert.equal(pick(query)[0], video, query);
    }
    assert.deepEqual(pick('Original interview - river basin'), [video, reaction]);
    assert.equal(pick('', { hint: 'As Field Notes explain' })[0], video);
    assert.equal(pick('', { href: 'https://youtu.be/G2h_JFpPz00' })[0], video);
    assert.equal(pick('', { from: { ...release, article: { links: [{ url: video.url }] } } })[0], video);
    assert.deepEqual(pick('missing no such title'), []);
    assert.equal(pick('').includes(release), false);
    assert.deepEqual(await listSourceReferences(), []);
});

test('verbatim finder preserves typography and disambiguates repeated references by saved offset', async () => {
    const { indexPassages, resolvePassage } = await import('../src/shared/reference-passage.js');
    const first = '🗣 The guest’s account';
    const body = first + '. First passage. ' + 'Long interval. '.repeat(700) + first + '. Second passage.';
    const hits = indexPassages(body)("THE guest's   account");
    assert.equal(hits.length, 2);
    assert.equal(body.slice(hits[1].start, hits[1].end), 'The guest’s account');
    assert.equal(resolvePassage(body, "the guest's account", { citing: true }).exact, 'The guest’s account');
    assert.throws(() => resolvePassage(body, 'My opinion.'), /not found/);
    assert.throws(() => resolvePassage(body, first), /more than once/);
    assert.throws(() => resolvePassage(body, 'x'.repeat(4001)), /4,000/);
    const transcript = await record('long', 'Recorded call', body);
    const passage = 'The guest’s account';
    const passageStart = hits[1].start;
    const ref = await link(release, transcript, { passage, passageStart });
    const inputs = r => sources(release, [r], [transcript]);
    assert.match(inputs(ref)[0].excerpt, /Second passage/);
    assert.doesNotMatch(inputs(ref)[0].excerpt, /First passage/);
    assert.deepEqual(inputs({ ...ref, passageStart: 9 }), []);
    assert.deepEqual(inputs({ ...ref, passageStart: undefined }), []);
});

test('both sides survive edits and audit focus only contains words actually present on that side', async () => {
    const { sourceContextKey } = await import('../src/shared/audit/corpus-audit.js');
    const saved = await link(release, interview, { passage: quote, mention: 'the interview' });
    const before = sources(release, [saved]);
    const citingQuote = 'The guest said five sites';
    const edited = await link(release, interview, { citingQuote, passage: quote, relationship: 'quotes' });
    const [ref] = await listSourceReferences();
    assert.equal(ref.id, saved.id);
    assert.equal(ref.id, edited.id);
    assert.deepEqual(ref.mentions, ['the interview']);
    assert.equal(ref.citingQuote, citingQuote);
    const after = sources(release, [ref]);
    assert.notEqual(await sourceContextKey('news', before), await sourceContextKey('news', after));
    const prompt = buildCorpusSourcesSection(after, release.article.content);
    assert.ok(prompt.includes('Selected words in the article under audit: "' + citingQuote + '"'));
    assert.ok(prompt.includes('Selected words in the source below: "' + quote + '"'));
    const clipped = buildCorpusSourcesSection([{ ...after[0], reference_quote: 'invented' }], 'Outside the slice');
    assert.doesNotMatch(clipped, /invented|Selected words/);
    assert.deepEqual(sources(interview, [ref]), []);
    await link(release, interview, { citingQuote: '', passage: '' });
    assert.equal((await listSourceReferences())[0].citingQuote, undefined);
});
