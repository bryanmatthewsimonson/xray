import assert from 'node:assert/strict';
import { test } from 'node:test';
import { once, on } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { WebSocket, WebSocketServer } from 'ws';
import { pullUrlGraph, verifyBundle } from '../packages/core/graph.js';
import { eventCoord } from '../src/shared/context/lens-links.js';
import { prepareDispute } from '../src/shared/audit/disputes.js';
import { example } from './tools/mcp-example.mjs';
import { FIXED_TIME_S, signWith, TV1, TV2, TV3 } from './tools/fixture-keys.mjs';
import '../packages/indexer/build.mjs';

const { listen } = await import('../packages/indexer/server.mjs');
const { Store, Invalid, TooLarge, Bundle } = await import('../packages/indexer/store.mjs');
const { urlBundle, entityBundle, similar } = await import('../packages/indexer/graph.mjs');
const { destination } = await import('../packages/indexer/relay.mjs');
const { events } = await example();
const [article, entity, claim, counter, dispute, verdict, dissent] = events;
const url = 'https://example.com/story';
const qid = 'wikidata:Q9999999999999';
const fixture = name => JSON.parse(readFileSync(new URL('./fixtures/wire/' + name + '.json', import.meta.url))).event;
const signed = (kind, tags, content, key = TV1, created_at = FIXED_TIME_S) =>
    signWith({ kind, tags, content, created_at }, key);
const ids = events => events.map(e => e.id).sort();
const profile = await signed(0, [], '{"name":"Jane"}', TV3);
const account = fixture('32126-platform-account');

async function seeded(t, inputs = events) {
    const db = new Store(':memory:');
    t.after(() => db.close());
    for (const e of inputs) await db.ingest(e);
    return db;
}

test('verifies every arrival, stores only signed fields and excludes sync and authorization data', async t => {
    const db = await seeded(t, [{ ...claim, score: 42 }]);
    for (const bad of [{ ...claim, content: 'changed' }, { ...claim, sig: '0'.repeat(128) },
        { ...claim, id: counter.id }, { ...claim, tags: [[]] }, fixture('30078-vault-record'),
        fixture('30069-owned-keys'), fixture('30060-dossier-snapshot'),
        fixture('22242-nip42-auth'), await signed(1, [], 'unrelated'),
        await signed(30040, [['d', 'a'], ['d', 'b']], 'ambiguous')]) {
        await assert.rejects(db.ingest(bad), Invalid);
    }
    assert.deepEqual(await db.ingest(claim), { duplicate: true });
    assert.deepEqual(db.select({}), [claim]);
});

test('dispute discovery respects author scope and returns withdrawals at the original address', async t => {
    const target = fixture('30040-claim');
    const filing = { target, summary: 'Correction', contested: ['$.content'],
        evidence: [{ kind: 'quote', value: 'Evidence' }] };
    const reply = await signWith(await prepareDispute(filing, TV2.pubkey, FIXED_TIME_S), TV2);
    const db = await seeded(t, [target, reply]);
    assert.deepEqual(ids(urlBundle(db, url).events), ids([target, reply]));
    assert.deepEqual(urlBundle(db, url, [TV1.pubkey]).events, [target]);
    const withdrawal = await signWith(await prepareDispute({ target, previous: reply, status: 'withdrawn' },
        TV2.pubkey, FIXED_TIME_S + 1), TV2);
    await db.ingest(withdrawal);
    await assert.rejects(db.ingest(reply), Invalid);
    assert.deepEqual(db.select({ kinds: [30061], '#a': [eventCoord(target)] }), [withdrawal]);
    const duplicate = structuredClone(reply);
    duplicate.tags.find(t => t[0] === 'd')[1] = 'dispute:' + '0'.repeat(16);
    const spoof = await signWith(duplicate, TV2);
    const graph = await pullUrlGraph({ url, ring: 'everyone',
        queryBundle: () => ({ events: [...urlBundle(db, url).events, spoof] }), queryRelays: assert.fail });
    assert.deepEqual(ids(graph.events), ids([target, withdrawal]));
});

test('replacement is atomic across coordinates, tag and FTS indexes, including ties and reopen', async t => {
    const dir = mkdtempSync(join(tmpdir(), 'xray-store-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const file = join(dir, 'db');
    const db = new Store(file);
    const tags = [claim.tags[0], ['r', 'https://example.org/new']];
    const versions = await Promise.all(['Alpha', 'Bravo'].map(s => signed(30040, tags, s, TV1, FIXED_TIME_S + 1)));
    const [winner, loser] = versions.sort((a, b) => a.id.localeCompare(b.id));
    const other = await signed(30040, tags, 'Charlie', TV2);
    try {
        for (const e of [claim, loser, winner, other]) await db.ingest(e);
        for (const e of [claim, loser]) await assert.rejects(db.ingest(e), Invalid);
    } finally { db.close(); }
    const reopened = new Store(file);
    t.after(() => reopened.close());
    assert.deepEqual(ids(reopened.select({})), ids([winner, other]));
    assert.deepEqual(reopened.select({ '#r': [url] }), []);
    assert.deepEqual(similar(reopened, { text: loser.content + ' Acme' }).events, []);
    assert.deepEqual(similar(reopened, { text: winner.content }).events, [winner]);
});

test('one URL or external ID joins both sides, source, identity, account, profile and all verdicts', async t => {
    const db = await seeded(t, [...events, profile, account]);
    const expected = [article, entity, claim, counter, dispute, verdict, dissent, profile, account];
    for (const data of [urlBundle(db, url + '#fragment'), entityBundle(db, qid),
        entityBundle(db, TV3.pubkey), entityBundle(db, 'https://www.wikidata.org/wiki/Q9999999999999')]) {
        assert.deepEqual(Object.keys(data), ['events']);
        assert.deepEqual(ids(data.events), ids(expected));
        assert.deepEqual(await verifyBundle(data.events), { ...data, rejected: 0 });
    }
    for (const data of [urlBundle(db, url, [TV1.pubkey]), entityBundle(db, qid, [TV1.pubkey])]) {
        assert.deepEqual(ids(data.events), ids(expected.filter(e => e.pubkey === TV1.pubkey)));
    }
    assert.deepEqual(entityBundle(db, qid, [TV2.pubkey]).events, []);
    assert.deepEqual(urlBundle(db, 'https://example.com/missing').events, []);
});

test('own URL and hash joins exclude synthetic articles, conflicting QIDs cannot resolve an entity', async t => {
    const wrong = await signed(30040, [['d', 'other'], ['r', 'https://example.org/other'], ['i', url]], 'other');
    const audit = await signed(30056, [['d', 'audit'], claim.tags.find(t => t[0] === 'x')], 'result');
    const ambiguous = await signed(30071, [...entity.tags, ['i', 'wikidata:Q42']], entity.content);
    const brief = fixture('30023-case-brief-article');
    const synthetic = await signed(30023, [...brief.tags, ['r', url]], brief.content);
    const db = await seeded(t, [wrong, audit, ambiguous, claim, synthetic]);
    // The explicit subject pubkey still resolves independently of its QID.
    assert.deepEqual(ids(urlBundle(db, url).events), ids([audit, claim, ambiguous]));
    assert.deepEqual(entityBundle(db, qid).events, []);
    assert.deepEqual(entityBundle(db, 'wikidata:Q42').events, []);
});

test('a direct duplicate has its own dissent, without transitive expansion or same-d author collisions', async t => {
    const edge = (d, a, b) => signed(30055, [['d', d], ['relationship', 'duplicates'],
        ['a', eventCoord(a), '', 'source'], ['a', eventCoord(b), '', 'target']], '');
    const twin = await signed(30040, counter.tags, 'Different author', TV3);
    const link = await edge('one', claim, counter);
    const link2 = await edge('two', counter, twin);
    const extra = await signed(30063, [['d', 'different'], ['a', eventCoord(counter)]], 'No', TV2);
    const db = await seeded(t, [claim, counter, twin, link, link2, extra]);
    assert.deepEqual(ids(urlBundle(db, url).events), ids([claim, counter, link, extra, link2]));
    assert.deepEqual(ids(urlBundle(db, url, [TV1.pubkey]).events), ids([claim, link]));
});

test('aggregate budgets reject oversized results instead of returning selected authors', () => {
    const batch = new Bundle();
    batch.add(Array(300).fill(claim));
    assert.equal(batch.events.length, 1);
    assert.throws(() => batch.add(Array.from({ length: 256 }, (_, id) => ({ id }))), TooLarge);
    assert.throws(() => new Bundle().add([{ content: 'a'.repeat(8 * 1024 * 1024) }]), TooLarge);
});

async function service(t, options = {}, inputs = events) {
    const db = await seeded(t, inputs);
    const app = await listen(db, options);
    t.after(() => app.close());
    const host = '127.0.0.1:' + app.port;
    return { db, http: 'http://' + host, ws: 'ws://' + host };
}

async function connect(t, url) {
    const socket = new WebSocket(url);
    t.after(() => socket.terminate());
    await once(socket, 'open');
    const stream = on(socket, 'message', { signal: AbortSignal.timeout(10000) });
    return {
        send: (...msg) => socket.send(JSON.stringify(msg)),
        next: async () => JSON.parse((await stream.next()).value[0].toString())
    };
}

test('HTTP is read-only, validates scope without widening and serves literal FTS candidates', async t => {
    const { http } = await service(t);
    const get = path => fetch(http + '/v1/' + path);
    const post = body => fetch(http + '/v1/claim-similar', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
    });
    const result = await get('entity-bundle?id=' + qid);
    assert.equal(result.headers.get('cache-control'), 'no-store');
    assert.deepEqual(ids((await result.json()).events), ids(events.slice(0, 7)));
    for (const path of ['url-bundle?url=http://localhost', 'url-bundle?url=' + url + '?token=abc',
        'url-bundle?url=' + url + '&authors=', 'entity-bundle?id=fake', 'entity-bundle?id=' + qid + '&authors=abc',
        'url-bundle?url=' + url + '&authors=' + TV1.pubkey + '&authors=' + TV2.pubkey]) {
        assert.equal((await get(path)).status, 400, path);
    }
    assert.equal((await get('write')).status, 404);
    assert.equal((await fetch(http, { headers: { origin: 'https://untrusted.example' } })).status, 403);
    assert.deepEqual(await (await post({ text: '"Acme" OR *' })).json(), { events: [claim] });
    assert.deepEqual(await (await post({ text: 'Acme', authors: [TV2.pubkey] })).json(), { events: [] });
    for (const invalid of [{ text: '' }, { text: 'Acme', limit: -1 }, { text: 'Acme', authors: [] }]) {
        assert.equal((await post(invalid)).status, 400);
    }
});

test('NIP-01 history, OR filters, live limit zero, CLOSE, duplicate and forged publish', async t => {
    const { ws } = await service(t, { publish: true }, [claim, counter]);
    const reader = await connect(t, ws);
    reader.send('REQ', 'bad', { authors: [] });
    assert.deepEqual((await reader.next()).slice(0, 2), ['CLOSED', 'bad']);
    reader.send('REQ', 'q', { kinds: [30040], since: FIXED_TIME_S, until: FIXED_TIME_S, '#r': [url] }, { ids: [claim.id] });
    assert.deepEqual(await reader.next(), ['EVENT', 'q', claim]);
    assert.deepEqual(await reader.next(), ['EOSE', 'q']);
    reader.send('REQ', 'q', { kinds: [30063], authors: [TV1.pubkey], '#a': [eventCoord(claim)], limit: 0 });
    assert.deepEqual(await reader.next(), ['EOSE', 'q']);
    const writer = await connect(t, ws);
    writer.send('EVENT', dissent);
    writer.send('EVENT', verdict);
    assert.deepEqual(await writer.next(), ['OK', dissent.id, true, '']);
    assert.deepEqual(await writer.next(), ['OK', verdict.id, true, '']);
    assert.deepEqual(await reader.next(), ['EVENT', 'q', verdict]);
    writer.send('EVENT', verdict);
    assert.match((await writer.next())[3], /^duplicate:/);
    writer.send('EVENT', { ...verdict, content: 'changed' });
    assert.deepEqual((await writer.next()).slice(0, 3), ['OK', verdict.id, false]);
    reader.send('CLOSE', 'q');
    const newVerdict = await signed(30063, verdict.tags, 'changed', TV1, FIXED_TIME_S + 1);
    reader.send('EVENT', newVerdict);
    assert.deepEqual(await reader.next(), ['OK', newVerdict.id, true, '']);
});

test('mirrors only the configured upstream, verifies incoming data, stays read-only by default', async t => {
    for (const bad of ['ws://public.example', 'wss://user@relay.example', 'wss://relay.example/?key=secret']) {
        assert.throws(() => destination(bad), Invalid);
    }
    const upstream = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    await once(upstream, 'listening');
    t.after(() => upstream.close());
    const incoming = once(upstream, 'connection');
    const server = await service(t, { upstream: ['ws://127.0.0.1:' + upstream.address().port] }, []);
    const [peer] = await incoming;
    const [request] = await once(peer, 'message');
    const [type, id, filter] = JSON.parse(request);
    assert.equal(type, 'REQ');
    assert.ok(filter.kinds.includes(30040));
    const client = await connect(t, server.ws);
    client.send('EVENT', counter);
    assert.deepEqual((await client.next()).slice(0, 3), ['OK', counter.id, false]);
    client.send('REQ', 'live', { kinds: [30040] });
    assert.deepEqual(await client.next(), ['EOSE', 'live']);
    peer.send(JSON.stringify(['EVENT', id, { ...counter, sig: '0'.repeat(128) }]));
    peer.send(JSON.stringify(['EVENT', id, claim]));
    peer.send(JSON.stringify(['EOSE', id]));
    assert.deepEqual(await client.next(), ['EVENT', 'live', claim]);
    assert.deepEqual(server.db.select({}), [claim]);
});

test('Core verifies a one-request URL hit, falls back to scoped relays on miss, tampering or outage', async t => {
    const { http } = await service(t);
    const calls = [];
    const options = {
        url, authors: [TV1.pubkey], relays: ['wss://relay.example'],
        queryRelays(filter, destinations) {
            calls.push('relay');
            assert.deepEqual(destinations, ['wss://relay.example']);
            assert.deepEqual(filter.authors, [TV1.pubkey]);
            return [claim];
        },
        async queryBundle(req) {
            calls.push('index');
            assert.deepEqual(req, { url, authors: [TV1.pubkey] });
            return (await fetch(http + '/v1/url-bundle?' + new URLSearchParams(req))).json();
        }
    };
    const hit = await pullUrlGraph(options);
    assert.deepEqual(ids(hit.events), ids([article, claim, verdict]));
    assert.deepEqual(calls, ['index']);
    for (const queryBundle of [() => ({}), () => ({ events: [] }), () => ({ events: [claim, dissent] }),
        () => ({ events: [claim, { ...verdict, content: 'incorrect' }] }), () => { throw new Error('offline'); }]) {
        calls.length = 0;
        const graph = await pullUrlGraph({ ...options, queryBundle });
        assert.deepEqual(graph.events, [claim]);
        assert.ok(calls.includes('relay'));
    }
    calls.length = 0;
    await pullUrlGraph({ ...options, authors: [] });
    await pullUrlGraph({ ...options, url: url + '?token=private' });
    assert.deepEqual(calls, []);
});

test('coverage endpoints return only aggregated primary URLs and a verifiable snapshot', async t => {
    const { verifyCoverage } = await import('../src/shared/context/coverage-filter.js');
    const question = await signed(30072, [['d', 'q'], ['r', url + '?utm_source=ok']], 'Question?', TV2);
    const decoy = await signed(30040, [['d', 'i'], ['r', 'https://example.org/update'], ['i', url]], 'Other');
    const { http, db } = await service(t, {}, [...events, question, decoy]);
    const get = path => fetch(http + '/v1/' + path);
    const expected = { fullHashPrefix12: 'ab116c15d8ac', authorCount: 2,
        countsByFamily: { articles: 1, claims: 1, questions: 1 } };
    assert.deepEqual(await (await get('prefix/ab11')).json(), [expected]);
    assert.deepEqual(await (await get('prefix/0000')).json(), []);
    for (const invalid of ['prefix/ab1', 'prefix/ab116', 'prefix/xxxx', 'prefix/ab11?url=x', 'filter.gcs?url=x']) {
        assert.equal((await get(invalid)).status, 404);
    }
    const res = await get('filter.gcs');
    assert.equal(res.headers.get('content-type'), 'application/octet-stream');
    const bytes = new Uint8Array(await res.arrayBuffer());
    const filter = await verifyCoverage(bytes, db.coverage.publicKey);
    assert.equal(filter.count, 3);
    assert.ok(filter.has(expected.fullHashPrefix12));
    assert.ok(!Buffer.from(bytes).includes(Buffer.from(url)));
    await db.ingest(await signed(30072, [['d', 'q'], ['r', 'https://example.org/update']], 'Next?', TV2, FIXED_TIME_S + 1));
    assert.deepEqual(await (await get('prefix/ab11')).json(), [{
        ...expected, authorCount: 1, countsByFamily: { articles: 1, claims: 1 }
    }]);
});

test('existing databases backfill coverage, rotate the snapshot hourly and preserve the verification key', async t => {
    const { DatabaseSync } = await import('node:sqlite');
    const { verifyCoverage } = await import('../src/shared/context/coverage-filter.js');
    const dir = mkdtempSync(join(tmpdir(), 'xray-coverage-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const file = join(dir, 'legacy');
    const previous = new Store(file);
    await previous.ingest(claim);
    const key = previous.coverage.publicKey;
    previous.close();
    const legacy = new DatabaseSync(file);
    legacy.exec('DROP TABLE coverage');
    legacy.close();
    const db = new Store(file);
    t.after(() => db.close());
    assert.equal(db.coverage.publicKey, key);
    const hour = Math.floor(Date.now() / 3600000) * 3600000;
    const first = db.coverage.snapshot(hour);
    assert.ok((await verifyCoverage(first, key)).has('ab116c15d8ac'));
    await db.ingest(counter);
    assert.equal(db.coverage.snapshot(hour + 123), first);
    const next = db.coverage.snapshot(hour + 3600000);
    assert.equal((await verifyCoverage(next, key, hour / 1000 + 3600)).count, 2);
});
