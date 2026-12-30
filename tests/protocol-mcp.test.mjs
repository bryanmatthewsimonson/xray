import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { eventCoord, naddr } from '../src/shared/context/lens-links.js';
import { TV1, TV2, TV3, signWith } from './tools/fixture-keys.mjs';
import { example } from './tools/mcp-example.mjs';

// Unpack into an empty child of node_modules so Node resolves the exact
// lockfile dependencies without another registry install or relative imports.
const tmp = mkdtempSync(fileURLToPath(new URL('../node_modules/.xray-mcp-', import.meta.url)));
after(() => rmSync(tmp, { recursive: true, force: true }));
const [pack] = JSON.parse(execFileSync('npm', ['pack', '--offline', '--json', '--pack-destination', tmp,
    '--cache', join(tmp, 'cache')], { cwd: new URL('../packages/mcp/', import.meta.url), encoding: 'utf8' }));
execFileSync('tar', ['-xzf', join(tmp, pack.filename), '-C', tmp]);
const root = join(tmp, 'package');
const manifest = JSON.parse(readFileSync(join(root, 'package.json')));
const cli = join(root, manifest.bin.xray);
const server = join(root, manifest.bin['xray-mcp']);
const page = 'https://example.com/story';
const { events } = await example();
const [snapshot, entity, claim, counter, link, verdict, dissent, followPack] = events;
const address = naddr(eventCoord(claim));
const fake = { ...claim, content: 'Forged text.' };
function file(name, value) {
    const path = join(tmp, name + '.json');
    writeFileSync(path, JSON.stringify(value));
    return path;
}
const offline = ['--bundle', file('bundle', { events: [fake, ...events] })];

function command(args, status = 0) {
    const result = spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8', timeout: 15000 });
    assert.equal(result.status, status, result.stderr || result.error?.message || result.stdout);
    return status === 2 ? result.stderr : JSON.parse(result.stdout);
}

async function connect(t, args) {
    const client = new Client({ name: 'xray-test', version: '1.0.0' });
    t.after(() => client.close());
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [server, ...args] }));
    return client;
}

async function call(client, name, args, error = false) {
    const response = await client.callTool({ name: 'xray_' + name, arguments: args });
    assert.equal(!!response.isError, error, response.content[0].text.slice(0, 300));
    if (error) return response.content[0].text;
    assert.deepEqual(JSON.parse(response.content[0].text), response.structuredContent);
    assert.ok(response.structuredContent.caveats.length);
    return response.structuredContent;
}

test('pack ships the CLI and stdio bins with the same pinned dependencies as CI', () => {
    assert.equal(manifest.name, '@xray-protocol/mcp');
    assert.equal(manifest.bin.xray, manifest.bin['xray-cli']);
    const dev = JSON.parse(readFileSync(new URL('../package.json', import.meta.url))).devDependencies;
    for (const [name, version] of Object.entries(manifest.dependencies)) assert.equal(dev[name], version);
    assert.deepEqual(pack.files.map(f => f.path).sort(), ['README.md', 'cli.mjs', 'dist/LICENSE',
        'dist/protocol.js', 'package.json', 'research.mjs', 'server.mjs', 'session.mjs']);
});

test('CLI finds attributed, verbatim evidence, retains dissent and rejects a forged copy', () => {
    const result = command(['lookup', page + '?utm_source=news#private', ...offline]);
    assert.equal(result.rejected, 1);
    assert.equal(result.claims[0].naddr, address);
    assert.equal(result.claims[0].grounding.original, claim.content);
    assert.equal(result.claims[0].grounding.verbatim, true);
    assert.equal(result.claims[0].grounding.snapshotId, snapshot.id);
    assert.equal(result.claims[1].grounding, null);
    assert.deepEqual(result.sources[0].identifiers, ['doi:10.1234/story']);
    assert.deepEqual(result.verdicts.map(v => v.id), [verdict.id, dissent.id]);
    assert.ok(result.verdicts.every(v => v.caveats.length && v.author));
    assert.equal(result.verdicts[1].evidenceAgainst[0].url, 'https://example.org/update');
    assert.ok(!JSON.stringify(result).includes(fake.content));
    assert.ok(!JSON.stringify(result).includes('#private'));
});

test('CLI resolves Wikidata, a claim graph and a signed address with Circle restrictions', () => {
    const info = command(['entity', 'wikidata:Q9999999999999', ...offline, '--npub', TV1.npub]);
    assert.equal(info.entities[0].id, entity.id);
    assert.equal(command(['verify', info.entities[0].naddr, ...offline]).record.id, entity.id);
    assert.deepEqual(info.claims.map(c => c.id), [claim.id]);
    const graph = command(['graph', address, ...offline, '--pack', naddr(eventCoord(followPack))]);
    assert.equal(graph.scope, 'circle');
    assert.deepEqual(graph.verdicts.map(v => v.author), [TV1.pubkey]);
    assert.deepEqual(graph.relationships, []);
    assert.equal(command(['verify', address, ...offline]).record.id, claim.id);
    assert.equal(command(['verify', address, ...offline, '--npub', TV2.npub], 1).verified, false);
    const clashes = command(['contradictions', eventCoord(claim), ...offline]);
    assert.deepEqual(clashes.contradictions.map(l => l.id), [link.id]);
    assert.deepEqual(clashes.claims.map(c => c.id), [claim.id, counter.id]);
});

test('invalid input cannot silently expand discovery or introduce new destinations', () => {
    for (const url of ['https://localhost:3000/', 'https://example.com/?token=x', 'http://example.com/']) {
        assert.match(command(['lookup', url, ...offline], 2), /public HTTPS/);
    }
    assert.match(command(['lookup', page], 2), /Configure/);
    assert.match(command(['lookup', page, '--relay', 'ws://example.com'], 2), /wss/);
    assert.match(command(['lookup', page, ...offline, '--npub', 'nsec1invalid'], 2), /npubs/);
    assert.match(command(['lookup', page, ...offline, '--pack', file('bad', { ...followPack, content: 'x' })], 2), /signed/);
    assert.match(command(['verify', address + 'x', ...offline], 2), /naddr/);
});

test('real MCP stdio client calls all five tools and can narrow but never widen startup scope', async t => {
    const client = await connect(t, [...offline, '--npub', TV1.npub, '--npub', TV2.npub]);
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map(tool => tool.name).sort(), ['xray_get_claim_graph', 'xray_list_contradictions',
        'xray_lookup_entity', 'xray_lookup_url', 'xray_verify_bundle']);
    assert.ok(tools.every(tool => tool.annotations.readOnlyHint && !tool.inputSchema.additionalProperties));
    const full = await call(client, 'lookup_url', { url: page });
    assert.equal(full.verdicts.length, 2);
    const narrow = await call(client, 'lookup_url', { url: page, followPack });
    assert.deepEqual(narrow.verdicts.map(v => v.id), [verdict.id]);
    const subject = await call(client, 'lookup_entity', { entity: 'wikidata:Q9999999999999', npubs: [TV1.npub] });
    assert.equal(subject.entities[0].id, entity.id);
    assert.equal((await call(client, 'get_claim_graph', { claim: address })).relationships[0].id, link.id);
    assert.equal((await call(client, 'list_contradictions', { url: page })).contradictions[0].id, link.id);
    assert.equal((await call(client, 'verify_bundle', { naddr: address })).record.id, claim.id);
    const outside = await signWith({ kind: 1, tags: [], created_at: 1700000000, content: 'Outside' }, TV3);
    const checked = await call(client, 'verify_bundle', { events: [claim, outside] });
    assert.equal(checked.excluded, 1);
    assert.deepEqual(checked.accepted.map(e => e.id), [claim.id]);
    await call(client, 'lookup_url', { url: page, npubs: [TV3.npub] }, true);
    await call(client, 'lookup_url', { url: page, npubs: [] }, true);
    await call(client, 'lookup_url', { url: page, relay: 'wss://untrusted.example' }, true);
    await call(client, 'lookup_url', { url: page, followPack: 'some/file.json' }, true);
    await call(client, 'list_contradictions', { url: page, claim: address }, true);
});

test('offline verification requires no transport and rechecks every signed copy', async t => {
    const client = await connect(t, []);
    const r = await call(client, 'verify_bundle', { events: [claim, fake, { ...claim, sig: '0'.repeat(128) }] });
    assert.equal(r.verified, false);
    assert.equal(r.rejected, 2);
    assert.deepEqual(r.accepted.map(e => e.id), [claim.id]);
    assert.equal((await call(client, 'verify_bundle', { events: [claim] })).verified, true);
    await call(client, 'verify_bundle', {}, true);
    await call(client, 'lookup_url', { url: page }, true);
});

test('a signed snapshot with a mismatched body hash cannot ground a quote', () => {
    return signWith({ ...snapshot, content: snapshot.content + ' altered' }, TV1).then(bad => {
        const result = command(['lookup', page, '--bundle', file('mismatch', [claim, bad])], 1);
        assert.equal(result.claims[0].grounding, null);
        assert.deepEqual(result.sources, []);
        assert.equal(result.incomplete, true);
    });
});

test('loopback relay receives only scoped REQs, ignores hints, off-filter events and invalid signatures', async t => {
    const relay = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    await once(relay, 'listening');
    t.after(() => relay.close());
    const requests = [];
    relay.on('connection', socket => socket.on('message', message => {
        const [verb, id, filter] = JSON.parse(message);
        requests.push({ verb, filter });
        for (const event of [fake, ...events]) socket.send(JSON.stringify(['EVENT', id, event]));
        socket.send(JSON.stringify(['EOSE', id]));
    }));
    const client = await connect(t, ['--relay', 'ws://127.0.0.1:' + relay.address().port,
        '--pack', file('pack', followPack)]);
    await call(client, 'lookup_url', { url: 'https://example.org/?token=secret' }, true);
    assert.equal(requests.length, 0);
    const result = await call(client, 'lookup_url', { url: page });
    assert.equal(result.relaysAnswered, 1);
    assert.deepEqual(result.claims.map(c => c.id), [claim.id]);
    assert.deepEqual(result.verdicts.map(v => v.id), [verdict.id]);
    assert.ok(requests.some(r => r.filter['#a']?.includes(eventCoord(claim))));
    for (const r of requests) {
        assert.equal(r.verb, 'REQ');
        assert.deepEqual(r.filter.authors, [TV1.pubkey]);
    }
});
