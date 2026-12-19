// Unit tests for Phase 3 — Captured & Normalized Questions (`kind 30072`) + FAQ Clustering:
//   - src/shared/question-model.js
//   - src/shared/atom-builders.js (buildQuestionEvent / parseQuestionEvent)
//   - src/shared/rag/question-extract.js (scanner incl. comments, Jev filter, LLM grounder, FAQ clusters)
//   - src/shared/rag/chunker.js (chunkQuestionRecord) + index-store.js
//   - src/background/rag-handlers.js (`xray:rag:detect` mode='questions')

import { test } from 'node:test';
import assert from 'node:assert/strict';

await import('fake-indexeddb/auto');

let _store = {};
const EXT_ORIGIN = 'chrome-extension://xray-test-id/';
globalThis.fetch = () => { throw new Error('TRIPWIRE: questions-30072 test reached live network'); };
globalThis.chrome = {
    runtime: { getURL: (p = '') => `${EXT_ORIGIN}${p}` },
    storage: {
        local: {
            get(keys, cb) {
                const out = {};
                const list = Array.isArray(keys) ? keys : [keys];
                for (const k of list) if (k in _store) out[k] = _store[k];
                cb(out);
            },
            set(obj, cb) { Object.assign(_store, obj); if (cb) cb(); },
            remove(keys, cb) {
                for (const k of [].concat(keys)) delete _store[k];
                if (cb) cb();
            }
        },
        session: { get(_k, cb) { cb({}); }, set(_o, cb) { if (cb) cb(); } }
    }
};

const { QuestionModel, generateQuestionId } = await import('../src/shared/question-model.js');
const { KIND_QUESTION, buildQuestionEvent, parseQuestionEvent } = await import('../src/shared/atom-builders.js');
const {
    extractQuestionCandidates,
    buildJevQuestionDetectRequest,
    interpretJevQuestionDetect,
    validateAndGroundExtractedQuestions,
    clusterCanonicalQuestions
} = await import('../src/shared/rag/question-extract.js');
const { chunkQuestionRecord } = await import('../src/shared/rag/chunker.js');
const { normalizeVector, rankByBm25 } = await import('../src/shared/rag/retrieval.js');
const { syncRagIndex, listAllRagChunks, clearRagIndex, _resetRagDbForTests } = await import('../src/shared/rag/index-store.js');
const { JEV_KEY_STORAGE } = await import('../src/shared/jev-config.js');
const { runRagDetect } = await import('../src/background/rag-handlers.js');

function resetStorage(seed = {}) {
    _store = { ...seed };
}

test('QuestionModel CRUD: deterministic idempotency, beat normalization, immutable verbatim, and publish stamp', async () => {
    resetStorage();
    const q1 = await QuestionModel.create({
        verbatim: 'Why did the October filing omit regional bank borrow totals?',
        canonical_question: 'How are regional bank borrowing figures disclosed in emergency lending filings?',
        question_type: 'causal',
        asked_by: '@analyst',
        asker_role: 'commenter',
        beats: ['fed', 'banking'],
        source_url: 'https://Example.COM/video?utm_medium=social',
        source_title: 'Fed Hearing'
    });
    assert.match(q1.id, /^question_[0-9a-f]{16}$/);
    assert.equal(q1.source_url, 'https://example.com/video');
    assert.deepEqual(q1.beats, ['monetary-policy', 'banking']);

    const dup = await QuestionModel.create({
        verbatim: '  Why did the October filing omit regional bank borrow totals? ',
        source_url: 'https://example.com/video'
    });
    assert.equal(dup.id, q1.id);

    const upd = await QuestionModel.update(q1.id, {
        verbatim: 'Attempted overwrite',
        answer_status: 'disputed'
    });
    assert.equal(upd.verbatim, q1.verbatim);
    assert.equal(upd.answer_status, 'disputed');

    const stamped = await QuestionModel.markPublished(q1.id, 'a'.repeat(64), 'b'.repeat(64));
    assert.equal(stamped.publishedEventId, 'a'.repeat(64));
    assert.equal((await QuestionModel.getForUrl('https://example.com/video')).length, 1);
    assert.equal(await QuestionModel.delete(q1.id), true);
});

test('buildQuestionEvent and parseQuestionEvent round-trip kind 30072 cleanly', async () => {
    const id = await generateQuestionId('https://example.com/qa', 'Does the cap apply to foreign subsidiaries?');
    const entPk = '1'.repeat(64);
    const userPk = '2'.repeat(64);
    const ev = buildQuestionEvent({
        id,
        verbatim: 'Does the cap apply to foreign subsidiaries?',
        canonical_question: 'Do domestic regulatory caps cover overseas corporate subsidiaries?',
        specificity: 'specific',
        question_type: 'methodological',
        asked_by: 'Host',
        directed_to: 'Regulator',
        directed_to_entity_id: 'ent_reg',
        asker_role: 'host_interviewer',
        answer_status: 'answered_in_source',
        in_source_answer: 'Only consolidated US-chartered subsidiaries are covered.',
        beats: ['banking'],
        about: ['ent_reg'],
        source_url: 'https://example.com/qa',
        source_title: 'Policy Q&A',
        article_hash: '3'.repeat(64),
        suggested_by: 'llm:claude-sonnet-4-6'
    }, {
        userPubkey: userPk,
        entitiesById: { ent_reg: { id: 'ent_reg', name: 'Regulator', keypair: { pubkey: entPk } } },
        createdAt: 1700000000
    });

    assert.equal(ev.kind, KIND_QUESTION);
    assert.equal(ev.kind, 30072);

    const parsed = parseQuestionEvent({ ...ev, id: '4'.repeat(64) });
    assert.ok(parsed);
    assert.equal(parsed.id, id);
    assert.equal(parsed.verbatim, 'Does the cap apply to foreign subsidiaries?');
    assert.equal(parsed.canonical_question, 'Do domestic regulatory caps cover overseas corporate subsidiaries?');
    assert.equal(parsed.directedToPubkey, entPk);
    assert.equal(parsed.in_source_answer, 'Only consolidated US-chartered subsidiaries are covered.');
    assert.deepEqual(parsed.beats, ['banking']);
    assert.throws(() => buildQuestionEvent({ id: 'q', verbatim: 'hi?', source_url: 'https://x.test', question_type: 'invalid' }));
});

test('extractQuestionCandidates harvests body + YouTube comment questions, Jev filters filler, and LLM grounder checks verbatim + answers', () => {
    const body = [
        '**Host:** [01:30](https://youtu.be/qa?t=90) Can you hear me ok?',
        '',
        '**Host:** [02:05](https://youtu.be/qa?t=125) Why did smelter output drop 18 percent in Q3 despite flat ore prices?',
        '',
        '**Dr. Vance:** Port congestion in Antofagasta delayed three bulk carriers for six weeks.'
    ].join('\n');
    const article = {
        title: 'Supply Chain Q&A',
        youtube: {
            comments: {
                tree: [{
                    id: 'cm1',
                    author: '@lithium_watcher',
                    text: 'What happened to the insurance claims on those delayed bulk carriers?'
                }]
            }
        }
    };

    const cands = extractQuestionCandidates(article, body);
    assert.ok(cands.some((c) => c.fromComment && c.askerHint === '@lithium_watcher'));
    assert.ok(cands.some((c) => c.excerpt.includes('smelter output drop 18 percent')));

    const req = buildJevQuestionDetectRequest(article, cands);
    assert.ok(req);
    const detected = interpretJevQuestionDetect({
        q1_sub: { answer: 'no', probabilities: { yes: 0.05 } }, // kills "Can you hear me ok?"
        q2_sub: { answer: 'yes', probabilities: { yes: 0.94 } },
        q2_type: { choice: 'causal' },
        q2_role: { choice: 'host_interviewer' },
        q2_ans: { answer: 'yes', probabilities: { yes: 0.9 } }
    }, req.candidates);
    assert.equal(detected.length, 1);
    assert.equal(detected[0].question_type, 'causal');
    assert.equal(detected[0].answer_status, 'answered_in_source');

    const commentsText = '@lithium_watcher: What happened to the insurance claims on those delayed bulk carriers?';
    const grounded = validateAndGroundExtractedQuestions({
        questions: [
            {
                verbatim: 'Why did smelter output drop 18 percent in Q3 despite flat ore prices?',
                canonical_question: 'What causes refinery output to fall when raw ore prices stay flat?',
                question_type: 'causal',
                asked_by: 'Host',
                asker_role: 'host_interviewer',
                answer_status: 'answered_in_source',
                in_source_answer: 'Port congestion in Antofagasta delayed three bulk carriers for six weeks.'
            },
            {
                verbatim: 'What happened to the insurance claims on those delayed bulk carriers?',
                canonical_question: 'How does marine cargo insurance handle extended port-congestion delays?',
                question_type: 'factual',
                asked_by: '@lithium_watcher',
                asker_role: 'commenter',
                answer_status: 'open',
                in_source_answer: 'Fabricated answer not in body.'
            },
            {
                verbatim: 'Completely invented question never asked anywhere?',
                canonical_question: 'Invented?',
                question_type: 'factual',
                asker_role: 'author',
                answer_status: 'open'
            }
        ]
    }, body, { article, commentsText, model: 'claude-sonnet-4-6' });

    assert.equal(grounded.ok, true);
    assert.equal(grounded.questions.length, 2, 'body question + comment question kept; invented question dropped');
    assert.equal(grounded.dropped, 1);
    assert.equal(grounded.questions[0].in_source_answer, 'Port congestion in Antofagasta delayed three bulk carriers for six weeks.');
    assert.equal(grounded.questions[1].in_source_answer, '', 'fabricated in_source_answer must be stripped');
    const frag = grounded.questions[0].anchor.selector.find((s) => s.type === 'FragmentSelector');
    assert.equal(frag.value, 't=125');
});

test('clusterCanonicalQuestions groups recurring questions by vectors and lexical fallback, and runRagDetect/chunkQuestionRecord work end-to-end', async () => {
    resetStorage({ 'xray:flags': { jevAssist: true }, [JEV_KEY_STORAGE]: 'jv_test' });

    const det = await runRagDetect({
        mode: 'questions',
        article: { title: 'Panel' },
        bodyText: 'Why did regional banks hold unhedged long-duration Treasury bonds?'
    }, {
        fetchFn: async () => ({
            ok: true,
            status: 200,
            json: async () => ({
                model: 'jev-1.14',
                answers: {
                    q1_sub: { answer: 'yes', probabilities: { yes: 0.95 } },
                    q1_type: { choice: 'causal' },
                    q1_role: { choice: 'host_interviewer' },
                    q1_ans: { answer: 'no', probabilities: { yes: 0.1 } }
                }
            })
        })
    });
    assert.equal(det.ok, true);
    assert.equal(det.detected.length, 1);

    const qs = [
        { id: 'q1', verbatim: 'Why did SVB hold long bonds?', canonical_question: 'Why do banks hold unhedged long-duration bonds?', question_type: 'causal', answer_status: 'answered_in_source', source_url: 'https://a.test/1', beats: ['banking'] },
        { id: 'q2', verbatim: 'Why didn’t First Republic hedge duration?', canonical_question: 'Why do regional banks hold unhedged long-duration bonds?', question_type: 'causal', answer_status: 'open', source_url: 'https://b.test/2', beats: ['banking'] },
        { id: 'q3', verbatim: 'What is Lightning routing?', canonical_question: 'How does Bitcoin Lightning Network routing work?', question_type: 'methodological', answer_status: 'open', source_url: 'https://c.test/3', beats: ['bitcoin'] }
    ];

    // Offline lexical clustering
    const lexClusters = clusterCanonicalQuestions(qs);
    assert.equal(lexClusters.length, 2);
    assert.equal(lexClusters[0].occurrences.length, 2);
    assert.equal(lexClusters[0].answeredCount, 1);
    assert.equal(lexClusters[0].openCount, 1);

    // Dense vector clustering merges paraphrases with zero lexical overlap
    const vecMap = new Map([
        ['question:q1#0', normalizeVector([0.99, 0.1, 0])],
        ['question:q2#0', normalizeVector([0.98, 0.15, 0])],
        ['question:q3#0', normalizeVector([0, 0, 1])]
    ]);
    const vecClusters = clusterCanonicalQuestions(qs, { vectorsByChunkId: vecMap });
    assert.equal(vecClusters.length, 2);
    assert.equal(vecClusters[0].occurrences.length, 2);

    // RAG chunking & search matches generalized canonical FAQ phrasing
    const chunked = chunkQuestionRecord(qs[0]);
    assert.equal(chunked.doc.kind, 'question');
    _resetRagDbForTests();
    await clearRagIndex();
    const sync = await syncRagIndex({ questions: qs });
    assert.equal(sync.byKind.question, 3);
    const hits = rankByBm25('unhedged long-duration bonds', await listAllRagChunks());
    assert.equal(hits.length, 2);
    await clearRagIndex();
});
