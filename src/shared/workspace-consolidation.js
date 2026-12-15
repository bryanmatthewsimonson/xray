// Legacy workspace consolidation — safe migration from Phase-28.1
// case-bound workspaces (`ws:<id>:*` storage keys and `<db>::<id>`
// IndexedDBs) into the single unified archive.
//
// Why this exists (2026-12-14): X-Ray retired per-case storage silos
// to prepare for whole-archive RAG selection. Existing installs may
// still hold real research data inside non-default workspaces. This
// module discovers those legacy stores, snapshots any of them into a
// standard `xray-backup/1` file, accrues their content (including
// same-device entity keypairs) non-destructively into the unified
// archive, and deletes the legacy copies only when the user explicitly
// asks.
//
// Invariants:
//   - NON-DESTRUCTIVE MERGE: consolidation only adds to the unified
//     archive (local wins on shared ids; `article-extractions` deep-
//     merges with quote re-grounding via backup.js). Legacy `ws:<id>:*`
//     keys and `<db>::<id>` DBs stay untouched until explicit removal.
//   - NEVER MINTS EMPTY SHELLS: reading a legacy IndexedDB aborts
//     `onupgradeneeded` if the DB does not exist.
//   - SAME-DEVICE ENTITY KEYS: unlike merging a colleague's backup
//     (where backup.js skips `local_keys`), consolidating this device's
//     own legacy workspaces accrues `local_keys` (local wins) so
//     entities moved from a legacy workspace remain signable, and
//     reports any key-id collision honestly instead of overwriting.
//   - LOCK ORDER: keystore lock → entity registry lock (never reversed;
//     JOURNAL 2026-09-25).

import {
    WORKSPACE_CONTENT_KEYS, WORKSPACE_DATABASES, DERIVED_CACHE_DATABASES,
    StoreRefusedError
} from './workspace-keys.js';
import { Storage } from './storage.js';
import { LocalKeyManager, withKeyStoreLock } from './local-key-manager.js';
import { withEntityStoreLock } from './entity-model.js';
import {
    BACKUP_FORMAT, toSerializable, mergeStorageValue,
    mergeIntoDatabase, assertBackupNotNewer
} from './backup.js';

export const LEGACY_WORKSPACES_KEY = 'workspaces';
export const LEGACY_ACTIVE_WORKSPACE_KEY = 'active_workspace';

const CONTENT_KEY_SET = new Set(WORKSPACE_CONTENT_KEYS);
const ALL_LEGACY_DB_BASES = new Set([...WORKSPACE_DATABASES, ...DERIVED_CACHE_DATABASES]);
const WS_STORAGE_RE = /^ws:([^:]+):(.+)$/;

export function legacyWorkspaceDbName(base, wsId) {
    const clean = String(wsId || '').trim();
    if (!clean || clean === 'default') {
        throw new Error('legacyWorkspaceDbName: non-default workspace id required');
    }
    return `${base}::${clean}`;
}

function defaultStorageArea() {
    if (typeof browser !== 'undefined' && browser.storage) return browser.storage.local;
    if (typeof chrome !== 'undefined' && chrome.storage) return chrome.storage.local;
    throw new Error('extension storage unavailable');
}

function defaultIdb() {
    return globalThis.indexedDB || (typeof self !== 'undefined' && self.indexedDB) || null;
}

function areaGetAll(area) {
    return new Promise((resolve, reject) => area.get(null, (all) => {
        const err = Storage.lastError();
        if (err || !all) {
            reject(new StoreRefusedError(
                'reading extension storage failed — nothing written (' + ((err && err.message) || 'no result') + ')'));
        } else {
            resolve(all);
        }
    }));
}

function areaSet(area, obj) {
    return new Promise((resolve, reject) => area.set(obj, () => {
        const err = Storage.lastError();
        if (err) reject(new Error(`writing storage failed: ${err.message || err}`));
        else resolve();
    }));
}

function areaRemove(area, keys) {
    return new Promise((resolve, reject) => area.remove(keys, () => {
        const err = Storage.lastError();
        if (err) reject(new Error(`removing storage keys failed: ${err.message || err}`));
        else resolve();
    }));
}

function decodeValue(raw) {
    if (raw === undefined || raw === null) return null;
    if (typeof raw === 'string') {
        try { return JSON.parse(raw); } catch (_) { return raw; }
    }
    return raw;
}

function decodeObjectMap(raw) {
    let val = raw;
    let wasString = false;
    if (typeof raw === 'string') {
        wasString = true;
        try { val = JSON.parse(raw); } catch (_) { return null; }
    }
    if (!val || typeof val !== 'object' || Array.isArray(val)) return null;
    return { obj: val, wasString };
}

function extensionVersion() {
    try {
        const api = (typeof browser !== 'undefined' && browser.runtime) ? browser
            : (typeof chrome !== 'undefined' && chrome.runtime ? chrome : null);
        const manifest = api && api.runtime.getManifest && api.runtime.getManifest();
        return (manifest && manifest.version) || null;
    } catch (_) { return null; }
}

// Open an EXISTING database or return null. Aborts onupgradeneeded so
// inspecting a legacy workspace never mints an empty v1 shell.
function openExistingDb(name, factory) {
    return new Promise((resolve) => {
        if (!factory) { resolve(null); return; }
        let open;
        try { open = factory.open(name); } catch (_) { resolve(null); return; }
        let minted = false;
        open.onupgradeneeded = (e) => {
            minted = true;
            try { e.target.transaction.abort(); } catch (_) { /* onerror follows */ }
        };
        open.onsuccess = () => {
            if (minted) {
                try { open.result.close(); } catch (_) { /* best effort */ }
                resolve(null);
                return;
            }
            resolve(open.result);
        };
        open.onerror = () => resolve(null);
        open.onblocked = () => resolve(null);
    });
}

function getAllRows(db, storeName) {
    return new Promise((resolve, reject) => {
        const tx = db.transaction(storeName, 'readonly');
        const req = tx.objectStore(storeName).getAll();
        req.onsuccess = () => resolve(req.result || []);
        req.onerror = () => reject(req.error || new Error(`getAll ${storeName} failed`));
    });
}

function deleteDb(factory, name) {
    return new Promise((resolve) => {
        if (!factory || typeof factory.deleteDatabase !== 'function') { resolve(false); return; }
        let req;
        try { req = factory.deleteDatabase(name); } catch (_) { resolve(false); return; }
        if (!req || typeof req !== 'object') { resolve(true); return; }
        req.onsuccess = () => resolve(true);
        req.onerror = () => resolve(false);
        req.onblocked = () => resolve(false);
    });
}

/**
 * Merge a legacy workspace's `local_keys` map into the unified
 * archive's `local_keys` (local wins). Same key with identical
 * `privateKey` is idempotent; same key with different `privateKey` is
 * kept as local and reported in `collisions`.
 */
export function mergeLocalKeysValue(localRaw, incomingRaw) {
    const incoming = decodeObjectMap(incomingRaw);
    if (!incoming) return null;
    if (localRaw === undefined || localRaw === null) {
        const count = Object.keys(incoming.obj).length;
        return {
            added: count,
            collisions: [],
            value: typeof incomingRaw === 'string' ? incomingRaw : JSON.stringify(incoming.obj)
        };
    }
    const local = decodeObjectMap(localRaw);
    if (!local) return null;
    const out = { ...local.obj };
    let added = 0;
    const collisions = [];
    for (const [name, keyData] of Object.entries(incoming.obj)) {
        if (Object.prototype.hasOwnProperty.call(out, name)) {
            const existing = out[name];
            if (existing && keyData && existing.privateKey && keyData.privateKey
                && existing.privateKey !== keyData.privateKey) {
                collisions.push(name);
            }
            continue;
        }
        out[name] = keyData;
        added += 1;
    }
    return { added, collisions, value: local.wasString ? JSON.stringify(out) : out };
}

/**
 * Discover any legacy non-default workspaces still present on disk
 * (via the `workspaces` registry, `ws:<id>:*` storage keys,
 * `active_workspace`, or `<db>::<id>` IndexedDB databases).
 *
 * Returns `{ workspaces, activeId, hasLegacyMetadata }`. Clean installs
 * return `workspaces: []`.
 */
export async function detectLegacyWorkspaces({ area = null, idb = null } = {}) {
    const storage = area || defaultStorageArea();
    const factory = idb || defaultIdb();
    const all = await areaGetAll(storage);

    const registryRaw = decodeValue(all[LEGACY_WORKSPACES_KEY]);
    const registry = (registryRaw && typeof registryRaw === 'object' && !Array.isArray(registryRaw))
        ? registryRaw : {};
    const activeRaw = decodeValue(all[LEGACY_ACTIVE_WORKSPACE_KEY]);
    const activeId = (typeof activeRaw === 'string' && activeRaw.trim()) ? activeRaw.trim() : 'default';

    const byId = new Map();
    const touch = (id) => {
        if (!id || id === 'default') return null;
        if (!byId.has(id)) {
            const meta = registry[id] && typeof registry[id] === 'object' ? registry[id] : null;
            byId.set(id, {
                id,
                label: (meta && meta.label) || id,
                wasActive: activeId === id,
                created: (meta && Number.isFinite(meta.created)) ? meta.created : 0,
                caseEntityId: (meta && meta.case_entity_id) || null,
                identityPubkey: (meta && meta.identity_pubkey) || null,
                storageKeys: [],
                databases: []
            });
        }
        return byId.get(id);
    };

    for (const id of Object.keys(registry)) touch(id);
    if (activeId !== 'default') touch(activeId);

    for (const key of Object.keys(all)) {
        const m = WS_STORAGE_RE.exec(key);
        if (!m) continue;
        const entry = touch(m[1]);
        if (entry) entry.storageKeys.push(m[2]);
    }

    if (factory && typeof factory.databases === 'function') {
        try {
            const dbs = await factory.databases();
            for (const info of dbs || []) {
                const name = info && info.name;
                if (typeof name !== 'string') continue;
                const sep = name.indexOf('::');
                if (sep <= 0) continue;
                const base = name.slice(0, sep);
                const wsId = name.slice(sep + 2);
                if (!ALL_LEGACY_DB_BASES.has(base)) continue;
                const entry = touch(wsId);
                if (entry && !entry.databases.includes(name)) entry.databases.push(name);
            }
        } catch (_) { /* best-effort DB enumeration */ }
    }

    const workspaces = [...byId.values()].map((w) => ({
        ...w,
        storageKeys: w.storageKeys.sort(),
        databases: w.databases.sort()
    }));
    // Previously active workspace first, then oldest-created, then id.
    workspaces.sort((a, b) =>
        (b.wasActive ? 1 : 0) - (a.wasActive ? 1 : 0)
        || (a.created || 0) - (b.created || 0)
        || a.id.localeCompare(b.id));

    return {
        workspaces,
        activeId,
        hasLegacyMetadata: Object.prototype.hasOwnProperty.call(all, LEGACY_WORKSPACES_KEY)
            || Object.prototype.hasOwnProperty.call(all, LEGACY_ACTIVE_WORKSPACE_KEY)
    };
}

/**
 * Snapshot one legacy non-default workspace into a standard
 * `xray-backup/1` object using bare logical names throughout.
 * Never mints empty databases for missing legacy IDBs.
 */
export async function collectLegacyWorkspaceSnapshot(wsId, { area = null, idb = null } = {}) {
    const clean = String(wsId || '').trim();
    if (!clean || clean === 'default') {
        throw new Error('collectLegacyWorkspaceSnapshot: non-default workspace id required');
    }
    const storage = area || defaultStorageArea();
    const factory = idb || defaultIdb();
    const prefix = `ws:${clean}:`;
    const all = await areaGetAll(storage);

    const outStorage = {};
    for (const [k, v] of Object.entries(all)) {
        if (!k.startsWith(prefix)) continue;
        const bare = k.slice(prefix.length);
        if (CONTENT_KEY_SET.has(bare)) outStorage[bare] = v;
    }

    const databases = {};
    const dbVersions = {};
    for (const base of WORKSPACE_DATABASES) {
        const db = await openExistingDb(legacyWorkspaceDbName(base, clean), factory);
        if (!db) {
            databases[base] = {};
            continue;
        }
        try {
            dbVersions[base] = db.version;
            const dump = {};
            for (const store of Array.from(db.objectStoreNames)) {
                dump[store] = toSerializable(await getAllRows(db, store));
            }
            databases[base] = dump;
        } finally {
            try { db.close(); } catch (_) { /* snapshot handle */ }
        }
    }

    return {
        format: BACKUP_FORMAT,
        exportedAt: new Date().toISOString(),
        xrayVersion: extensionVersion(),
        dbVersions,
        includesSourceBytes: true,
        workspaceId: clean,
        storage: outStorage,
        databases
    };
}

/**
 * Consolidate one legacy non-default workspace into the unified
 * archive (non-destructive accrual; local wins on shared ids).
 * Includes same-device `local_keys` accrual so brought-over entities
 * remain signable. Does NOT delete legacy keys or databases.
 */
export async function consolidateLegacyWorkspace(wsId, {
    area = null, idb = null, warn = () => {}, onProgress = () => {}
} = {}) {
    const clean = String(wsId || '').trim();
    if (!clean || clean === 'default') {
        throw new Error('consolidateLegacyWorkspace: non-default workspace id required');
    }
    const storage = area || defaultStorageArea();
    const snapshot = await collectLegacyWorkspaceSnapshot(clean, { area: storage, idb });
    await assertBackupNotNewer(snapshot);

    let localKeysAdded = 0;
    let keyCollisions = [];
    const storageStats = { keysAdded: 0, keysMerged: 0, idsAdded: 0, keysUnchanged: 0 };

    await withKeyStoreLock(() => withEntityStoreLock(async () => {
        const current = await areaGetAll(storage);
        const writes = {};
        for (const [k, v] of Object.entries(snapshot.storage || {})) {
            if (!CONTENT_KEY_SET.has(k)) continue;
            if (k === 'local_keys') {
                const merged = mergeLocalKeysValue(current.local_keys, v);
                if (!merged) {
                    storageStats.keysUnchanged += 1;
                    continue;
                }
                keyCollisions = merged.collisions;
                if (merged.added > 0) {
                    writes.local_keys = merged.value;
                    localKeysAdded = merged.added;
                    if (current.local_keys === undefined) storageStats.keysAdded += 1;
                    else storageStats.keysMerged += 1;
                    storageStats.idsAdded += merged.added;
                } else {
                    storageStats.keysUnchanged += 1;
                }
                continue;
            }
            const local = current[k];
            if (local === undefined) {
                writes[k] = v;
                storageStats.keysAdded += 1;
                const decoded = decodeObjectMap(v);
                if (decoded) storageStats.idsAdded += Object.keys(decoded.obj).length;
                continue;
            }
            const merged = mergeStorageValue(local, v);
            if (merged === null || merged.added === 0) {
                storageStats.keysUnchanged += 1;
                continue;
            }
            writes[k] = merged.value;
            storageStats.keysMerged += 1;
            storageStats.idsAdded += merged.added;
        }
        if (Object.keys(writes).length) await areaSet(storage, writes);
    }));

    if (localKeysAdded > 0) {
        await LocalKeyManager.refresh().catch(() => {});
    }

    // Merge databases in WORKSPACE_DATABASES order: `xray-archive`
    // FIRST so `xray-audits`'s `article-extractions` planner can resolve
    // local article bodies to re-ground quotes.
    const databases = {};
    const errors = [];
    for (const name of WORKSPACE_DATABASES) {
        const dump = snapshot.databases && snapshot.databases[name];
        if (!dump || Object.keys(dump).length === 0) {
            databases[name] = {};
            continue;
        }
        try {
            databases[name] = await mergeIntoDatabase(name, dump, { warn, onProgress });
        } catch (err) {
            const message = (err && err.message) || String(err);
            errors.push({ database: name, error: message });
            warn(`workspace consolidation (${clean}): database ${name} failed — ${message}`);
        }
    }

    // Clear a stale active_workspace pointer if it still named this
    // workspace and consolidation completed without database errors.
    if (errors.length === 0) {
        try {
            const current = await areaGetAll(storage);
            const active = decodeValue(current[LEGACY_ACTIVE_WORKSPACE_KEY]);
            if (active === clean) {
                await areaRemove(storage, [LEGACY_ACTIVE_WORKSPACE_KEY]);
            }
        } catch (_) { /* best-effort pointer cleanup */ }
    }

    return {
        wsId: clean,
        storage: storageStats,
        localKeysAdded,
        keyCollisions,
        databases,
        errors
    };
}

/**
 * Consolidate every detected legacy workspace into the unified archive,
 * previously-active workspace first. Non-destructive and idempotent.
 */
export async function consolidateAllLegacyWorkspaces({
    area = null, idb = null, warn = () => {}, onProgress = () => {}
} = {}) {
    const { workspaces } = await detectLegacyWorkspaces({ area, idb });
    const results = [];
    let totalErrors = 0;
    for (const ws of workspaces) {
        const res = await consolidateLegacyWorkspace(ws.id, { area, idb, warn, onProgress });
        results.push({ ...res, label: ws.label, wasActive: ws.wasActive });
        totalErrors += res.errors.length;
    }
    return { results, totalErrors };
}

/**
 * Remove one legacy non-default workspace's `ws:<id>:*` keys and
 * `<db>::<id>` IndexedDBs (content + derived caches) and drop its entry
 * from `workspaces`. When no non-default workspaces remain, removes the
 * legacy `workspaces` and `active_workspace` metadata keys too.
 * Never touches bare unified archive stores.
 */
export async function removeLegacyWorkspace(wsId, { area = null, idb = null } = {}) {
    const clean = String(wsId || '').trim();
    if (!clean || clean === 'default') {
        throw new Error('removeLegacyWorkspace: non-default workspace id required');
    }
    const storage = area || defaultStorageArea();
    const factory = idb || defaultIdb();
    const prefix = `ws:${clean}:`;

    const removedKeys = [];
    await withKeyStoreLock(() => withEntityStoreLock(async () => {
        const all = await areaGetAll(storage);
        const toRemove = Object.keys(all).filter((k) => k.startsWith(prefix));
        const regRaw = decodeValue(all[LEGACY_WORKSPACES_KEY]);
        const hasReg = regRaw && typeof regRaw === 'object' && !Array.isArray(regRaw);
        let nextReg = hasReg ? { ...regRaw } : null;
        if (nextReg && Object.prototype.hasOwnProperty.call(nextReg, clean)) {
            delete nextReg[clean];
        }

        // Check whether ANY other non-default workspace still exists.
        const otherPrefixExists = Object.keys(all).some((k) => {
            const m = WS_STORAGE_RE.exec(k);
            return m && m[1] !== clean && m[1] !== 'default';
        });
        const otherRegExists = nextReg
            ? Object.keys(nextReg).some((id) => id !== 'default')
            : false;

        if (!otherPrefixExists && !otherRegExists) {
            if (Object.prototype.hasOwnProperty.call(all, LEGACY_WORKSPACES_KEY)) {
                toRemove.push(LEGACY_WORKSPACES_KEY);
            }
            if (Object.prototype.hasOwnProperty.call(all, LEGACY_ACTIVE_WORKSPACE_KEY)) {
                toRemove.push(LEGACY_ACTIVE_WORKSPACE_KEY);
            }
            nextReg = null;
        } else if (decodeValue(all[LEGACY_ACTIVE_WORKSPACE_KEY]) === clean) {
            toRemove.push(LEGACY_ACTIVE_WORKSPACE_KEY);
        }

        if (toRemove.length) {
            await areaRemove(storage, toRemove);
            removedKeys.push(...toRemove);
        }
        if (nextReg) {
            await areaSet(storage, { [LEGACY_WORKSPACES_KEY]: JSON.stringify(nextReg) });
        }
    }));

    const databases = [];
    for (const base of [...WORKSPACE_DATABASES, ...DERIVED_CACHE_DATABASES]) {
        const name = legacyWorkspaceDbName(base, clean);
        if (await deleteDb(factory, name)) databases.push(name);
    }

    return { wsId: clean, removedKeys, databases };
}

/** Remove all detected legacy non-default workspaces and metadata. */
export async function removeAllLegacyWorkspaces({ area = null, idb = null } = {}) {
    const { workspaces } = await detectLegacyWorkspaces({ area, idb });
    const removed = [];
    for (const ws of workspaces) {
        removed.push(await removeLegacyWorkspace(ws.id, { area, idb }));
    }
    // If only stale default-only metadata remained, clear it too.
    const storage = area || defaultStorageArea();
    const remaining = await detectLegacyWorkspaces({ area: storage, idb });
    if (remaining.workspaces.length === 0 && remaining.hasLegacyMetadata) {
        const all = await areaGetAll(storage);
        const stale = [LEGACY_WORKSPACES_KEY, LEGACY_ACTIVE_WORKSPACE_KEY]
            .filter((k) => Object.prototype.hasOwnProperty.call(all, k));
        if (stale.length) await areaRemove(storage, stale);
    }
    return { removed };
}
