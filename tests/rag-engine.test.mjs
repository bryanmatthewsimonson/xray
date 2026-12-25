// Unit tests for Local Hybrid RAG engine modules:
//   - src/shared/rag/chunker.js
//   - src/shared/rag/retrieval.js
//   - src/shared/rag/jev-rerank.js
//   - src/shared/rag/embeddings.js
//   - src/shared/rag/prompts.js
//   - src/shared/rag/index-store.js (over fake-indexeddb)

import { test } from 'node:test';
import assert from 'node:assert/strict';

await import('fake-indexeddb/auto');

globalThis.chrome = globalThis.chrome || {
    storage: { local: { get(_k, cb) { cb({}); }, set(_o, cb) { cb && cb(); }, remove(_k, cb) { cb && cb(); } } }
};

const {
    tokenize,
    normalizeTerm,
    countTokens,
    fastFingerprint,
    parseInlineTimestampSec,
    cleanChunkForEmbedding,
    chunkArticleRecord,
    chunkArticleComments,
    chunkClaimRecord,
    chunkExtractionRecord,
    chunkPageNoteRecord,
    chunkEntityRecord,
    chunkVerdictRecord,
    chunkIntegrityRecord,
    chunkForensicRecord,
    chunkCaseBriefRecord,
    CHUNK_MAX_CHARS
} = await import('../src/shared/rag/chunker.js');

const {
    normalizeVector,
    cosineSimilarity,
    expandQueryWithEntities,
    rankByBm25,
    rankByVector,
    fuseHybridResults,
    selectDiverseHits,
    expandHitsWithGraph,
    formatTimestampSec,
    buildHighlightSegments
} = await import('../src/shared/rag/retrieval.js');

const {
    buildRagRerankRequest,
    interpretRagRerank,
    applyJevRerank,
    buildClaimLinkPrescreenRequest,
    interpretClaimLinkPrescreen
} = await import('../src/shared/rag/jev-rerank.js');

const {
    OPENAI_EMBEDDINGS_URL,
    GEMINI_EMBED_URL,
    EMBED_DIMENSIONS,
    normalizeLmStudioEmbeddingsUrl,
    embedModelKey,
    buildEmbedRequest,
    parseEmbedResponse
} = await import('../src/shared/rag/embeddings.js');

const {
    RAG_ANSWER_TOOL_NAME,
    buildRagAnswerTool,
    buildRagAnswerSystemPrompt,
    buildRagAnswerUserPrompt,
    validateAndGroundRagAnswer
} = await import('../src/shared/rag/prompts.js');

const {
    syncRagIndex,
    listRagDocs,
    listAllRagChunks,
    loadVectorsForModel,
    loadVectorFingerprintsForModel,
    loadVectorsForPrefix,
    rankVectorsFromStore,
    putRagVectors,
    getRagIndexStats,
    clearRagIndex,
    _resetRagDbForTests
} = await import('../src/shared/rag/index-store.js');

// ------------------------------------------------------------------
// Chunker & tokenizer
// ------------------------------------------------------------------

test('tokenize preserves hyphenated technical tokens, drops stopwords, and normalizes suffixes', () => {
    const toks = tokenize('The SARS-CoV-2 findings contradicted earlier treaties and briefings.');
    assert.ok(toks.includes('sars-cov-2'));
    assert.ok(toks.includes('sars'));
    assert.ok(toks.includes('cov'));
    assert.ok(toks.includes('finding'));
    assert.ok(toks.includes('contradict'));
    assert.ok(toks.includes('treaty'));
    assert.ok(!toks.includes('the'));
    assert.ok(!toks.includes('and'));

    assert.equal(normalizeTerm('studies'), 'study');
    assert.equal(normalizeTerm('2024'), '2024');
    assert.equal(normalizeTerm('AI'), 'ai');

    const { tokenCounts, tokenLen } = countTokens(['alpha', 'beta', 'alpha']);
    assert.equal(tokenLen, 3);
    assert.equal(tokenCounts.alpha, 2);
    assert.equal(tokenCounts.beta, 1);
    assert.equal(fastFingerprint('abc'), fastFingerprint('abc'));
    assert.notEqual(fastFingerprint('abc'), fastFingerprint('abd'));
});

test('parseInlineTimestampSec handles MM:SS, HH:MM:SS, markdown links, and t= query anchors', () => {
    assert.equal(parseInlineTimestampSec('[04:15](https://youtu.be/abc?t=255) Host speaks'), 255);
    assert.equal(parseInlineTimestampSec('[1:02:03] Deep dive begins'), 3723);
    assert.equal(parseInlineTimestampSec('See clip https://example.com/v?t=92s for details'), 92);
    assert.equal(parseInlineTimestampSec('Plain text without timestamp'), null);
});

test('chunkArticleRecord tracks headings, splits long paragraphs with overlap, preserves timeMap/media, and masks sponsor segments', () => {
    const sponsorAd = '[02:00] ' + 'SPONSOR_AD_BUY_MATTRESS_PROMO_CODE_XYZ '.repeat(4).trim();
    const intro = 'Introductory investigation paragraph on lithium supply chains.';
    const longBody = Array.from({ length: 28 }, (_, i) => `Sentence ${i + 1} documents smelter capacity and shipment manifests across regional ports.`).join(' ');
    const markdown = [
        '## Background',
        '',
        intro,
        '',
        sponsorAd,
        '',
        '## Deep Dive',
        '',
        `**Dr. Elena Vance:** [05:30](https://youtu.be/demo?t=330) ${longBody}`
    ].join('\n');

    const sponsorStart = markdown.indexOf(sponsorAd);
    const sponsorEnd = sponsorStart + sponsorAd.length;
    const rec = {
        url: 'https://youtube.com/watch?v=demo',
        urlHash: 'a1b2c3d4e5f60708',
        articleHash: 'hash_demo_1',
        cachedAt: 1700000000000,
        article: {
            url: 'https://youtube.com/watch?v=demo',
            title: 'Lithium Supply Chain Hearing',
            author: 'Channel One',
            platform: 'youtube',
            markdown,
            timeMap: [
                { start: 0, end: sponsorStart - 1, startSec: 0, endSec: 110 },
                { start: sponsorStart, end: sponsorEnd, startSec: 120, endSec: 165 },
                { start: markdown.indexOf('## Deep Dive'), end: markdown.length, startSec: 330, endSec: 600 }
            ],
            mediaArchive: [{ url: 'https://blossom.example/clip.mp4', mime: 'video/mp4', sha256: 'deadbeef' }],
            entities: [{ entity_id: 'ent_vance', name: 'Elena Vance' }],
            sponsorSegments: [{ startSec: 118, endSec: 170, category: 'sponsor' }]
        }
    };

    const res = chunkArticleRecord(rec, {
        entitiesById: { ent_vance: { id: 'ent_vance', name: 'Dr. Elena Vance' } }
    });
    assert.ok(res);
    assert.equal(res.doc.kind, 'transcript');
    assert.equal(res.doc.hasMedia, true);
    assert.equal(res.doc.blossomUrl, 'https://blossom.example/clip.mp4');
    assert.ok(res.chunks.length >= 3, 'long paragraph should split into multiple overlapping chunks');

    // Sponsor read must be masked out of chunks while raw article.markdown stays untouched
    assert.ok(rec.article.markdown.includes('SPONSOR_AD_BUY_MATTRESS_PROMO_CODE_XYZ'));
    for (const c of res.chunks) {
        assert.ok(!c.text.includes('SPONSOR_AD_BUY_MATTRESS_PROMO_CODE_XYZ'), 'sponsor ad should not leak into chunk');
        assert.ok(c.text.length <= CHUNK_MAX_CHARS + 50);
    }

    const deepChunks = res.chunks.filter((c) => c.heading === 'Deep Dive');
    assert.ok(deepChunks.length >= 2);
    assert.equal(deepChunks[0].speaker, 'Dr. Elena Vance');
    assert.equal(deepChunks[0].startSec, 330);
    assert.equal(deepChunks[0].endSec, 600);
    assert.deepEqual(deepChunks[0].entityIds, ['ent_vance']);

    const cleaned = cleanChunkForEmbedding('See [report](https://evil.test/x) ![img](a.png)', {
        title: 'Doc', heading: 'Sec', speaker: 'Alice'
    });
    assert.ok(cleaned.includes('Title: Doc'));
    assert.ok(cleaned.includes('Speaker: Alice'));
    assert.ok(cleaned.includes('See report img'));
    assert.ok(!cleaned.includes('https://evil.test/x'));
});

test('ordered transcript timestamps avoid a full map scan per sponsor check', () => {
    const turns = Array.from({ length: 512 }, (_, i) => 'Turn ' + String(i).padStart(3, '0'));
    const markdown = turns.join('\n\n');
    let endReads = 0;
    const timeMap = turns.map((text, i) => {
        const start = i * (text.length + 2);
        return {
            start, get end() { endReads++; return start + text.length; },
            startSec: i * 10, endSec: i * 10 + 5
        };
    });
    const { chunks } = chunkArticleRecord({
        url: 'https://example.com/transcript',
        article: { markdown, timeMap, sponsorSegments: [{ startSec: 2000, endSec: 2005 }] }
    });
    assert.ok(endReads < turns.length * 32, 'bounded offset reads for 512 binary searches plus chunk lookups');
    assert.equal(chunks[0].startSec, 0);
    assert.equal(chunks.at(-1).endSec, 5115);
    assert.ok(!chunks.some(c => c.text.includes('Turn 200')));
    assert.ok(chunks.some(c => c.text.includes('Turn 201')));
});

test('timestamp lookup respects exclusive bounds, original map order and inline fallback', () => {
    const markdown = '## Heading\n\n[01:02] Body';
    const start = markdown.indexOf('[');
    const end = markdown.length;
    const range = timeMap => {
        const { chunks: [chunk] } = chunkArticleRecord({ url: 'https://example.com/t', article: { markdown, timeMap } });
        return [chunk.startSec, chunk.endSec];
    };
    const before = { start: 0, end: start, startSec: 1, endSec: 2 };
    const after = { start: end, end: end + 1, startSec: 40, endSec: 41 };
    const a = { start, end: start + 4, startSec: 10, endSec: 15 };
    const b = { start: start + 4, end, startSec: 20, endSec: 25 };
    assert.deepEqual(range([before, a, b, after]), [10, 25]);
    assert.deepEqual(range([before, after]), [62, 62]);
    assert.deepEqual(range([after, b, a]), [20, 15]);
    assert.deepEqual(range([a, null, { start, end: NaN }, b]), [10, 25]);
    // Starts are ordered but a long first interval contains the next two.
    assert.deepEqual(range([{ ...a, start: 0, end }, before, before]), [10, 15]);
    assert.deepEqual(range([{ ...a, startSec: null }, b]), [62, 62]);
});

test('chunkClaimRecord, chunkExtractionRecord, and chunkPageNoteRecord index archive records faithfully', () => {
    const claimRes = chunkClaimRecord({
        id: 'claim_1',
        text: 'Refinery output fell 18% in Q3.',
        quote: 'output fell 18% in Q3 2025',
        source_url: 'https://example.com/report',
        source_title: 'Q3 Report',
        speaker: 'CFO',
        is_key: true,
        about: [{ entity_id: 'ent_corp', name: 'Acme Corp' }],
        anchor: {
            start: 100,
            end: 140,
            selector: [{ type: 'FragmentSelector', value: 't=125,148' }]
        }
    });
    assert.ok(claimRes);
    assert.equal(claimRes.doc.kind, 'claim');
    assert.equal(claimRes.chunks[0].startSec, 125);
    assert.equal(claimRes.chunks[0].endSec, 148);
    assert.equal(claimRes.chunks[0].heading, 'Key claim');
    assert.ok(claimRes.chunks[0].text.includes('Quote: "output fell 18% in Q3 2025"'));

    const exRes = chunkExtractionRecord({
        articleHash: 'h_ext_1',
        url: 'https://example.com/a',
        title: 'Audit A',
        assertions: [
            { text: 'Dismissed item', status: 'dismissed' },
            { text: 'Already accepted claim', accepted_claim_id: 'claim_9' },
            { text: 'Unreviewed load-bearing assertion', quote: 'exact evidence line', load_bearing: true, start: 10, end: 40 }
        ]
    });
    assert.ok(exRes);
    assert.equal(exRes.chunks.length, 1);
    assert.equal(exRes.chunks[0].heading, 'Load-bearing assertion');
    assert.equal(exRes.chunks[0].charStart, 10);

    const noteRes = chunkPageNoteRecord({
        id: 'note_42',
        url: 'https://youtu.be/xyz',
        title: 'Keynote Video',
        body: 'Double check this tariff figure against CBP filing.',
        seconds: 412,
        endSeconds: 430,
        updated: 1700001234000
    });
    assert.ok(noteRes);
    assert.equal(noteRes.doc.kind, 'note');
    assert.equal(noteRes.chunks[0].startSec, 412);
    assert.equal(noteRes.chunks[0].endSec, 430);
    assert.equal(noteRes.doc.publishedAt, 1700001234000);
});

// ------------------------------------------------------------------
// Retrieval, Entity Expansion, RRF Fusion, Diversification, Highlights
// ------------------------------------------------------------------

test('expandQueryWithEntities resolves aliases and canonical entity families', () => {
    const entities = {
        ent_fed: { id: 'ent_fed', name: 'Federal Reserve', aliases: ['The Fed', 'FOMC'] },
        ent_fed_alias: { id: 'ent_fed_alias', name: 'Fed Board', canonical_id: 'ent_fed' },
        ent_other: { id: 'ent_other', name: 'NASA', aliases: [] }
    };
    const exp = expandQueryWithEntities('What did FOMC say about overnight repo?', entities);
    assert.ok(exp.matchedEntityIds.has('ent_fed'));
    assert.ok(exp.matchedEntityIds.has('ent_fed_alias'));
    assert.ok(!exp.matchedEntityIds.has('ent_other'));
    assert.ok(exp.extraTerms.includes('federal'));
    assert.ok(exp.extraTerms.includes('reserve'));
});

test('rankByBm25, rankByVector, fuseHybridResults, and selectDiverseHits combine lexical and semantic signals transparently', () => {
    const makeChunk = (chunkId, docId, kind, text, entityIds = []) => {
        const toks = tokenize(text);
        const { tokenCounts, tokenLen } = countTokens(toks);
        return {
            chunkId, docId, kind, title: `Doc ${docId}`, text,
            entityIds, entityNames: entityIds, tokenCounts, tokenLen, publishedAt: 100
        };
    };

    const c1 = makeChunk('d1#0', 'd1', 'article', 'Federal Reserve liquidity facility stabilized overnight repo markets.', ['ent_fed']);
    const c2 = makeChunk('d1#1', 'd1', 'article', 'Another paragraph from d1 mentioning overnight repo desks.');
    const c3 = makeChunk('d2#0', 'd2', 'claim', 'Central bank emergency lending window prevented liquidity freeze.');
    const c4 = makeChunk('d3#0', 'd3', 'article', 'Unrelated gardening advice for heirloom tomatoes.');
    const chunks = [c1, c2, c3, c4];

    const bm25Hits = rankByBm25('overnight repo markets', chunks, {
        entityBoostIds: new Set(['ent_fed']),
        extraTerms: ['federal', 'reserve']
    });
    assert.equal(bm25Hits[0].chunk.chunkId, 'd1#0');
    assert.equal(bm25Hits[0].phraseHit, true);
    assert.ok(bm25Hits[0].matchedEntities.includes('ent_fed'));
    assert.ok(!bm25Hits.some((h) => h.chunk.chunkId === 'd3#0'));

    // Semantic vector puts c3 ("central bank emergency lending") right next to query even though it lacks exact words
    const vecMap = new Map([
        ['d1#0', normalizeVector([0.7, 0.7, 0])],
        ['d2#0', normalizeVector([0.98, 0.2, 0])],
        ['d3#0', normalizeVector([0, 0, 1])]
    ]);
    const qVec = normalizeVector([1, 0.15, 0]);
    const vecHits = rankByVector(qVec, chunks, vecMap, 0.2);
    assert.equal(vecHits[0].chunk.chunkId, 'd2#0');
    assert.ok(cosineSimilarity(qVec, vecMap.get('d2#0')) > 0.9);
    assert.equal(cosineSimilarity([1, 0], [0, 1]), 0);
    assert.equal(normalizeVector([0, 0, 0]), null);

    const fused = fuseHybridResults({ bm25Hits, vectorHits: vecHits });
    const d1Hit = fused.find((h) => h.chunk.chunkId === 'd1#0');
    const d2Hit = fused.find((h) => h.chunk.chunkId === 'd2#0');
    assert.equal(d1Hit.bm25Rank, 1);
    assert.equal(d1Hit.vectorRank, 2);
    assert.equal(d2Hit.bm25Rank, null);
    assert.equal(d2Hit.vectorRank, 1);

    // Diversification caps maxPerDoc=1 and supports kind filtering
    const diverse = selectDiverseHits(fused, { limit: 10, maxPerDoc: 1 });
    assert.equal(diverse.filter((h) => h.chunk.docId === 'd1').length, 1);
    const claimsOnly = selectDiverseHits(fused, { limit: 10, kinds: new Set(['claim']) });
    assert.deepEqual(claimsOnly.map((h) => h.chunk.chunkId), ['d2#0']);

    assert.equal(formatTimestampSec(65), '1:05');
    assert.equal(formatTimestampSec(3661), '1:01:01');

    const segs = buildHighlightSegments('The Federal Reserve stabilized repo markets.', ['repo', 'federal'], 200);
    assert.ok(segs.some((s) => s.hit && s.text.toLowerCase() === 'repo'));
    assert.ok(segs.some((s) => s.hit && s.text.toLowerCase() === 'federal'));
});

// ------------------------------------------------------------------
// Slice J.7 — Jev Semantic Reranker & Claim-Link Pre-Screener
// ------------------------------------------------------------------

test('buildRagRerankRequest, interpretRagRerank, and applyJevRerank promote direct hits and sink unrelated hits without deleting', () => {
    const candidates = [
        { chunk: { chunkId: 'c1', kind: 'article', title: 'Noise', text: 'Keyword match only.' }, rrfScore: 0.05 },
        { chunk: { chunkId: 'c2', kind: 'transcript', title: 'Hearing', text: 'Direct testimony answering the question.' }, rrfScore: 0.03 },
        { chunk: { chunkId: 'c3', kind: 'claim', title: 'Context', text: 'Supporting background evidence.' }, rrfScore: 0.04 }
    ];

    const req = buildRagRerankRequest('Did the witness confirm the memo?', candidates.map((x) => x.chunk));
    assert.ok(req);
    assert.deepEqual(req.candidateIds, ['c1', 'c2', 'c3']);
    assert.equal(Object.keys(req.questions).length, 3);
    assert.equal(req.questions.p1.type, 'choice');

    const judgments = interpretRagRerank({
        p1: { choice: 'unrelated', confidence: 0.91 },
        p2: { choice: 'direct', confidence: 0.96 },
        p3: { answer: 'supporting', confidence: 0.84 }
    }, req.candidateIds);

    assert.equal(judgments.c2.relevance, 'direct');
    assert.equal(judgments.c3.relevance, 'supporting');
    assert.equal(judgments.c1.relevance, 'unrelated');

    const reranked = applyJevRerank(candidates, judgments);
    assert.deepEqual(reranked.map((r) => r.chunk.chunkId), ['c2', 'c3', 'c1']);
    assert.equal(reranked[0].jevRelevance, 'direct');
    assert.equal(reranked[2].jevRelevance, 'unrelated');

    const prescreenReq = buildClaimLinkPrescreenRequest(
        { id: 'focal', text: 'GDP grew 3%.' },
        [
            { id: 'cand_1', text: 'Revised figures show GDP contracted 1%.' },
            { id: 'cand_2', text: 'Sports scores from last weekend.' }
        ]
    );
    assert.ok(prescreenReq);
    const kept = interpretClaimLinkPrescreen({
        c1: { choice: 'contradicts' },
        c2: { choice: 'unrelated' }
    }, prescreenReq.candidateIds);
    assert.deepEqual(kept, [{ claimId: 'cand_1', relationship: 'contradicts' }]);
});

// ------------------------------------------------------------------
// Embedding Adapters (OpenAI, Gemini, LM Studio loopback pin)
// ------------------------------------------------------------------

test('normalizeLmStudioEmbeddingsUrl enforces strict loopback pinning', () => {
    assert.equal(normalizeLmStudioEmbeddingsUrl('http://127.0.0.1:1234/v1'), 'http://127.0.0.1:1234/v1/embeddings');
    assert.equal(normalizeLmStudioEmbeddingsUrl('http://localhost:1234/v1/chat/completions'), 'http://localhost:1234/v1/embeddings');
    assert.equal(normalizeLmStudioEmbeddingsUrl('http://[::1]:1234'), 'http://[::1]:1234/v1/embeddings');
    assert.equal(normalizeLmStudioEmbeddingsUrl('https://evil.example/v1'), null);
    assert.equal(normalizeLmStudioEmbeddingsUrl('http://user:pass@127.0.0.1:1234'), null);
    assert.equal(normalizeLmStudioEmbeddingsUrl('file:///etc/passwd'), null);
});

test('buildEmbedRequest and parseEmbedResponse work across OpenAI, Gemini, and LM Studio with L2 normalization', () => {
    const oaiReq = buildEmbedRequest({ provider: 'openai', texts: ['hello', 'world'], apiKey: 'sk-test' });
    assert.equal(oaiReq.ok, true);
    assert.equal(oaiReq.url, OPENAI_EMBEDDINGS_URL);
    assert.equal(oaiReq.body.dimensions, EMBED_DIMENSIONS);
    assert.equal(oaiReq.headers.authorization, 'Bearer sk-test');

    // Out-of-order OpenAI indices must be sorted back to input order and L2-normalized
    const oaiParsed = parseEmbedResponse('openai', {
        data: [
            { index: 1, embedding: [0, 3, 4] },
            { index: 0, embedding: [3, 4, 0] }
        ]
    }, 2);
    assert.equal(oaiParsed.ok, true);
    assert.equal(oaiParsed.dims, 3);
    assert.ok(Math.abs(oaiParsed.vectors[0][0] - 0.6) < 1e-5);
    assert.ok(Math.abs(oaiParsed.vectors[1][2] - 0.8) < 1e-5);

    const gemReq = buildEmbedRequest({ provider: 'gemini', texts: ['query text'], task: 'query', apiKey: 'AIzaTest' });
    assert.equal(gemReq.ok, true);
    assert.equal(gemReq.url, GEMINI_EMBED_URL);
    assert.equal(gemReq.headers['x-goog-api-key'], 'AIzaTest');
    assert.equal(gemReq.body.requests[0].taskType, 'RETRIEVAL_QUERY');

    const gemParsed = parseEmbedResponse('gemini', {
        embeddings: [{ values: [0, 0, 5] }]
    }, 1);
    assert.equal(gemParsed.ok, true);
    assert.ok(Math.abs(gemParsed.vectors[0][2] - 1.0) < 1e-5);

    const lmReq = buildEmbedRequest({
        provider: 'lmstudio',
        texts: ['local test'],
        lmStudioUrl: 'http://127.0.0.1:1234',
        lmStudioModel: 'nomic-embed'
    });
    assert.equal(lmReq.ok, true);
    assert.equal(lmReq.embedModel, embedModelKey('lmstudio', 'nomic-embed'));

    const badLm = buildEmbedRequest({ provider: 'lmstudio', texts: ['x'], lmStudioUrl: 'https://remote.host/v1' });
    assert.equal(badLm.ok, false);

    const mismatch = parseEmbedResponse('openai', { data: [{ index: 0, embedding: [1, 0] }] }, 2);
    assert.equal(mismatch.ok, false);

    const zeroNorm = parseEmbedResponse('openai', { data: [{ index: 0, embedding: [0, 0, 0] }] }, 1);
    assert.equal(zeroNorm.ok, false);
});

// ------------------------------------------------------------------
// Grounded RAG Synthesis Prompt & Citation / Quote Verification
// ------------------------------------------------------------------

test('validateAndGroundRagAnswer grounds verbatim quotes and strips fabricated quotes and out-of-range citations', () => {
    const tool = buildRagAnswerTool();
    assert.equal(tool.name, RAG_ANSWER_TOOL_NAME);
    assert.ok(buildRagAnswerSystemPrompt().includes('You are an investigative research analyst'));

    const passages = [
        {
            kind: 'transcript',
            title: 'Senate Hearing',
            speaker: 'Dr. Vance',
            startSec: 125,
            endSec: 160,
            url: 'https://youtu.be/hearing',
            text: 'The reserve buffer dropped below 12 percent in October, triggering an emergency review.'
        },
        {
            kind: 'article',
            title: 'Company Rebuttal',
            url: 'https://example.com/rebuttal',
            text: 'Management insisted reserves remained comfortably above statutory requirements all quarter.'
        }
    ];

    const userPrompt = buildRagAnswerUserPrompt({ query: 'What happened to the reserve buffer?', passages });
    assert.ok(userPrompt.includes('[1] transcript | Senate Hearing'));
    assert.ok(userPrompt.includes('t=2:05–2:40'));

    const validated = validateAndGroundRagAnswer({
        answer_markdown: 'Testimony states reserves fell below 12 percent [1], while management disputes this [2].',
        key_findings: [
            {
                statement: 'Reserves fell below 12%.',
                citations: [1, 99], // 99 is out of range
                quote: 'reserve buffer dropped below 12 percent in October'
            },
            {
                statement: 'Fabricated quote check.',
                citations: [2],
                quote: 'this sentence does not exist anywhere in passage two'
            }
        ],
        contradictions_or_tensions: [
            {
                summary: 'Testimony vs company statement on reserve adequacy.',
                side_a_citations: [1],
                side_b_citations: [2, 0]
            }
        ],
        gaps_and_followups: ['Primary audit ledger not yet archived.']
    }, passages);

    assert.equal(validated.ok, true);
    assert.equal(validated.stats.invalidCitationsDropped, 2); // 99 and 0
    assert.equal(validated.stats.ungroundedQuotesDropped, 1);
    assert.deepEqual(validated.answer.key_findings[0].citations, [1]);
    assert.equal(validated.answer.key_findings[0].grounded, true);
    assert.equal(validated.answer.key_findings[0].quote, 'reserve buffer dropped below 12 percent in October');
    assert.equal(validated.answer.key_findings[1].grounded, false);
    assert.equal(validated.answer.key_findings[1].quote, '');
    assert.deepEqual(validated.answer.contradictions_or_tensions[0].side_b_citations, [2]);
});

// ------------------------------------------------------------------
// Derived IndexedDB Store (`xray-rag-index`)
// ------------------------------------------------------------------

test('syncRagIndex incrementally updates docs, preserves valid cached vectors, invalidates changed chunks, and cascades deletes', async () => {
    _resetRagDbForTests();
    await clearRagIndex();

    const artA = {
        url: 'https://example.com/a',
        urlHash: 'aaaa1111aaaa1111',
        articleHash: 'hash_a',
        article: { title: 'Article A', markdown: 'Alpha evidence paragraph about turbine failures.' }
    };
    const artB = {
        url: 'https://example.com/b',
        urlHash: 'bbbb2222bbbb2222',
        articleHash: 'hash_b',
        article: { title: 'Article B', markdown: 'Beta testimony about port delays.' }
    };

    const s1 = await syncRagIndex({ articles: [artA, artB] });
    assert.equal(s1.totalDocs, 2);
    assert.equal(s1.updatedDocs, 2);
    assert.equal(s1.skippedDocs, 0);

    const chunks1 = await listAllRagChunks();
    assert.equal(chunks1.length, 2);
    const chunkA = chunks1.find((c) => c.docId === 'article:aaaa1111aaaa1111');
    const chunkB = chunks1.find((c) => c.docId === 'article:bbbb2222bbbb2222');

    // Store cached vectors for both chunks
    const modelKey = 'openai:text-embedding-3-small:512';
    await putRagVectors([
        { chunkId: chunkA.chunkId, docId: chunkA.docId, embedModel: modelKey, provider: 'openai', dims: 3, vector: new Float32Array([1, 0, 0]), fingerprint: chunkA.fingerprint },
        { chunkId: chunkB.chunkId, docId: chunkB.docId, embedModel: modelKey, provider: 'openai', dims: 3, vector: new Float32Array([0, 1, 0]), fingerprint: chunkB.fingerprint }
    ]);

    // Second sync with identical data skips both docs and keeps both vectors
    const s2 = await syncRagIndex({ articles: [artA, artB] });
    assert.equal(s2.updatedDocs, 0);
    assert.equal(s2.skippedDocs, 2);
    const vecs2 = await loadVectorsForModel(modelKey);
    assert.equal(vecs2.vectors.size, 2);

    // Modify Article A and remove Article B: A's stale vector must be invalidated, B cascaded away
    const artAMod = {
        ...artA,
        article: { title: 'Article A', markdown: 'Completely rewritten text about battery chemistry.' }
    };
    const s3 = await syncRagIndex({ articles: [artAMod] });
    assert.equal(s3.updatedDocs, 1);
    assert.equal(s3.removedDocs, 1);

    const docs3 = await listRagDocs();
    assert.equal(docs3.length, 1);
    const vecs3 = await loadVectorsForModel(modelKey);
    assert.equal(vecs3.vectors.size, 0, 'changed chunk vector and deleted doc vector must both be purged');

    const stats = await getRagIndexStats(modelKey);
    assert.equal(stats.docCount, 1);
    assert.equal(stats.chunkCount, 1);
    assert.equal(stats.vectorCount, 0);

    await clearRagIndex();
    const afterClear = await getRagIndexStats(modelKey);
    assert.equal(afterClear.docCount, 0);
    assert.equal(afterClear.chunkCount, 0);
});

// ------------------------------------------------------------------
// Phase 1: Rich Archive Chunkers, Metadata Filters & 1-Hop Graph Expansion
// ------------------------------------------------------------------

test('Phase 1 chunkers index entities, verdicts, integrity, forensic findings, case briefs, and comments with Art. 6 separation', () => {
    const entitiesById = {
        ent_fed: { id: 'ent_fed', name: 'Federal Reserve', type: 'organization', description: 'US central bank.', aliases: ['The Fed'] },
        ent_alias: { id: 'ent_alias', name: 'FOMC', type: 'organization', canonical_id: 'ent_fed' },
        case_1: { id: 'case_1', name: '2025 Liquidity Review', type: 'case', fields: { scope_question: 'Did repo stress trigger emergency facilities?' } }
    };

    // Alias pointer row must be skipped; canonical row folds aliases + entityPage
    assert.equal(chunkEntityRecord(entitiesById.ent_alias), null);
    const entRes = chunkEntityRecord(entitiesById.ent_fed, {
        aliasNames: ['FOMC'],
        entityPage: {
            entityId: 'ent_fed',
            createdAt: 1700000000,
            page: { lead: 'Primary monetary authority.', sections: [{ heading: 'Policy Tools', body: 'Operates discount window and overnight reverse repo.' }] }
        }
    });
    assert.ok(entRes);
    assert.equal(entRes.doc.kind, 'entity');
    assert.equal(entRes.chunks.length, 3);
    assert.ok(entRes.chunks[0].text.includes('FOMC'));

    const claimsById = {
        claim_w: { id: 'claim_w', text: 'Board pledged never to expand balance sheet.', source_url: 'https://example.com/speech', about: ['ent_fed'] },
        claim_d: { id: 'claim_d', text: 'Balance sheet expanded by $300B in March.', source_url: 'https://example.com/filing', about: ['ent_fed'] }
    };
    const propositionsById = {
        prop_w: { id: 'prop_w', claim_id: 'claim_w' },
        prop_d: { id: 'prop_d', claim_id: 'claim_d' }
    };

    // Superseded verdict must be skipped; active verdict keeps caveats + evidence
    assert.equal(chunkVerdictRecord({ id: 'v_old', proposition_id: 'prop_d', superseded_by: 'v_new' }), null);
    const verRes = chunkVerdictRecord({
        id: 'v_new',
        proposition_id: 'prop_d',
        verdict: 'established-true',
        standard_of_proof: 'preponderance',
        evidence_for: [{ quote: 'H.4.1 release shows +$300B increase' }],
        caveats: ['Short-term lending facility only'],
        rationale: 'Confirmed by weekly H.4.1 ledger.'
    }, { propositionsById, claimsById, entitiesById });
    assert.equal(verRes.doc.kind, 'verdict');
    assert.ok(verRes.chunks[0].text.includes('established-true'));
    assert.ok(verRes.chunks[0].text.includes('Short-term lending facility only'));
    assert.equal(verRes.chunks[0].claimId, 'claim_d');

    const intRes = chunkIntegrityRecord({
        id: 'int_1',
        word_proposition_id: 'prop_w',
        deed_proposition_ids: ['prop_d'],
        entity_ids: ['ent_fed'],
        match: 'broken',
        standard_of_proof: 'clear-and-convincing',
        gap: { cause: 'constraint', note: 'Emergency bank run intervened' },
        caveats: ['Emergency authority invoked']
    }, { propositionsById, claimsById, entitiesById });
    assert.equal(intRes.doc.kind, 'integrity');
    assert.ok(intRes.chunks[0].text.includes('Words-vs-Deeds match: broken'));
    assert.ok(intRes.chunks[0].text.includes('Emergency bank run intervened'));

    const forRes = chunkForensicRecord({
        id: 'find_1',
        subject_ref: { entity_id: 'ent_fed', name: 'Federal Reserve' },
        maneuver: 'walks-back',
        basis: 'quoted',
        note: 'Redefined prior commitment in press Q&A.',
        anchors: [{ quote: 'We meant temporary liquidity', timestamp: 410, source_ref: { url: 'https://youtu.be/qa' } }],
        counter_note: 'Could reflect genuinely unforeseen banking shock.'
    }, { entitiesById });
    assert.equal(forRes.doc.kind, 'forensic');
    assert.ok(forRes.chunks[0].text.includes('Counter-read: Could reflect genuinely unforeseen'));
    assert.equal(forRes.chunks[0].startSec, 410);

    const briefRes = chunkCaseBriefRecord({
        caseId: 'case_1',
        brief: {
            summary: 'Sources agree on timing but dispute causation.',
            positions: [{ side_label: 'Emergency necessity', summary: 'Acted to prevent contagion.' }],
            cruxes: [{ question: 'Was liquidity stress solvency-driven?' }],
            coverage_gaps: ['Missing internal bank exam memos.']
        }
    }, { entitiesById });
    assert.equal(briefRes.doc.kind, 'brief');
    assert.equal(briefRes.chunks.length, 4);

    const commRes = chunkArticleComments({
        url: 'https://youtube.com/watch?v=abc',
        urlHash: 'cccc3333cccc3333',
        article: {
            title: 'Policy Panel',
            platform: 'youtube',
            keywords: ['fed', 'bitcoin'],
            youtube: {
                comments: {
                    tree: [
                        { id: 'c1', author: '@short', text: 'First!' },
                        {
                            id: 'c2',
                            author: '@analyst',
                            text: 'At [04:20] why did he skip the Treasury auction tail numbers?',
                            replies: [
                                { id: 'c3', author: '@viewer', text: 'Good catch — the 10-year auction tailed 4 bps that afternoon.' }
                            ]
                        }
                    ]
                }
            }
        }
    });
    assert.ok(commRes);
    assert.equal(commRes.doc.kind, 'comment');
    assert.equal(commRes.chunks.length, 2, 'short fluff comment skipped; substantive comment + reply indexed');
    assert.equal(commRes.chunks[0].startSec, 260);
    assert.deepEqual(commRes.chunks[0].beats, ['monetary-policy', 'bitcoin']);
});

test('selectDiverseHits filters by sourceType, beat, entityId, and year window; expandHitsWithGraph promotes 30055 contradictions and archived primary sources', async () => {
    const primaryRec = {
        url: 'https://primary.example/h41-filing',
        urlHash: '1111aaaa1111aaaa',
        article: {
            title: 'Official H.4.1 Primary Filing',
            source_type: 'primary-record',
            keywords: ['monetary-policy'],
            publishedTimestamp: Date.UTC(2025, 2, 15),
            markdown: 'Weekly H.4.1 balance sheet primary ledger shows $300B increase.'
        }
    };
    const commentaryRec = {
        url: 'https://blog.example/commentary',
        urlHash: '2222bbbb2222bbbb',
        article: {
            title: 'Blog Commentary on H.4.1',
            source_type: 'analysis',
            keywords: ['fed'],
            publishedTimestamp: Date.UTC(2025, 3, 1),
            markdown: 'Read the [official filing](https://primary.example/h41-filing) which discusses emergency lending.'
        }
    };
    const oldRec = {
        url: 'https://old.example/2018',
        urlHash: '3333cccc3333cccc',
        article: {
            title: '2018 Historical Piece',
            source_type: 'reporting',
            keywords: ['banking'],
            publishedTimestamp: Date.UTC(2018, 5, 1),
            markdown: 'Emergency lending history from 2018.'
        }
    };

    const claimA = { id: 'claim_a', text: 'Officials said balance sheet never grew.', source_url: 'https://blog.example/commentary' };
    const claimB = { id: 'claim_b', text: 'H.4.1 filing proves balance sheet rose $300B.', source_url: 'https://primary.example/h41-filing' };

    _resetRagDbForTests();
    await clearRagIndex();
    const sync = await syncRagIndex({
        articles: [primaryRec, commentaryRec, oldRec],
        claims: { claim_a: claimA, claim_b: claimB }
    });
    assert.equal(sync.totalDocs, 5);

    const allChunks = await listAllRagChunks();
    const wrapped = allChunks.map((c) => ({ chunk: c, rrfScore: 0.05, matchedTerms: [], matchedEntities: [] }));

    // Metadata filters
    const primaryOnly = selectDiverseHits(wrapped, { sourceType: 'primary-record' });
    assert.equal(primaryOnly.length, 1);
    assert.equal(primaryOnly[0].chunk.url, 'https://primary.example/h41-filing');

    const monetaryOnly = selectDiverseHits(wrapped, { beat: 'monetary-policy' });
    assert.equal(monetaryOnly.length, 2, 'fed alias normalized to monetary-policy alongside explicit monetary-policy');

    const after2024 = selectDiverseHits(wrapped, { dateFrom: Date.UTC(2024, 0, 1) });
    assert.ok(after2024.every((h) => h.chunk.url !== 'https://old.example/2018'));

    // 1-hop graph expansion: start with commentaryRec + claim_a only -> should promote primaryRec AND claim_b!
    const seedHits = wrapped.filter((h) => h.chunk.url === 'https://blog.example/commentary');
    const expanded = expandHitsWithGraph(seedHits, {
        allChunks,
        evidenceLinks: [{
            source_claim_id: 'claim_a',
            target_claim_id: 'claim_b',
            relationship: 'contradicts',
            target_snapshot: { text: claimB.text, url: claimB.source_url }
        }],
        articlesByUrl: {
            'https://primary.example/h41-filing': primaryRec
        }
    });

    const promotedClaim = expanded.find((h) => h.chunk.claimId === 'claim_b');
    assert.ok(promotedClaim, 'contradicting counterpart claim should be promoted');
    assert.equal(promotedClaim.graphCompanion, true);
    assert.equal(promotedClaim.graphReason, 'contradicts');

    const promotedPrimary = expanded.find((h) => h.chunk.url === 'https://primary.example/h41-filing' && h.chunk.kind === 'article');
    assert.ok(promotedPrimary, 'locally archived primary-record outbound target should be promoted');
    assert.equal(promotedPrimary.graphReason, 'primary-source');

    // Enriched embedding text includes sourceType, year, and beats
    const embTxt = cleanChunkForEmbedding('Body text', {
        title: 'Doc', sourceType: 'primary-record', beats: ['monetary-policy'], publishedYear: '2025', entityNames: ['Federal Reserve']
    });
    assert.ok(embTxt.includes('Type: primary-record'));
    assert.ok(embTxt.includes('Year: 2025'));
    assert.ok(embTxt.includes('Topics: monetary-policy'));
    assert.ok(embTxt.includes('Entities: Federal Reserve'));

    await clearRagIndex();
});

test('memory hygiene: streaming syncRagIndex (articleKeys + getArticleByKey), fingerprint-only loader, prefix loader, and cursor top-K vector search', async () => {
    _resetRagDbForTests();
    await clearRagIndex();

    const storeByKey = new Map([
        ['k1', { url: 'https://stream.test/1', urlHash: 'k1', articleHash: 'h1', article: { title: 'Doc 1', markdown: 'Alpha solar grid resilience report.' } }],
        ['k2', { url: 'https://stream.test/2', urlHash: 'k2', articleHash: 'h2', article: { title: 'Doc 2', markdown: 'Beta maritime shipping corridor analysis.' } }],
        ['k3', { url: 'https://stream.test/3', urlHash: 'k3', articleHash: 'h3', article: { title: 'Doc 3', markdown: 'Gamma semiconductor foundry capacity.' } }]
    ]);
    let hydratedCount = 0;

    const res = await syncRagIndex({
        articleKeys: [...storeByKey.keys()],
        getArticleByKey: async (key) => {
            hydratedCount += 1;
            return storeByKey.get(key) || null;
        },
        questions: [{
            id: 'q1',
            verbatim: 'What limits semiconductor foundry capacity?',
            canonical_question: 'What limits semiconductor foundry capacity?',
            source_url: 'https://stream.test/3'
        }]
    });
    assert.equal(hydratedCount, 3, 'every article hydrated lazily one at a time');
    assert.equal(res.totalDocs, 4);

    const chunks = await listAllRagChunks();
    const chunksById = new Map(chunks.map((c) => [c.chunkId, c]));
    const c1 = chunks.find((c) => c.docId === 'article:k1');
    const c2 = chunks.find((c) => c.docId === 'article:k2');
    const c3 = chunks.find((c) => c.docId === 'article:k3');
    const cq = chunks.find((c) => c.docId === 'question:q1');
    assert.ok(c1 && c2 && c3 && cq);

    const modelKey = 'openai:text-embedding-3-small:512';
    await putRagVectors([
        { chunkId: c1.chunkId, docId: c1.docId, embedModel: modelKey, provider: 'openai', dims: 3, vector: new Float32Array([1, 0, 0]), fingerprint: c1.fingerprint },
        { chunkId: c2.chunkId, docId: c2.docId, embedModel: modelKey, provider: 'openai', dims: 3, vector: new Float32Array([0.6, 0.8, 0]), fingerprint: c2.fingerprint },
        { chunkId: c3.chunkId, docId: c3.docId, embedModel: modelKey, provider: 'openai', dims: 3, vector: new Float32Array([0, 0, 1]), fingerprint: c3.fingerprint },
        { chunkId: cq.chunkId, docId: cq.docId, embedModel: modelKey, provider: 'openai', dims: 3, vector: new Float32Array([0, 0.2, 0.98]), fingerprint: cq.fingerprint }
    ]);

    const fps = await loadVectorFingerprintsForModel(modelKey);
    assert.equal(fps.size, 4);
    assert.equal(fps.get(c1.chunkId), c1.fingerprint);
    assert.equal(typeof fps.get(c1.chunkId), 'string');

    const qOnly = await loadVectorsForPrefix(modelKey, 'question');
    assert.equal(qOnly.size, 1);
    assert.ok(qOnly.has(cq.chunkId));
    assert.equal(qOnly.has(c1.chunkId), false);

    const queryVec = normalizeVector([0.95, 0.31, 0]);
    const streamed = await rankVectorsFromStore(queryVec, modelKey, chunksById, { minScore: 0.2, limit: 2 });
    const full = rankByVector(queryVec, chunks, (await loadVectorsForModel(modelKey)).vectors, 0.2).slice(0, 2);
    assert.equal(streamed.vectorCount, 4);
    assert.deepEqual(streamed.hits.map((h) => h.chunk.chunkId), full.map((h) => h.chunk.chunkId));
    assert.equal(streamed.hits.length, 2);
    assert.equal(streamed.hits[0].chunk.chunkId, c1.chunkId);

    await clearRagIndex();
});
