import 'fake-indexeddb/auto';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TV1, TV2, signWith, FIXED_TIME_S } from './tools/fixture-keys.mjs';
import { buildBundle, checkBundle, keys, research, primary, directory, science, filings } from './tools/bridges.mjs';
import { articleHash, stripMetadataHeader } from '../src/shared/audit/article-hash.js';
import { parseClaimEvent } from '../src/shared/claim-model.js';
import { recordForSubject } from '../src/shared/identity-builders.js';
import { readDirectory } from '../src/shared/context/bridge-directory.js';
import { bridgePackTags } from '../src/shared/context/bridges.js';
import { syncCircleIndex, queryCircleForEdition, queryCircleForUrl } from '../src/shared/context/circle-index.js';
import { filterClaimsForPage, isArticleSnapshotOfUrls } from '../src/shared/context/relay-pull.js';
import { relatedEditions } from '../src/shared/context/doi.js';
import { toLookupSummary } from '../src/shared/context/lookup-strip.js';
import { buildPageContext } from '../src/shared/context/projection.js';
import { renderCorpusSection } from '../src/overlay/render.js';
import { lookup } from '../web-lens/lookup.js';
import '../packages/indexer/build.mjs';

const { Store } = await import('../packages/indexer/store.mjs');
const { listen } = await import('../packages/indexer/server.mjs');
const { publish, review } = await import('../packages/bridges/release.mjs');
const tags = (event, name) => event.tags.filter(t => t[0] === name).map(t => t[1]);
const follows = directory.packs.map(pack => ({ pubkey: pack.pubkey, bridge: tags(pack, 't')[0].slice(7) }));
const paper = science.records[0].paperUrl;
const commentary = filings.records[0].commentaryUrl;

test('signed science notices preserve source title, alert type, paper DOI, addresses and exact evidence', async () => {
    const [pack, ...events] = await checkBundle(research);
    assert.equal(pack.pubkey, TV1.pubkey);
    assert.deepEqual(events.map(e => e.kind), [30023, 30040, 30023, 30040, 30023, 30040]);
    assert.deepEqual(events.filter(e => e.kind === 30023).flatMap(e => tags(e, 'bridge-type')),
        ['correction', 'Retraction', 'public discussion']);
    for (let i = 0; i < events.length; i += 2) {
        const notice = events[i], claim = events[i + 1];
        const doi = i === 2 ? 'doi:10.1234/other' : 'doi:10.1234/paper';
        for (const event of [notice, claim]) {
            assert.ok(tags(event, 'i').includes(doi));
            assert.ok(tags(event, 'r').includes('https://doi.org/' + doi.slice(4)));
            assert.equal(tags(event, 't').at(-1), 'bridge:science-integrity');
            assert.equal(event.tags.find(t => t[0] === 'bridge-source')[2], tags(event, 'r')[0]);
        }
        const markdown = stripMetadataHeader(notice.content);
        assert.equal(await articleHash(markdown), tags(claim, 'x')[0]);
        assert.equal(parseClaimEvent(claim).text, claim.content);
        assert.ok(markdown.includes(claim.content));
        assert.deepEqual(JSON.parse(tags(claim, 'anchor')[0]), [{ type: 'TextQuoteSelector', exact: claim.content }]);
        assert.equal(isArticleSnapshotOfUrls(notice, new Set(tags(notice, 'r'))), false);
        assert.deepEqual(filterClaimsForPage([claim], tags(claim, 'r')[0]), []);
    }
    assert.ok(tags(events[0], 'responds-to').includes(paper));
    assert.ok(tags(events[1], 'r').includes(paper));
});

test('filings connect four primary records to commentary and stable operator-supplied organization identifiers', async () => {
    const events = await checkBundle(primary);
    assert.ok(events.every(e => e.pubkey === TV2.pubkey));
    const articles = events.filter(e => e.kind === 30023);
    const subjects = events.filter(e => e.kind === 30071);
    assert.equal(subjects.length, 2);
    assert.deepEqual(articles.map(e => tags(e, 'r')[0]), [
        'https://www.sec.gov/Archives/edgar/data/123456/000012345626000123/example.htm',
        'https://www.courtlistener.com/opinion/999000111/example-v-sample/',
        'https://www.congress.gov/bill/119th-congress/house-bill/999999/text',
        filings.records[3].data.html_url
    ]);
    for (const article of articles) {
        const subject = tags(article, 'p')[0];
        const label = subjects.find(e => tags(e, 'p')[0] === subject);
        assert.ok(recordForSubject(label, subject));
        assert.ok(tags(article, 'i').includes(tags(label, 'i')[0]));
        assert.deepEqual(tags(article, 'link'), [commentary, tags(article, 'r')[0]]);
        assert.deepEqual(tags(article, 'responds-to'), [commentary]);
    }
});

test('reject ambiguous provenance, unsupported feeds, unsafe sources, duplicate addresses, injected text and key reuse', async () => {
    const row = science.records[0];
    for (const bad of [
        { ...row, source: 'sec' }, { ...row, paperUrl: 'https://example.com/?api_key=secret' },
        { ...row, paperUrl: 'http://127.0.0.1/' }, { ...row, data: { ...row.data, title: ['x\n![image](test)'] } },
        { ...row, data: { ...row.data, 'update-to': [{ type: 'unknown', DOI: '10.1234/paper' }] } },
        { ...row, data: { ...row.data, 'update-to': [] } },
        { ...row, data: { ...row.data, DOI: '10.1234/paper' } },
        { source: 'pubpeer', data: { ...science.records[2].data, url: 'https://pubpeer.com.example.com/publications/abc' } }
    ]) await assert.rejects(buildBundle({ ...science, records: [bad] }, keys));
    await assert.rejects(buildBundle({ ...filings, records: [{ ...filings.records[0], entity: { id: 'unknown' } }] }, keys));
    await assert.rejects(buildBundle({ ...science, records: [row, row] }, keys), /Duplicate/);
    await assert.rejects(buildBundle(science, { ...keys, 'primary-source': TV1.privateKey }), /distinct/);
});

test('directory verifies every pack, discards unsigned decorations and refuses injected members, relays and duplicate signers', async () => {
    const [pack, other] = directory.packs;
    const entries = await readDirectory({ ...directory, packs: [{ ...pack, relay: 'wss://example.net' }, other] });
    assert.equal(entries[0].event.relay, undefined);
    assert.deepEqual(entries.map(e => e.pubkey), [TV1.pubkey, TV2.pubkey]);
    const extra = await signWith({ ...pack, tags: [...pack.tags, ['p', TV2.pubkey, 'wss://example.net']] }, TV1);
    const reused = await signWith({ ...pack, tags: bridgePackTags('primary-source', TV1.pubkey) }, TV1);
    for (const packs of [[], [pack, pack], [pack, reused], [extra], [pack, { ...other, content: 'edited' }], [{ ...pack, sig: '' }]]) {
        await assert.rejects(readDirectory({ version: 1, packs }));
    }
});

test('Circle sync and DOI discovery surface only opted-in notices, separate from claims, verdicts and article history', async () => {
    const verdict = await signWith({ kind: 30063, created_at: FIXED_TIME_S, tags: [['d', 'v'], ['r', paper]], content: '{}' }, TV1);
    const events = [...research.events, ...primary.events, verdict];
    const sync = await syncCircleIndex({ followEntries: follows, configuredRelays: ['wss://relay.example'],
        queryRelays: async () => ({ events, relaysAnswered: 1 }) });
    assert.equal(sync.stored, 7);
    for (const [url, count] of [[paper, 1], [commentary, 4]]) {
        const { events: circleEvents } = await queryCircleForUrl(url);
        const projection = buildPageContext(url, { foreign: { circleEvents, followSet: follows } });
        assert.equal(projection.pageContext.bridgeNotices.length, count);
        assert.equal(projection.counts.claims, 0);
        assert.equal(projection.counts.responses, 0);
        assert.equal(projection.stealthEdit, null);
        assert.deepEqual(projection.items, []);
        const html = renderCorpusSection(projection.pageContext);
        assert.match(html, /Automated bridge/);
        assert.ok(html.includes(tags(circleEvents[0], 'r')[0]));
        const summary = toLookupSummary(projection);
        assert.equal(summary.bridgeNotices, count);
        assert.ok(!JSON.stringify(summary).includes(circleEvents[0].pubkey));
        const hidden = buildPageContext(url, { foreign: { circleEvents, everyoneEvents: events, expandedUnfollowed: follows.map(f => f.pubkey) } });
        assert.equal(hidden.pageContext.bridgeNotices.length, 0);
        assert.equal(hidden.counts.claims, 0);
    }
    const key = 'doi:10.1234/paper';
    const hits = await queryCircleForEdition(key);
    assert.equal(hits.length, 2);
    assert.deepEqual(relatedEditions(hits, { key }, [], null), []);
    const related = relatedEditions(hits, { key }, [], null, true, follows);
    assert.equal(related.length, 2);
    assert.ok(related.every(r => r.bridge.startsWith('Automated bridge')));
});

test('Web Lens needs an explicit verified bridge pack to surface a source notice', async () => {
    const db = new Store(':memory:');
    try {
        for (const event of research.events) await db.ingest(event);
        const query = async filter => ({ events: db.select(filter), relaysAnswered: 1 });
        const target = { type: 'source', url: paper };
        const wide = await lookup(target, query, ['wss://relay.example']);
        assert.equal(wide.events.length, 0);
        const chosen = await lookup({ ...target, pack: { kind: 30000, pubkey: TV1.pubkey, d: 'bridge:science-integrity' } }, query, ['wss://relay.example']);
        assert.equal(chosen.projection.pageContext.bridgeNotices.length, 1);
    } finally { db.close(); }
});

test('a reviewed release is pinned to the exact signed file and relay, with per-event acknowledgements and rejection handling', async () => {
    for (const enabled of [false, true]) {
        const db = new Store(':memory:');
        const app = await listen(db, { publish: enabled });
        const relay = 'ws://127.0.0.1:' + app.port;
        try {
            const { digest } = await review(research, relay);
            await assert.rejects(publish(research, relay + '/changed', digest), /Review/);
            await assert.rejects(publish(primary, relay, digest), /Review/);
            await assert.rejects(review(research, 'ws://relay.example'), /wss/);
            const edited = structuredClone(research);
            edited.events[1].content += 'modified';
            await assert.rejects(publish(edited, relay, digest), /Invalid/);
            assert.equal(db.select({ kinds: [30023] }).length, 0);
            if (!enabled) await assert.rejects(publish(research, relay, digest), /refused/);
            else {
                assert.equal(await publish(research, relay, digest), research.events.length);
                assert.equal(db.select({ kinds: [30023], '#i': ['doi:10.1234/paper'] }).length, 2);
                assert.equal(db.select({ kinds: [30040] }, { search: 'fictional' }).length, 0);
            }
        } finally { await app.close(); db.close(); }
    }
});

test('CLI creates private dedicated keys, builds offline and exports only signed public packs', () => {
    const dir = mkdtempSync(join(tmpdir(), 'xray-bridge-test-'));
    const cli = (...args) => execFileSync(process.execPath, ['packages/bridges/cli.mjs', ...args], { encoding: 'utf8', stdio: 'pipe' });
    try {
        const path = join(dir, 'test.bridge-keys'), output = join(dir, 'directory.json');
        assert.match(cli('init', path), /npub1/);
        assert.equal(statSync(path).mode & 0o777, 0o600);
        assert.throws(() => cli('init', path));
        const files = ['science', 'filings'].map(name => {
            const file = join(dir, name + '.json');
            cli('build', path, 'tests/fixtures/bridges/' + name + '.json', file);
            return file;
        });
        cli('directory', output, ...files);
        const result = readFileSync(output, 'utf8');
        assert.equal(JSON.parse(result).packs.length, 2);
        for (const secret of Object.values(JSON.parse(readFileSync(path)))) assert.ok(!result.includes(secret));
        assert.match(cli('review', files[0], 'ws://127.0.0.1:7000'), /Copies may persist/);
    } finally { rmSync(dir, { recursive: true, force: true }); }
});
