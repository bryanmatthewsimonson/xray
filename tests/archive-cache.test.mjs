// Archive cache tests — Phase 7 (issue #18).
//
// Uses `fake-indexeddb` to give us a real-enough IDB in Node so we
// can exercise the open/upgrade/put/get/eviction paths without
// mocking the module's internals.

import { test } from 'node:test';
import assert from 'node:assert/strict';

// Install fake-indexeddb BEFORE the cache module is imported so the
// module's `globalThis.indexedDB` lookup lands on the fake.
await import('fake-indexeddb/auto');

// Since 13.4 the cache imports event-builder (for the canonical
// article-hash body assembly), which transitively imports Storage —
// and storage.js probes `chrome.storage.local` at module-load time.
// Stub a minimal chrome global before importing (the
// event-builder.test.mjs idiom).
globalThis.chrome = globalThis.chrome || {
    storage: { local: { get(_k, cb) { cb({}); }, set(_o, cb) { cb && cb(); }, remove(_k, cb) { cb && cb(); } } }
};

const {
    openArchiveDb, urlHash,
    saveArticle, getArticle, hasArticle, deleteArticle,
    listArticles, listArticleSummaries, listArticleKeys, getArticleByHash,
    count, clear, evictIfNeeded, _resetForTests,
    bodiesByArticleHash
} = await import('../src/shared/archive-cache.js');

async function resetStore() {
    try { await clear(); } catch (_) { /* db may not exist yet */ }
}

// ---------------------------------------------------------------------

test('archive: urlHash normalizes + shortens to 16 hex', async () => {
    const a = await urlHash('https://Example.COM/path?utm_source=x&foo=1');
    const b = await urlHash('https://example.com/path?foo=1');
    assert.equal(a, b, 'tracking-param strip + hostname lowercasing should collide');
    assert.match(a, /^[0-9a-f]{16}$/);

    const c = await urlHash('https://example.com/different');
    assert.notEqual(a, c);
});

test('archive: save + get round-trip, stamps cachedAt + lastAccessed', async () => {
    await resetStore();
    const article = { url: 'https://example.com/a', title: 'A', content: '<p>x</p>' };
    const saved = await saveArticle({ article });
    assert.match(saved.urlHash, /^[0-9a-f]{16}$/);
    assert.ok(saved.cachedAt > 0);
    assert.ok(saved.lastAccessed >= saved.cachedAt);
    assert.equal(saved.source, 'capture');
    assert.equal(saved.publishedToRelay, false);

    const fetched = await getArticle('https://example.com/a');
    assert.ok(fetched);
    assert.equal(fetched.article.title, 'A');
});

test('archive: save merges publish metadata on existing entry', async () => {
    await resetStore();
    const article = { url: 'https://example.com/b', title: 'B' };

    // Initial capture — unpublished.
    const first = await saveArticle({ article });
    assert.equal(first.publishedToRelay, false);

    // Same URL, now with publish metadata. cachedAt should stick;
    // lastAccessed should bump; publish flags should land.
    const second = await saveArticle({
        article,
        publishedToRelay: true,
        publishedEventId: 'deadbeef'.repeat(8)
    });
    assert.equal(second.cachedAt, first.cachedAt,               'cachedAt preserved');
    assert.ok(second.lastAccessed >= first.lastAccessed,         'lastAccessed bumped');
    assert.equal(second.publishedToRelay, true);
    assert.equal(second.publishedEventId, 'deadbeef'.repeat(8));
});

test('archive: hasArticle is a cheap boolean — no payload read', async () => {
    await resetStore();
    assert.equal(await hasArticle('https://example.com/c'), false);
    await saveArticle({ article: { url: 'https://example.com/c', title: 'C' } });
    assert.equal(await hasArticle('https://example.com/c'), true);
});

test('archive: delete removes entry', async () => {
    await resetStore();
    await saveArticle({ article: { url: 'https://example.com/d', title: 'D' } });
    assert.equal(await hasArticle('https://example.com/d'), true);
    await deleteArticle('https://example.com/d');
    assert.equal(await hasArticle('https://example.com/d'), false);
});

test('archive: evictIfNeeded respects LRU and published-first ordering', async () => {
    await resetStore();

    // 6 entries: 3 published (safe to evict) + 3 unpublished (precious).
    // We manually backdate lastAccessed to control eviction order.
    const db = await openArchiveDb();
    const rows = [
        { urlHash: '00'.repeat(8), url: 'https://e.com/1', article: { url: 'https://e.com/1', title: '1' }, cachedAt: 100, lastAccessed: 101, source: 'capture', publishedToRelay: true,  publishedEventId: null },
        { urlHash: '01'.repeat(8), url: 'https://e.com/2', article: { url: 'https://e.com/2', title: '2' }, cachedAt: 100, lastAccessed: 102, source: 'capture', publishedToRelay: true,  publishedEventId: null },
        { urlHash: '02'.repeat(8), url: 'https://e.com/3', article: { url: 'https://e.com/3', title: '3' }, cachedAt: 100, lastAccessed: 103, source: 'capture', publishedToRelay: true,  publishedEventId: null },
        { urlHash: '03'.repeat(8), url: 'https://e.com/4', article: { url: 'https://e.com/4', title: '4' }, cachedAt: 100, lastAccessed: 201, source: 'capture', publishedToRelay: false, publishedEventId: null },
        { urlHash: '04'.repeat(8), url: 'https://e.com/5', article: { url: 'https://e.com/5', title: '5' }, cachedAt: 100, lastAccessed: 202, source: 'capture', publishedToRelay: false, publishedEventId: null },
        { urlHash: '05'.repeat(8), url: 'https://e.com/6', article: { url: 'https://e.com/6', title: '6' }, cachedAt: 100, lastAccessed: 203, source: 'capture', publishedToRelay: false, publishedEventId: null }
    ];
    const tx = db.transaction('articles', 'readwrite');
    for (const r of rows) tx.objectStore('articles').put(r);
    await new Promise((res, rej) => { tx.oncomplete = res; tx.onerror = rej; tx.onabort = rej; });

    // Keep only 2 entries. Expected eviction order: oldest published
    // first (00, 01, 02) then oldest unpublished (03, 04), leaving
    // 05. Wait — 6 entries, keep 2, evict 4.
    //
    //   sort: published-first, then LRU-first within tier:
    //     00 (pub, LA=101)
    //     01 (pub, LA=102)
    //     02 (pub, LA=103)
    //     03 (unpub, LA=201)
    //     04 (unpub, LA=202)
    //     05 (unpub, LA=203)
    //
    //   evict the first 4 → survivors are 04 and 05.
    const removed = await evictIfNeeded(2);
    assert.equal(removed, 4);

    const remainingUrls = (await listArticles()).map((r) => r.url).sort();
    assert.deepEqual(remainingUrls, ['https://e.com/5', 'https://e.com/6']);
});

test('archive: eviction is a no-op when under the limit', async () => {
    await resetStore();
    await saveArticle({ article: { url: 'https://example.com/solo', title: 'Solo' } });
    const removed = await evictIfNeeded(500);
    assert.equal(removed, 0);
    assert.equal(await count(), 1);
});

test('archive: relay-sourced entry flagged differently from captures', async () => {
    await resetStore();
    const saved = await saveArticle({
        article: { url: 'https://example.com/reconstruct', title: 'R' },
        source:  'relay'
    });
    assert.equal(saved.source, 'relay');
});

// ---------------------------------------------------------------------
// Source documents (v3 — Phase 18 C3)
// ---------------------------------------------------------------------

test('source documents: put/get round-trip, idempotent, keyed by hash', async () => {
    const { putSourceDocument, getSourceDocument } = await import('../src/shared/archive-cache.js');
    const bytes = new TextEncoder().encode('%PDF-1.7 fake body').buffer;
    const hash = 'a'.repeat(64);

    const first = await putSourceDocument({ hash, bytes, mime: 'application/pdf', url: 'https://x.test/a.pdf' });
    assert.equal(first.stored, true);

    const row = await getSourceDocument(hash);
    assert.ok(row);
    assert.equal(row.mime, 'application/pdf');
    assert.equal(row.url, 'https://x.test/a.pdf');
    assert.equal(row.size, bytes.byteLength);
    assert.equal(new TextDecoder().decode(row.bytes), '%PDF-1.7 fake body');

    // Idempotent: a second put for the same hash leaves the row alone.
    const again = await putSourceDocument({ hash, bytes, mime: 'application/pdf', url: 'https://elsewhere.test/b.pdf' });
    assert.equal(again.stored, true);
    assert.equal((await getSourceDocument(hash)).url, 'https://x.test/a.pdf');

    assert.equal(await getSourceDocument('f'.repeat(64)), null);
    assert.equal(await getSourceDocument(''), null);
});

test('source documents: oversized bytes are refused (hash-only provenance)', async () => {
    const { putSourceDocument, getSourceDocument, SOURCE_DOC_MAX_BYTES } =
        await import('../src/shared/archive-cache.js');
    const fake = { byteLength: SOURCE_DOC_MAX_BYTES + 1 };
    const res = await putSourceDocument({ hash: 'b'.repeat(64), bytes: fake, mime: 'application/pdf' });
    assert.equal(res.stored, false);
    assert.match(res.reason, /large/i);
    assert.equal(await getSourceDocument('b'.repeat(64)), null);
});

// Age every source-document row past the pruner's 30-minute grace so
// pruneSourceOrphans actually considers it.
async function ageSourceRows() {
    const { openArchiveDb } = await import('../src/shared/archive-cache.js');
    const db = await openArchiveDb();
    const t = db.transaction('source_documents', 'readwrite');
    const store = t.objectStore('source_documents');
    await new Promise((resolve, reject) => {
        const cur = store.openCursor();
        cur.onsuccess = () => {
            const c = cur.result;
            if (!c) return resolve();
            c.update({ ...c.value, fetchedAt: 1000 });
            c.continue();
        };
        cur.onerror = () => reject(cur.error);
    });
}

test('prune: a figure shared across PDFs survives while ANY article cites it', async () => {
    const { putSourceDocument, getSourceDocument, pruneSourceOrphans } =
        await import('../src/shared/archive-cache.js');
    await resetStore();
    const HASH_A = 'a1'.repeat(32);   // PDF A — its article row is gone
    const HASH_B = 'b1'.repeat(32);   // PDF B — article row still live
    const FIG = 'f1'.repeat(32);      // figure appearing in BOTH PDFs

    await putSourceDocument({ hash: HASH_A, bytes: new ArrayBuffer(8), mime: 'application/pdf', url: 'https://a.test/a.pdf' });
    // Figure stored during A's capture: its url records A as parent.
    await putSourceDocument({ hash: FIG, bytes: new ArrayBuffer(8), mime: 'image/png', url: 'pdf-figure:' + HASH_A });
    await putSourceDocument({ hash: HASH_B, bytes: new ArrayBuffer(8), mime: 'application/pdf', url: 'https://b.test/b.pdf' });
    // B's capture of the same figure dedupes onto the existing row —
    // the parent url still names A.
    await putSourceDocument({ hash: FIG, bytes: new ArrayBuffer(8), mime: 'image/png', url: 'pdf-figure:' + HASH_B });

    // Only B's article exists; its markdown cites the shared figure.
    await saveArticle({
        article: {
            url: 'https://b.test/b.pdf', title: 'B', contentType: 'pdf',
            markdown: 'Intro\n\n![Figure 1](xray-figure:' + FIG + ')\n\nBody',
            content: 'Intro figure body',
            extraction: { source_hash: HASH_B }
        }
    });

    await ageSourceRows();
    await pruneSourceOrphans();

    assert.equal(await getSourceDocument(HASH_A), null, 'unreferenced PDF bytes pruned');
    assert.ok(await getSourceDocument(HASH_B), 'referenced PDF bytes kept');
    assert.ok(await getSourceDocument(FIG),
        'figure cited by a live article must survive its first parent\'s eviction');
});

test('prune: displaced prior versions keep their source bytes and figures', async () => {
    const { putSourceDocument, getSourceDocument, pruneSourceOrphans } =
        await import('../src/shared/archive-cache.js');
    await resetStore();
    const S1 = 'a2'.repeat(32);
    const S2 = 'b2'.repeat(32);
    const FIG1 = 'c2'.repeat(32);
    const FIG2 = 'd2'.repeat(32);
    for (const [hash, mime, url] of [
        [S1, 'application/pdf', 'https://v.test/doc.pdf'],
        [S2, 'application/pdf', 'https://v.test/doc.pdf'],
        [FIG1, 'image/png', 'pdf-figure:' + S1],
        [FIG2, 'image/png', 'pdf-figure:' + S2]
    ]) {
        await putSourceDocument({ hash, bytes: new ArrayBuffer(8), mime, url });
    }

    // v1 capture, then a re-capture with different content — v1 is
    // displaced into priorVersions (13.4 stealth-edit retention).
    await saveArticle({
        article: {
            url: 'https://v.test/doc.pdf', title: 'v1', contentType: 'pdf',
            markdown: 'v1 body ![f](xray-figure:' + FIG1 + ')',
            content: 'v1 body',
            extraction: { source_hash: S1 }
        }
    });
    await saveArticle({
        article: {
            url: 'https://v.test/doc.pdf', title: 'v2', contentType: 'pdf',
            markdown: 'v2 body ![f](xray-figure:' + FIG2 + ')',
            content: 'v2 body different',
            extraction: { source_hash: S2 }
        }
    });
    const rec = await getArticle('https://v.test/doc.pdf');
    assert.equal((rec.priorVersions || []).length, 1, 'v1 snapshot retained');

    await ageSourceRows();
    await pruneSourceOrphans();

    assert.ok(await getSourceDocument(S2), 'current version bytes kept');
    assert.ok(await getSourceDocument(FIG2), 'current version figure kept');
    assert.ok(await getSourceDocument(S1),
        'displaced version\'s source bytes are still local evidence');
    assert.ok(await getSourceDocument(FIG1), 'displaced version\'s figure kept');
});

test('prune: a re-captured document is protected by a refreshed grace window', async () => {
    const { putSourceDocument, getSourceDocument, pruneSourceOrphans } =
        await import('../src/shared/archive-cache.js');
    await resetStore();
    const HASH = 'e3'.repeat(32);
    await putSourceDocument({ hash: HASH, bytes: new ArrayBuffer(8), mime: 'application/pdf', url: 'https://r.test/doc.pdf' });
    await ageSourceRows();   // simulate: first capture was long ago, row unreferenced
    // Re-capture dedupe hit — must refresh fetchedAt so a concurrent
    // prune can't delete the bytes before the article row lands.
    await putSourceDocument({ hash: HASH, bytes: new ArrayBuffer(8), mime: 'application/pdf', url: 'https://r.test/doc.pdf' });
    await pruneSourceOrphans();
    assert.ok(await getSourceDocument(HASH),
        'bytes of an in-flight re-capture must survive the pruner');
});

test('archive: delete removes the row TOGETHER with its prior versions (S4)', async () => {
    await resetStore();
    // Two saves with different bodies → the second displaces the first
    // into priorVersions; delete must take the whole row, snapshot
    // included — a dangling prior would resurrect "deleted" content.
    await saveArticle({ article: { url: 'https://example.com/s4', title: 'v1', content: 'first body' } });
    await saveArticle({ article: { url: 'https://example.com/s4', title: 'v2', content: 'second body, different' } });
    const before = await getArticle('https://example.com/s4');
    assert.ok(Array.isArray(before.priorVersions) && before.priorVersions.length === 1,
        'precondition: the displaced version was snapshotted');
    await deleteArticle('https://example.com/s4');
    assert.equal(await getArticle('https://example.com/s4'), null);
    assert.equal(await hasArticle('https://example.com/s4'), false);
});

test('archive: deleting an absent row is a harmless no-op (S4)', async () => {
    await resetStore();
    await assert.doesNotReject(() => deleteArticle('https://example.com/never-saved'));
    // And URL-normalization applies: delete by a tracking-param variant
    // removes the row saved under the canonical form.
    await saveArticle({ article: { url: 'https://example.com/s4b', title: 'T' } });
    await deleteArticle('https://example.com/s4b?utm_source=x');
    assert.equal(await hasArticle('https://example.com/s4b'), false,
        'delete joins through the same normalizer as save');
});

// ---- bodiesByArticleHash (the re-grounding resolver) -----------------

test('bodiesByArticleHash: resolves current AND retained prior bodies by hash', async () => {
    await resetStore();
    await saveArticle({ article: {
        url: 'https://reground.test/a', title: 'A', content: 'The first body says alpha.\n' } });
    await saveArticle({ article: {
        url: 'https://reground.test/b', title: 'B', content: 'The second body says beta.\n' } });
    const rows = await listArticles();
    const byUrl = {};
    for (const r of rows) byUrl[r.url] = r;
    const hashA = byUrl['https://reground.test/a'].articleHash;
    const hashB = byUrl['https://reground.test/b'].articleHash;
    assert.match(hashA, /^[0-9a-f]{64}$/);

    const got = await bodiesByArticleHash([hashA, hashB]);
    assert.equal(got.size, 2);
    assert.ok(got.get(hashA).text.includes('alpha'));
    assert.equal(got.get(hashA).vintage, 'current');
    assert.equal(got.get(hashA).title, 'A');

    // Re-capture A with edited text: the displaced version is retained,
    // so its OLD hash must still resolve — an extraction record anchored
    // to it is grounded against text we still hold, not discarded.
    await saveArticle({ article: {
        url: 'https://reground.test/a', title: 'A', content: 'The first body says ALPHA PRIME.\n' } });
    const after = await listArticles();
    const newHash = after.find((r) => r.url === 'https://reground.test/a').articleHash;
    assert.notEqual(newHash, hashA, 'an edit changes the content hash');

    const both = await bodiesByArticleHash([hashA, newHash]);
    assert.equal(both.size, 2, 'the prior version is still resolvable');
    assert.equal(both.get(hashA).vintage, 'prior');
    assert.ok(both.get(hashA).text.includes('alpha'), 'the PRIOR text, not the current one');
    assert.equal(both.get(newHash).vintage, 'current');
    assert.ok(both.get(newHash).text.includes('ALPHA PRIME'));
});

test('bodiesByArticleHash: a row whose body assembles EMPTY is never returned', async () => {
    await resetStore();
    // assembleArticleBody reads `content`; a row with none assembles to
    // '' and therefore carries sha256('') — a degenerate identity every
    // such row shares. Returning it would let one empty row answer for
    // another's hash, so an empty body is treated as no body.
    await saveArticle({ article: { url: 'https://reground.test/empty', title: 'no body' } });
    const rows = await listArticles();
    const empty = rows.find((r) => r.url === 'https://reground.test/empty');
    assert.equal(empty.articleHash,
        'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
        'sha256 of the empty string — the tell that a fixture set no content');
    assert.equal((await bodiesByArticleHash([empty.articleHash])).size, 0);
});

test('bodiesByArticleHash: an unknown hash is ABSENT, not an error', async () => {
    await resetStore();
    await saveArticle({ article: { url: 'https://reground.test/only', content: 'body\n' } });
    const got = await bodiesByArticleHash(['f'.repeat(64)]);
    assert.equal(got.size, 0, 'a hash this machine holds no text for is simply absent');
    // Junk input is tolerated rather than thrown on — the caller feeds it
    // whatever an imported file happened to contain.
    assert.equal((await bodiesByArticleHash([])).size, 0);
    assert.equal((await bodiesByArticleHash(null)).size, 0);
    assert.equal((await bodiesByArticleHash([null, '', 42])).size, 0);
});

test('memory hygiene: listArticleSummaries strips heavy bodies/screenshots while preserving metadata and key/hash hydration', async () => {
    await resetStore();
    const bigBody = 'x'.repeat(20000);
    const bigShot = 'data:image/png;base64,' + 'A'.repeat(10000);
    await saveArticle({
        article: {
            url: 'https://summary.test/doc',
            title: 'Version 1',
            author: 'Reporter',
            content: bigBody,
            markdown: '# V1\n\n' + bigBody,
            textContent: bigBody,
            transcript: 'transcript text here',
            evidence: { screenshot: bigShot, htmlSnapshot: '<html>huge</html>', sha256: 'deadbeef' },
            extraction: { source_hash: 'a'.repeat(64) },
            entities: [{ entity_id: 'ent_1', name: 'Org' }],
            links: ['https://source.test/ref']
        }
    });
    await saveArticle({
        article: {
            url: 'https://summary.test/doc',
            title: 'Version 2',
            author: 'Reporter',
            content: bigBody + ' updated',
            markdown: '# V2\n\n' + bigBody + ' updated',
            textContent: bigBody + ' updated',
            transcript: 'transcript v2',
            evidence: { screenshot: bigShot, htmlSnapshot: '<html>huge2</html>', sha256: 'cafebabe' },
            extraction: { source_hash: 'b'.repeat(64) },
            entities: [{ entity_id: 'ent_1', name: 'Org' }],
            links: ['https://source.test/ref']
        }
    });

    const summaries = await listArticleSummaries();
    assert.equal(summaries.length, 1);
    const s = summaries[0];
    assert.equal(s.article.title, 'Version 2');
    assert.equal(s.article.content, undefined, 'body content stripped');
    assert.equal(s.article.markdown, undefined, 'markdown stripped');
    assert.equal(s.article.textContent, undefined, 'textContent stripped');
    assert.equal(s.article.transcript, undefined, 'transcript stripped');
    assert.equal(s.article.evidence?.screenshot, undefined, 'screenshot stripped');
    assert.equal(s.article.evidence?.htmlSnapshot, undefined, 'htmlSnapshot stripped');
    assert.equal(s.article._hasScreenshot, true, 'screenshot flag preserved');
    assert.ok(s.article._bodyLength > 20000, 'body length preserved');
    assert.ok(s.article._transcriptLength > 0, 'transcript length preserved');
    assert.equal(s.article.extraction?.source_hash, 'b'.repeat(64));
    assert.equal(s.article.entities.length, 1);
    assert.equal(s.article.links.length, 1);
    assert.equal(s.priorVersions.length, 1);
    assert.equal(s.priorVersions[0].article, undefined, 'priorVersion body stripped');
    assert.ok(s.priorVersions[0].articleHash, 'priorVersion articleHash preserved');

    const keys = await listArticleKeys();
    assert.deepEqual(keys, [s.urlHash]);
    const hydrated = await getArticleByHash(keys[0]);
    assert.ok(hydrated.article.markdown.includes('# V2'), 'getArticleByHash restores full body on demand');
});

test('memory hygiene: buildMemberUnits hydrates case member bodies on demand from listArticleSummaries()', async () => {
    const { buildMemberUnits } = await import('../src/shared/case-synthesis.js');
    const { assertionClaimCoverage } = await import('../src/shared/map-artifacts.js');
    await resetStore();
    await saveArticle({
        article: {
            url: 'https://case.test/member',
            title: 'Member Report',
            content: 'The furin cleavage site is absent in the closest known relatives.',
            entities: [{ entity_id: 'case_1', name: 'Case One', type: 'case' }]
        }
    });
    const summaries = await listArticleSummaries();
    assert.equal(summaries[0].article.content, undefined, 'summary stripped raw body');
    assert.ok(summaries[0].article._bodyLength > 0);

    const units = await buildMemberUnits({
        case: { id: 'case_1', name: 'Case One', type: 'case' },
        membership_ids: ['case_1'],
        orbit: { claims: [] },
        wire: { articles: [] },
        claimsById: {
            claim_1: {
                id: 'claim_1',
                text: 'Furin cleavage site absent',
                quote: 'The furin cleavage site is absent in the closest known relatives.',
                source_url: 'https://case.test/member',
                about: ['case_1'],
                created: 100
            }
        },
        articles: summaries
    });
    assert.equal(units.length, 1);
    assert.ok(units[0].text.includes('furin cleavage site'), 'member body hydrated on demand for grounding & coverage');
    const start = units[0].text.indexOf('The furin cleavage site');
    const cov = assertionClaimCoverage({
        assertions: [{ key: 'a:1', start, end: start + 65, quote: 'The furin cleavage site is absent in the closest known relatives.' }]
    }, units[0]);
    assert.equal(cov['a:1'], 'claim_1', 'extraction-covered matches claim against hydrated member body');
});
