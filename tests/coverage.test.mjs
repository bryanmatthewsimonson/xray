import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { verifyCoverage, encodeCoverage, SNAPSHOT_AGE, MAX_FILTER_BYTES } from '../src/shared/context/coverage-filter.js';
import { coverageSettings, COVERAGE_CONFIG, COVERAGE_STATUS } from '../src/shared/context/coverage-settings.js';
import { createCoverageClient } from '../src/background/overlay-coverage.js';
import { example } from './tools/mcp-example.mjs';

const url = 'https://example.com/story', hash = 'ab116c15d8ac';
const origin = 'https://mirror.example';
const { publicKey, privateKey } = generateKeyPairSync('ed25519');
const pin = Buffer.from(publicKey.export({ format: 'jwk' }).x, 'base64url').toString('hex');
const stamp = Math.floor(Date.now() / 1000);
const signed = input => Buffer.concat([input, sign(null, input, privateKey)]);
const filter = signed(encodeCoverage([hash], stamp));

function fixture(mode, respond) {
    const data = { [COVERAGE_CONFIG]: { origin, mode, pin } }, calls = [];
    const storage = {
        async getStrict(k) { return data[k]; },
        async set(k, v) { data[k] = v; return true; },
        async delete(k) { delete data[k]; }
    };
    const connect = () => createCoverageClient(storage, async (path, options) => {
        calls.push(path);
        assert.deepEqual(Object.keys(options).sort(), ['cache', 'credentials', 'redirect', 'referrerPolicy', 'signal']);
        assert.equal(options.credentials, 'omit');
        assert.equal(options.referrerPolicy, 'no-referrer');
        assert.equal(options.redirect, 'error');
        assert.equal(options.cache, 'no-store');
        return respond();
    });
    return { data, calls, client: connect(), connect };
}

test('XRG1 encodes sorted 48-bit hashes with collisions, big-endian headers and canonical padding', async () => {
    const input = ['000000000000', '000000000001', 'ffffffffffff'];
    const bytes = encodeCoverage(input, 1);
    // Values 0, 0, 6143 encode as 12 zero bits twice then 110 + 11 ones.
    assert.equal(Buffer.from(bytes).toString('hex'), '585247310000000100000003000000dffc');
    const decoded = await verifyCoverage(signed(bytes), pin, 1);
    assert.ok(input.every(decoded.has));
    assert.equal(decoded.has(hash), false);
    assert.equal((await verifyCoverage(signed(encodeCoverage([], 1)), pin, 1)).has(hash), false);
    assert.throws(() => encodeCoverage(input.reverse(), 1));
    assert.throws(() => encodeCoverage([hash, hash], 1));
});

test('signature, pin, size, time, range and encoding are validated before lookup', async () => {
    const bytes = encodeCoverage([hash], stamp);
    const corrupt = Buffer.from(filter);
    corrupt[12] ^= 1;
    const trailing = Buffer.concat([bytes, Buffer.of(0)]);
    for (const bad of [corrupt, filter.subarray(0, -1), signed(trailing),
        signed(bytes.map((x, i) => i === 12 ? 255 : x)),
        signed(bytes.map((x, i) => i === 13 ? x | 1 : x)),
        signed(bytes.map((x, i) => i === 8 ? 255 : x)),
        new Uint8Array(MAX_FILTER_BYTES + 1)]) {
        await assert.rejects(verifyCoverage(bad, pin));
    }
    await assert.rejects(verifyCoverage(filter, 'aa'.repeat(32)));
    await assert.rejects(verifyCoverage(filter, pin, stamp + SNAPSHOT_AGE));
    await assert.rejects(verifyCoverage(filter, pin, stamp - 301));
});

test('deterministic sample has no false negatives, low false positives and bounded size', async () => {
    const digest = n => createHash('sha256').update(String(n)).digest('hex').slice(0, 12);
    const keys = Array.from({ length: 10000 }, (_, i) => digest(i)).sort();
    const bytes = signed(encodeCoverage(keys, stamp));
    assert.ok(bytes.length <= 16326);
    const decoded = await verifyCoverage(bytes, pin);
    assert.ok(keys.every(decoded.has));
    let hits = 0;
    for (let i = 10000; i < 60000; i++) if (decoded.has(digest(i))) hits++;
    assert.ok(hits < 50, String(hits));
});

test('prefix mode sends a single 16-bit bucket, never aliases, author keys, fragments or raw URLs', async () => {
    const row = { fullHashPrefix12: hash, countsByFamily: { claims: 2 }, authorCount: 2 };
    let response = [row];
    const { calls, client, data } = fixture('prefix', () => Response.json(response));
    assert.deepEqual(await client.check(url + '/?utm_source=tracking#:~:text=some-selection', []), { authorCount: 2 });
    assert.deepEqual(calls, [origin + '/v1/prefix/ab11']);
    assert.deepEqual(Object.keys(data), [COVERAGE_CONFIG]);
    for (const bad of [[{ ...row, fullHashPrefix12: 'ab1100000000' }], [row, row],
        [{ ...row, authorCount: '3' }], [{ ...row, authorCount: 10 }], {}, []]) {
        response = bad;
        assert.equal(await client.check(url, []), null);
    }
});

test('no destination by default, no traffic on private or blocked URLs, malformed policy or invalid origin', async () => {
    const { data, client, calls } = fixture('prefix', () => Response.json([]));
    for (const source of ['https://127.0.0.1/', 'http://example.com/', 'https://mail.google.com',
        'https://private.lan/', 'https://a:b@example.org/doc', url + '?access_token=secret']) {
        assert.equal(await client.check(source, []), null, source);
    }
    for (const list of [undefined, null, 'oops', ['invalid/path'], ['example.com']]) {
        assert.equal(await client.check(url, list), null);
    }
    for (const bad of ['http://outside.example', origin + '/path', origin + '?secret', origin + '#x', 'https://usr@host.example']) {
        assert.equal(coverageSettings({ mode: 'prefix', origin: bad }), null);
    }
    assert.equal(coverageSettings({ mode: 'offline', origin, pin: 'not-a-pin' }), null);
    assert.equal(coverageSettings({ mode: 'prefix', origin: 'http://127.0.0.1:7447/' }).origin, 'http://127.0.0.1:7447');
    delete data[COVERAGE_CONFIG];
    await client.check(url, []);
    await client.refresh();
    assert.deepEqual(calls, []);
});

test('offline mode uses only explicit snapshot refresh, verifies again after restart and isolates operator keys', async () => {
    let response = filter;
    const { client, connect, data, calls } = fixture('offline', () => new Response(response));
    assert.equal(await client.check(url, []), null);
    assert.deepEqual(calls, []);
    await client.refresh();
    assert.equal(data[COVERAGE_STATUS].count, 1);
    assert.deepEqual(await client.check(url, []), { authorCount: null });
    assert.deepEqual(await connect().check(url, []), { authorCount: null });
    assert.equal(await client.check(url, ['example.com']), null);
    assert.deepEqual(calls, [origin + '/v1/filter.gcs']);
    response = Buffer.from(filter);
    response[12] ^= 1;
    await client.refresh();
    assert.equal(data[COVERAGE_STATUS].failed, true);
    assert.ok(await client.check(url, []));
    data[COVERAGE_CONFIG] = { origin, pin: '11'.repeat(32), mode: 'offline' };
    assert.equal(await client.check(url, []), null);
    await client.refresh();
    assert.equal(await connect().check(url, []), null);
    assert.deepEqual(calls, Array(3).fill(origin + '/v1/filter.gcs'));
});

test('bounded downloads refuse oversized streams and redirects instead of falling through to a URL query', async () => {
    for (const reply of [() => new Response('x', { status: 302 }), () => new Response(new Uint8Array(524289))]) {
        const { client, calls } = fixture('prefix', reply);
        await assert.rejects(client.check(url, []));
        assert.deepEqual(calls, [origin + '/v1/prefix/ab11']);
    }
});

test('only explicit bundle reads disclose the URL, verify every copy and apply the original filters', async () => {
    const { events } = await example();
    const { client, calls } = fixture('prefix', () => Response.json({ events }));
    await assert.rejects(client.readBundle('https://other.example', url));
    assert.deepEqual(calls, []);
    const select = await client.readBundle(origin, url);
    assert.deepEqual(calls, [origin + '/v1/url-bundle?url=' + encodeURIComponent(url)]);
    assert.deepEqual(select({ kinds: [30040], '#r': [url], limit: 10 }).events, [events[2]]);
    events.push({ ...events[2], content: 'tampered' });
    await assert.rejects(client.readBundle(origin, url));
});
