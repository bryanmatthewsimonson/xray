import { after, test } from 'node:test';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { URL } from 'node:url';
import { WebSocket } from 'ws';
import { readIndex } from './sdk-index.mjs';
import { buildEvent, canonicalArticleHash, resolveAnchor, stripMetadataHeader } from '../packages/core/dist/index.js';
import { generateClaimId } from '../src/shared/claim-model.js';
import { generateQuestionId } from '../src/shared/question-model.js';
import { generateQuoteId } from '../src/shared/quote-model.js';
import { TV1, TV2, FIXED_TIME_S, signWith } from '../tests/tools/fixture-keys.mjs';
import '../packages/indexer/build.mjs';

const { listen } = await import('../packages/indexer/server.mjs');
const { Store } = await import('../packages/indexer/store.mjs');
const files = ['web-evidence', 'judgments', 'audits'];
const tiers = [
    ['capture-article', 'claim', 'relationship', 'dependency', 'entity-record', 'platform-account'],
    ['assessment', 'forensic-finding', 'verdict', 'integrity-finding', 'assessment-mirror',
        'forensic-mirror', 'verdict-mirror', 'question', 'quote'],
    ['module-result', 'aggregate-audit', 'prediction-entry', 'prediction-resolution', 'audit-dispute']
];
const read = name => readFileSync(new URL(name, import.meta.url), 'utf8');
const registry = JSON.parse(read('../wire/kinds.json'));
const { cases } = JSON.parse(read('./v1/wire-fixtures.json'));
const events = cases.map(c => c.args[0]);
const fixture = shape => cases.find(c => c.id === 'wire.' + registry.find(r => Object.hasOwn(r.emitters || {}, shape)).kind + '-' + shape).args[0];
const dir = mkdtempSync(join(tmpdir(), 'xray-nips-'));
after(() => rmSync(dir, { recursive: true, force: true }));
const binary = join(dir, 'go-index');
execFileSync('go', ['build', '-mod=readonly', '-o', binary, '.'], { cwd: new URL('./go-index/', import.meta.url) });

async function compare(input, options = {}) {
    const args = Object.entries(options).flatMap(([k, v]) => ['--' + k, v]);
    const other = JSON.parse(execFileSync(binary, args, { input: JSON.stringify(input), maxBuffer: 12 << 20 }));
    const core = await readIndex(input, options);
    assert.deepEqual(other, core);
    return core;
}

test('all signed vectors yield the expected records, tiers and rejection count', async () => {
    const { records, rejected } = await compare({ events });
    assert.equal(rejected, cases.filter(c => !c.expected).length);
    assert.equal(records.length, tiers.flat().length);
    for (const [i, shapes] of tiers.entries()) {
        const one = await compare({ events }, { tier: String(i + 1) });
        assert.deepEqual(one.records, records.filter(r => r.tier === i + 1));
        assert.deepEqual(one.records.map(r => r.shape).sort(), [...shapes].sort());
        for (const record of one.records) assert.deepEqual(record.event, fixture(record.shape));
    }
});

test('every draft links its live registered shapes and only its own signed vectors', () => {
    for (const [i, shapes] of tiers.entries()) {
        const doc = read('../docs/nips/' + files[i] + '.md');
        const wanted = shapes.map(shape => {
            const row = registry.find(r => Object.hasOwn(r.emitters || {}, shape));
            assert.ok(['active', 'gated'].includes(row.status));
            const id = row.kind + '-' + shape;
            assert.deepEqual(JSON.parse(read('../tests/fixtures/wire/' + id + '.json')).event, fixture(shape));
            return id;
        });
        const linked = [...doc.matchAll(/\(\.\.\/\.\.\/tests\/fixtures\/wire\/([a-z0-9-]+)\.json\)/g)].map(m => m[1]);
        assert.deepEqual(linked.sort(), wanted.sort());
        for (const [, path] of doc.matchAll(/\]\((\.\.?\/[^)#]+)(?:#[^)]*)?\)/g)) read('../docs/nips/' + path);
    }
});

const signed = (kind, tags, content, created_at = FIXED_TIME_S, key = TV1) => signWith({ kind, tags, content, created_at }, key);

test('derive live passage addresses and resolve the verbatim evidence against one verified capture', async () => {
    const url = 'https://example.org/decision', verbatim = 'The vote  was postponed.', ask = 'When is the next vote?';
    const body = '# Minutes\n\n' + verbatim + '\n\n' + ask;
    const hash = await canonicalArticleHash(body);
    const emit = async (name, input) => signWith(await buildEvent(name, {
        ...input, userPubkey: TV1.pubkey, createdAt: FIXED_TIME_S
    }), TV1);
    const batch = [await emit('capture-article', { article: { url, title: 'Minutes', content: body } })];
    for (const [shape, generate, text] of [['claim', generateClaimId, verbatim], ['question', generateQuestionId, ask], ['quote', generateQuoteId, verbatim]]) {
        const id = await generate(url, text);
        const normalized = text.trim().replace(/\s+/g, ' ').toLowerCase();
        assert.equal(id, shape + '_' + createHash('sha256').update(url + '|' + normalized).digest('hex').slice(0, 16));
        const atom = { id, source_url: url, article_hash: hash, verbatim: text, anchor: [{ type: 'TextQuoteSelector', exact: text }] };
        if (shape === 'claim') Object.assign(atom, { text, quote: text });
        if (shape === 'question') atom.canonical_question = text;
        batch.push(await emit(shape, { [shape]: atom, articleUrl: url }));
    }
    const { records } = await compare({ events: batch }, { tag: 'x=' + hash });
    assert.equal(records.length, 4);
    const get = name => records.find(r => r.shape === name).event;
    const markdown = stripMetadataHeader(get('capture-article').content);
    assert.equal(await canonicalArticleHash(markdown), hash);
    const anchor = JSON.parse(get('claim').tags.find(t => t[0] === 'anchor')[1]);
    const { range } = resolveAnchor(markdown, anchor);
    assert.equal(markdown.slice(range.start, range.end), verbatim);
    assert.equal(JSON.parse(get('quote').content).verbatim, verbatim);
});

test('labels can stand alone and topics do not change module identity', async () => {
    const assessment = fixture('assessment'), run = fixture('module-result');
    const label = await signed(30054, assessment.tags.filter(t => t[0] !== 'stance'), assessment.content);
    const topic = await signed(30056, [['t', 'region'], ...run.tags], run.content);
    assert.equal((await compare({ events: [label, topic] })).records.length, 2);
});

test('valid signatures on unrelated kinds, automation, ambiguous addresses and invalid evidence do not confer profile membership', async () => {
    const pub = await signed(30040, [['d', 'book'], ['title', 'Contents'], ['a', '30041:' + TV1.pubkey + ':chapter']], '{}');
    const release = await signed(30063, [['d', 'release'], ['i', 'app'], ['version', '1.0'], ['c', 'stable'],
        ['f', 'linux'], ['e', pub.id]], 'Release notes');
    const capture = fixture('capture-article'), claim = fixture('claim'), resolution = fixture('prediction-resolution');
    const verdict = fixture('verdict');
    const mixed = [
        await signed(30040, [...claim.tags, ['a', '30023:' + TV1.pubkey + ':note'], ['a', '30041:' + TV1.pubkey + ':chapter']], claim.content),
        await signed(30063, [...verdict.tags, ['version', '1.0']], verdict.content)
    ];
    assert.deepEqual(await compare({ events: mixed }), { rejected: 0, records: [] });
    const rows = [pub, release,
        await signed(30023, capture.tags, capture.content + '!'),
        await signed(30040, [...claim.tags, ['t', 'bridge:science-integrity']], claim.content),
        await signed(30040, [...claim.tags, ['d', 'duplicate']], claim.content),
        await signed(30059, resolution.tags.filter(t => t[0] !== 'evidence'), resolution.content)];
    assert.deepEqual(await compare({ events: rows }), { rejected: 0, records: [] });
    const withoutLimits = await signed(30063, verdict.tags.filter(t => t[0] !== 'caveat'), verdict.content);
    assert.deepEqual(await compare({ events: [withoutLimits] }), { rejected: 0, records: [] });
});

test('both readers recognize a withdrawal and reject conflicting or unsupported filings', async () => {
    const open = fixture('audit-dispute');
    const change = (tag, value) => open.tags.map(t => t[0] === tag ? [tag, value] : t);
    const withdrawn = await signed(30061, change('status', 'withdrawn'), open.content, open.created_at + 1);
    const index = await compare({ events: [withdrawn, open] });
    assert.deepEqual(index.records.map(r => r.event.id), [withdrawn.id]);
    for (const tags of [change('status', 'upheld'), change('target-kind', 'claim'),
        change('d', 'dispute:0000000000000000'), open.tags.filter(t => t[0] !== 'evidence'),
        [...open.tags, ['a', '30040:' + TV1.pubkey + ':other', '', 'target']],
        [...open.tags, ['e', 'wrong', '', 'target']], [...open.tags, ['auditor', 'human', TV2.pubkey]]]) {
        const invalid = await signed(30061, tags, open.content);
        assert.deepEqual((await compare({ events: [invalid] })).records, []);
    }
});

test('exact tag lookups resolve signed replacements before filtering and keep signers separate', async () => {
    const row = fixture('claim');
    const old = await signed(30040, [...row.tags, ['t', 'old']], row.content, 1);
    const newer = await signed(30040, row.tags, row.content, 2);
    const peer = await signed(30040, row.tags, row.content, 2, TV2);
    const tie = await signed(30040, [...row.tags, ['t', '<&>\\u2028\u2028\u2029']], row.content, 2);
    const fake = { ...newer, created_at: 3 };
    const batch = [fake, old, { ...newer, unsigned: true }, tie, peer, peer];
    const index = await compare({ events: batch });
    assert.deepEqual(index, await compare({ events: [...batch].reverse() }));
    assert.equal(index.rejected, 1);
    assert.deepEqual(index.records.map(r => r.event.id), [[newer.id, tie.id].sort()[0], peer.id].sort());
    assert.deepEqual((await compare({ events: batch }, { tag: 't=old' })).records, []);
    assert.equal((await compare({ events: batch }, { tag: 'i=https://example.com/story' })).records.length, 2);
    assert.deepEqual((await compare({ events: [tie] })).records[0].event, tie);
});

test('the NIP-01 relay stores and returns all three independent subsets', { timeout: 20000 }, async () => {
    const store = new Store(':memory:');
    const app = await listen(store, { publish: true });
    const socket = new WebSocket('ws://127.0.0.1:' + app.port);
    try {
        await once(socket, 'open');
        const messages = [];
        socket.on('message', bytes => messages.push(JSON.parse(bytes.toString())));
        async function receive() {
            if (!messages.length) await once(socket, 'message');
            return messages.shift();
        }
        for (const shape of tiers.flat()) {
            const ev = fixture(shape);
            socket.send(JSON.stringify(['EVENT', ev]));
            assert.deepEqual((await receive()).slice(0, 3), ['OK', ev.id, true]);
        }
        for (const [i, shapes] of tiers.entries()) {
            const kinds = [...new Set(shapes.map(shape => fixture(shape).kind))];
            const sub = 'tier-' + i, batch = [];
            socket.send(JSON.stringify(['REQ', sub, { kinds, limit: 50 }]));
            while (true) {
                const [type, id, event] = await receive();
                assert.equal(id, sub);
                if (type === 'EOSE') break;
                assert.equal(type, 'EVENT');
                batch.push(event);
            }
            socket.send(JSON.stringify(['CLOSE', sub]));
            const result = await compare({ events: batch });
            assert.equal(result.rejected, 0);
            assert.deepEqual(result.records.map(r => r.shape).sort(), [...shapes].sort());
        }
    } finally {
        socket.terminate();
        await app.close();
        store.close();
    }
});
