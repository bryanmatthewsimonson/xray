import 'fake-indexeddb/auto';
import assert from 'node:assert/strict';
import test from 'node:test';

globalThis.chrome = { storage: { local: { get(keys, cb) { cb({}); } } } };
const { discoveryDoi, documentDoi } = await import('../src/shared/platforms/scholar-meta.js');
const { articleDoi, relatedEditions } = await import('../src/shared/context/doi.js');
const { EventBuilder } = await import('../src/shared/event-builder.js');
const { renderList } = await import('../src/overlay/render.js');
const { checkDoi } = await import('../src/overlay/doi-search.js');
const { readDoiHint, pageDoi } = await import('../src/background/overlay-doi.js');
const { CASE_BRIEF_MARKER } = await import('../src/shared/corpus-publish.js');
const { CONTEXT_INDEX_DB, getCircleMeta, indexRowForEvent, queryCircleForDoi, queryCircleForUrl,
    upsertCircleEvents, openContextIndexDb } = await import('../src/shared/context/circle-index.js');

const doi = 'doi:10.1234/abc';
const url = 'https://press.example/article';
const mirror = 'https://repository.example/paper';
const pk = 'a'.repeat(64);
const doc = (...values) => ({ querySelectorAll: () => values.map(([name, content]) =>
    ({ getAttribute: attr => ({ name, content })[attr] })) });
const snapshot = (url, id, text) => EventBuilder.buildArticleEvent({
    url, title: 'A <paper>', content: text, scholar: { doi: id }
}, [], pk);
const request = r => new Promise((resolve, reject) => {
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
});

test('only whole bounded metadata identifiers count, and conflicting declarations veto discovery', () => {
    for (const raw of ['10.1234/ABC', 'DOI: 10.1234/AbC', 'https://doi.org/10.1234/abc']) {
        assert.equal(discoveryDoi(raw), doi);
    }
    for (const raw of ['10.1/abc', '10.1234/', '10.1234/a b', 'Cites 10.1234/abc', '10.1234/a?key=b',
        '10.1234/abc#text', '10.1234/' + 'a'.repeat(260), 'https://example.org/10.1234/abc', null, {}]) {
        assert.equal(discoveryDoi(raw), null);
    }
    assert.equal(documentDoi(doc(['dc.identifier', 'isbn:1'], ['citation_doi', '10.1234/ABC'],
        ['prism.doi', doi])), doi);
    assert.equal(documentDoi(doc(['citation_reference', doi])), undefined);
    assert.equal(documentDoi(doc(['citation_doi', doi], ['dc.identifier', 'doi:10.1234/xyz'])), null);
});

test('current metadata is read only from the original top frame and stale or conflicting sources veto discovery', async () => {
    const tab = { id: 4 };
    let topUrl = url;
    const calls = [];
    globalThis.chrome.storage.session = { get: async () => ({ focus: { url, tabId: tab.id } }) };
    globalThis.chrome.tabs = { sendMessage: async (id, msg, opts) => {
        calls.push([id, msg.type, opts.frameId]);
        return { ok: true, url: topUrl, doi };
    } };
    assert.equal(await readDoiHint({ tab }, url), doi);
    assert.equal(await readDoiHint({}, url, 'focus'), doi);
    assert.equal(await readDoiHint({}, mirror, 'focus'), null);
    topUrl = mirror;
    assert.equal(await readDoiHint({ tab }, url), null);
    assert.deepEqual(calls, Array(3).fill([4, 'xray:overlay:pageDoi', 0]));
    const saved = { scholar: { doi: '10.1234/ABC' } };
    assert.equal(pageDoi(url, saved, undefined), doi);
    assert.equal(pageDoi(url, saved, null), null);
    assert.equal(pageDoi('https://doi.org/10.1234/abc?src=reader#fragment', null), doi);
    assert.equal(pageDoi('https://doi.org/10.1234/conflict', saved, doi), null);
});

test('related editions keep the publisher URL, signer and text hash and never admit unrelated atoms', async () => {
    const first = await snapshot(url, '10.1234/abc', 'Revised text');
    const other = await snapshot(mirror, '10.1234/ABC', 'Earlier edition');
    const hash = e => e.tags.find(t => t[0] === 'x')[1];
    assert.notEqual(hash(first), hash(other));
    assert.equal(articleDoi(other), doi);
    const add = (...tag) => ({ ...other, tags: [...other.tags, tag] });
    for (const event of [add('doi', '10.1234/conflict'), add('i', 'doi:10.1234/conflict'),
        add('i', 'doi:broken'), add('t', CASE_BRIEF_MARKER), { ...other, kind: 30040 },
        { ...other, tags: [['i', doi], ['r', 'javascript:alert(1)']] }]) {
        assert.equal(articleDoi(event), null);
    }
    const rows = relatedEditions([first, other, other], doi, [url], new Set([pk]));
    assert.equal(rows.length, 1);
    assert.equal(rows[0].hash, hash(other));
    assert.equal(rows[0].url, mirror);
    assert.equal(rows[0].pubkey, pk);
    assert.equal(rows[0].content, undefined);
    const changed = { ...add('doi', '10.1234/other'), created_at: other.created_at + 1 };
    assert.deepEqual(relatedEditions([other, changed], doi, [url]), []);
});

test('v2 Circle snapshots gain a separate DOI index offline without losing sync progress or polluting URL joins', async () => {
    const other = await snapshot(mirror, '10.1234/abc', 'Earlier edition');
    const row = indexRowForEvent(other);
    delete row.doi;
    const open = globalThis.indexedDB.open(CONTEXT_INDEX_DB, 2);
    open.onupgradeneeded = () => {
        const db = open.result;
        const events = db.createObjectStore('events', { keyPath: 'key' });
        for (const name of ['Url', 'Hash', 'Coord', 'Entity']) events.createIndex('by' + name,
            { Url: 'urls', Hash: 'hashes', Coord: 'coords', Entity: 'entities' }[name], { multiEntry: true });
        events.put(row);
        db.createObjectStore('meta', { keyPath: 'id' }).put({ id: 'sync', lastSyncedAt: 123 });
        db.createObjectStore('profiles', { keyPath: 'pubkey' }).put({ pubkey: pk, name: 'Alice' });
    };
    const v2 = await request(open);
    v2.close();
    const db = await openContextIndexDb();
    assert.equal((await getCircleMeta()).lastSyncedAt, 123);
    assert.equal((await request(db.transaction('profiles').objectStore('profiles').get(pk))).name, 'Alice');
    assert.deepEqual(await queryCircleForDoi(doi), [other]);
    assert.deepEqual((await queryCircleForUrl(url)).events, []);
    assert.deepEqual((await queryCircleForUrl(mirror)).events, [other]);
    const revision = await snapshot(mirror, '10.1234/new', 'New revision');
    await upsertCircleEvents([{ ...revision, created_at: other.created_at + 1 }]);
    assert.deepEqual(await queryCircleForDoi(doi), []);
    assert.equal((await queryCircleForDoi('doi:10.1234/new')).length, 1);
});

test('the drawer escapes titles, limits scope, and sends the visible DOI only after a deliberate action', async () => {
    const event = await snapshot(mirror, '10.1234/abc', 'Earlier edition');
    const editions = relatedEditions([event], doi, [url]);
    const state = { networkEnabled: true, ring: 'circle', pageContext: { doi: { key: doi, editions } } };
    const sent = [];
    globalThis.chrome.runtime = { sendMessage: async msg => { sent.push(msg); return { ok: true, editions: [] }; } };
    const html = renderList([], state);
    assert.match(html, /Related editions/);
    assert.match(html, /A &lt;paper&gt;/);
    assert.match(html, /doi:10.1234\/abc/);
    assert.doesNotMatch(renderList([], { ...state, ring: 'mine' }), /Related editions/);
    assert.equal(sent.length, 0);
    await checkDoi(state, url, 'everyone', () => {});
    assert.deepEqual(sent, [{ type: 'xray:overlay:pull', url, ring: 'everyone', doi }]);
    assert.match(renderList([], state), /No other editions/);
});
