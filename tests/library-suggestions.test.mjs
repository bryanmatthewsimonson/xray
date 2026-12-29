import test from 'node:test';
import assert from 'node:assert/strict';
import 'fake-indexeddb/auto';

globalThis.chrome = { storage: { local: { get(_key, cb) { cb({}); } } } };
const { rankSuggestions, suggestClaims } = await import('../src/library/claim-suggestions.js');
const { claimContext } = await import('../src/shared/claim-candidates.js');
const { deviceRows, publications } = await import('../src/library/browse-model.js');
const { listAllRagChunks, putRagVectors, syncRagIndex } = await import('../src/shared/rag/index-store.js');

const row = (id, text, extra = {}) => ({
    item: { claimId: 'claim_' + String(id).padStart(16, '0'), text, ...extra },
    entry: { url: 'https://example.test/' + id }
});
const seed = { ...row(1, 'The agency approved the bridge design.').item,
    url: 'https://example.test/1', speaker: 'A. Smith' };

test('a first comparison can surface a negation or opposing verb without a typed query or a verdict', () => {
    const negative = row(2, 'The agency never approved the bridge design.', { speaker: 'A. Smith' });
    const opposite = row(3, 'The agency rejected the bridge design.');
    const related = row(4, 'Funds were released.', { quote: 'Funds for the bridge design were released.' });
    const unrelated = row(5, 'The agency issued a new press pass.');
    const items = rankSuggestions(seed, [unrelated, related, opposite, negative]);
    assert.equal(items.length, 3);
    assert.equal(items[0].item.claimId, negative.item.claimId);
    assert.equal(items[0].cue, 'Negation in one claim');
    assert.equal(items[1].cue, 'Contrasting terms');
    assert.match(items[2].reason.join(' '), /Shared words/);
    assert.ok(items.every(i => !i.relationship && !i.linked));
    assert.doesNotMatch(JSON.stringify(items), /contradicts|walks-back|updates/);
});

test('short directional statements and changes in certainty surface without assigning intent', () => {
    const [short] = rankSuggestions({ text: 'Exports rose.' }, [row(2, 'Exports fell.')]);
    assert.equal(short.cue, 'Contrasting terms');
    const [hedged] = rankSuggestions({ text: 'The commission will release the report.' },
        [row(3, 'The commission might release the report.')]);
    assert.equal(hedged.cue, 'Different certainty wording');
    const [same] = rankSuggestions({ text: 'Exports rose and then fell.' }, [row(4, 'Exports rose and then fell.')]);
    assert.equal(same.cue, '');
});

test('number formatting and an added year do not imply a changed count', () => {
    const base = { ...seed, text: 'Eight bridges were repaired.' };
    const [same] = rankSuggestions(base, [row(2, 'In 2024, 8 bridges were repaired.')]);
    assert.equal(same.cue, '');
    const [change] = rankSuggestions(base, [row(3, 'In 2025, 10 bridges were repaired.')]);
    assert.equal(change.cue, 'Figures differ · eight / 10');
    const [year] = rankSuggestions({ ...base, text: 'Bridges were repaired in 2024.' },
        [row(4, 'Bridges were repaired in 2025.')]);
    assert.equal(year.cue, 'Years differ · 2024 / 2025');
});

test('name matching rejects anonymous diarization labels and respects resolved identities and case boundaries', () => {
    const candidate = row(2, 'A distant topic.', { speaker: 'Speaker 1' });
    assert.deepEqual(rankSuggestions({ ...seed, speaker: 'Speaker 1' }, [candidate]), []);
    const entities = {
        a: { id: 'a', name: 'A. Smith', canonical_id: 'b' }, b: { id: 'b', name: 'Ann Smith' },
        c: { id: 'c', name: 'Traffic', type: 'case' }, d: { id: 'd', name: 'West Bridge', type: 'place' }
    };
    const context = claimContext({ source: 'a', about: ['c', 'd'] }, entities);
    assert.deepEqual(context, { speakerId: 'b', subjects: ['West Bridge'] });
    const ranked = rankSuggestions({ ...seed, ...context }, [
        row(3, 'They delayed opening.', { speaker: 'Ann Smith', speakerId: 'b' }),
        row(4, 'Dogs are popular.', { speaker: seed.speaker, speakerId: 'different' }),
        row(5, 'The spans are short.', { subjects: ['West Bridge'] })
    ]);
    assert.equal(ranked.length, 2);
    assert.equal(ranked.filter(r => r.speaker).length, 1);
    assert.equal(ranked.find(r => r.speaker).item.speaker, 'Ann Smith');
    assert.ok(ranked.some(r => r.reason.includes('About West Bridge')));
});

test('new leads from different sources precede repeats and existing connections are labeled from either direction', async () => {
    const a = row(2, seed.text);
    const b = { ...row(3, seed.text), entry: a.entry };
    const c = row(4, 'The bridge design cost $100.');
    const ranked = rankSuggestions(seed, [a, b, c]);
    assert.deepEqual(ranked.map(r => r.entry.url), [a.entry.url, c.entry.url, b.entry.url]);
    const coord = '30040:' + 'e'.repeat(64) + ':';
    const old = { ...seed, claimId: coord + 'first' };
    const linked = row(6, 'A different wording.', { claimId: coord + 'second' });
    for (const [source, target] of [[old, linked.item], [linked.item, old]]) {
        const event = { kind: 30055, tags: [['a', source.claimId, '', 'source'],
            ['a', target.claimId, '', 'target'], ['relationship', 'contradicts']] };
        const results = await suggestClaims(old, [linked, a], [event]);
        assert.equal(results[0].item.claimId, a.item.claimId);
        assert.equal(results[1].linked, 'Contradicts');
    }
});

test('cached vectors recover paraphrases without lexical overlap and ignore mixed models, changed quotes and stale fingerprints', async () => {
    const a = row(1, seed.text);
    const b = row(2, 'Officials endorsed plans for a new crossing.');
    const c = row(3, 'Officials greenlit a viaduct.');
    const d = row(4, 'Authorities accepted it.');
    assert.deepEqual(rankSuggestions(seed, [b, c, d]), []);
    const claims = [a, b, c, d].map(({ item, entry }) => ({
        id: item.claimId, text: item.text, source_url: entry.url
    }));
    await syncRagIndex({ claims });
    const chunks = await listAllRagChunks();
    await putRagVectors(chunks.map(chunk => ({
        ...chunk, embedModel: chunk.claimId === c.item.claimId ? 'different' : 'model',
        vector: [1, 0], fingerprint: chunk.claimId === d.item.claimId ? 'old' : chunk.fingerprint
    })));
    const ranked = await suggestClaims(seed, [b, c, d], []);
    assert.equal(ranked.length, 1);
    assert.equal(ranked[0].item.claimId, b.item.claimId);
    assert.ok(ranked[0].reason.includes('Similar meaning'));
    const draft = { ...seed, draft: true, claimId: 'claim_0000000000000099', url: 'https://elsewhere.test/' };
    const suggestions = await suggestClaims(draft, [a, b, c, d], []);
    assert.ok(suggestions.find(hit => hit.item.claimId === b.item.claimId)?.reason.includes('Similar meaning'));
    assert.equal((await suggestClaims({ ...draft, quote: 'Changed input' }, [a, b], [])).length, 1);
    assert.deepEqual(await suggestClaims({ ...seed, quote: 'Updated quote' }, [b], []), []);
});

test('source chronology never substitutes relay publication time or capture time for missing publisher dates', () => {
    const pubkey = 'f'.repeat(64);
    const event = { id: 'copy', kind: 30023, created_at: 1700000000, pubkey,
        content: '---\n**Source**: [Title](https://example.test/1)\n**Archived**: November 14, 2023\n---\n\nBody',
        tags: [['client', 'xray'], ['r', seed.url], ['d', 'copy'], ['published_at', '1700000000']] };
    assert.equal(publications([event], [], [pubkey])[0].sourceTime, 0);
    event.content = event.content.replace('**Archived**', '**Published**');
    assert.equal(publications([event], [], [pubkey])[0].sourceTime, 1700000000);
    const cached = { url: seed.url, cachedAt: 1700000000, article: { content: 'body' } };
    assert.equal(deviceRows([cached])[0].sourceTime, 0);
    cached.article.publishedAt = 1500000000000;
    assert.equal(deviceRows([cached])[0].sourceTime, 1500000000);
});
