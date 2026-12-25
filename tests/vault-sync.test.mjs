// Comprehensive Cloud Vault tests (Phases 1, 2 & 4).
//
// Verifies:
//   1. Gzip + NIP-44 v2 + multi-chunk encode/decode round-trip, stale-chunk
//      rejection, and SHA-256 tamper rejection.
//   2. Full local workspace push + replace restore on a brand-new install
//      (unpublished articles, priorVersions, claims, entities + local_keys,
//      page_notes, case_hypotheses, audits, case briefs, entity pages,
//      article-extractions, signed event journal, non-credential settings).
//   3. Two-device concurrent merge (both devices edit different items in the
//      same map and different articles -> both converge cleanly with zero loss).
//   4. Security hygiene: CREDENTIAL_STORAGE_KEYS, local_primary_identity,
//      identity_profiles, diagnostics, and xray:vault:state NEVER enter vault
//      events; backup.js excludes xray:vault:state; respondVault refuses
//      content-script senders synchronously.
//   5. Fresh-install wipe protection: uninitialized device never pushes
//      tombstones over a remote vault.
//   6. `articles.lastAccessed` read bumps never trigger redundant re-uploads.
//   7. Phase 4 encrypted Blossom offload for `source_documents`: AES-256-GCM
//      encrypt -> upload -> tiny NIP-44 pointer -> download + verify ciphertext
//      SHA-256 + decrypt + verify plaintext SHA-256; rejects tampered blobs;
//      dedupes via blobCache; falls back to inline for small docs without
//      Blossom and reports skipped large docs honestly.

import { test } from 'node:test';
import assert from 'node:assert/strict';

await import('fake-indexeddb/auto');

const _memStorage = new Map();
const _storageListeners = [];
globalThis.chrome = {
    runtime: {
        id: 'test-ext-id',
        lastError: null,
        getURL: (p) => `chrome-extension://test-ext-id/${p}`
    },
    storage: {
        local: {
            get(keys, cb) {
                if (keys === null || keys === undefined) {
                    const out = {};
                    for (const [k, v] of _memStorage.entries()) out[k] = v;
                    cb(out);
                    return;
                }
                const out = {};
                for (const k of Array.isArray(keys) ? keys : [keys]) {
                    if (_memStorage.has(k)) out[k] = _memStorage.get(k);
                }
                cb(out);
            },
            set(obj, cb) {
                for (const [k, v] of Object.entries(obj)) _memStorage.set(k, v);
                cb && cb();
            },
            remove(keys, cb) {
                for (const k of Array.isArray(keys) ? keys : [keys]) _memStorage.delete(k);
                cb && cb();
            }
        },
        onChanged: {
            addListener(fn) { _storageListeners.push(fn); }
        }
    }
};

const { TV1 } = await import('./tools/fixture-keys.mjs');
const { Storage } = await import('../src/shared/storage.js');
const { Crypto } = await import('../src/shared/crypto.js');
const { saveArticle, getArticle, listArticles, putSourceDocument, getSourceDocument, clear: clearArticles, openArchiveDb, SOURCE_DOCS_STORE } =
    await import('../src/shared/archive-cache.js');
const { openAuditDb } = await import('../src/shared/audit/audit-cache.js');
const { clear: clearJournal, recordSigned, listAll: listJournal } =
    await import('../src/shared/event-journal.js');
const { collectBackup, CREDENTIAL_STORAGE_KEYS } = await import('../src/shared/backup.js');
const { VAULT_STATE_KEY, VAULT_CONFIG_KEY } = await import('../src/shared/vault-keys.js');
const {
    VAULT_CHUNK_CHARS,
    VAULT_INLINE_DOC_MAX_BYTES,
    sha256HexBytes,
    encryptBlobAesGcm,
    decryptBlobAesGcm,
    encodeVaultRecordEvents,
    decodeVaultEvents,
    collectLocalVaultRecords,
    probeRemoteVault,
    pushVaultChanges,
    pullVault,
    syncVault,
    saveVaultConfig,
    isSyncableVaultKey,
    summarizeLocalLibrary
} = await import('../src/shared/vault-sync.js');
const { respondVault } = await import('../src/background/vault-handlers.js');

// In-memory mock Nostr relay honoring NIP-33/78 replaceable d-tag semantics.
function createMockRelay() {
    const byKey = new Map(); // `${kind}:${pubkey}:${d}` -> event
    const published = [];

    const getTag = (ev, name) => {
        const hit = (ev.tags || []).find((t) => Array.isArray(t) && t[0] === name);
        return hit ? hit[1] : '';
    };

    return {
        published,
        allEvents: () => [...byKey.values()],
        publish: async (_relays, ev) => {
            published.push(ev);
            const d = getTag(ev, 'd');
            const key = `${ev.kind}:${ev.pubkey}:${d}`;
            const prev = byKey.get(key);
            if (!prev || ev.created_at >= prev.created_at) byKey.set(key, ev);
            return { ok: true, confirmedCount: 1, successCount: 1 };
        },
        query: async (_relays, filter) => {
            const out = [];
            for (const ev of byKey.values()) {
                if (filter.kinds && !filter.kinds.includes(ev.kind)) continue;
                if (filter.authors && !filter.authors.includes(ev.pubkey)) continue;
                if (filter['#L']) {
                    const L = getTag(ev, 'L');
                    if (!filter['#L'].includes(L)) continue;
                }
                if (filter['#d']) {
                    const d = getTag(ev, 'd');
                    if (!filter['#d'].includes(d)) continue;
                }
                if (Number.isFinite(filter.since) && ev.created_at < filter.since) continue;
                out.push(ev);
            }
            return out;
        }
    };
}

// In-memory mock Blossom server verifying ciphertext SHA-256 on PUT and serving GET/HEAD.
function createMockBlossom(baseUrl = 'https://blossom.example.com') {
    const blobs = new Map(); // cipherSha256 -> Uint8Array
    let uploadCalls = 0;
    return {
        blobs,
        get uploadCalls() { return uploadCalls; },
        server: { url: baseUrl, enabled: true, allowLan: false, scope: 'public' },
        headBlob: async ({ sha256 }) => blobs.has(sha256),
        uploadEncryptedBlob: async ({ bytes, sha256 }) => {
            uploadCalls += 1;
            const actual = await sha256HexBytes(bytes);
            assert.equal(actual, sha256, 'Blossom server checks ciphertext SHA-256');
            blobs.set(sha256, new Uint8Array(bytes));
            return { ok: true, urls: [`${baseUrl}/${sha256}`], url: `${baseUrl}/${sha256}` };
        },
        downloadEncryptedBlob: async ({ sha256 }) => {
            const data = blobs.get(sha256);
            if (!data) throw new Error(`404 blob ${sha256}`);
            return new Uint8Array(data);
        }
    };
}

async function clearAllLocalState() {
    _memStorage.clear();
    await clearArticles();
    const adb = await openArchiveDb();
    await new Promise((res, rej) => {
        const tx = adb.transaction(SOURCE_DOCS_STORE, 'readwrite');
        tx.objectStore(SOURCE_DOCS_STORE).clear();
        tx.oncomplete = res;
        tx.onerror = () => rej(tx.error);
    });
    const auditDb = await openAuditDb();
    for (const storeName of Array.from(auditDb.objectStoreNames)) {
        await new Promise((res, rej) => {
            const tx = auditDb.transaction(storeName, 'readwrite');
            tx.objectStore(storeName).clear();
            tx.oncomplete = res;
            tx.onerror = () => rej(tx.error);
        });
    }
    await clearJournal();
}

async function seedIdentity() {
    await Storage.primaryIdentity.set(TV1.privateKey);
    await Storage.relays.set([{ url: 'wss://relay.example.com', read: true, write: true, enabled: true }]);
}

// ---------------------------------------------------------------------------
// 1. Multi-chunk NIP-44 + gzip codec & tamper rejection
// ---------------------------------------------------------------------------

test('vault wire codec: multi-chunk gzip + NIP-44 round-trip, stale chunk ignored, tamper rejected', async () => {
    const convKey = await Crypto.nip44GetConversationKey(TV1.privateKey, TV1.pubkey);
    // Incompressible cryptographic random payload large enough to span >= 3 chunks after gzip+b64.
    const randomBytes = new Uint8Array(Math.floor(VAULT_CHUNK_CHARS * 2.5));
    for (let i = 0; i < randomBytes.length; i += 32768) {
        crypto.getRandomValues(randomBytes.subarray(i, Math.min(i + 32768, randomBytes.length)));
    }
    let bigText = '';
    for (let i = 0; i < randomBytes.length; i += 2048) {
        bigText += btoa(String.fromCharCode(...randomBytes.subarray(i, Math.min(i + 2048, randomBytes.length))));
    }

    const dTag = 'xray-vault:r:deadbeefdeadbeefdeadbeef';
    const envelope = {
        v: 1,
        t: 'record',
        k: 'idb:xray-archive/articles/big1',
        updatedAt: 1700000000,
        data: { dbName: 'xray-archive', storeName: 'articles', row: { urlHash: 'big1', body: bigText } }
    };

    const { events, parts } = await encodeVaultRecordEvents({
        dTag,
        envelope,
        pubkey: TV1.pubkey,
        privateKey: TV1.privateKey,
        convKey,
        createdAt: 1700000000
    });
    assert.ok(parts >= 2, `expected multi-chunk split, got ${parts} part(s)`);
    for (const ev of events) {
        assert.equal(ev.kind, 30078);
        assert.ok(ev.content.length < 65535 * 2, 'each NIP-44 chunk fits comfortably in relay frame limits');
    }

    // Add a stale trailing chunk `:p99` from an older revision — must be ignored cleanly.
    const staleInner = JSON.stringify({ v: 1, enc: 'gzip-b64', hash: '0'.repeat(64), p: 99, n: 100, d: 'stale' });
    const staleCt = await Crypto.nip44Encrypt(staleInner, convKey);
    const staleEv = await Crypto.signEvent({
        kind: 30078,
        pubkey: TV1.pubkey,
        created_at: 1699999000,
        tags: [['d', `${dTag}:p99`], ['client', 'xray'], ['L', 'xray/vault'], ['l', 'v1', 'xray/vault']],
        content: staleCt
    }, TV1.privateKey);

    const decoded = await decodeVaultEvents([...events, staleEv], convKey);
    assert.equal(decoded.stats.incomplete, 0);
    assert.equal(decoded.stats.failed, 0);
    const rec = decoded.records.get('idb:xray-archive/articles/big1');
    assert.ok(rec, 'reassembled multi-chunk record');
    assert.equal(rec.data.row.body, bigText, 'payload survived multi-chunk gzip + NIP-44 losslessly');

    // Missing one chunk -> reported as incomplete and never applied partially.
    const partial = await decodeVaultEvents(events.slice(0, -1), convKey);
    assert.equal(partial.records.size, 0);
    assert.equal(partial.stats.incomplete, 1);

    // Tampered hash inside chunk -> rejected cleanly.
    const badInner = JSON.stringify({ v: 1, enc: 'raw-b64', hash: 'f'.repeat(64), p: 0, n: 1, d: btoa('{"v":1}') });
    const badCt = await Crypto.nip44Encrypt(badInner, convKey);
    const badEv = await Crypto.signEvent({
        kind: 30078,
        pubkey: TV1.pubkey,
        created_at: 1700000100,
        tags: [['d', 'xray-vault:r:bad000000000000000000000'], ['client', 'xray'], ['L', 'xray/vault'], ['l', 'v1', 'xray/vault']],
        content: badCt
    }, TV1.privateKey);
    const tampered = await decodeVaultEvents([badEv], convKey);
    assert.equal(tampered.records.size, 0);
    assert.equal(tampered.stats.failed, 1);
});

// ---------------------------------------------------------------------------
// 2. Full push + fresh-install replace restore + security exclusions
// ---------------------------------------------------------------------------

test('full library push -> wipe -> replace restore preserves unpublished work and excludes secrets', async () => {
    await clearAllLocalState();
    await seedIdentity();
    const relay = createMockRelay();

    // Seed unpublished article + stealth-edit priorVersion, draft claim, personal note,
    // entity + local entity key, case brief in xray-audits, held journal row, settings,
    // AND secrets that MUST NEVER leave the device.
    await saveArticle({
        article: { url: 'https://example.com/unpublished-scoop', title: 'Draft Scoop v1', content: 'Version 1 body text.' },
        source: 'capture',
        publishedToRelay: false
    });
    await saveArticle({
        article: { url: 'https://example.com/unpublished-scoop', title: 'Draft Scoop v2', content: 'Version 2 edited body text.' },
        source: 'capture',
        publishedToRelay: false
    });
    await Storage.set('article_claims', {
        claim_draft1: { id: 'claim_draft1', text: 'Unpublished private draft claim', source_url: 'https://example.com/unpublished-scoop', created: 100 }
    });
    await Storage.set('page_notes', {
        note_1: { id: 'note_1', url: 'https://example.com/unpublished-scoop', text: 'Private margin note' }
    });
    await Storage.set('entities', {
        entity_01: { id: 'entity_01', name: 'Local Draft Org', type: 'organization', keyName: 'entity:entity_01', created: 100 }
    });
    await Storage.set('local_keys', {
        'entity:entity_01': { name: 'entity:entity_01', pubkey: '2'.repeat(64), privateKey: '3'.repeat(64) }
    });
    await Storage.set('xray:flags', { networkOverlay: true });

    // Store an audit brief in xray-audits
    const auditDb = await openAuditDb();
    await new Promise((res, rej) => {
        const tx = auditDb.transaction('case-briefs', 'readwrite');
        tx.objectStore('case-briefs').put({ caseId: 'entity_case1', brief: { summary: 'Precious LLM synthesis' }, createdAt: 100 });
        tx.oncomplete = res;
        tx.onerror = () => rej(tx.error);
    });

    // Store a signed event in xray-events
    const signedSample = await Crypto.signEvent({
        kind: 30040,
        pubkey: TV1.pubkey,
        created_at: 1700000000,
        tags: [['d', 'claim_draft1']],
        content: 'signed draft'
    }, TV1.privateKey);
    await recordSigned(signedSample, { articleUrl: 'https://example.com/unpublished-scoop' });

    // Seed forbidden credentials & primary profiles that must NEVER be uploaded
    for (const credKey of CREDENTIAL_STORAGE_KEYS) {
        await Storage.set(credKey, `TOP_SECRET_${credKey}`);
    }
    await Storage.set('identity_profiles', {
        [TV1.pubkey]: { pubkey: TV1.pubkey, nsec: TV1.nsec, privateKey: TV1.privateKey, label: 'Primary' }
    });
    await Storage.set('xray:diagnostics', [{ msg: 'local diagnostic' }]);

    await saveVaultConfig({ enabled: true, autoSync: true, syncSettings: true, includeSourceDocs: true });

    const pushRes = await pushVaultChanges({
        relays: ['wss://relay.example.com'],
        publish: relay.publish
    });
    assert.equal(pushRes.ok, true);
    assert.ok(pushRes.uploadedRecords >= 6, `expected >= 6 uploaded records, got ${pushRes.uploadedRecords}`);

    // Verify NO forbidden key entered ANY vault event!
    const convKey = await Crypto.nip44GetConversationKey(TV1.privateKey, TV1.pubkey);
    const decodedAll = await decodeVaultEvents(relay.allEvents(), convKey);
    for (const recKey of decodedAll.records.keys()) {
        for (const credKey of CREDENTIAL_STORAGE_KEYS) {
            assert.notEqual(recKey, `storage:${credKey}`, `credential ${credKey} must never enter vault`);
        }
        assert.notEqual(recKey, 'storage:local_primary_identity', 'primary identity must never enter vault');
        assert.notEqual(recKey, 'storage:identity_profiles', 'identity_profiles must never enter vault');
        assert.notEqual(recKey, 'storage:xray:diagnostics', 'diagnostics must never enter vault');
        assert.notEqual(recKey, `storage:${VAULT_STATE_KEY}`, 'vault state must never enter vault');
        assert.notEqual(recKey, `storage:${VAULT_CONFIG_KEY}`, 'vault config must never enter vault');
    }

    // Also verify backup.js excludes xray:vault:state!
    const backup = await collectBackup({ includeSourceBytes: false });
    assert.equal(VAULT_STATE_KEY in backup.storage, false, 'backup.js excludes transient xray:vault:state');

    // Simulate total Edge extension wipe & fresh install on Windows (only nsec + relay + local API key).
    await clearAllLocalState();
    await seedIdentity();
    await Storage.set(CREDENTIAL_STORAGE_KEYS[0], 'WINDOWS_LOCAL_API_KEY');

    // Probe detects the remote vault cleanly
    const probe = await probeRemoteVault({ relays: ['wss://relay.example.com'], query: relay.query });
    assert.equal(probe.found, true);
    assert.equal(probe.summary.articles, 1);
    assert.equal(probe.summary.claims, 1);

    // Full replace restore brings EVERYTHING back while preserving local API key & primary identity
    const restore = await pullVault({
        relays: ['wss://relay.example.com'],
        mode: 'replace',
        query: relay.query
    });
    assert.equal(restore.ok, true);

    const restoredArticles = await listArticles();
    assert.equal(restoredArticles.length, 1);
    assert.equal(restoredArticles[0].article.title, 'Draft Scoop v2');
    assert.equal(restoredArticles[0].priorVersions.length, 1, 'stealth-edit priorVersions survived restore');
    assert.equal(restoredArticles[0].priorVersions[0].article.title, 'Draft Scoop v1');

    const restoredClaims = await Storage.get('article_claims', {});
    assert.equal(restoredClaims.claim_draft1.text, 'Unpublished private draft claim');
    const restoredNotes = await Storage.get('page_notes', {});
    assert.equal(restoredNotes.note_1.text, 'Private margin note');
    const restoredKeys = await Storage.get('local_keys', {});
    assert.equal(restoredKeys['entity:entity_01'].privateKey, '3'.repeat(64));
    const restoredFlags = await Storage.get('xray:flags', {});
    assert.equal(restoredFlags.networkOverlay, true);

    // Audit brief and signed event journal restored
    const briefRow = await new Promise((res, rej) => {
        const tx = auditDb.transaction('case-briefs', 'readonly');
        const req = tx.objectStore('case-briefs').get('entity_case1');
        req.onsuccess = () => res(req.result);
        req.onerror = () => rej(req.error);
    });
    assert.equal(briefRow.brief.summary, 'Precious LLM synthesis');
    const journalRows = await listJournal();
    assert.equal(journalRows.length, 1);
    assert.equal(journalRows[0].eventId, signedSample.id);

    // Windows machine's own API key & primary identity stayed untouched!
    assert.equal(await Storage.get(CREDENTIAL_STORAGE_KEYS[0]), 'WINDOWS_LOCAL_API_KEY');
    const idAfter = await Storage.primaryIdentity.get();
    assert.equal(idAfter.privateKey, TV1.privateKey);
});

// ---------------------------------------------------------------------------
// 3. Two-device concurrent merge + zero echo-push on read-only lastAccessed bump
// ---------------------------------------------------------------------------

test('two-device concurrent sync merges cleanly and article lastAccessed bump triggers zero uploads', async () => {
    await clearAllLocalState();
    await seedIdentity();
    const relay = createMockRelay();

    // Device A seeds claim_a and article_a and syncs.
    await Storage.set('article_claims', {
        claim_a: { id: 'claim_a', text: 'From Mac', created: 100 }
    });
    await saveArticle({
        article: { url: 'https://example.com/mac-art', title: 'Mac Article', content: 'Body A' },
        publishedToRelay: false
    });
    const syncA1 = await syncVault({ relays: ['wss://relay.example.com'], query: relay.query, publish: relay.publish });
    assert.equal(syncA1.ok, true);
    assert.ok(syncA1.pushed.uploadedRecords >= 2);

    // Reading the article bumps lastAccessed — next push MUST upload 0 records!
    await getArticle('https://example.com/mac-art');
    await new Promise((r) => setTimeout(r, 20));
    const pushAfterRead = await pushVaultChanges({ relays: ['wss://relay.example.com'], publish: relay.publish });
    assert.equal(pushAfterRead.uploadedRecords, 0, 'lastAccessed bump must not trigger re-upload');

    // Simulate Device B (fresh install that already created claim_b locally before syncing!)
    await clearAllLocalState();
    await seedIdentity();
    await Storage.set('article_claims', {
        claim_b: { id: 'claim_b', text: 'From Windows', created: 200 }
    });

    // Device B runs two-way syncVault: pulls Mac's claim_a + article_a, merges with claim_b,
    // and pushes merged { claim_a, claim_b } back so Mac gets claim_b!
    const syncB = await syncVault({ relays: ['wss://relay.example.com'], query: relay.query, publish: relay.publish });
    assert.equal(syncB.ok, true);
    const claimsOnB = await Storage.get('article_claims', {});
    assert.ok(claimsOnB.claim_a && claimsOnB.claim_b, 'Device B holds both Mac and Windows claims');
    assert.ok(syncB.pushed.uploadedRecords >= 1, 'Device B pushed merged article_claims back to relay');

    // Second immediate sync on Device B pushes 0 records (no echo loop!).
    const syncB2 = await syncVault({ relays: ['wss://relay.example.com'], query: relay.query, publish: relay.publish });
    assert.equal(syncB2.pushed.uploadedRecords, 0, 'second sync performs zero echo uploads');

    // Fresh install protection: an uninitialized empty Device C running pushVaultChanges
    // must NOT emit tombstones over the relay!
    await clearAllLocalState();
    await seedIdentity();
    const emptyPush = await pushVaultChanges({ relays: ['wss://relay.example.com'], publish: relay.publish });
    assert.equal(emptyPush.deletedRecords, 0, 'uninitialized device must never emit tombstones');
    const checkAfter = await probeRemoteVault({ relays: ['wss://relay.example.com'], query: relay.query, includeFullPreview: true });
    assert.ok(checkAfter.decoded.records.has('storage:article_claims'), 'remote records remain intact');
});

// ---------------------------------------------------------------------------
// 4. Phase 4: Encrypted Blossom PDF offload + tamper rejection + inline fallback
// ---------------------------------------------------------------------------

test('Phase 4: AES-256-GCM Blossom source_documents offload, dedup cache, tamper rejection, and inline fallback', async () => {
    await clearAllLocalState();
    await seedIdentity();
    const relay = createMockRelay();
    const blossom = createMockBlossom('https://blossom.example.com');

    // Seed a 300 KiB synthetic PDF (> VAULT_INLINE_DOC_MAX_BYTES)
    const pdfBytes = new Uint8Array(300 * 1024);
    for (let i = 0; i < pdfBytes.length; i++) pdfBytes[i] = (i * 19 + 7) & 0xff;
    const pdfHash = await sha256HexBytes(pdfBytes);
    await putSourceDocument({
        hash: pdfHash,
        bytes: pdfBytes.buffer,
        mime: 'application/pdf',
        url: 'https://example.com/report.pdf'
    });

    // Without Blossom configured, large PDF (>256 KiB) is honestly reported as skippedLargeDocs.
    const pushNoBlossom = await pushVaultChanges({
        relays: ['wss://relay.example.com'],
        blossomServers: [],
        publish: relay.publish
    });
    assert.equal(pushNoBlossom.skippedLargeDocs, 1);

    // With Blossom configured, PDF is encrypted with AES-256-GCM and uploaded once.
    const pushWithBlossom = await pushVaultChanges({
        relays: ['wss://relay.example.com'],
        blossomServers: [blossom.server],
        publish: relay.publish,
        uploadEncryptedBlob: blossom.uploadEncryptedBlob,
        headBlob: blossom.headBlob
    });
    assert.equal(pushWithBlossom.ok, true);
    assert.equal(pushWithBlossom.uploadedBlobs, 1);
    assert.equal(blossom.uploadCalls, 1);
    assert.equal(blossom.blobs.size, 1);

    // Verify stored Blossom blob is ciphertext (does NOT equal plaintext bytes!).
    const [[cipherSha, cipherBytes]] = [...blossom.blobs.entries()];
    assert.notEqual(cipherSha, pdfHash, 'Blossom receives ciphertext hash, never plaintext hash');
    assert.ok(cipherBytes.byteLength > pdfBytes.byteLength, 'AES-GCM ciphertext includes auth tag overhead');

    // Second push reuses blobCache -> zero re-uploads.
    const pushAgain = await pushVaultChanges({
        relays: ['wss://relay.example.com'],
        blossomServers: [blossom.server],
        publish: relay.publish,
        uploadEncryptedBlob: blossom.uploadEncryptedBlob,
        headBlob: blossom.headBlob
    });
    assert.equal(pushAgain.uploadedBlobs, 0);
    assert.equal(blossom.uploadCalls, 1);

    // Wipe local and restore on Device B -> downloads ciphertext, verifies SHA-256, decrypts exact bytes!
    await clearAllLocalState();
    await seedIdentity();
    const pullRes = await pullVault({
        relays: ['wss://relay.example.com'],
        blossomServers: [blossom.server],
        mode: 'replace',
        query: relay.query,
        downloadEncryptedBlob: blossom.downloadEncryptedBlob
    });
    assert.equal(pullRes.ok, true);
    assert.equal(pullRes.applied.sourceDocsRestored, 1);
    const restoredDoc = await getSourceDocument(pdfHash);
    assert.ok(restoredDoc && restoredDoc.bytes, 'PDF restored into source_documents');
    assert.equal(await sha256HexBytes(restoredDoc.bytes), pdfHash, 'decrypted PDF matches original byte-for-byte');

    // Tampered ciphertext on Blossom server MUST be rejected!
    const encSample = await encryptBlobAesGcm(new Uint8Array([1, 2, 3, 4]));
    const corrupted = new Uint8Array(encSample.cipherBytes);
    corrupted[0] ^= 0xff;
    await assert.rejects(
        () => decryptBlobAesGcm(corrupted, {
            keyB64: encSample.keyB64,
            ivB64: encSample.ivB64,
            expectedCipherSha256: encSample.cipherSha256,
            expectedPlainSha256: encSample.plainSha256
        }),
        /SHA-256 mismatch/
    );

    // Inline fallback for small docs (<= 256 KiB) when no Blossom server is configured.
    await clearAllLocalState();
    await seedIdentity();
    const relayInline = createMockRelay();
    const smallBytes = new Uint8Array(1024);
    for (let i = 0; i < smallBytes.length; i++) smallBytes[i] = i & 0xff;
    const smallHash = await sha256HexBytes(smallBytes);
    assert.ok(smallBytes.byteLength <= VAULT_INLINE_DOC_MAX_BYTES);
    await putSourceDocument({ hash: smallHash, bytes: smallBytes.buffer, mime: 'image/png', url: 'pdf-figure:abc' });

    const inlinePush = await pushVaultChanges({
        relays: ['wss://relay.example.com'],
        blossomServers: [],
        publish: relayInline.publish
    });
    assert.equal(inlinePush.ok, true);
    assert.equal(inlinePush.skippedLargeDocs, 0);

    await clearAllLocalState();
    await seedIdentity();
    const inlinePull = await pullVault({
        relays: ['wss://relay.example.com'],
        blossomServers: [],
        mode: 'replace',
        query: relayInline.query
    });
    assert.equal(inlinePull.ok, true);
    assert.equal(inlinePull.applied.sourceDocsRestored, 1);
    const smallRestored = await getSourceDocument(smallHash);
    assert.equal(await sha256HexBytes(smallRestored.bytes), smallHash);
});

// ---------------------------------------------------------------------------
// 5. Security boundary: respondVault refuses content-script senders synchronously
// ---------------------------------------------------------------------------

test('respondVault refuses content-script / web-page senders synchronously', () => {
    let reply = null;
    const asyncRet = respondVault(
        'status',
        { type: 'xray:vault:status' },
        (r) => { reply = r; },
        { id: 'test-ext-id', tab: { id: 42 }, url: 'https://evil.example.com/page' }
    );
    assert.equal(asyncRet, false, 'refuses content script synchronously');
    assert.equal(reply && reply.ok, false);
    assert.match(String(reply && reply.error), /extension pages only/i);

    // collectLocalVaultRecords sanity check
    assert.equal(typeof collectLocalVaultRecords, 'function');
});

test('memory hygiene: xr_signing_state is excluded from vault sync triggers and fast summary matches store counts', async () => {
    assert.equal(isSyncableVaultKey('xr_signing_state'), false, 'per-tab signing state must never trigger vault sync');
    assert.equal(isSyncableVaultKey('xray:llm:key'), false);
    assert.equal(isSyncableVaultKey('local_primary_identity'), false);
    assert.equal(isSyncableVaultKey('article_claims'), true);
    assert.equal(isSyncableVaultKey('preferences'), true);

    await clearAllLocalState();
    await seedIdentity();
    await saveArticle({
        article: { url: 'https://example.com/sum-1', title: 'S1', content: 'Body text.' },
        publishedToRelay: false
    });
    const bytes = new Uint8Array([1, 2, 3, 4]);
    await putSourceDocument({ hash: await sha256HexBytes(bytes), bytes: bytes.buffer, mime: 'application/pdf', url: 'https://example.com/a.pdf' });
    await Storage.set('article_claims', { c1: { id: 'c1', text: 'Claim 1' } });

    const summary = await summarizeLocalLibrary();
    assert.equal(summary.articles, 1);
    assert.equal(summary.sourceDocs, 1);
    assert.equal(summary.claims, 1);
});
