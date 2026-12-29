import 'fake-indexeddb/auto';
import assert from 'node:assert/strict';
import test from 'node:test';

globalThis.chrome = { storage: { local: { get(keys, cb) { cb({}); } } } };
const { documentIdentifiers, extractScholarlyMeta } = await import('../src/shared/platforms/scholar-meta.js');
const { articleIdentifiers, episodeKey, relatedEditions } = await import('../src/shared/context/doi.js');
const { pageIdentifiers } = await import('../src/background/overlay-doi.js');
const { EventBuilder } = await import('../src/shared/event-builder.js');
const { renderList } = await import('../src/overlay/render.js');
const { checkEdition } = await import('../src/overlay/doi-search.js');
const { CONTEXT_INDEX_DB, getCircleMeta, indexRowForEvent, queryCircleForEdition,
    upsertCircleEvents, openContextIndexDb } = await import('../src/shared/context/circle-index.js');

const pk = 'a'.repeat(64), url = 'https://journal.example/paper';
const paper = 'arxiv:2406.01234', guid = 'https://media.example/EpA?part=B&take=1';
const episode = 'podcast:item:guid:' + guid;
const snapshot = fields => EventBuilder.buildArticleEvent({ url, title: 'An edition', content: 'Text', ...fields }, [], pk);
const meta = (...values) => ({ querySelectorAll: () => values.map(content =>
    ({ getAttribute: k => ({ name: 'citation_arxiv_id', content })[k] })) });

test('arXiv URLs, declarations and saved revisions agree before forming a paper key', () => {
    const hints = documentIdentifiers(meta('arXiv:2406.01234', '2406.01234v3'));
    for (const source of [url, 'https://arxiv.org/pdf/2406.01234v3.pdf?utm_source=test#page=1',
        'https://arxiv.org/abs/2406.01234', 'https://ar5iv.labs.arxiv.org/html/2406.01234v3']) {
        assert.deepEqual(pageIdentifiers(source, null, hints), [{ key: paper, label: 'arXiv ID', version: 3 }]);
    }
    assert.equal(pageIdentifiers('https://arxiv.org/abs/math.GT/0309136v2')[0].key, 'arxiv:math.gt/0309136');
    for (const source of ['https://evilarxiv.org/abs/2406.01234', 'https://example.org/arxiv.org/abs/2406.01234',
        'https://arxiv.org/abs/2406.01234v0', 'https://arxiv.org/pdf/2406.01234.pdf/other']) {
        assert.deepEqual(pageIdentifiers(source), []);
        assert.equal(extractScholarlyMeta(meta(), source), null);
    }
    assert.equal(extractScholarlyMeta(meta('2406.01234v1'), 'https://arxiv.org/abs/2406.01234v2'), null);
    assert.equal(extractScholarlyMeta(meta('2406.01234'), 'https://arxiv.org/abs/2406.01234v2').arxiv_version, 2);
    const saved = { scholar: { arxiv_id: '2406.01234', arxiv_version: 2 } };
    assert.deepEqual(pageIdentifiers(url, saved, hints), []);
    for (const bad of ['2413.12345', '2406.01234v2junk', '2406.00001', '2406.01234v1', 'x'.repeat(160)]) {
        assert.deepEqual(pageIdentifiers(url, saved, documentIdentifiers(meta('2406.01234v2', bad))), []);
    }
});

test('30023 keeps the version and frozen tags, and emits a single base key without a revision', async () => {
    const event = await snapshot({ scholar: { arxiv_id: '2406.01234', arxiv_version: 1 } });
    const plain = await snapshot({});
    assert.deepEqual(event.tags.filter(t => ['d', 'r', 'x'].includes(t[0])),
        plain.tags.filter(t => ['d', 'r', 'x'].includes(t[0])));
    assert.deepEqual(event.tags.filter(t => t[0] === 'arxiv' || t[1] === paper || t[1] === 'arxiv'),
        [['arxiv', '2406.01234v1'], ['i', paper], ['k', 'arxiv']]);
    assert.deepEqual(articleIdentifiers(event), [{ key: paper, version: 1 }]);
    for (const tag of [['arxiv', '2406.01234v3'], ['i', 'arxiv:hep-th/9901001'], ['i', 'arxiv:broken']]) {
        assert.deepEqual(articleIdentifiers({ ...event, tags: [...event.tags, tag] }), []);
    }
    const bad = await snapshot({ scholar: { arxiv_id: '2406.01234xxx' } });
    assert.ok(!bad.tags.some(t => t[0] === 'i' && t[1].startsWith('arxiv:')));
});

test('episode GUIDs remain opaque and case-sensitive, with feed mismatches vetoed when known', async () => {
    const podcast = { episode_guid: guid, feed_guid: 'Feed-A' };
    const [id] = pageIdentifiers(url, { podcast });
    assert.equal(id.key, episode);
    assert.deepEqual(pageIdentifiers(url, { podcast: { feed_guid: 'Feed-A' } }, { episode: guid }), []);
    for (const value of [null, {}, '', ' ', ' EP', 'ab\ncd', 'ab\u202ecd', 'q'.repeat(513)]) {
        assert.equal(episodeKey(value), null);
    }
    const event = await snapshot({ podcast });
    assert.equal(relatedEditions([event], id, []).length, 1);
    assert.deepEqual(relatedEditions([event], id, [url]), []);
    for (const other of [{ feed_guid: 'Feed-A' }, { ...podcast, feed_guid: 'Feed-B' },
        { ...podcast, episode_guid: guid.toLowerCase() }]) {
        assert.deepEqual(relatedEditions([await snapshot({ podcast: other })], id, []), []);
    }
    for (const tag of [['podcast_episode_guid', 'other'], ['i', episode + 'x'], ['i', 'podcast:guid:b']]) {
        assert.deepEqual(articleIdentifiers({ ...event, tags: [...event.tags, tag] }), []);
    }
});

test('v3 Circle migration keeps DOI and sync state, indexes old arxiv tags and removes superseded keys', async () => {
    const event = await snapshot({ scholar: { arxiv_id: '2406.01234', arxiv_version: 1, doi: '10.1234/test' } });
    event.tags = event.tags.filter(t => t[1] !== paper && t[1] !== 'arxiv');
    const row = indexRowForEvent(event);
    delete row.editionKeys;
    row.doi = 'doi:10.1234/test';
    const open = globalThis.indexedDB.open(CONTEXT_INDEX_DB, 3);
    open.onupgradeneeded = () => {
        const db = open.result;
        const events = db.createObjectStore('events', { keyPath: 'key' });
        events.createIndex('byDoi', 'doi');
        events.put(row);
        db.createObjectStore('meta', { keyPath: 'id' }).put({ id: 'sync', lastSyncedAt: 456 });
    };
    await new Promise((resolve, reject) => {
        open.onsuccess = () => { open.result.close(); resolve(); };
        open.onerror = () => reject(open.error);
    });
    await openContextIndexDb();
    assert.equal((await getCircleMeta()).lastSyncedAt, 456);
    assert.deepEqual(await queryCircleForEdition(row.doi), [event]);
    assert.deepEqual(await queryCircleForEdition(paper), [event]);
    const replacement = await snapshot({ podcast: { episode_guid: guid } });
    await upsertCircleEvents([{ ...replacement, created_at: event.created_at + 1 }]);
    assert.deepEqual(await queryCircleForEdition(paper), []);
    assert.equal((await queryCircleForEdition(episode)).length, 1);
});

test('each drawer button sends only its own visible key, preserving version labels and escaping GUIDs', async () => {
    const key = episodeKey('<em>one</em>');
    const entry = { url, pubkey: pk, version: 1 };
    const editionGroups = [{ key: paper, label: 'arXiv ID', version: 3, editions: [entry] },
        { key, label: 'episode GUID', editions: [] }];
    const state = { networkEnabled: true, ring: 'circle', pageContext: { editionGroups } };
    const sent = [];
    globalThis.chrome.runtime = { sendMessage: async msg => { sent.push(msg); return { ok: true, editions: [] }; } };
    const html = renderList([], state);
    assert.match(html, /This page · arXiv v3/);
    assert.match(html, /arXiv v1/);
    assert.match(html, /&lt;em&gt;one/);
    assert.match(html, /data-group="1"/);
    assert.deepEqual(sent, []);
    await checkEdition(state, url, 'everyone', '1', () => {});
    assert.deepEqual(sent, [{ type: 'xray:overlay:pull', url, ring: 'everyone', editionKey: key }]);
    assert.equal(editionGroups[0].search, undefined);
});
