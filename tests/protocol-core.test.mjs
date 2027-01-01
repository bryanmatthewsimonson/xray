import { Linter } from 'eslint';
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { wireVectors } from '../tools/gen-conformance-wire.mjs';

// Consume exactly what an independent client would receive. Packing
// exercises prepack, and the temporary project has no repo dependencies.
const client = mkdtempSync(join(tmpdir(), 'xray-consumer-'));
after(() => rmSync(client, { recursive: true, force: true }));
const pkg = join(client, 'node_modules/@xray-protocol/core');
mkdirSync(pkg, { recursive: true });
const [pack] = JSON.parse(execFileSync('npm',
    ['pack', '--offline', '--json', '--pack-destination', client, '--cache', join(client, 'cache')],
    { cwd: new URL('../packages/core/', import.meta.url), encoding: 'utf8' }));
execFileSync('tar', ['-xzf', join(client, pack.filename), '--strip-components=1', '-C', pkg]);
const entry = join(client, 'index.mjs');
writeFileSync(entry, "export * from '@xray-protocol/core';\n");
const core = await import(pathToFileURL(entry));
const json = path => JSON.parse(readFileSync(new URL(path, import.meta.url)));
const fixture = name => json('./fixtures/wire/' + name + '.json');
const claim = fixture('30040-claim').event;
const verdict = fixture('30063-verdict').event;
const url = 'https://example.com/story';
const authors = [claim.pubkey];
const shapes = json('../wire/kinds.json')
    .filter(k => [1, 1985, 32125, 32126].includes(k.kind) || (k.kind >= 30023 && k.kind <= 30073))
    .flatMap(k => Object.keys(k.emitters || {}).map(shape => fixture(k.kind + '-' + shape)));

test('core tarball is standalone, with a typed public API usable without DOM or Node declarations', () => {
    assert.deepEqual(pack.files.map(f => f.path).sort(),
        ['README.md', 'dist/LICENSE', 'dist/index.js', 'index.d.ts', 'package.json']);
    assert.equal(JSON.parse(readFileSync(join(pkg, 'package.json'))).dependencies, undefined);
    const source = readFileSync(join(pkg, 'dist/index.js'), 'utf8');
    // Analyze free variables, so even a browser-only branch hidden behind
    // a typeof check cannot sneak through a successful Node import.
    const allowed = ['URL', 'URLSearchParams', 'crypto', 'TextEncoder', 'TextDecoder', 'atob', 'btoa', 'structuredClone', 'console'];
    assert.deepEqual(new Linter().verify(source, {
        languageOptions: { globals: Object.fromEntries(allowed.map(name => [name, 'readonly'])) },
        rules: { 'no-undef': ['error', { typeof: true }], 'no-restricted-globals': ['error', 'globalThis'] }
    }), []);
    const consumer = [
        "import * as sdk from '@xray-protocol/core';",
        ...Object.keys(core).map(name => 'void sdk.' + name + ';'),
        ...shapes.map(({ shape, inputs }) => 'void sdk.buildEvent("' + shape + '", ' + JSON.stringify(inputs) + ');'),
        "const url = 'https://example.org/';",
        "const { entries } = sdk.parseFollowPack('');",
        "const graph = await sdk.pullUrlGraph({ url, authors: entries, queryIndex: f => [] });",
        "await sdk.projectUrlContext(url, graph.events, { authors: entries });",
        "const hash: string = await sdk.canonicalArticleHash('body');",
        "// @ts-expect-error no private sync writers",
        "await sdk.buildEvent('vault-record', {});"
    ];
    writeFileSync(join(client, 'client.mts'), consumer.join('\n'));
    writeFileSync(join(client, 'tsconfig.json'), JSON.stringify({
        compilerOptions: { strict: true, noEmit: true, module: 'NodeNext', target: 'ES2022', lib: ['es2022'], types: [] }
    }));
    execFileSync(process.execPath, ['node_modules/typescript/bin/tsc', '-p', client], { stdio: 'inherit' });
});

test('the standalone v1 wire vectors match every signed repository fixture', () => {
    assert.deepEqual(json('../conformance/v1/wire-fixtures.json'), wireVectors(),
        'Review changes to the golden events before running node tools/gen-conformance-wire.mjs');
});

test('the packed SDK passes each v1 operation using the checked-in expectations', async () => {
    const dir = new URL('../conformance/v1/', import.meta.url);
    const operations = new Set([
        'canonicalizeUrl', 'canonicalUrlCandidates', 'recoverOriginalUrl', 'canonicalArticleHash',
        'stripMetadataHeader', 'articleDTag', 'resolveAnchor', 'verifyEvent'
    ]);
    const ids = new Set();
    for (const name of readdirSync(dir).filter(n => n.endsWith('.json'))) {
        const { version, operation, cases } = json(new URL(name, dir));
        assert.equal(version, 1, name);
        assert.ok(operations.delete(operation), 'Unexpected or duplicate operation in ' + name);
        assert.ok(Array.isArray(cases) && cases.length, name);
        for (const { id, args, expected } of cases) {
            assert.match(id, /^[a-z]+\.[a-z0-9-]+$/);
            assert.ok(!ids.has(id), 'Duplicate case ' + id);
            ids.add(id);
            assert.ok(Array.isArray(args) && expected !== undefined, id);
            assert.deepEqual(await core[operation](...args), expected, id);
        }
    }
    assert.deepEqual([...operations], [], 'Missing v1 operation');
});

test('URL identity, mirror recovery, body hashes and raw URL d tags match the wire', async () => {
    assert.equal(core.canonicalizeUrl('https://Example.ORG/story/?utm_source=Test&b=2&a=3#x'), 'https://example.org/story?a=3&b=2');
    const mirror = 'https://web.archive.org/web/20240101000000/' + url;
    assert.equal(core.recoverOriginalUrl(mirror), url);
    assert.equal(core.recoverOriginalUrl(url), null);
    assert.deepEqual(core.canonicalUrlCandidates(mirror), [url, mirror]);
    assert.equal(core.canonicalUrlCandidates('https://youtu.be/dQw4w9WgXcQ?t=42')[0], 'https://www.youtube.com/watch?v=dQw4w9WgXcQ');
    const article = fixture('30023-capture-article').event;
    const body = core.stripMetadataHeader(article.content);
    assert.equal(await core.canonicalArticleHash(body.replaceAll('\n', '  \r\n')), article.tags.find(t => t[0] === 'x')[1]);
    assert.equal(await core.articleDTag(url), article.tags.find(t => t[0] === 'd')[1]);
});

test('anchors retain original UTF-16 offsets, refuse ambiguous quotes and support independent fragments', () => {
    const text = '📍  A\t thing    B';
    const selector = { type: 'TextQuoteSelector', exact: 'A thing' };
    const { range, timeRange } = core.resolveAnchor(text, [selector, { type: 'FragmentSelector', value: 't=10,13' }]);
    assert.equal(text.slice(range.start, range.end), 'A\t thing');
    assert.deepEqual(timeRange, { startSec: 10, endSec: 13 });
    for (const [raw, exact] of [['[A 📍](url)', 'A 📍'], ['A 𝐀', 'A A']]) {
        const hit = core.resolveAnchor(raw, { ...selector, exact }).range;
        assert.equal(raw.slice(hit.start, hit.end), raw.startsWith('[') ? 'A 📍' : raw);
    }
    assert.equal(core.resolveAnchor('A thing or A thing', selector).reason, 'ambiguous');
    const page = core.resolveAnchor('', { type: 'FragmentSelector', value: 'page=5' });
    assert.equal(page.page, 5);
    assert.equal(page.range, null);
});

test('external identifier spelling preserves opaque episode IDs and platform subjects', async () => {
    const account = fixture('32126-platform-account').event;
    assert.equal(await core.derivePlatformAccountPubkey('youtube', 'UCabc'), account.tags.find(t => t[0] === 'p')[1]);
    for (const [input, expected] of [
        ['https://www.wikidata.org/wiki/Q42', 'wikidata:Q42'],
        ['https://doi.org/10.1234/AbC', 'doi:10.1234/abc'],
        ['https://arxiv.org/abs/2401.01234v2', 'arxiv:2401.01234'],
        ['ISBN:978-0-306-40615-7', 'isbn:9780306406157'],
        ['https://orcid.org/0000000218250097', 'orcid:0000-0002-1825-0097'],
        ['https://ror.org/03YRM5C26', 'ror:03yrm5c26'],
        ['podcast:item:guid:aB:8', 'podcast:item:guid:aB:8'],
        ['podcast:guid:aB', 'podcast:guid:aB'],
        ['podcast:item:guid: aB', null], ['wikidata:Q0', null], ['unrecognized:abc', null]
    ]) assert.equal(core.normalizeExternalId(input), expected, input);
});

test('every public research emitter rebuilds and parses its signed golden event', async () => {
    for (const { shape, event, inputs, createdAt } of shapes) {
        assert.ok(await core.verifyEvent(event), shape);
        assert.ok(core.parseEvent(event), shape);
        const draft = await core.buildEvent(shape, { ...inputs, userPubkey: event.pubkey, createdAt });
        const { sig, id, ...expected } = event;
        // Capture headers alone include the local archival date and locale.
        if (shape === 'capture-article') {
            draft.content = core.stripMetadataHeader(draft.content);
            expected.content = core.stripMetadataHeader(expected.content);
        }
        assert.deepEqual(draft, expected, shape);
    }
    for (const name of ['30060-dossier-snapshot', '30061-audit-dispute']) {
        const { event, shape, inputs } = fixture(name);
        assert.ok(core.parseEvent(event));
        await assert.rejects(core.buildEvent(shape, inputs), /Unknown/);
    }
    assert.equal(core.parseEvent({ ...claim, tags: [null] }), null);
    assert.equal(core.parseEvent({ ...claim, kind: 9999 }), null);
    await assert.rejects(core.buildEvent('constructor', {}), /Unknown/);
});

test('verification checks each copy, strips unsigned properties and rejects malformed tags', async () => {
    assert.equal(await core.verifyEvent(claim), true);
    const result = await core.verifyBundle([
        { ...claim, content: 'tampered' }, { ...claim, sig: '0'.repeat(128) },
        { ...claim, tags: [['r', 7]] }, null, { ...claim, trusted: true }
    ]);
    assert.deepEqual(result, { events: [claim], rejected: 4 });
    assert.notEqual(result.events[0].tags[0], claim.tags[0]);
});

test('verified two-hop graph scopes every filter and ignores relay hints and off-filter records', async () => {
    const calls = [];
    const relays = ['wss://relay.example'];
    const pack = core.parseFollowPack({ kind: 30000, tags: [['p', claim.pubkey, 'wss://untrusted.example', 'Alice']] });
    const graph = await core.pullUrlGraph({
        url, authors: pack.entries, relays,
        queryRelays(filter, destinations) {
            calls.push({ filter, destinations });
            const events = [fixture('1-article-note').event, { ...claim, sig: '0'.repeat(128) }];
            if (filter['#r']) events.push(claim);
            if (filter['#a']) events.push(verdict);
            return { events, relaysAnswered: 1 };
        }
    });
    assert.ok(calls.some(c => c.filter['#a']?.includes(verdict.tags.find(t => t[0] === 'a')[1])));
    for (const { filter, destinations } of calls) {
        assert.deepEqual(filter.authors, authors);
        assert.deepEqual(destinations, relays);
    }
    assert.equal(graph.relaysAnswered, 1);
    assert.deepEqual(graph.events.map(e => e.kind).sort(), [30040, 30063]);
    const context = await core.projectUrlContext(url, [...graph.events, { ...claim, content: 'fake' }], { authors: pack.entries });
    assert.equal(context.counts.claims, 1);
    assert.equal(context.items.find(item => item.kind === 'claim').quote, claim.content);
    assert.equal((await core.projectUrlContext(url, [claim])).unfollowedCollapsed.length, 1);
});

test('index transport is opt-in, avoids unsafe queries and never joins from an invalid signature', async () => {
    const calls = [];
    const queryIndex = filter => { calls.push(filter); return [{ ...claim, content: 'forged' }]; };
    await core.pullUrlGraph({ url, queryIndex });
    await core.pullUrlGraph({ url: 'http://localhost:8080/private', authors, queryIndex });
    assert.equal(calls.length, 0);
    const graph = await core.pullUrlGraph({ url, authors, queryIndex });
    assert.ok(calls.length > 0);
    assert.ok(!calls.some(f => f['#a']));
    assert.deepEqual(graph.events, []);
    assert.deepEqual((await core.pullUrlGraph({ url, ring: 'everyone', queryIndex: () => [claim] })).events, [claim]);
    await assert.rejects(core.pullUrlGraph({ url, ring: 'typo', queryIndex }), /ring/);
});
