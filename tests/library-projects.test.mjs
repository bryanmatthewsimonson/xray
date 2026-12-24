import test from 'node:test';
import assert from 'node:assert/strict';
import 'fake-indexeddb/auto';

globalThis.chrome = { storage: { local: { get(_k, cb) { cb({}); } } } };
const { projectList, projectContents } = await import('../src/library/projects.js');
const { publications } = await import('../src/library/browse-model.js');
const { cachedPublications, openLibrary, lastCheck, storePublications } = await import('../src/library/database.js');
const { pullAuthor } = await import('../src/library/publications.js');

const author = '1'.repeat(64);
const relay = 'wss://example.test';
const other = '2'.repeat(64);
const event = (id, created_at, address = id) => ({
    id, kind: 30023, pubkey: author, tags: [['d', address]], created_at, content: 'Edition ' + id
});

test('Library keeps project aliases together, with claim, tag, publication and private source membership', () => {
    const url = 'https://river.example/claim';
    const projects = projectList({
        main: { id: 'main', name: 'River', type: 'case' },
        alias: { id: 'alias', name: 'River B', type: 'case', canonical_id: 'main', keypair: { pubkey: other } },
        foreign: { id: 'foreign', name: 'Elsewhere', type: 'case', foreign_pubkey: author },
        unrelated: { id: 'unrelated', name: 'Author', type: 'person' }
    }, [{ source_url: url, about: ['alias'] }]);
    assert.equal(projects.length, 1);
    assert.equal(projects[0].name, 'River');
    const publication = event('published', 34);
    publication.tags.push(['p', other], ['x', 'hash'], ['r', 'https://river.example/draft']);
    const sources = [
        ...publications([publication], [], [author], projects),
        { key: 'draft', local: true, entityIds: ['alias'], url: 'https://river.example/draft', articleHash: 'other' },
        { key: 'evidence', local: true, url }, { key: 'pinned' }, { key: 'elsewhere' }
    ];
    const entries = [
        { id: 'personal', type: 'source', sourceKey: 'pinned', projectId: 'alias' },
        { id: 'q', type: 'question', text: 'Investigate', projectId: 'main', created: 73 },
        { id: 'n', type: 'note', text: 'Investigated', projectId: 'alias', created: 75 },
        { id: 'x', type: 'note', text: 'Different project', projectId: 'elsewhere', created: 95 }
    ];
    const rows = () => projectContents(projects[0], sources, entries);
    assert.deepEqual(rows().sources.map(s => s.key), [sources[0].key, 'draft', 'evidence', 'pinned']);
    assert.deepEqual(Object.keys(rows()).sort(), ['memberKeys', 'sources']);
    sources[1].articleHash = 'hash';
    assert.equal(rows().sources.length, 3);
    assert.ok(rows().memberKeys.has('draft'));
});

test('Library relay cache pages inclusively, scopes by author and never replaces newer work with stale editions', async () => {
    const db = await openLibrary();
    const seen = [];
    const pages = [
        [event('new', 8000, 'report'), event('a', 7999), { ...event('foreign', 7998), pubkey: other }],
        [event('a', 7999), event('b', 7999), event('old', 7900, 'report')],
        [event('old', 7900, 'report')]
    ];
    const result = await pullAuthor({ db, author, relay, time: 8100, query: async (r, filter) => {
        assert.equal(r, relay);
        assert.deepEqual(filter.authors, [author]);
        seen.push(filter.until);
        return { complete: true, events: pages.shift() };
    } });
    assert.equal(result.complete, true);
    assert.deepEqual(seen, [undefined, 7999, 7900]);
    assert.deepEqual(result.events.map(e => e.id), ['new', 'a', 'b', 'old']);
    await storePublications(db, [event('late', 7800, 'report')]);
    assert.deepEqual((await cachedPublications(db, [author])).map(e => e.id).sort(), ['a', 'b', 'new']);
    assert.deepEqual(await cachedPublications(db, [other]), []);
    assert.equal(await lastCheck(db, [other, relay]), undefined);
    await pullAuthor({ db, author, relay, time: 8200, query: async (_, filter) => {
        assert.equal(filter.since, 4500);
        return { complete: false, events: [event('partial', 8150), event('outside', 4499)] };
    } });
    assert.equal(await lastCheck(db, [author, relay]), 8100);
    assert.deepEqual((await cachedPublications(db, [author])).map(e => e.id).sort(), ['a', 'b', 'new', 'partial']);
});
