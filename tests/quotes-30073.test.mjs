// Unit tests for Phase 2 — Standalone Attributed Quotes (`kind 30073`):
//   - src/shared/quote-model.js
//   - src/shared/atom-builders.js (buildQuoteEvent / parseQuoteEvent)
//   - src/shared/rag/quote-extract.js (deterministic scan, Jev classifier, LLM grounder)
//   - src/shared/rag/chunker.js (chunkQuoteRecord) + index-store.js
//   - src/background/rag-handlers.js (`xray:rag:detect` mode='quotes')

import { test } from 'node:test';
import assert from 'node:assert/strict';

await import('fake-indexeddb/auto');

let _store = {};
const EXT_ORIGIN = 'chrome-extension://xray-test-id/';
globalThis.fetch = () => { throw new Error('TRIPWIRE: quotes-30073 test reached live network'); };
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

const { QuoteModel, generateQuoteId } = await import('../src/shared/quote-model.js');
const { KIND_QUOTE, buildQuoteEvent, parseQuoteEvent } = await import('../src/shared/atom-builders.js');
const {
    extractQuoteCandidates,
    buildJevQuoteDetectRequest,
    interpretJevQuoteDetect,
    validateAndGroundExtractedQuotes
} = await import('../src/shared/rag/quote-extract.js');
const { chunkQuoteRecord } = await import('../src/shared/rag/chunker.js');
const { rankByBm25 } = await import('../src/shared/rag/retrieval.js');
const { syncRagIndex, listAllRagChunks, clearRagIndex, _resetRagDbForTests } = await import('../src/shared/rag/index-store.js');
const { JEV_KEY_STORAGE } = await import('../src/shared/jev-config.js');
const { runRagDetect, respondRag } = await import('../src/background/rag-handlers.js');

function resetStorage(seed = {}) {
    _store = { ...seed };
}

test('QuoteModel CRUD: deterministic idempotency, immutable verbatim/url on update, and publish stamp', async () => {
    resetStorage();
    const q1 = await QuoteModel.create({
        verbatim: 'We will never introduce backdoors into client encryption.',
        speaker: 'Jane Doe',
        cited_by: 'Tech Daily',
        attribution_chain: 'reported_secondary',
        quote_function: 'commitment_promise',
        context_note: 'Spoken at annual security summit.',
        source_url: 'https://Example.COM/article?utm_source=x',
        source_title: 'Security Summit Coverage'
    });
    assert.match(q1.id, /^quote_[0-9a-f]{16}$/);
    assert.equal(q1.source_url, 'https://example.com/article');
    assert.equal(q1.verified_against_primary, 'unverified_secondary');

    // Idempotent duplicate create returns same id
    const qDup = await QuoteModel.create({
        verbatim: '  We will never   introduce backdoors into client encryption. ',
        source_url: 'https://example.com/article'
    });
    assert.equal(qDup.id, q1.id);

    // Update mutates metadata while keeping id & verbatim immutable
    const updated = await QuoteModel.update(q1.id, {
        verbatim: 'Attempted tamper',
        requires_context: true,
        normalized_summary: 'CEO pledged zero encryption backdoors.'
    });
    assert.equal(updated.verbatim, q1.verbatim);
    assert.equal(updated.requires_context, true);
    assert.equal(updated.normalized_summary, 'CEO pledged zero encryption backdoors.');

    const stamped = await QuoteModel.markPublished(q1.id, 'a'.repeat(64), 'b'.repeat(64));
    assert.equal(stamped.publishedEventId, 'a'.repeat(64));
    assert.deepEqual(stamped.publishedPubkeys, ['b'.repeat(64)]);

    const forUrl = await QuoteModel.getForUrl('https://example.com/article');
    assert.equal(forUrl.length, 1);
    assert.equal(await QuoteModel.delete(q1.id), true);
    assert.equal((await QuoteModel.list()).length, 0);
});

test('buildQuoteEvent and parseQuoteEvent round-trip kind 30073 with chain-of-custody tags', async () => {
    const id = await generateQuoteId('https://example.com/interview', 'The ledger was reconciled twice.');
    const speakerPk = '1'.repeat(64);
    const userPk = '2'.repeat(64);
    const artHash = '3'.repeat(64);
    const blossomHash = '4'.repeat(64);

    const ev = buildQuoteEvent({
        id,
        verbatim: 'The ledger was reconciled twice.',
        speaker: 'CFO',
        speaker_entity_id: 'ent_cfo',
        cited_by: 'Host',
        attribution_chain: 'nested_citation',
        quote_function: 'admission',
        verified_against_primary: 'corroborated_primary',
        original_source_url: 'https://primary.example/filing',
        spoken_at: '2025-Q3',
        requires_context: true,
        context_note: 'In response to auditor inquiry.',
        normalized_summary: 'CFO acknowledged two reconciliations.',
        about: ['ent_cfo'],
        source_url: 'https://example.com/interview',
        source_title: 'Podcast Interview',
        article_hash: artHash,
        blossom_sha256: blossomHash,
        anchor: { start: 10, end: 42, selector: [{ type: 'FragmentSelector', value: 't=95,102' }] },
        suggested_by: 'llm:claude-sonnet-4-6'
    }, {
        userPubkey: userPk,
        entitiesById: { ent_cfo: { id: 'ent_cfo', name: 'CFO', keypair: { pubkey: speakerPk } } },
        createdAt: 1700000000
    });

    assert.equal(ev.kind, KIND_QUOTE);
    assert.equal(ev.kind, 30073);
    assert.equal(ev.pubkey, userPk);

    const parsed = parseQuoteEvent({ ...ev, id: '5'.repeat(64) });
    assert.ok(parsed);
    assert.equal(parsed.id, id);
    assert.equal(parsed.verbatim, 'The ledger was reconciled twice.');
    assert.equal(parsed.speaker, 'CFO');
    assert.equal(parsed.speakerPubkey, speakerPk);
    assert.equal(parsed.cited_by, 'Host');
    assert.equal(parsed.attribution_chain, 'nested_citation');
    assert.equal(parsed.quote_function, 'admission');
    assert.equal(parsed.verified_against_primary, 'corroborated_primary');
    assert.equal(parsed.original_source_url, 'https://primary.example/filing');
    assert.equal(parsed.blossom_sha256, blossomHash);
    assert.equal(parsed.requires_context, true);
    assert.equal(parsed.suggested_by, 'llm:claude-sonnet-4-6');

    assert.throws(() => buildQuoteEvent({ id: 'q', verbatim: 'hi', source_url: 'https://x.test', attribution_chain: 'bogus' }));
    assert.equal(parseQuoteEvent({ kind: 30040, tags: [], content: '{}' }), null);
});

test('extractQuoteCandidates, Jev classifier, and LLM grounder enforce verbatim grounding and drop fabricated quotes', () => {
    const body = [
        '## Interview',
        '',
        '> "We cut inspection intervals in half to ship before the holiday deadline," the engineer admitted.',
        '',
        '**Host:** [03:10](https://youtu.be/abc?t=190) Did leadership sign off on that risk?',
        '',
        '**Dr. Vance:** [03:20](https://youtu.be/abc?t=200) Yes, the executive committee approved the shortened inspection schedule in writing.'
    ].join('\n');

    const cands = extractQuoteCandidates({ title: 'Factory Probe' }, body);
    assert.ok(cands.length >= 2);
    const req = buildJevQuoteDetectRequest({ title: 'Factory Probe', author: 'Host' }, cands);
    assert.ok(req);
    assert.equal(req.questions.q1_notable.type, 'noul');
    assert.equal(req.questions.q1_fn.type, 'choice');

    const detected = interpretJevQuoteDetect({
        q1_notable: { answer: 'yes', probabilities: { yes: 0.92 } },
        q1_fn: { choice: 'admission' },
        q1_chain: { choice: 'reported_secondary' },
        q1_ctx: { answer: 'yes', probabilities: { yes: 0.8 } },
        q2_notable: { answer: 'no', probabilities: { yes: 0.1 } }
    }, req.candidates);
    assert.equal(detected.length, 1);
    assert.equal(detected[0].quote_function, 'admission');
    assert.equal(detected[0].requires_context, true);

    const grounded = validateAndGroundExtractedQuotes({
        quotes: [
            {
                verbatim: 'Yes, the executive committee approved the shortened inspection schedule in writing.',
                speaker: 'Dr. Vance',
                cited_by: 'Host',
                attribution_chain: 'firsthand_direct',
                quote_function: 'admission',
                context_note: 'Confirming leadership approval during interview.',
                normalized_summary: 'Vance confirmed executives signed off on reduced inspections in writing.'
            },
            {
                verbatim: 'This quote was completely hallucinated by the model.',
                speaker: 'Dr. Vance',
                attribution_chain: 'firsthand_direct',
                quote_function: 'aphorism'
            }
        ]
    }, body, {
        article: { mediaArchive: [{ mime: 'video/mp4', sha256: 'a'.repeat(64) }] },
        model: 'claude-sonnet-4-6'
    });

    assert.equal(grounded.ok, true);
    assert.equal(grounded.quotes.length, 1);
    assert.equal(grounded.dropped, 1);
    assert.equal(grounded.quotes[0].verified_against_primary, 'direct_recording');
    assert.equal(grounded.quotes[0].suggested_by, 'llm:claude-sonnet-4-6');
    const frag = grounded.quotes[0].anchor.selector.find((s) => s.type === 'FragmentSelector');
    assert.equal(frag.value, 't=200');
});

test('runRagDetect (mode=quotes) respects sender boundary and Jev gate, and chunkQuoteRecord indexes quotes into RAG', async () => {
    resetStorage({ 'xray:flags': { jevAssist: true }, [JEV_KEY_STORAGE]: 'jv_test' });

    let refused = null;
    assert.equal(respondRag('detect', { mode: 'quotes' }, (r) => { refused = r; }, { url: 'https://evil.example/' }), false);
    assert.equal(refused.ok, false);

    const det = await runRagDetect({
        mode: 'quotes',
        article: { title: 'Hearing' },
        bodyText: '> "The reserve ratio was never audited independently before launch."'
    }, {
        fetchFn: async () => ({
            ok: true,
            status: 200,
            json: async () => ({
                model: 'jev-1.14',
                answers: {
                    q1_notable: { answer: 'yes', probabilities: { yes: 0.95 } },
                    q1_fn: { choice: 'admission' },
                    q1_chain: { choice: 'reported_secondary' },
                    q1_ctx: { answer: 'no', probabilities: { yes: 0.1 } }
                }
            })
        })
    });
    assert.equal(det.ok, true);
    assert.equal(det.detected.length, 1);
    assert.equal(det.detected[0].quote_function, 'admission');

    // RAG chunking & search across both verbatim and normalized_summary
    const qRec = {
        id: 'quote_1234567890abcdef',
        verbatim: 'We crossed the Rubicon on leverage back in April.',
        normalized_summary: 'Executive admitted taking an irreversible debt risk in April.',
        speaker: 'CEO',
        cited_by: 'Financial Press',
        attribution_chain: 'reported_secondary',
        quote_function: 'admission',
        source_url: 'https://example.com/finance',
        source_title: 'Leverage Report',
        anchor: { selector: [{ type: 'FragmentSelector', value: 't=45,60' }] }
    };
    const chunked = chunkQuoteRecord(qRec);
    assert.equal(chunked.doc.kind, 'quote');
    assert.equal(chunked.chunks[0].startSec, 45);
    assert.equal(chunked.chunks[0].endSec, 60);

    _resetRagDbForTests();
    await clearRagIndex();
    const sync = await syncRagIndex({ quotes: { [qRec.id]: qRec } });
    assert.equal(sync.byKind.quote, 1);
    const chunks = await listAllRagChunks();
    const hits = rankByBm25('irreversible debt risk', chunks);
    assert.equal(hits.length, 1, 'normalized_summary lets RAG find idiomatic quotes semantically/lexically');
    assert.equal(hits[0].chunk.kind, 'quote');
    await clearRagIndex();
});
