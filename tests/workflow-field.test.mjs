import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import { WebSocket } from 'ws';
import { verifyBundle } from '../packages/core/index.js';
import { Crypto } from '../src/shared/crypto.js';
import { readAddress } from '../src/shared/context/lens-links.js';
import { citation } from '../packages/workflows/sync.mjs';
import { TV1, TV2, TV3 } from './tools/fixture-keys.mjs';
import { fixtures } from '../tools/field/fixtures.mjs';
import { coverage, groups, matchesSelection, record, report, restore } from '../tools/field/report.mjs';
import '../packages/indexer/build.mjs';

const { listen } = await import('../tools/field/serve.mjs');
const kit = { ...await fixtures(), revision: 'local-test' };
const row = { app: 'Logseq', task: 'selection', outcome: 'pass', version: 'test-1', platform: 'Linux',
    date: '2025-01-01', evidence: 'Selection included exactly three expected fields.' };

test('field kit: real Workflows records and links are repeatable and never expose signing material', async () => {
    const second = await fixtures();
    assert.deepEqual(kit.records, second.records);
    const { events, rejected } = await verifyBundle(kit.records.map(r => r.event));
    assert.equal(rejected, 0);
    assert.deepEqual(events.map(e => e.kind), [30023, 30040, 30073, 1, 30054, 1985]);
    for (const { event, uri } of kit.records) {
        assert.ok(uri.startsWith('nostr:'));
        if ([30023, 30040, 30073].includes(event.kind)) {
            const ref = readAddress(uri.slice(6));
            assert.equal(ref.kind, event.kind);
            assert.equal(ref.pubkey, event.pubkey);
            assert.equal(ref.d, event.tags.find(t => t[0] === 'd')[1]);
        } else {
            assert.equal(Crypto.bytesToHex(Crypto.decodeBech32('note', uri.slice(6))), event.id);
        }
        assert.equal(event.pubkey, TV1.pubkey);
    }
    assert.equal(await citation(kit.receipt, kit.url), kit.citation);
    await assert.rejects(citation(kit.tampered, kit.url));
    for (const key of [TV1, TV2, TV3]) {
        assert.ok(!JSON.stringify(kit).includes(key.privateKey) && !JSON.stringify(kit).includes(key.nsec));
    }
});

test('field kit: reject accidental extra data, invalid JSON and source drift', () => {
    const { title, url, content } = kit;
    assert.ok(matchesSelection(JSON.stringify({ url, content, title }), kit.selection));
    for (const change of [{ content: 'edited' }, { title: null }, { sibling: 'private' }, { url: url + '2' }]) {
        assert.equal(matchesSelection(JSON.stringify({ title, url, content, ...change }), kit.selection), false);
    }
    for (const bad of ['null', '[]', '{', 'x'.repeat(5000)]) assert.equal(matchesSelection(bad, kit.selection), false);
});

test('field report: builds are separate and unobserved apps remain empty', () => {
    const [desktop, readers] = groups;
    assert.equal(coverage([], desktop).length, 3);
    assert.equal(coverage([], readers).length, 5);
    let rows = record(kit, [], row);
    rows = record(kit, rows, { ...row, outcome: 'fail', evidence: 'Extra field' });
    rows = record(kit, rows, { ...row, version: 'test-2' });
    rows = record(kit, rows, { ...row, platform: 'macOS', outcome: 'blocked' });
    const entries = coverage(rows, desktop).filter(b => b.app === row.app);
    assert.deepEqual(entries.map(b => b.cells.selection.outcome), ['fail', 'pass', 'blocked']);
    assert.ok(coverage(rows, readers).every(b => !Object.keys(b.cells).length));
    assert.deepEqual(restore(kit, JSON.stringify(report(kit, rows))), rows);
});

test('field report: validate attribution, schema and fixture IDs before accepting an import', () => {
    const good = report(kit, [{ ...row, paste: 'extra' }]);
    assert.deepEqual(good.results, [row]);
    for (const edit of [{ revision: 'other' }, { eventIds: good.eventIds.slice(1) }, { schema: 'v0' },
        { results: [row, row] }, { results: [{}] }, { results: Array(101).fill(row) }]) {
        assert.throws(() => restore(kit, JSON.stringify({ ...good, ...edit })));
    }
    for (const edit of [{ version: '' }, { app: 'unspecified' }, { task: 'article' }, { task: ['selection'] },
        { outcome: 'constructor' }, { platform: ' ' }, { evidence: ' ' }, { date: '2099-10-01' },
        { date: '2025-02-29' }, { evidence: TV1.nsec }, { version: TV2.privateKey }]) {
        assert.throws(() => record(kit, [], { ...row, ...edit }));
    }
});

test('field server: only local assets and read-only NIP-01 filters on loopback', { timeout: 12000 }, async t => {
    const { origin, close } = await listen();
    t.after(close);
    assert.ok(origin.startsWith('http://127.0.0.1:'));
    const html = await fetch(origin);
    assert.match(html.headers.get('content-security-policy'), /frame-ancestors 'none'/);
    assert.equal((await fetch(origin + '/serve.mjs')).status, 404);
    assert.equal((await fetch(origin + '/fixtures.json', { method: 'POST' })).status, 403);
    const headers = { Origin: 'https://example.org' };
    assert.equal((await fetch(origin, { headers })).status, 403);
    const url = origin.replace('http:', 'ws:');
    const denied = new WebSocket(url, { headers });
    await once(denied, 'error');
    const socket = new WebSocket(url);
    await once(socket, 'open');
    async function request(message) {
        const result = once(socket, 'message');
        socket.send(JSON.stringify(message));
        return JSON.parse((await result)[0]);
    }
    const event = kit.records[0].event;
    assert.deepEqual(await request(['EVENT', event]), ['OK', event.id, false, 'restricted: read-only']);
    assert.deepEqual(await request(['REQ', 'a', kit.checks[0].filter]), ['EVENT', 'a', event]);
    socket.close();
});
