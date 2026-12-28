// portal/library.js tests — Phase 12.2 (docs/PORTAL_DESIGN.md).
//
// The Library item model is pure, so these tests drive it with
// hand-built events per kind: typeKey routing (including case-vs-entity
// via the local entity index), facet extraction, token-AND search, and
// the filter semantics the view leans on.

import { test } from 'node:test';
import assert from 'node:assert/strict';

// Parsers imported by library.js transitively touch Storage, which
// probes chrome.storage.local at module load.
globalThis.chrome = globalThis.chrome || {
    storage: { local: { get(_k, cb) { cb({}); }, set(_o, cb) { cb && cb(); }, remove(_k, cb) { cb && cb(); } } }
};

const {
    buildItems, applyFilters, typeCounts, facetValues, isOtherClient,
    entitySubjectPubkey, kindLabel, TYPE_DEFS, EMPTY_FILTERS, OUR_CLIENT_TAGS
} = await import('../src/portal/library.js');

const USER_PK = 'a'.repeat(64);
const CASE_PK = 'b'.repeat(64);
const PERSON_PK = 'c'.repeat(64);

const ENTITY_INDEX = {
    [CASE_PK]:   { entityId: 'entity_case000000000', name: 'Dehlin excommunication', type: 'case' },
    [PERSON_PK]: { entityId: 'entity_person0000000', name: 'John Dehlin', type: 'person' }
};

let nextId = 0;
function rec(kind, tags, content = '', createdAt = 1000) {
    return {
        event: { id: `ev${nextId++}`, kind, pubkey: USER_PK, created_at: createdAt, tags, content },
        relays: ['wss://relay-a.example']
    };
}

function corpus() {
    nextId = 0;
    return [
        rec(30023, [
            ['d', 'abc'], ['title', 'The Big Story'], ['r', 'https://example.substack.com/p/big'],
            ['platform', 'substack'], ['t', 'history'], ['client', 'xray'], ['p', CASE_PK, '', 'about']
        ], '# md', 500),
        rec(30040, [
            ['d', 'claim_1'], ['r', 'https://youtube.com/watch?v=x'], ['title', 'Video'],
            ['entity', 'John Dehlin', 'about'], ['p', PERSON_PK, '', 'about'], ['p', CASE_PK, '', 'about'],
            ['source', 'LDS Newsroom'], ['key', 'true'], ['client', 'xray']
        ], 'The church said X about him.', 900),
        rec(30041, [
            ['d', 'cmt:youtube:1'], ['r', 'https://youtube.com/watch?v=x'], ['title', 'Video'],
            ['comment-text', 'this aged badly'], ['comment-author', 'Watcher'], ['platform', 'youtube'],
            ['client', 'xray']
        ], 'this aged badly', 800),
        rec(30054, [
            ['d', 'assess:1'], ['a', `30040:${USER_PK}:claim_1`], ['r', 'https://youtube.com/watch?v=x'],
            ['stance', '-2'], ['L', 'xray/assessment'], ['l', 'misleading', 'xray/assessment'],
            ['p', CASE_PK, '', 'about'], ['client', 'xray']
        ], 'Contradicts the 2015 statement.', 700),
        rec(30055, [
            ['d', 'rel:1'], ['a', `30040:${USER_PK}:claim_1`, '', 'source'],
            ['a', `30040:${USER_PK}:claim_2`, '', 'target'], ['relationship', 'contradicts'],
            ['r', 'https://youtube.com/watch?v=x'], ['client', 'xray']
        ], 'They cannot both be true.', 600),
        rec(0, [], JSON.stringify({ name: 'Dehlin excommunication', about: 'Case profile' }), 400),
        rec(32126, [
            ['d', 'youtube:UC123'], ['p', 'd'.repeat(64), '', 'account'],
            ['account-platform', 'youtube'], ['account-id', 'UC123'],
            ['account-username', 'mormonstories'], ['client', 'xray']
        ], '', 300),
        rec(10002, [['r', 'wss://relay.damus.io'], ['r', 'wss://nos.lol']], '', 200),
        rec(30023, [
            ['d', 'hab'], ['title', 'Posted from Habla'], ['r', 'https://habla.news/a'],
            ['client', 'habla.news']
        ], '', 100)
    ];
}

// The kind-0 case profile is signed by the CASE entity's key.
function corpusWithCaseProfile() {
    const records = corpus();
    records[5].event.pubkey = CASE_PK;
    return records;
}

test('buildItems routes every corpus kind to its type, newest first', () => {
    const items = buildItems(corpusWithCaseProfile(), { entityIndex: ENTITY_INDEX });
    assert.deepEqual(items.map((i) => i.typeKey),
        ['claim', 'comment', 'assessment', 'link', 'article', 'case', 'account', 'other', 'article']);
    assert.deepEqual(items.map((i) => i.created_at),
        [900, 800, 700, 600, 500, 400, 300, 200, 100]);
});

test('a kind-0 profile is a case only when the local registry says so', () => {
    const asCase = buildItems(corpusWithCaseProfile(), { entityIndex: ENTITY_INDEX });
    assert.equal(asCase.find((i) => i.kind === 0).typeKey, 'case');
    // Same corpus, no local registry → plain entity profile.
    const asEntity = buildItems(corpusWithCaseProfile(), { entityIndex: {} });
    assert.equal(asEntity.find((i) => i.kind === 0).typeKey, 'entity');
});

test('case facet derives from p-tags ∩ local case entities', () => {
    const items = buildItems(corpusWithCaseProfile(), { entityIndex: ENTITY_INDEX });
    const inCase = items.filter((i) => i.cases.includes('Dehlin excommunication'));
    assert.deepEqual(inCase.map((i) => i.typeKey).sort(),
        ['article', 'assessment', 'case', 'claim']);
    // The person p-tag does NOT create a case facet.
    const claim = items.find((i) => i.typeKey === 'claim');
    assert.deepEqual(claim.cases, ['Dehlin excommunication']);
});

test('claim items carry entity names, source, and key-claim in the haystack', () => {
    const items = buildItems(corpus(), { entityIndex: ENTITY_INDEX });
    const claim = items.find((i) => i.typeKey === 'claim');
    assert.match(claim.sub, /LDS Newsroom/);
    assert.match(claim.sub, /John Dehlin/);
    assert.match(claim.sub, /key claim/);
    assert.ok(claim.searchText.includes('john dehlin'));
});

test('search is token-AND over the haystack', () => {
    const items = buildItems(corpus(), { entityIndex: ENTITY_INDEX });
    // 'dehlin' hits the claim (entity name) AND the profile (JSON name).
    assert.equal(applyFilters(items, { query: 'dehlin' }).length, 2);
    assert.equal(applyFilters(items, { query: 'dehlin church' }).length, 1);
    assert.equal(applyFilters(items, { query: 'dehlin zebra' }).length, 0);
    assert.equal(applyFilters(items, { query: '  ' }).length, items.length);
});

test('filters: type, platform, domain, case, client', () => {
    const items = buildItems(corpusWithCaseProfile(), { entityIndex: ENTITY_INDEX });
    assert.equal(applyFilters(items, { type: 'comment' }).length, 1);
    assert.equal(applyFilters(items, { platform: 'youtube' }).length, 2); // comment + account
    assert.equal(applyFilters(items, { domain: 'youtube.com' }).length, 4); // claim + comment + assessment + link
    assert.equal(applyFilters(items, { caseName: 'Dehlin excommunication' }).length, 4);
    const other = applyFilters(items, { client: 'other' });
    assert.deepEqual(other.map((i) => i.title), ['Posted from Habla']);
    // 'ours' keeps untagged events (no client tag ≠ foreign client).
    assert.equal(applyFilters(items, { client: 'ours' }).length, items.length - 1);
});

test('typeCounts and facetValues drive the tab badges and selects', () => {
    const items = buildItems(corpusWithCaseProfile(), { entityIndex: ENTITY_INDEX });
    const counts = typeCounts(items);
    assert.equal(counts.all, items.length);
    assert.equal(counts.article, 2);
    assert.equal(counts.case, 1);
    assert.equal(counts.other, 1); // the 10002 relay list

    const domains = facetValues(items, 'domain');
    assert.equal(domains[0].value, 'youtube.com');
    assert.ok(domains[0].count >= 3);
    const cases = facetValues(items, 'cases');
    assert.deepEqual(cases, [{ value: 'Dehlin excommunication', count: 4 }]);
});

test('isOtherClient: badge only when a client tag exists and is not ours', () => {
    const items = buildItems(corpus(), { entityIndex: {} });
    const habla = items.find((i) => i.client === 'habla.news');
    const relayList = items.find((i) => i.kind === 10002); // no client tag
    assert.equal(isOtherClient(habla), true);
    assert.equal(isOtherClient(relayList), false);
    assert.ok(OUR_CLIENT_TAGS.has('xray') && OUR_CLIENT_TAGS.has('nostr-article-capture'));
});

test('EMPTY_FILTERS and TYPE_DEFS are pinned', () => {
    assert.deepEqual(EMPTY_FILTERS,
        { type: 'all', platform: '', domain: '', caseName: '', client: 'all', status: 'all', query: '', after: 0, before: 0 });
    assert.deepEqual(TYPE_DEFS.map((d) => d.key),
        ['article', 'claim', 'comment', 'assessment',
            // Phase 13.7 facets:
            'audit', 'prediction',
            // Phase 14.4 facet:
            'finding',
            // Phase 15.9 facets:
            'verdict', 'integrity',
            // Phase 23.2 facet:
            'brief',
            // MA.6 facet:
            'extraction',
            'link', 'entity', 'case', 'account', 'other']);
    assert.equal(kindLabel(30040), 'Claim');
    assert.equal(kindLabel(30062), 'Behavioral finding');
    assert.equal(kindLabel(30068), 'Case brief');
    assert.equal(kindLabel(12345), 'kind 12345');
});

test('malformed events degrade to other-typed generic items, never vanish', () => {
    const broken = [
        rec(30041, [['d', 'x']], ''),                       // textless comment
        rec(30054, [['d', 'assess:x']], 'no a tag'),        // assessment without coordinate
        rec(0, [], 'not json at all')
    ];
    const items = buildItems(broken, { entityIndex: {} });
    assert.equal(items.length, 3);
    for (const item of items) assert.ok(item.title.length > 0);
    assert.deepEqual(items.map((i) => i.typeKey).sort(), ['entity', 'other', 'other']);
});

// ------------------------------------------------------------------
// Phase 12.7 review fixes
// ------------------------------------------------------------------

test('status facet filters on reconStatus; unannotated items read as no-ledger', async () => {
    const { pageWindow } = await import('../src/portal/library.js');
    const items = buildItems(corpus(), { entityIndex: {} }).map((i, n) => ({
        ...i,
        reconStatus: n === 0 ? 'confirmed' : (n === 1 ? 'remote-only' : undefined)
    }));
    assert.equal(applyFilters(items, { status: 'confirmed' }).length, 1);
    assert.equal(applyFilters(items, { status: 'remote-only' }).length, 1);
    assert.equal(applyFilters(items, { status: 'no-ledger' }).length, items.length - 2);
    assert.equal(applyFilters(items, { status: 'all' }).length, items.length);

    // pageWindow: the Library's incremental-reveal cap.
    const win = pageWindow(items, 3);
    assert.equal(win.shown.length, 3);
    assert.equal(win.remaining, items.length - 3);
    assert.deepEqual(pageWindow(items, 0).shown.length, items.length); // 0 = no cap
    assert.deepEqual(pageWindow([], 5), { shown: [], remaining: 0 });
});

test('library: 30063/30064 classify as verdict/integrity items with parsed payloads', async () => {
    const { buildAdjudicatedVerdictEvent, buildIntegrityFindingEvent } =
        await import('../src/shared/truth-builders.js');
    const PK = 'a'.repeat(64);
    const CLAIM = `30040:${PK}:claim_1234567890abcdef`;

    const v = await buildAdjudicatedVerdictEvent({
        claimCoord: CLAIM, propositionClass: 'event-fact', verdict: 'established-true',
        resolutionCriteria: { criteria: 'Roll-call.' }, subjectRole: 'enacted',
        evidenceFor: [{ quote: 'Roll-call 71: Nay.' }], caveats: ['later motion unchecked']
    });
    const vItem = buildItems([{ event: { ...v.event, pubkey: PK, id: 'e'.repeat(64) }, relays: [] }], { entityIndex: {} })[0];
    assert.equal(vItem.typeKey, 'verdict');
    assert.match(vItem.title, /Verdict — established-true/);
    assert.ok(vItem.parsedVerdict);
    assert.equal(kindLabel(30063), 'Adjudicated verdict');

    const f = await buildIntegrityFindingEvent({
        subjectPubkey: 'b'.repeat(64),
        word: { coord: `30040:${PK}:claim_word0000000000`, class: 'stated-commitment' },
        deeds: [{ coord: `30040:${PK}:claim_deed0000000000`, class: 'event-fact' }],
        match: 'broken', evidenceFor: [{ quote: 'Roll-call 88: Yea.' }], caveats: ['one vote']
    });
    const fItem = buildItems([{ event: { ...f.event, pubkey: PK, id: 'f'.repeat(64) }, relays: [] }], { entityIndex: {} })[0];
    assert.equal(fItem.typeKey, 'integrity');
    assert.match(fItem.title, /Integrity — broken/);
    assert.ok(fItem.parsedIntegrity);
    assert.equal(kindLabel(30064), 'Integrity finding');

    // A malformed 30063 (no caveats) degrades to 'other', never renders as a ruling.
    const noCaveat = { ...v.event, tags: v.event.tags.filter((t) => t[0] !== 'caveat'), pubkey: PK, id: 'a'.repeat(64) };
    const badItem = buildItems([{ event: noCaveat, relays: [] }], { entityIndex: {} })[0];
    assert.equal(badItem.typeKey, 'other');
});

// ---- Phase 23.2 case briefs (read-back) ----------------------------

const { buildCaseBriefArticle, buildCaseBriefEvent } = await import('../src/shared/corpus-publish.js');

const BRIEF_RECORD = {
    caseId: 'entity_case1', promptVersion: 'corpus-v1', members: 2,
    grounding: { checked: 4, dropped: 0 },
    brief: {
        summary: 'A short synthesis.',
        positions: [{ label: 'A', core_argument: 'x', holders: [{ article_hash: 'a'.repeat(64) }] }],
        cruxes: [{ question: 'Q?', sides: [], evidence_refs: [], what_would_resolve: '' }],
        load_bearing: [], coverage_gaps: []
    }
};

test('buildItems: a structured 30068 routes to the Briefs tab with counts', () => {
    const ev = buildCaseBriefEvent({ record: BRIEF_RECORD, caseName: 'My Case', userPubkey: USER_PK, createdAt: 1000 });
    const item = buildItems([{ event: { ...ev, id: 'brief68', pubkey: USER_PK }, relays: [] }], { entityIndex: {} })[0];
    assert.equal(item.typeKey, 'brief');
    assert.ok(item.title.includes('My Case'));
    assert.ok(item.sub.includes('position'));
    assert.ok(item.parsedBrief && item.parsedBrief.brief.summary === 'A short synthesis.');
});

test('buildItems: the readable 30023 brief (xray-case-brief marker) also lands in Briefs', () => {
    const ev = buildCaseBriefArticle({ record: BRIEF_RECORD, caseName: 'My Case', userPubkey: USER_PK, createdAt: 1000 });
    const item = buildItems([{ event: { ...ev, id: 'brief23', pubkey: USER_PK }, relays: [] }], { entityIndex: {} })[0];
    assert.equal(item.typeKey, 'brief', 'marker routes the article to Briefs, not Articles');
    assert.ok(item.title.includes('Case brief'));

    // A normal article without the marker stays an Article.
    const plain = buildItems([{ event: { id: 'x', kind: 30023, pubkey: USER_PK, created_at: 1, tags: [['title', 'Normal'], ['r', 'https://x/y']], content: '# a' }, relays: [] }], { entityIndex: {} })[0];
    assert.equal(plain.typeKey, 'article');
});

test('TYPE_DEFS includes a Briefs tab', () => {
    assert.ok(TYPE_DEFS.some((d) => d.key === 'brief' && d.label === 'Briefs'));
});

// ---- MA.6 extraction analysis read-back ------------------------------

const { buildExtractionAnalysisEvent } = await import('../src/shared/extraction-publish.js');

test('buildItems: a 30070 routes to Extractions, summarized BY REVIEW STATE', () => {
    const a = (over) => ({
        key: `a:${over.start}`, quote: over.quote, start: over.start, end: over.start + 5,
        why: 'model note', text: 'model paraphrase', ...over
    });
    const ev = buildExtractionAnalysisEvent({
        record: {
            articleHash: 'a'.repeat(64), url: 'https://x.test/story', title: 'Story',
            assertions: [
                a({ start: 0, quote: 'first span', status: 'accepted', accepted_claim_id: 'c1' }),
                a({ start: 10, quote: 'second span', status: 'open' }),
                a({ start: 20, quote: 'third span', status: 'open' }),
                a({ start: 30, quote: 'fourth span', status: 'dismissed' })
            ],
            sources: [], open_questions: [], dropped_ungrounded: 3
        },
        coordByClaimId: { c1: `30040:${USER_PK}:c1` },
        createdAt: 1000
    });
    const item = buildItems([{ event: { ...ev, id: 'extr70', pubkey: USER_PK }, relays: [] }], { entityIndex: {} })[0];
    assert.equal(item.typeKey, 'extraction');
    assert.equal(kindLabel(30070), 'Extraction analysis');
    // The denominator leads: never "4 assertions" with the states hidden.
    assert.equal(item.sub, '2 unreviewed · 1 endorsed · 1 dismissed · 3 ungroundable dropped');
    assert.ok(item.parsedExtraction && item.parsedExtraction.assertions.length === 4);
    // Searchable by the article's own spans.
    assert.ok(item.searchText.includes('second span'));
});

// ---- Primary-signed kind-30071 EntityRecord subject pubkey -----------

test('entitySubjectPubkey resolves kind-30071 to entityPubkey, never the primary signer pubkey', () => {
    const case30071 = rec(30071, [
        ['d', 'entity_cafe00000000'], ['name', 'Dehlin excommunication'],
        ['entity-type', 'case'], ['p', CASE_PK, '', 'entity'], ['client', 'xray']
    ], JSON.stringify({ name: 'Dehlin excommunication', type: 'case', entity_pubkey: CASE_PK }), 1100);

    const case30071NoPTag = rec(30071, [
        ['d', 'entity_cafe00000000'], ['name', 'Dehlin excommunication'],
        ['entity-type', 'case'], ['client', 'xray']
    ], JSON.stringify({ name: 'Dehlin excommunication', type: 'case', entity_pubkey: CASE_PK }), 1090);

    const person30071 = rec(30071, [
        ['d', 'entity_beef00000000'], ['name', 'John Dehlin'],
        ['entity-type', 'person'], ['p', PERSON_PK, '', 'entity'], ['client', 'xray']
    ], JSON.stringify({ name: 'John Dehlin', type: 'person', entity_pubkey: PERSON_PK }), 1080);

    const keyless30071 = rec(30071, [
        ['d', 'entity_abcdef012345'], ['name', 'Keyless case'],
        ['entity-type', 'case'], ['client', 'xray']
    ], JSON.stringify({ name: 'Keyless case', type: 'case' }), 1070);

    const legacyCase0 = {
        event: { id: 'ev_k0', kind: 0, pubkey: CASE_PK, created_at: 1060, tags: [], content: JSON.stringify({ name: 'Dehlin excommunication' }) },
        relays: []
    };

    const items = buildItems(
        [case30071, case30071NoPTag, person30071, keyless30071, legacyCase0],
        { entityIndex: ENTITY_INDEX }
    );
    const [itCase, itCaseNoP, itPerson, itKeyless, itLegacy] = items;

    assert.equal(itCase.typeKey, 'case');
    assert.equal(entitySubjectPubkey(itCase), CASE_PK);
    assert.notEqual(entitySubjectPubkey(itCase), USER_PK);
    assert.deepEqual(itCase.cases, ['Dehlin excommunication']);

    // Even without a p-tag, the case's own 30071 record belongs to its case facet.
    assert.equal(entitySubjectPubkey(itCaseNoP), CASE_PK);
    assert.deepEqual(itCaseNoP.cases, ['Dehlin excommunication']);

    assert.equal(itPerson.typeKey, 'entity');
    assert.equal(entitySubjectPubkey(itPerson), PERSON_PK);

    // A keyless 30071 must return null rather than leaking the primary signer pubkey.
    assert.equal(entitySubjectPubkey(itKeyless), null);

    // Legacy kind-0 continues to resolve to event.pubkey.
    assert.equal(entitySubjectPubkey(itLegacy), CASE_PK);
});
