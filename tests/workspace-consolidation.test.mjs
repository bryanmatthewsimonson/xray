// Legacy workspace consolidation & case-binding removal tests (2026-12-14).
//
// Pins:
//   1. detectLegacyWorkspaces finds pre-unification workspaces from the
//      registry, ws:<id>:* keys, active_workspace, and <db>::<id> IDBs,
//      ordering the previously-active workspace first; clean installs
//      return [].
//   2. collectLegacyWorkspaceSnapshot exports a valid xray-backup/1
//      snapshot and NEVER mints empty IDB shells for absent databases.
//   3. consolidateAllLegacyWorkspaces accrues storage (INCLUDING same-
//      device local_keys with local-wins + honest collision reporting)
//      and all three content IndexedDBs (archive + source bytes, audits
//      + re-grounded article-extractions, normalized event journal) into
//      the unified archive, non-destructively and idempotently, under the
//      canonical lock order (xray.local_keys → xray.entities).
//   4. removeLegacyWorkspace / removeAllLegacyWorkspaces removes legacy
//      ws:* keys, legacy content+cache IDBs, and stale metadata without
//      touching the unified archive.
//   5. Surface seam guards: active-case chrome, workspace switcher, and
//      capture auto-tagging are gone; legacy-workspace UI is hidden by
//      default.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

await import('fake-indexeddb/auto');

// Callback-style chrome.storage.local stub.
const _store = new Map();
const localArea = {
    get(keys, cb) {
        if (keys === null) { cb(Object.fromEntries(_store)); return; }
        const out = {};
        for (const k of Array.isArray(keys) ? keys : [keys]) {
            if (_store.has(k)) out[k] = _store.get(k);
        }
        cb(out);
    },
    set(obj, cb) {
        for (const [k, v] of Object.entries(obj)) _store.set(k, v);
        cb && cb();
    },
    remove(keys, cb) {
        for (const k of Array.isArray(keys) ? keys : [keys]) _store.delete(k);
        cb && cb();
    },
    onChanged: { addListener() {} }
};
globalThis.chrome = { storage: { local: localArea } };

const { Storage } = await import('../src/shared/storage.js');
const { LocalKeyManager } = await import('../src/shared/local-key-manager.js');
const { BACKUP_FORMAT, validateBackup } = await import('../src/shared/backup.js');
const {
    detectLegacyWorkspaces,
    collectLegacyWorkspaceSnapshot,
    consolidateLegacyWorkspace,
    consolidateAllLegacyWorkspaces,
    removeLegacyWorkspace,
    removeAllLegacyWorkspaces,
    mergeLocalKeysValue,
    legacyWorkspaceDbName,
    LEGACY_WORKSPACES_KEY,
    LEGACY_ACTIVE_WORKSPACE_KEY
} = await import('../src/shared/workspace-consolidation.js');
const {
    openArchiveDb, getArticle, listArticles, getSourceDocument, urlHash, _resetForTests: resetArchiveDb
} = await import('../src/shared/archive-cache.js');
const {
    openAuditDb, getRun, getArticleExtraction, _resetForTests: resetAuditDb
} = await import('../src/shared/audit/audit-cache.js');
const {
    openEventJournalDb, getByEventId, _resetForTests: resetJournalDb
} = await import('../src/shared/event-journal.js');
const { TV1, TV2, TV3 } = await import('./tools/fixture-keys.mjs');

const readRepo = (p) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');

function deleteDb(name) {
    return new Promise((resolve) => {
        const req = globalThis.indexedDB.deleteDatabase(name);
        req.onsuccess = () => resolve();
        req.onerror = () => resolve();
        req.onblocked = () => resolve();
    });
}

async function seedLegacyDb(name, version, stores) {
    await deleteDb(name);
    const db = await new Promise((resolve, reject) => {
        const open = globalThis.indexedDB.open(name, version);
        open.onupgradeneeded = () => {
            const d = open.result;
            for (const [storeName, { keyPath, rows: _rows }] of Object.entries(stores)) {
                if (!d.objectStoreNames.contains(storeName)) {
                    d.createObjectStore(storeName, { keyPath });
                }
            }
        };
        open.onsuccess = () => resolve(open.result);
        open.onerror = () => reject(open.error);
    });
    for (const [storeName, { rows }] of Object.entries(stores)) {
        await new Promise((resolve, reject) => {
            const tx = db.transaction(storeName, 'readwrite');
            const st = tx.objectStore(storeName);
            for (const r of rows) st.put(r);
            tx.oncomplete = () => resolve();
            tx.onerror = () => reject(tx.error);
        });
    }
    db.close();
}

async function resetAll() {
    _store.clear();
    LocalKeyManager.keys.clear();
    resetArchiveDb();
    resetAuditDb();
    resetJournalDb();
    for (const base of ['xray-archive', 'xray-audits', 'xray-events', 'xray-portal', 'xray-network']) {
        await deleteDb(base);
    }
    if (typeof globalThis.indexedDB.databases === 'function') {
        for (const info of await globalThis.indexedDB.databases()) {
            if (info && info.name && info.name.includes('::')) await deleteDb(info.name);
        }
    }
}

const keyRec = (name, tv) => ({
    name, privateKey: tv.privateKey, pubkey: tv.pubkey, npub: tv.npub, nsec: tv.nsec, metadata: {}, created: 1700000000
});

// ------------------------------------------------------------------
// 1. Detection
// ------------------------------------------------------------------

test('detectLegacyWorkspaces: clean install and default-only metadata return empty list', async () => {
    await resetAll();
    let found = await detectLegacyWorkspaces();
    assert.deepEqual(found.workspaces, []);
    assert.equal(found.hasLegacyMetadata, false);

    _store.set(LEGACY_WORKSPACES_KEY, JSON.stringify({ default: { id: 'default', label: 'Default workspace', created: 1 } }));
    _store.set(LEGACY_ACTIVE_WORKSPACE_KEY, JSON.stringify('default'));
    found = await detectLegacyWorkspaces();
    assert.deepEqual(found.workspaces, []);
    assert.equal(found.hasLegacyMetadata, true);
});

test('detectLegacyWorkspaces: discovers from registry, orphaned ws:* keys, active_workspace, and ::ws DBs; previously active first', async () => {
    await resetAll();
    _store.set(LEGACY_WORKSPACES_KEY, JSON.stringify({
        default: { id: 'default', label: 'Default workspace', created: 1 },
        ws_old: { id: 'ws_old', label: 'Eggs', created: 100, case_entity_id: 'entity_1111111111111111' },
        ws_cur: { id: 'ws_cur', label: 'COVID', created: 200, case_entity_id: 'entity_2222222222222222' }
    }));
    _store.set(LEGACY_ACTIVE_WORKSPACE_KEY, JSON.stringify('ws_cur'));
    _store.set('ws:ws_orphan:entities', JSON.stringify({ entity_3333333333333333: { id: 'entity_3333333333333333', name: 'Orphan' } }));
    await seedLegacyDb('xray-archive::ws_dbonly', 3, {
        articles: { keyPath: 'urlHash', rows: [{ urlHash: 'a1', url: 'https://example.com/dbonly', article: { title: 'DB Only' } }] }
    });

    const { workspaces, activeId } = await detectLegacyWorkspaces();
    assert.equal(activeId, 'ws_cur');
    assert.equal(workspaces[0].id, 'ws_cur', 'previously-active workspace sorts first');
    assert.equal(workspaces[0].label, 'COVID');
    assert.equal(workspaces[0].wasActive, true);
    const ids = workspaces.map((w) => w.id);
    assert.ok(ids.includes('ws_old'));
    assert.ok(ids.includes('ws_orphan'), 'orphaned ws:* storage keys detected even without registry entry');
    assert.ok(ids.includes('ws_dbonly'), 'orphaned ::ws_* IDB detected via indexedDB.databases()');
});

// ------------------------------------------------------------------
// 2. Snapshot & non-minting IDB rule
// ------------------------------------------------------------------

test('collectLegacyWorkspaceSnapshot exports xray-backup/1 and never mints empty shells for absent DBs', async () => {
    await resetAll();
    _store.set('ws:ws_snap:entities', JSON.stringify({ e1: { id: 'e1', name: 'Alice', type: 'person' } }));
    _store.set('ws:ws_snap:xray:llm:key', JSON.stringify('sk-never'));
    const bytes = new Uint8Array([1, 2, 3, 4]).buffer;
    await seedLegacyDb('xray-archive::ws_snap', 3, {
        articles: { keyPath: 'urlHash', rows: [{ urlHash: 'h1', url: 'https://example.com/1', article: { title: 'Doc 1' } }] },
        source_documents: { keyPath: 'hash', rows: [{ hash: 's1', url: 'https://example.com/1.pdf', bytes }] }
    });

    const snap = await collectLegacyWorkspaceSnapshot('ws_snap');
    assert.equal(snap.format, BACKUP_FORMAT);
    assert.equal(snap.workspaceId, 'ws_snap');
    assert.deepEqual(validateBackup(snap), []);
    assert.ok('entities' in snap.storage);
    assert.ok(!('xray:llm:key' in snap.storage), 'non-content keys never ride');
    assert.equal(snap.databases['xray-archive'].articles.length, 1);
    assert.equal(snap.databases['xray-archive'].source_documents.length, 1);
    assert.deepEqual(snap.databases['xray-audits'], {}, 'absent legacy DB dumps empty');

    // Absent legacy DB must NOT have been minted on disk.
    const existingNames = (await globalThis.indexedDB.databases()).map((d) => d.name);
    assert.ok(!existingNames.includes('xray-audits::ws_snap'), 'never mints an empty shell for an absent legacy DB');
    assert.ok(!existingNames.includes('xray-events::ws_snap'), 'never mints an empty shell for an absent legacy DB');

    await assert.rejects(() => collectLegacyWorkspaceSnapshot('default'), /non-default/);
    await assert.rejects(() => collectLegacyWorkspaceSnapshot(''), /non-default/);
});

// ------------------------------------------------------------------
// 3. mergeLocalKeysValue (same-device entity key accrual)
// ------------------------------------------------------------------

test('mergeLocalKeysValue: local wins, identical is idempotent, different material reports collision', () => {
    const local = JSON.stringify({
        'entity:shared_same': keyRec('entity:shared_same', TV1),
        'entity:shared_diff': keyRec('entity:shared_diff', TV1),
        'xray:user': keyRec('xray:user', TV1)
    });
    const incoming = JSON.stringify({
        'entity:shared_same': keyRec('entity:shared_same', TV1),
        'entity:shared_diff': keyRec('entity:shared_diff', TV2),
        'entity:only_legacy': keyRec('entity:only_legacy', TV3),
        'xray:user': keyRec('xray:user', TV2)
    });
    const res = mergeLocalKeysValue(local, incoming);
    assert.equal(res.added, 1);
    assert.deepEqual(res.collisions.sort(), ['entity:shared_diff', 'xray:user']);
    const merged = JSON.parse(res.value);
    assert.equal(merged['entity:shared_diff'].privateKey, TV1.privateKey, 'local key wins on collision');
    assert.equal(merged['xray:user'].privateKey, TV1.privateKey, 'local sync key wins on collision');
    assert.equal(merged['entity:only_legacy'].privateKey, TV3.privateKey, 'legacy-only entity key accrues');
});

// ------------------------------------------------------------------
// 4. End-to-end consolidation (storage + local_keys + all 3 IDBs)
// ------------------------------------------------------------------

test('consolidateAllLegacyWorkspaces: merges entities, local_keys, claims, archive+bytes, audits+extractions, and v1 journal rows non-destructively and idempotently', async () => {
    await resetAll();
    // Unified bare archive starts with one entity, one key, and one claim.
    _store.set('entities', JSON.stringify({
        entity_0000000000000001: { id: 'entity_0000000000000001', name: 'Shared Person', type: 'person', keyName: 'entity:entity_0000000000000001' }
    }));
    _store.set('local_keys', JSON.stringify({
        'entity:entity_0000000000000001': keyRec('entity:entity_0000000000000001', TV1)
    }));
    _store.set('article_claims', JSON.stringify({
        claim_local: { id: 'claim_local', text: 'Local claim' }
    }));

    // Legacy active workspace ws_covid holds a colliding entity (different key),
    // a new entity + key, claims, an article + PDF bytes, an audit run, an
    // extraction record whose quote grounds in the consolidated article body,
    // and a v1-shaped event journal row.
    _store.set(LEGACY_WORKSPACES_KEY, JSON.stringify({
        default: { id: 'default', label: 'Default workspace', created: 1 },
        ws_covid: { id: 'ws_covid', label: 'COVID', created: 10 }
    }));
    _store.set(LEGACY_ACTIVE_WORKSPACE_KEY, JSON.stringify('ws_covid'));
    _store.set('ws:ws_covid:entities', JSON.stringify({
        entity_0000000000000001: { id: 'entity_0000000000000001', name: 'Shared Person (COVID)', type: 'person', keyName: 'entity:entity_0000000000000001' },
        entity_0000000000000002: { id: 'entity_0000000000000002', name: 'COVID Case', type: 'case', keyName: 'entity:entity_0000000000000002' }
    }));
    _store.set('ws:ws_covid:local_keys', JSON.stringify({
        'entity:entity_0000000000000001': keyRec('entity:entity_0000000000000001', TV2),
        'entity:entity_0000000000000002': keyRec('entity:entity_0000000000000002', TV3)
    }));
    _store.set('ws:ws_covid:article_claims', JSON.stringify({
        claim_covid: { id: 'claim_covid', text: 'COVID claim' }
    }));

    const articleHash = 'a'.repeat(64);
    const pdfBytes = new Uint8Array([37, 80, 68, 70]).buffer;
    const covidUrl = 'https://example.com/covid-paper';
    const covidUrlHash = await urlHash(covidUrl);
    await seedLegacyDb('xray-archive::ws_covid', 3, {
        articles: {
            keyPath: 'urlHash',
            rows: [{
                urlHash: covidUrlHash,
                url: covidUrl,
                articleHash,
                cachedAt: 1700000000,
                lastAccessed: 1700000000,
                publishedToRelay: false,
                article: {
                    url: 'https://example.com/covid-paper',
                    title: 'Proximal Origin',
                    markdown: 'The virus was studied closely in Wuhan laboratories.',
                    content: '<p>The virus was studied closely in Wuhan laboratories.</p>',
                    _contentIsMarkdown: true
                }
            }]
        },
        source_documents: {
            keyPath: 'hash',
            rows: [{ hash: 'pdfhash1', url: 'https://example.com/covid-paper.pdf', bytes: pdfBytes, mimeType: 'application/pdf' }]
        }
    });
    await seedLegacyDb('xray-audits::ws_covid', 7, {
        runs: {
            keyPath: 'id',
            rows: [{ id: 'run_covid_1', articleHash, runAt: 1700000100, modules: {} }]
        },
        'article-extractions': {
            keyPath: 'articleHash',
            rows: [{
                articleHash,
                url: 'https://example.com/covid-paper',
                title: 'Proximal Origin',
                assertions: [{
                    id: 'a1',
                    text: 'The virus was studied in Wuhan',
                    quote: 'The virus was studied closely in Wuhan laboratories.',
                    start: 999, // bogus foreign offset — must be re-grounded against the consolidated body
                    end: 1050,
                    status: 'open',
                    load_bearing: true,
                    about: []
                }],
                entities: [],
                sources: [],
                open_questions: [],
                positions: [],
                provenance: []
            }]
        }
    });
    const evId = 'e'.repeat(64);
    await seedLegacyDb('xray-events::ws_covid', 1, {
        published_events: {
            keyPath: 'eventId',
            rows: [{
                eventId: evId,
                kind: 30023,
                pubkey: TV1.pubkey,
                address: `30023:${TV1.pubkey}:covid-paper`,
                publishedAt: 1700000200,
                relays: [{ url: 'wss://relay.example', success: true, assumed: false }],
                event: {
                    id: evId, kind: 30023, pubkey: TV1.pubkey, created_at: 1700000200,
                    tags: [['d', 'covid-paper']], content: 'body', sig: '0'.repeat(128)
                }
            }]
        }
    });

    const { results, totalErrors } = await consolidateAllLegacyWorkspaces();
    assert.equal(totalErrors, 0);
    assert.equal(results.length, 1);
    const r = results[0];
    assert.equal(r.wsId, 'ws_covid');
    assert.equal(r.label, 'COVID');
    assert.equal(r.localKeysAdded, 1);
    assert.deepEqual(r.keyCollisions, ['entity:entity_0000000000000001']);

    // Unified storage holds both local and consolidated entities/keys/claims.
    const entities = JSON.parse(_store.get('entities'));
    assert.equal(entities.entity_0000000000000001.name, 'Shared Person', 'local entity wins on collision');
    assert.equal(entities.entity_0000000000000002.name, 'COVID Case', 'legacy entity accrued');
    const keys = JSON.parse(_store.get('local_keys'));
    assert.equal(keys['entity:entity_0000000000000001'].privateKey, TV1.privateKey, 'local key wins on collision');
    assert.equal(keys['entity:entity_0000000000000002'].privateKey, TV3.privateKey, 'legacy entity key accrued');
    assert.equal(LocalKeyManager.getKey('entity:entity_0000000000000002').pubkey, TV3.pubkey, 'LocalKeyManager refreshed');
    const claims = JSON.parse(_store.get('article_claims'));
    assert.ok(claims.claim_local && claims.claim_covid, 'claims merged');

    // Unified IndexedDBs hold consolidated archive, source bytes, audit, re-grounded extraction, and v2-normalized journal row.
    const art = await getArticle('https://example.com/covid-paper');
    assert.ok(art && art.article.title === 'Proximal Origin', 'archived article consolidated');
    assert.equal((await listArticles()).length, 1);
    const doc = await getSourceDocument('pdfhash1');
    assert.ok(doc && doc.bytes instanceof ArrayBuffer && doc.bytes.byteLength === 4, 'PDF source bytes preserved');
    const run = await getRun('run_covid_1');
    assert.ok(run && run.id === 'run_covid_1', 'audit run consolidated');
    const ext = await getArticleExtraction(articleHash);
    assert.ok(ext && ext.assertions.length === 1, 'article extraction consolidated');
    assert.notEqual(ext.assertions[0].start, 999, 'extraction quote re-grounded against consolidated local body');
    const jRow = await getByEventId(evId);
    assert.ok(jRow && jRow.flush && jRow.flush.state === 'flushed', 'v1 journal row normalized to v2 shape');

    // Non-destructive: legacy keys + DB remain intact; stale active_workspace pointer cleared.
    assert.ok(_store.has('ws:ws_covid:entities'), 'legacy storage keys preserved until explicit removal');
    assert.equal(_store.has(LEGACY_ACTIVE_WORKSPACE_KEY), false, 'stale active_workspace pointer cleared');

    // Idempotent on re-run: zero new rows added.
    const second = await consolidateAllLegacyWorkspaces();
    assert.equal(second.totalErrors, 0);
    assert.equal(second.results[0].storage.idsAdded, 0);
    assert.equal(second.results[0].localKeysAdded, 0);
    assert.equal(second.results[0].databases['xray-archive'].articles.added, 0);
});

test('consolidateLegacyWorkspace refuses a legacy database newer than this install understands, writing nothing', async () => {
    await resetAll();
    _store.set('ws:ws_future:entities', JSON.stringify({ entity_0000000000000009: { id: 'entity_0000000000000009', name: 'Future' } }));
    await seedLegacyDb('xray-archive::ws_future', 999, {
        articles: { keyPath: 'urlHash', rows: [] }
    });
    await assert.rejects(() => consolidateLegacyWorkspace('ws_future'), /newer than this X-Ray understands/);
    assert.equal(_store.has('entities'), false, 'nothing written when version pre-flight refuses');
});

test('consolidateLegacyWorkspace takes locks in canonical order (xray.local_keys → xray.entities)', async () => {
    await resetAll();
    _store.set('ws:ws_lock:entities', JSON.stringify({ e1: { id: 'e1', name: 'A', type: 'person' } }));
    const taken = [];
    const locks = { request(name, cb) { taken.push(name); return Promise.resolve().then(() => cb({ name })); } };
    const saved = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    Object.defineProperty(globalThis, 'navigator', { value: { locks }, configurable: true, writable: true });
    try {
        await consolidateLegacyWorkspace('ws_lock');
    } finally {
        if (saved) Object.defineProperty(globalThis, 'navigator', saved);
        else delete globalThis.navigator;
    }
    assert.deepEqual(taken, ['xray.local_keys', 'xray.entities']);
});

// ------------------------------------------------------------------
// 5. Explicit cleanup after consolidation
// ------------------------------------------------------------------

test('removeLegacyWorkspace & removeAllLegacyWorkspaces delete legacy keys, content+cache DBs, and stale metadata while keeping unified archive intact', async () => {
    await resetAll();
    _store.set('entities', JSON.stringify({ keep: { id: 'keep', name: 'Unified' } }));
    _store.set(LEGACY_WORKSPACES_KEY, JSON.stringify({
        default: { id: 'default', label: 'Default workspace', created: 1 },
        ws_a: { id: 'ws_a', label: 'A', created: 10 },
        ws_b: { id: 'ws_b', label: 'B', created: 20 }
    }));
    _store.set(LEGACY_ACTIVE_WORKSPACE_KEY, JSON.stringify('ws_a'));
    _store.set('ws:ws_a:entities', JSON.stringify({ a: {} }));
    _store.set('ws:ws_b:entities', JSON.stringify({ b: {} }));

    // Seed bare archive + legacy content & derived cache DBs.
    await openArchiveDb();
    await openAuditDb();
    await openEventJournalDb();
    await seedLegacyDb(legacyWorkspaceDbName('xray-archive', 'ws_a'), 3, { articles: { keyPath: 'urlHash', rows: [] } });
    await seedLegacyDb(legacyWorkspaceDbName('xray-portal', 'ws_a'), 1, { events: { keyPath: 'id', rows: [] } });

    const r1 = await removeLegacyWorkspace('ws_a');
    assert.equal(r1.wsId, 'ws_a');
    assert.equal(_store.has('ws:ws_a:entities'), false);
    assert.equal(_store.has('ws:ws_b:entities'), true, 'other legacy workspace stays until removed');
    assert.equal(_store.has(LEGACY_WORKSPACES_KEY), true, 'registry kept while ws_b remains');
    assert.equal(_store.has(LEGACY_ACTIVE_WORKSPACE_KEY), false, 'pointer cleared when removing its target');

    const dbsAfterA = (await globalThis.indexedDB.databases()).map((d) => d.name);
    assert.ok(!dbsAfterA.includes('xray-archive::ws_a'), 'legacy content DB deleted');
    assert.ok(!dbsAfterA.includes('xray-portal::ws_a'), 'legacy derived cache DB deleted');
    assert.ok(dbsAfterA.includes('xray-archive'), 'unified archive DB untouched');

    await removeAllLegacyWorkspaces();
    assert.equal(_store.has('ws:ws_b:entities'), false);
    assert.equal(_store.has(LEGACY_WORKSPACES_KEY), false, 'registry removed when no non-default workspaces remain');
    assert.equal(_store.has(LEGACY_ACTIVE_WORKSPACE_KEY), false);
    assert.equal(_store.get('entities'), JSON.stringify({ keep: { id: 'keep', name: 'Unified' } }), 'unified entities untouched');

    // Storage.keys() hides legacy ws:* keys while they exist.
    _store.set('ws:ws_stray:entities', '{}');
    const logicalKeys = await Storage.keys();
    assert.ok(!logicalKeys.some((k) => k.startsWith('ws:')), 'Storage.keys() filters legacy ws:* keys');
});

// ------------------------------------------------------------------
// 6. Seam guards: case binding & workspace chrome are gone
// ------------------------------------------------------------------

test('seam guards: active-case chrome, workspace switcher, and capture auto-tagging are gone', () => {
    assert.ok(!readRepo('src/reader/index.html').includes('id="xr-case-chip"'));
    assert.ok(!readRepo('src/sidepanel/index.html').includes('id="xr-case-chip"'));
    assert.ok(!readRepo('src/portal/index.html').includes('id="xr-case-switch"'));
    assert.ok(!readRepo('src/options/options.html').includes('id="ws-create"'));
    assert.ok(!readRepo('src/options/options.html').includes('id="ws-list"'));
    assert.match(readRepo('src/options/options.html'), /id="legacy-ws-section"[^>]*hidden/);
    assert.match(readRepo('src/portal/index.html'), /id="xr-legacy-ws-banner"[^>]*hidden/);

    const readerJs = readRepo('src/reader/index.js');
    assert.ok(!readerJs.includes('resolveActiveCaseRef'), 'reader no longer resolves a bound case');
    assert.ok(!readerJs.includes('describeActiveContext'), 'reader no longer renders active-case chrome');
    assert.match(readerJs, /listArticles:\s*ArchiveCache\.listArticles/, 'reader Thorough Audit looks up cited sources across the whole archive');

    const storageJs = readRepo('src/shared/storage.js');
    assert.ok(!storageJs.includes('activeWorkspaceId'), 'storage has no active-workspace pointer');
    assert.ok(!storageJs.includes('setActiveWorkspaceId'), 'storage has no workspace switcher');
});
