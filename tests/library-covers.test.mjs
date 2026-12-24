import test from 'node:test';
import assert from 'node:assert/strict';
import 'fake-indexeddb/auto';

globalThis.chrome = { storage: { local: { get(_k, cb) { cb({}); } } } };
const { coverUrl, deviceRows, publications } = await import('../src/library/browse-model.js');
const { ContentExtractor } = await import('../src/shared/content-extractor.js');
const { createCoverLoader, fetchCover } = await import('../src/library/cover-cache.js');
const { putCover, getCover, MAX_COVER_BYTES } = await import('../src/library/thumbnails.js');
const { clearCovers, openLibrary } = await import('../src/library/database.js');

const hero = 'https://images.example.org/photo.jpg?size=full';
const video = 'https://www.youtube.com/watch?v=rmJwmIbFpQk';
const thumb = 'https://i.ytimg.com/vi/rmJwmIbFpQk/hqdefault.jpg';
const article = 'https://example.org/stories/one';
const image = new Blob(['thumbnail'], { type: 'image/webp' });
const pub = (...tags) => publications([{
    pubkey: 'me', kind: 30023, id: 'edition', content: 'Text', tags
}], [], ['me'])[0];

test('published and device covers use the recorded hero, then a known video thumbnail', () => {
    assert.deepEqual(pub(['image', hero], ['r', article]).covers, [hero]);
    assert.deepEqual(pub(['image', hero], ['r', video]).covers, [hero, thumb]);
    assert.deepEqual(pub(['r', video]).covers, [thumb]);
    assert.deepEqual(pub(['platform', 'youtube'], ['video_id', 'rmJwmIbFpQk']).covers, [thumb]);
    assert.deepEqual(pub(['r', article], ['platform', 'other'], ['video_id', 'rmJwmIbFpQk']).covers, []);
    assert.deepEqual(pub(['image', 'http://localhost/secret']).covers, []);
    const [local] = deviceRows([{ url: video, article: { youtube: { thumbnails: [{ url: hero }] } } }]);
    assert.deepEqual(local.covers, [hero, thumb]);
    const mirror = 'https://archive.example.org/hero.jpg';
    const [saved] = deviceRows([{ url: article, article: {
        featuredImage: hero, mediaArchive: [{ sourceRef: hero, url: mirror }]
    } }]);
    assert.deepEqual(saved.covers, [mirror, hero]);
});

test('URL import resolves relative Open Graph image paths against the fetched article', () => {
    const doc = { querySelector: s => s === 'meta[property="og:image"]'
        ? { getAttribute: attr => attr === 'content' && '../banner.png' } : null };
    assert.equal(ContentExtractor.extractFeaturedImage(doc, article), 'https://example.org/banner.png');
});

test('only HTTPS covers are fetched, with no cookies, referrer or redirects', async () => {
    for (const raw of [null, 'http://example.org', 'https://user:pw@example.org', 'https://localhost.',
        'https://intranet.', 'https://10.0.0.1', 'https://[::1]', 'https://[64:ff9b::a00:1]/example',
        'data:image/svg+xml,test', 'file:///img']) {
        assert.equal(coverUrl(raw), '');
        assert.equal(await fetchCover(raw, { fetcher: () => assert.fail('unexpected network') }), null);
    }
    const bytes = Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10, 0, 0, 0, 0);
    const blob = await fetchCover(hero + '#fragment', {
        fetcher: async (url, init) => {
            assert.equal(url, hero);
            assert.equal(init.credentials, 'omit');
            assert.equal(init.referrerPolicy, 'no-referrer');
            assert.equal(init.redirect, 'error');
            assert.ok(init.signal);
            return new Response(bytes);
        },
        resize: async (data, type) => {
            assert.equal(type, 'image/png');
            assert.deepEqual(new Uint8Array(data), bytes);
            return image;
        }
    });
    assert.equal(blob, image);
});

test('bad status, non-raster and oversized responses never reach the decoder', async () => {
    for (const response of [
        new Response('', { status: 404 }),
        new Response('<svg onload="bad"></svg>'),
        new Response('small', { headers: { 'Content-Length': '100000000' } }),
        new Response(new Uint8Array(8 * 1024 * 1024 + 1))
    ]) {
        assert.equal(await fetchCover(hero, {
            fetcher: async () => response,
            resize: () => assert.fail('should not decode')
        }), null);
    }
});

test('one download serves concurrent cards, a new tab and offline browsing, until the cache is cleared', async () => {
    await clearCovers(await openLibrary());
    const calls = [];
    const download = async url => { calls.push(url); return image; };
    const load = createCoverLoader(download);
    assert.equal(await load([hero], false), null);
    const results = await Promise.all([load([hero], true), load([hero], true)]);
    assert.deepEqual(await Promise.all(results.map(blob => blob.text())), ['thumbnail', 'thumbnail']);
    const other = createCoverLoader(download);
    assert.equal(await (await other([hero], false)).text(), 'thumbnail');
    assert.equal(await (await other([thumb, hero], true)).text(), 'thumbnail');
    assert.deepEqual(calls, [hero]);
    await other([hero + '&rev=2'], true);
    assert.deepEqual(calls, [hero, hero + '&rev=2']);
    await clearCovers(await openLibrary());
    assert.equal(await load([hero], false), null);
});

test('a failed cover backs off, permits alternatives, and can be retried later', async () => {
    await clearCovers(await openLibrary());
    const calls = [];
    const load = createCoverLoader(async url => {
        calls.push(url);
        if (url === hero) throw new Error('unreachable');
        return image;
    });
    assert.equal(await load([hero], true), null);
    assert.equal(await (await load([hero, thumb], true)).text(), 'thumbnail');
    assert.deepEqual(calls, [hero, thumb]);
    const db = await openLibrary();
    const row = await getCover(db, hero);
    assert.equal(await getCover(db, hero, row.retryAfter + 1), null);
});

test('thumbnail storage is bounded and evicts the least recently used cover', async () => {
    await clearCovers(await openLibrary());
    const db = await openLibrary();
    await putCover(db, hero, new Blob([new Uint8Array(MAX_COVER_BYTES + 1)]));
    assert.equal(await getCover(db, hero), null);
    const tx = db.transaction('covers', 'readwrite');
    const store = tx.objectStore('covers');
    for (let i = 0; i < 1024; i++) store.put({ url: hero + i, blob: image, usedAt: i });
    await getCover(db, hero + 0, 70_000);
    await putCover(db, thumb, image, 71_000);
    assert.equal(await getCover(db, hero + 1), null);
    assert.ok((await getCover(db, hero + 0)).blob);
    assert.ok((await getCover(db, thumb)).blob);
});
