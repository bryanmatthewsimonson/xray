// The entity keystore under concurrent pages — JOURNAL 2026-09-24.
//
// The public subject index follows archival writes and wholesale
// restores. The only individual deletion is the old sync identity.
//
// Each test models two extension PAGES as two module instances of
// local-key-manager.js (a query string gives a second instance) over one
// chrome.storage stub. Instance A is the plain import — the one
// entity-model.js and entity-sync.js bind to; B is "the other tab".
// Both share storage.js (dependencies resolve without the query).
//
// The stub is asynchronous like the real API (callbacks on a later
// turn), and it DELIVERS onChanged events — to chrome.storage.local.
// onChanged (storage.js's workspace-cache listener registers there) and
// to chrome.storage.onChanged — so the refresh path is observable.
// `muteEvents()` withholds events, modelling "the other tab's change
// has not reached this page yet": every read-modify-write must be
// correct WITHOUT the listener.
//
// Key material: only the BIP-340 vector keys TV1/TV2/TV3 appear here
// (tests/tools/fixture-keys.mjs), plus keys the code generates or
// derives at test time. Comparisons never print a key value. (Zero
// and the curve order n appear as INVALID scalars — public constants,
// not keys.)
//
// The hardening pass (same journal entry) adds fault injection to the
// stub — a keystore read or write can fail by runtime.lastError or by a
// throw — and one-shot interleaving hooks: `_onKeystoreRead` runs after
// a keystore read took its snapshot and before the reader sees it (so
// another actor can land "between a write's read and its write"), and
// `_afterKeystoreWrite` runs after a keystore write landed and emitted
// its change event but before the writer's callback (so an unlocked
// write can land "while the write is in flight"). Both sit at the
// storage-area level, so they do not depend on which Storage read the
// write path uses.
//
// Provenance: INTERPRETATION (2026-09-24) — an agent artifact; the
// maintainer has not ruled on it.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

await import('fake-indexeddb/auto');

// ---- chrome.storage stub with change events --------------------------
const _store = new Map();
const _areaListeners = [];     // chrome.storage.local.onChanged
const _globalListeners = [];   // chrome.storage.onChanged
let _muted = false;
const later = (fn) => setImmediate(fn);

// Keystore = any workspace's local_keys (bare, or `ws:<id>:local_keys`).
const isKeystoreKey = (k) => k === 'local_keys'
    || (typeof k === 'string' && k.startsWith('ws:') && k.endsWith(':local_keys'));
let _failKeystoreReads = null;    // null | 'lastError' | 'throw'
let _failKeystoreWrites = null;   // null | 'lastError' | 'throw'
let _onKeystoreRead = null;       // one-shot, see the header
let _afterKeystoreWrite = null;   // one-shot, see the header

// runtime.lastError exists only while the failing call's callback runs.
function withLastError(message, fn) {
    const had = Object.prototype.hasOwnProperty.call(globalThis.chrome, 'runtime');
    const saved = globalThis.chrome.runtime;
    globalThis.chrome.runtime = { lastError: { message } };
    try { fn(); } finally {
        if (had) globalThis.chrome.runtime = saved;
        else delete globalThis.chrome.runtime;
    }
}

function emit(changes) {
    if (_muted || Object.keys(changes).length === 0) return;
    later(() => {
        for (const l of [..._areaListeners]) l(changes);
        for (const l of [..._globalListeners]) l(changes, 'local');
    });
}

const localArea = {
    get(keys, cb) {
        const list = keys === null ? null : (Array.isArray(keys) ? keys : [keys]);
        const keystore = !!list && list.some(isKeystoreKey);
        if (keystore && _failKeystoreReads === 'throw') throw new Error('stub: storage read threw');
        if (keystore && _failKeystoreReads === 'lastError') {
            later(() => withLastError('stub: IO error', () => cb(undefined)));
            return;
        }
        let out;
        if (list === null) out = Object.fromEntries(_store);
        else {
            out = {};
            for (const k of list) {
                if (_store.has(k)) out[k] = _store.get(k);
            }
        }
        const hook = keystore ? _onKeystoreRead : null;
        if (hook) {
            _onKeystoreRead = null;
            Promise.resolve().then(hook).then(() => later(() => cb(out)));
            return;
        }
        later(() => cb(out));
    },
    set(obj, cb) {
        const keystore = Object.keys(obj).some(isKeystoreKey);
        if (keystore && _failKeystoreWrites === 'throw') throw new Error('stub: storage write threw');
        if (keystore && _failKeystoreWrites === 'lastError') {
            later(() => withLastError('stub: QUOTA_BYTES quota exceeded', () => cb && cb()));
            return;
        }
        const changes = {};
        for (const [k, v] of Object.entries(obj)) {
            changes[k] = { oldValue: _store.get(k), newValue: v };
            _store.set(k, v);
        }
        const hook = keystore ? _afterKeystoreWrite : null;
        if (hook) {
            _afterKeystoreWrite = null;
            emit(changes);
            Promise.resolve().then(hook).then(() => later(() => cb && cb()));
            return;
        }
        later(() => cb && cb());
        emit(changes);
    },
    remove(keys, cb) {
        const changes = {};
        for (const k of Array.isArray(keys) ? keys : [keys]) {
            if (_store.has(k)) changes[k] = { oldValue: _store.get(k), newValue: undefined };
            _store.delete(k);
        }
        later(() => cb && cb());
        emit(changes);
    },
    onChanged: { addListener(fn) { _areaListeners.push(fn); } }
};
globalThis.chrome = {
    storage: {
        local: localArea,
        onChanged: { addListener(fn) { _globalListeners.push(fn); } }
    }
};

const { Storage } = await import('../src/shared/storage.js');
const { Crypto } = await import('../src/shared/crypto.js');
const { Utils } = await import('../src/shared/utils.js');
const keyStoreModule = await import('../src/shared/local-key-manager.js');
const { LocalKeyManager: A } = keyStoreModule;
const { LocalKeyManager: B } = await import('../src/shared/local-key-manager.js?page=B');
const { EntityModel, ENTITY_KEY_DOMAIN } = await import('../src/shared/entity-model.js');
const { pullEntities } = await import('../src/shared/entity-sync.js');
const { NostrClient } = await import('../src/shared/nostr-client.js');
const { applyBackup, BACKUP_FORMAT } = await import('../src/shared/backup.js');
const { resetWorkspace } = await import('../src/shared/identity-profiles.js');
const { TV1, TV2, TV3, FIXED_TIME_S } = await import('./tools/fixture-keys.mjs');

// ---- helpers ------------------------------------------------------------
const settle = () => new Promise((r) => setTimeout(r, 15));
const muteEvents = () => { _muted = true; };
const listenerCount = () => _areaListeners.length + _globalListeners.length;
/** A raw chrome.storage write — what an actor outside the keystore does. */
const rawSet = (obj) => new Promise((r) => chrome.storage.local.set(obj, r));
/** `n` event-loop turns, or 'settle'. */
async function turns(n) {
    if (n === 'settle') return settle();
    for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r));
}
/** Collect Utils.error calls (stringified) instead of printing them. */
function captureErrors() {
    const orig = Utils.error;
    const calls = [];
    Utils.error = (...args) => { calls.push(args.map((a) => String(a && a.message ? a.message : a)).join(' ')); };
    return { calls, restore: () => { Utils.error = orig; } };
}

function readJson(rawKey) {
    const raw = _store.get(rawKey);
    if (raw === undefined || raw === null) return {};
    return typeof raw === 'string' ? JSON.parse(raw) : raw;
}
const storedKeys = (rawKey = 'local_keys') => readJson(rawKey);
const storedNames = (rawKey = 'local_keys') => Object.keys(storedKeys(rawKey)).sort();

function keyRecord(name, tv, metadata = {}) {
    return {
        name, privateKey: tv.privateKey, pubkey: tv.pubkey, npub: tv.npub, nsec: tv.nsec,
        metadata, created: FIXED_TIME_S
    };
}
/** Silent seed: data that was already there when the pages loaded. */
function seedKeys(obj, rawKey = 'local_keys') { _store.set(rawKey, JSON.stringify(obj)); }
function seedEntities(obj) { _store.set('entities', JSON.stringify(obj)); }

function samePriv(rawKeyOrObj, name, tv, msg) {
    const obj = typeof rawKeyOrObj === 'string' ? storedKeys(rawKeyOrObj) : rawKeyOrObj;
    const rec = obj[name];
    assert.ok(rec, `${msg}: ${name} is present`);
    assert.ok(rec.privateKey === tv.privateKey, `${msg}: ${name} holds the expected key material (value not printed)`);
}

async function reset() {
    _failKeystoreReads = null;
    _failKeystoreWrites = null;
    _onKeystoreRead = null;
    _afterKeystoreWrite = null;
    await settle();
    _muted = false;
    await settle();
    _store.clear();
    A.keys.clear();
    B.keys.clear();
}

function withTimeout(p, ms, label) {
    let t;
    return Promise.race([
        p.finally(() => clearTimeout(t)),
        new Promise((_, rej) => { t = setTimeout(() => rej(new Error(`${label}: timed out after ${ms}ms (deadlock?)`)), ms); })
    ]);
}

test('sanity: two module instances are two pages over one store', () => {
    assert.notEqual(A, B, 'distinct LocalKeyManager objects');
    assert.notEqual(A.keys, B.keys, 'distinct in-memory maps');
});

// Simulate a concurrent archive writer using the real cross-page lock.
// No entity secret writer exists on LocalKeyManager.
async function restoreEntry(page, name, vector) {
    await keyStoreModule.lockedReadModifyWrite({
        key: 'local_keys', label: 'test archive restore',
        apply(stored) {
            stored[name] = keyRecord(name, vector);
            return { write: true };
        }
    });
    await page.refresh();
}

// ---- the headline bug ---------------------------------------------------

test('two pages add/add: both keys survive (the two-reader-tab repro)', async () => {
    await reset();
    await A.init();
    await B.init();
    await restoreEntry(A, 'entity:a', TV2);
    await restoreEntry(B, 'entity:b', TV3);
    assert.deepEqual(storedNames(), ['entity:a', 'entity:b'], 'page B\'s write kept page A\'s key');
    samePriv('local_keys', 'entity:a', TV2, 'A\'s key');
    samePriv('local_keys', 'entity:b', TV3, 'B\'s key');
});

test('two pages add/add with change events withheld: the write itself merges, and refreshes the writer\'s map', async () => {
    await reset();
    await A.init();
    await B.init();
    muteEvents();
    await restoreEntry(B, 'entity:b', TV3);
    await restoreEntry(A, 'entity:a', TV2);
    assert.deepEqual(storedNames(), ['entity:a', 'entity:b']);
    assert.ok(A.getKey('entity:b'), 'A\'s map now holds B\'s key — refreshed from what A wrote');
    assert.ok(A.getKey('entity:b').pubkey === TV3.pubkey, 'B\'s key material, as stored (value not printed)');
});

test('forgetting a legacy sync identity from a stale page preserves every archived entity', async () => {
    await reset();
    seedKeys({ 'xray:user': keyRecord('xray:user', TV1) });
    await A.init();
    await B.init();
    muteEvents();
    await restoreEntry(A, 'entity:a', TV2);
    await B.forgetSyncIdentity();
    assert.deepEqual(storedNames(), ['entity:a']);
    samePriv('local_keys', 'entity:a', TV2, 'the concurrent key');
    assert.equal(B.getKey('entity:a').privateKey, undefined);
    assert.equal(B.getKey('xray:user'), null);
});

test('concurrent writes from two pages (Promise.all): every key is kept', async () => {
    await reset();
    await A.init();
    await B.init();
    await Promise.all([
        restoreEntry(A, 'entity:a', TV1),
        restoreEntry(B, 'entity:b', TV2),
        restoreEntry(A, 'entity:c', TV3),
        restoreEntry(B, 'entity:d', TV1),
        restoreEntry(A, 'entity:e', TV1)
    ]);
    assert.deepEqual(storedNames(), ['entity:a', 'entity:b', 'entity:c', 'entity:d', 'entity:e']);
    await settle();
    assert.deepEqual([...A.keys.keys()].sort(), storedNames(), 'A\'s map converges on storage');
    assert.deepEqual([...B.keys.keys()].sort(), storedNames(), 'B\'s map converges on storage');
});

test('a stale page cannot reintroduce removed keys through a sync identity removal', async () => {
    await reset();
    seedKeys({ 'entity:a': keyRecord('entity:a', TV2), 'xray:user': keyRecord('xray:user', TV1) });
    await A.init();
    muteEvents();
    seedKeys({ 'entity:b': keyRecord('entity:b', TV3), 'xray:user': keyRecord('xray:user', TV1) });
    await A.forgetSyncIdentity();
    assert.deepEqual(storedNames(), ['entity:b']);
    samePriv('local_keys', 'entity:b', TV3, 'a replacement archive');
});

test('init() is a TRUE refresh: it drops a key deleted elsewhere and keeps the same Map object', async () => {
    await reset();
    seedKeys({ 'entity:a': keyRecord('entity:a', TV1), 'entity:b': keyRecord('entity:b', TV2) });
    await A.init();
    await B.init();
    muteEvents();
    seedKeys({ 'entity:b': keyRecord('entity:b', TV2) });
    const ref = A.keys;
    assert.ok(A.getKey('entity:a'), 'precondition: A\'s map is stale');
    await A.init();
    assert.ok(A.getKey('entity:a') === null, 'init() cleared the key another page deleted (value not printed)');
    assert.ok(A.getKey('entity:b'), 'and reloaded the rest');
    assert.ok(A.keys === ref, 'the Map is mutated in place — callers holding LocalKeyManager.keys stay current');
});

test('a storage change refreshes the map without init(): another page\'s write, a raw restore, a raw removal', async () => {
    await reset();
    await A.init();
    await restoreEntry(B, 'entity:b', TV3);
    await settle();
    assert.ok(A.getKey('entity:b'), 'A sees B\'s new key via the change listener');

    // A backup restore writes local_keys raw, bypassing LocalKeyManager.
    await new Promise((r) => chrome.storage.local.set({
        local_keys: JSON.stringify({ 'entity:r': keyRecord('entity:r', TV1) })
    }, r));
    await settle();
    assert.deepEqual([...A.keys.keys()], ['entity:r'], 'the raw restore replaced A\'s map');

    // A workspace reset removes the key outright.
    await new Promise((r) => chrome.storage.local.remove(['local_keys'], r));
    await settle();
    assert.equal(A.keys.size, 0, 'the removal emptied A\'s map');
});

test('init() attaches exactly ONE change listener per module instance, however often it runs', async () => {
    await reset();
    const { LocalKeyManager: C } = await import('../src/shared/local-key-manager.js?page=C');
    const before = listenerCount();
    await C.init();
    await C.init();
    await C.init();
    assert.equal(listenerCount() - before, 1, 'one listener, not one per init()');
});

test('an environment without storage change events: init and writes still work', async () => {
    await reset();
    const saved = { area: localArea.onChanged, global: chrome.storage.onChanged };
    delete localArea.onChanged;
    delete chrome.storage.onChanged;
    try {
        const { LocalKeyManager: D } = await import('../src/shared/local-key-manager.js?page=D');
        await D.init();
        await restoreEntry(D, 'entity:d', TV2);
        assert.deepEqual(storedNames(), ['entity:d']);
        assert.ok(D.getKey('entity:d'));
    } finally {
        localArea.onChanged = saved.area;
        chrome.storage.onChanged = saved.global;
    }
});

// ---- hardening: the Map converges after EVERY change --------------------
//
// Reviewer finding 1: the write path used to end by installing what IT
// wrote into the Map and bumping a generation counter, which silently
// dropped any listener refresh that started while the write was in
// flight — or overwrote one that had already landed. When that refresh
// came from an UNLOCKED change (another page's workspace switch, a raw
// local_keys write) it had read NEWER state and nothing retried it, so
// the page's Map showed the wrong keystore until something else changed.
// Swept over several interleavings: the unlocked change lands, then the
// writer's callback fires 1, 2, 3 turns later, or after everything
// settled.

test('a refresh superseded by a write still lands (a raw local_keys write outside the lock): the Map converges on storage', async () => {
    for (const wait of [1, 2, 3, 'settle']) {
        await reset();
        seedKeys({ 'entity:a': keyRecord('entity:a', TV2) });
        await A.init();
        _afterKeystoreWrite = async () => {
            await rawSet({ local_keys: JSON.stringify({ 'entity:r': keyRecord('entity:r', TV1) }) });
            await turns(wait);
        };
        await restoreEntry(A, 'entity:n', TV1);
        assert.equal(_afterKeystoreWrite, null, 'sanity: the hook fired');
        await settle();
        assert.deepEqual(storedNames('local_keys'), ['entity:r'], `wait=${wait}: sanity — the unlocked change is what storage holds`);
        assert.deepEqual([...A.keys.keys()].sort(), ['entity:r'],
            `wait=${wait}: the Map shows what the keystore holds, not what the write installed`);
    }
});

// ---- hardening: fail closed on keystore read / write errors ---------------
//
// Reviewer finding 2: Storage.get returns its default for BOTH "absent"
// and "read error" (rawGet swallows errors), so a failed read inside a
// write wrote back only that write's key and erased the rest.

for (const mode of ['lastError', 'throw']) {
    test(`a failed keystore READ inside a write aborts it — nothing written, nothing erased (${mode})`, async () => {
        await reset();
        seedKeys({ 'entity:a': keyRecord('entity:a', TV1), 'entity:b': keyRecord('entity:b', TV2) });
        await A.init();
        const before = _store.get('local_keys');
        _failKeystoreReads = mode;
        const errs = captureErrors();
        try {
            await assert.rejects(() => A.forgetSyncIdentity(), /nothing written/);
        } finally {
            _failKeystoreReads = null;
            errs.restore();
        }
        assert.ok(_store.get('local_keys') === before, 'storage is byte-for-byte unchanged');
        assert.deepEqual([...A.keys.keys()].sort(), ['entity:a', 'entity:b'], 'the Map still holds every key');
    });
}

test('a failed keystore READ during a refresh keeps the last good Map (an empty one would make every key look missing)', async () => {
    await reset();
    seedKeys({ 'entity:a': keyRecord('entity:a', TV1), 'entity:b': keyRecord('entity:b', TV2) });
    await A.init();
    _failKeystoreReads = 'lastError';
    const errs = captureErrors();
    try {
        await A.refresh();
        await A.init();
    } finally {
        _failKeystoreReads = null;
        errs.restore();
    }
    assert.deepEqual([...A.keys.keys()].sort(), ['entity:a', 'entity:b'], 'the Map kept the last good read');
    assert.ok(errs.calls.length >= 1 && errs.calls.every((c) => !c.includes(TV1.privateKey)),
        'the failed read is reported with Utils.error (and the report carries no key material)');
});

test('a keystore WRITE the browser reports failed (runtime.lastError) is a failed write', async () => {
    await reset();
    seedKeys({ 'entity:a': keyRecord('entity:a', TV1) });
    await A.init();
    const before = _store.get('local_keys');
    _failKeystoreWrites = 'lastError';
    try {
        await assert.rejects(() => restoreEntry(A, 'entity:n', TV3), /writing local_keys failed/);
    } finally {
        _failKeystoreWrites = null;
    }
    assert.ok(_store.get('local_keys') === before, 'storage is unchanged');
    assert.deepEqual([...A.keys.keys()], ['entity:a'], 'the Map never claims a key that did not land');
});

// ---- Historical key views ----------------------------------------------------

const ID_LEGACY = 'entity_00000000000000a1';
const ID_DERIVED = 'entity_00000000000000a2';
const ID_MISSING = 'entity_00000000000000a3';
const ID_OTHER = 'entity_00000000000000b1';

function entityRow(id, name, extra = {}) {
    return {
        id, name, type: 'person', description: '', nip05: '', canonical_id: null,
        keyName: `entity:${id}`, created: FIXED_TIME_S, updated: FIXED_TIME_S, ...extra
    };
}

test('refresh keeps historical keys intact and never fills missing slots', async () => {
    await reset();
    await Storage.primaryIdentity.set(TV1.privateKey);
    const child = await Crypto.deriveChildKey(TV1.privateKey, ENTITY_KEY_DOMAIN, ID_DERIVED);
    const derived = { privateKey: child, pubkey: Crypto.getPublicKey(child) };
    seedEntities({
        [ID_LEGACY]: entityRow(ID_LEGACY, 'Legacy Random'),
        [ID_DERIVED]: entityRow(ID_DERIVED, 'Derived', { derived_from: TV1.pubkey }),
        [ID_MISSING]: entityRow(ID_MISSING, 'Lost Key', { derived_from: TV1.pubkey })
    });
    seedKeys({ ['entity:' + ID_LEGACY]: keyRecord('entity:' + ID_LEGACY, TV3),
        ['entity:' + ID_DERIVED]: derived, 'xray:user': keyRecord('xray:user', TV2) });
    const before = _store.get('local_keys');
    await A.init();
    const all = await EntityModel.getAll();
    assert.equal(all[ID_LEGACY].keypair.pubkey, TV3.pubkey);
    assert.equal(all[ID_DERIVED].keypair.pubkey, derived.pubkey);
    assert.equal(all[ID_MISSING].keypair, null);
    assert.ok(before === _store.get('local_keys'));
});

test('EntityModel.create leaves the legacy keystore byte-for-byte unchanged', async () => {
    await reset();
    seedKeys({ 'xray:user': keyRecord('xray:user', TV1) });
    await A.init();
    const before = storedKeys();
    const e = await EntityModel.create({ name: 'Fresh Person', type: 'person' });
    assert.equal(readJson('entities')[e.id].subject_pubkey, e.keypair.pubkey);
    assert.deepEqual(storedKeys(), before);
});

// ---- the entity-sync pull face ---------------------------------------------

const PULL_ID = 'entity_00000000000000c1';

async function syncEvent(record, eventId) {
    const convKey = await Crypto.nip44GetConversationKey(TV1.privateKey, TV1.pubkey);
    const content = await Crypto.nip44Encrypt(JSON.stringify({ ...record, schemaVersion: 1 }), convKey);
    return { id: eventId, kind: 30078, pubkey: TV1.pubkey, created_at: FIXED_TIME_S, tags: [], content };
}
function pulledRecord(tv, updated) {
    return {
        id: PULL_ID, name: 'Pulled Person', type: 'person', created: FIXED_TIME_S, updated,
        keypair: { privateKey: tv.privateKey, pubkey: tv.pubkey, npub: tv.npub, nsec: tv.nsec }
    };
}
async function pullWith(events) {
    const origQuery = NostrClient.queryRelays;
    NostrClient.queryRelays = async () => ({ events, byRelay: {}, invalid: 0 });
    try {
        return await pullEntities({ userPrivkey: TV1.privateKey, relays: ['wss://relay.example'] });
    } finally {
        NostrClient.queryRelays = origQuery;
    }
}

test('entity-sync pull keeps a key AND an entity record another page created mid-pull', async () => {
    await reset();
    await A.init();
    await B.init();
    const ev = await syncEvent(pulledRecord(TV3, FIXED_TIME_S + 10), 'ev-1');

    const origDecrypt = Crypto.nip44Decrypt;
    Crypto.nip44Decrypt = async (...args) => {
        Crypto.nip44Decrypt = origDecrypt;
        // The other tab tags a new entity while the pull is decrypting.
        await restoreEntry(B, `entity:${ID_OTHER}`, TV2);
        const ents = await Storage.get('entities', {});
        ents[ID_OTHER] = entityRow(ID_OTHER, 'Made Meanwhile');
        await Storage.set('entities', ents);
        return origDecrypt(...args);
    };
    let out;
    try { out = await pullWith([ev]); } finally { Crypto.nip44Decrypt = origDecrypt; }

    assert.equal(out.added, 1);
    assert.deepEqual(storedNames(), ['entity:' + ID_OTHER]);
    assert.equal(readJson('entities')[PULL_ID].subject_pubkey, TV3.pubkey);
    samePriv('local_keys', `entity:${ID_OTHER}`, TV2, 'the mid-pull key');
    const ents = readJson('entities');
    assert.ok(ents[PULL_ID], 'the pulled record is stored');
    assert.ok(ents[ID_OTHER], 'the record created mid-pull survived the pull\'s entities write');
    assert.equal(A.getKey('entity:' + PULL_ID), null);
});

test('entity-sync pull never replaces an existing key, even with a fresher record', async () => {
    await reset();
    seedEntities({ [PULL_ID]: entityRow(PULL_ID, 'Pulled Person', { updated: FIXED_TIME_S + 5 }) });
    seedKeys({ [`entity:${PULL_ID}`]: keyRecord(`entity:${PULL_ID}`, TV2), 'xray:user': keyRecord('xray:user', TV1) });
    await A.init();

    const fresher = await pullWith([await syncEvent(pulledRecord(TV3, FIXED_TIME_S + 50), 'ev-2')]);
    assert.equal(fresher.malformed, 1);
    samePriv('local_keys', `entity:${PULL_ID}`, TV2, 'a conflicting key is refused');
    samePriv('local_keys', 'xray:user', TV1, 'the sync identity is untouched');
    assert.equal(readJson('entities')[PULL_ID].updated, FIXED_TIME_S + 5);

    const staler = await pullWith([await syncEvent(pulledRecord(TV1, FIXED_TIME_S + 1), 'ev-3')]);
    assert.equal(staler.malformed, 1);
    samePriv('local_keys', `entity:${PULL_ID}`, TV2, 'a staler pull leaves the key alone');
});

const PULL_ID_2 = 'entity_00000000000000c2';
const PULL_ID_3 = 'entity_00000000000000c3';
const ZERO_SCALAR = '0'.repeat(64);
const CURVE_ORDER_N = 'fffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141';

function pulledRecordFor(id, privateKey, updated) {
    return {
        id, name: `Pulled ${id.slice(-2)}`, type: 'person', created: FIXED_TIME_S, updated,
        keypair: { privateKey, pubkey: TV1.pubkey, npub: null, nsec: null }
    };
}

test('legacy sync recovers only a public reference with keystore writes disabled', async () => {
    await reset();
    seedKeys({ 'xray:user': keyRecord('xray:user', TV1) });
    const ev = await syncEvent(pulledRecord(TV3, FIXED_TIME_S + 10), 'ev-kf');
    _failKeystoreWrites = 'throw';
    let out;
    try { out = await pullWith([ev]); } finally { _failKeystoreWrites = null; }
    assert.equal(out.added, 1);
    assert.equal(out.failed, 0);
    assert.deepEqual(storedNames(), ['xray:user']);
    assert.equal(readJson('entities')[PULL_ID].subject_pubkey, TV3.pubkey);
    assert.ok(!_store.get('entities').includes(TV3.privateKey));
});

test('entity-sync pull: a 64-hex key that is not a valid secp256k1 scalar is malformed — the rest of the batch still installs', async () => {
    await reset();
    await A.init();
    const events = [
        await syncEvent(pulledRecord(TV3, FIXED_TIME_S + 10), 'ev-good'),
        await syncEvent(pulledRecordFor(PULL_ID_2, ZERO_SCALAR, FIXED_TIME_S + 10), 'ev-zero'),
        await syncEvent(pulledRecordFor(PULL_ID_3, CURVE_ORDER_N, FIXED_TIME_S + 10), 'ev-n')
    ];
    const errs = captureErrors();
    let out;
    try { out = await pullWith(events); } finally { errs.restore(); }
    assert.equal(out.malformed, 2, 'zero and n are both rejected as malformed');
    assert.equal(out.added, 1, 'the valid record still lands');
    assert.deepEqual(storedNames(), []);
    const ents = readJson('entities');
    assert.ok(ents[PULL_ID], 'the valid record is stored');
    assert.equal(ents[PULL_ID_2], undefined, 'no record for the zero-scalar key');
    assert.equal(ents[PULL_ID_3], undefined, 'no record for the n-scalar key');
});

test('entity-sync pull never installs secrets — a stored keyName naming xray:user or another entity\'s slot is refused and counted malformed', async () => {
    for (const hostile of ['xray:user', `entity:${ID_OTHER}`]) {
        await reset();
        seedEntities({ [PULL_ID]: entityRow(PULL_ID, 'Pulled Person', { keyName: hostile, updated: FIXED_TIME_S }) });
        seedKeys({
            'xray:user': keyRecord('xray:user', TV1),
            [`entity:${ID_OTHER}`]: keyRecord(`entity:${ID_OTHER}`, TV2)
        });
        await A.init();
        const errs = captureErrors();
        let out;
        try { out = await pullWith([await syncEvent(pulledRecord(TV3, FIXED_TIME_S + 50), 'ev-hostile')]); } finally {
            errs.restore();
        }
        assert.equal(out.malformed, 1, `${hostile}: counted malformed`);
        assert.equal(out.updated + out.added, 0, `${hostile}: nothing merged`);
        samePriv('local_keys', 'xray:user', TV1, `${hostile}: the sync identity`);
        samePriv('local_keys', `entity:${ID_OTHER}`, TV2, `${hostile}: the other entity's key`);
        assert.deepEqual(storedNames(), [`entity:${ID_OTHER}`, 'xray:user'], `${hostile}: nothing installed`);
        const row = readJson('entities')[PULL_ID];
        assert.equal(row.updated, FIXED_TIME_S, `${hostile}: the stored record is untouched`);
        assert.equal(row.keyName, hostile, `${hostile}: and still says what it said`);

    }
});

// ---- the Web Locks path -----------------------------------------------------

test('writers serialize on the Web Lock "xray.local_keys" when navigator.locks exists — and nothing re-enters it', async () => {
    await reset();
    // A NON-reentrant FIFO lock, like the real one: a locked section
    // that requested the lock again would wait on itself forever.
    const requested = [];
    let tail = Promise.resolve();
    const locks = {
        request(name, cb) {
            requested.push(name);
            const run = tail.then(() => cb({ name, mode: 'exclusive' }));
            tail = run.then(() => undefined, () => undefined);
            return run;
        }
    };
    const saved = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    Object.defineProperty(globalThis, 'navigator', { value: { locks }, configurable: true, writable: true });
    try {
        await Storage.primaryIdentity.set(TV1.privateKey);
        seedEntities({ [ID_MISSING]: entityRow(ID_MISSING, 'Lost Key', { derived_from: TV1.pubkey }) });
        await A.init();
        await B.init();
        await withTimeout(Promise.all([
            restoreEntry(A, 'entity:a', TV2), restoreEntry(B, 'entity:b', TV3),
            restoreEntry(A, 'xray:user', TV1)
        ]), 2000, 'parallel writers');
        await withTimeout(B.forgetSyncIdentity(), 2000, 'forgetSyncIdentity');
        await withTimeout(EntityModel.create({ name: 'Locked Person', type: 'person' }), 2000, 'EntityModel.create');
    } finally {
        if (saved) Object.defineProperty(globalThis, 'navigator', saved);
        else delete globalThis.navigator;
    }
    const keyLocks = requested.filter((n) => n === 'xray.local_keys').length;
    assert.ok(keyLocks >= 4, `every key write took the lock (saw ${keyLocks} requests)`);
    // Creating a new subject only takes the registry lock.
    assert.deepEqual([...new Set(requested)].sort(), ['xray.entities', 'xray.local_keys'],
        'one keystore lock name for every key writer on every page, plus the registry lock');
    assert.deepEqual(storedNames(), ['entity:a', 'entity:b']);
});

// ---- hardening: wholesale writers take the same lock -----------------------
//
// Reviewer finding 3: a replace-all backup restore and a workspace reset
// wrote local_keys OUTSIDE the lock, so a key write in flight on another
// page — which had read the store before them — landed after them and
// put the pre-restore / pre-reset keystore back. The hook fires the
// wholesale writer exactly between the key write's read and its write.

test('a replace-all backup restore racing a key write is never undone: it takes the keystore lock', async () => {
    await reset();
    seedKeys({ 'entity:a': keyRecord('entity:a', TV1) });
    await A.init();
    let restore = null;
    _onKeystoreRead = async () => {
        restore = applyBackup({
            format: BACKUP_FORMAT,
            storage: { local_keys: JSON.stringify({ 'entity:r': keyRecord('entity:r', TV2) }) },
            databases: {}
        });
        await settle();
    };
    await restoreEntry(A, 'entity:n', TV3);
    assert.ok(restore, 'sanity: the restore started mid-write');
    await restore;
    await settle();
    const names = storedNames();
    assert.ok(names.includes('entity:r'), 'the restored key is in the store');
    assert.ok(!names.includes('entity:a'), 'the racing write did not put a pre-restore key back');
    samePriv('local_keys', 'entity:r', TV2, 'the restored key');
    assert.deepEqual([...A.keys.keys()].sort(), names, 'and the writing page\'s Map converged on it');
});

test('a workspace reset racing a key write is never undone: it takes the keystore lock', async () => {
    await reset();
    seedKeys({ 'entity:a': keyRecord('entity:a', TV1) });
    await A.init();
    let clearing = null;
    _onKeystoreRead = async () => {
        clearing = resetWorkspace({ idb: { deleteDatabase() {} } });
        await settle();
    };
    await restoreEntry(A, 'entity:n', TV3);
    assert.ok(clearing, 'sanity: the reset started mid-write');
    const { cleared } = await clearing;
    assert.ok(cleared.includes('local_keys'), 'sanity: the reset clears the keystore');
    await settle();
    assert.deepEqual(storedNames(), [], 'the keystore stays cleared — nothing resurrected after the reset');
    assert.ok(_store.get('local_keys') === undefined, 'the key itself is gone, not rewritten empty (value not printed)');
    assert.equal(A.keys.size, 0, 'and the writing page\'s Map is empty');
});

// ---- hardening: never under a web page's origin ------------------------------
//
// Reviewer finding 4: navigator.locks belongs to the origin of the
// document that asks. The module used to ship in the content bundle,
// where that is the WEB PAGE's origin and the page's own script could
// hold `xray.local_keys`. Every locked path now refuses to run unless
// it is in an extension origin (or has no location at all, as here).

test('keystore writes (and the exported lock) refuse to run outside an extension origin', async () => {
    await reset();
    seedKeys({ 'entity:a': keyRecord('entity:a', TV1) });
    await A.init();
    const { withKeyStoreLock } = keyStoreModule;
    const requested = [];
    const locks = {
        request(name, cb) {
            requested.push(name);
            return Promise.resolve().then(() => cb({ name, mode: 'exclusive' }));
        }
    };
    const savedNav = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    Object.defineProperty(globalThis, 'navigator', { value: { locks }, configurable: true, writable: true });
    const before = _store.get('local_keys');
    try {
        for (const protocol of ['https:', 'http:', 'file:']) {
            globalThis.location = { protocol, href: `${protocol}//page.example/` };
            const refused = /extension/;
            await assert.rejects(() => A.forgetSyncIdentity(), refused);
            let ran = false;
            await assert.rejects(async () => withKeyStoreLock(async () => { ran = true; }), refused, `${protocol} withKeyStoreLock`);
            assert.equal(ran, false, `${protocol}: the locked section never ran`);
        }
        assert.deepEqual(requested, [], 'no lock was ever requested under a web page\'s origin');
        assert.ok(_store.get('local_keys') === before, 'and nothing was written');

        for (const protocol of ['chrome-extension:', 'moz-extension:']) {
            globalThis.location = { protocol, href: `${protocol}//abcdef/src/reader/reader.html` };
            await restoreEntry(A, `entity:${protocol.slice(0, 3)}`, TV2);
            assert.equal(await withKeyStoreLock(async () => 'ran'), 'ran', `${protocol}: the exported lock runs its section`);
        }
    } finally {
        delete globalThis.location;
        if (savedNav) Object.defineProperty(globalThis, 'navigator', savedNav);
        else delete globalThis.navigator;
    }
    assert.deepEqual(storedNames(), ['entity:a', 'entity:chr', 'entity:moz'], 'extension origins write as before');
    assert.ok(requested.length >= 4 && requested.every((n) => n === 'xray.local_keys'), 'through the one lock name');
});

test('guard: the content bundle never includes the keystore module (THREAT_MODEL G10, narrowed)', async () => {
    const esbuild = await import('esbuild');
    const { configs } = await import('../esbuild.config.mjs');
    const content = configs.find((c) => /content\.bundle\.js$/.test(c.outfile));
    assert.ok(content, 'sanity: the build has a content bundle');
    const built = await esbuild.build({ ...content, write: false, metafile: true, sourcemap: false, logLevel: 'silent' });
    const inputs = Object.keys(built.metafile.inputs);
    assert.ok(inputs.some((p) => p.endsWith('src/content/index.js')), 'sanity: the metafile lists the entry');
    assert.ok(inputs.some((p) => p.endsWith('src/shared/signer.js')), 'sanity: and the shared modules it pulls in');
    assert.deepEqual(inputs.filter((p) => /local-key-manager\.js$/.test(p)), [],
        'no content-script code may load (or read) the entity keystore — it runs on every web page');
});

// ---- the source guard: nobody writes the map or whole-map saves -------------

// The rule, not the call shape: outside the module nothing may touch the
// Map at all — an alias (`const m = LocalKeyManager.keys; m.set(…)`)
// would dodge a pattern that only matched `.keys.set(`. Reads go through
// getKey / listKeys; writes through the locked methods.
test('guard: no module outside local-key-manager.js touches LocalKeyManager.keys or calls save()', () => {
    // fileURLToPath, never URL.pathname: on Windows the pathname is
    // `/C:/…`, which fs resolves to `C:\C:\…` (ENOENT before any scan).
    const ROOT = fileURLToPath(new URL('..', import.meta.url));
    const files = [];
    const walk = (dir) => {
        for (const e of readdirSync(join(ROOT, dir), { withFileTypes: true })) {
            const p = `${dir}/${e.name}`;
            if (e.isDirectory()) walk(p);
            else if (e.name.endsWith('.js')) files.push(p);
        }
    };
    walk('src');
    assert.ok(files.includes('src/shared/entity-sync.js'), 'sanity: the walker sees src/shared');
    const offenders = [];
    for (const f of files) {
        if (f === 'src/shared/local-key-manager.js') continue;
        const body = readFileSync(join(ROOT, f), 'utf8');
        if (/LocalKeyManager\s*(\.\s*keys\b|\[\s*['"`]keys['"`]\s*\])/.test(body)) offenders.push(`${f}: touches LocalKeyManager.keys`);
        if (/\{[^}]*\bkeys\b[^}]*\}\s*=\s*LocalKeyManager\b/.test(body)) offenders.push(`${f}: destructures LocalKeyManager.keys`);
        if (/LocalKeyManager\s*\.\s*save\b/.test(body)) offenders.push(`${f}: calls LocalKeyManager.save()`);
    }
    assert.deepEqual(offenders, [], 'reads go through getKey / listKeys; archival restores use the store locks');
});
