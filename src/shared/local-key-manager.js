// Read-only public index of archived entity keys. The old xray:user
// identity is separate and still decrypts historical sync records.
// Full backup and vault restoration retain the original stored bytes.
// A single refresh loop per page follows raw restores and workspace
// switches. The registry and whole-store writers share the locks below.
// Always acquire the keystore lock before the entity lock.

import { Storage } from './storage.js';
import { Utils } from './utils.js';
import { StoreRefusedError } from './workspace-keys.js';

const STORE_KEY = 'local_keys';
// Deliberately NOT `xray:…`: that prefix is the message-bus namespace,
// and structure-guard rule 4 holds every `xray:` literal in src/ to the
// closed message registry. A lock name is neither a message nor a
// storage key. It is shared by everything running in the REQUESTING
// document's origin. Only an extension origin can take it.
const LOCK_NAME = 'xray.local_keys';
// Fallback mutex slot for contexts without navigator.locks (Node's test
// runner). On globalThis, not in module scope, so two module instances
// in one realm — the tests' "two pages" — share it.
const fallbackMutex = (name) => Symbol.for(`${name}.mutex`);
export const STORE_LOCKS = Object.freeze({ [STORE_KEY]: LOCK_NAME, entities: 'xray.entities' });
const EXTENSION_PROTOCOLS = new Set(['chrome-extension:', 'moz-extension:']);

let refreshWanted = false;  // a refresh was requested since the loop's last read began
let refreshLoop = null;     // the running refresh loop, if any
let watching = false;       // one change listener per module instance

// No location at all (Node's test runner) passes; any location
// that is not an extension page or worker is refused before a lock is
// requested.
function assertExtensionOrigin(what) {
    const loc = globalThis.location;
    if (loc === undefined || loc === null) return;
    const protocol = String(loc.protocol || '');
    if (!EXTENSION_PROTOCOLS.has(protocol)) {
        throw new StoreRefusedError(`${what} is written only from extension pages — refused under a ${protocol || 'non-extension'} origin`);
    }
}

export async function withStoreLock(name, fn, what = 'LocalKeyManager: the keystore') {
    if (!Object.values(STORE_LOCKS).includes(name)) throw new Error(`withStoreLock: ${name} is not a store lock`);
    assertExtensionOrigin(what);
    const locks = (typeof navigator !== 'undefined' && navigator && navigator.locks
        && typeof navigator.locks.request === 'function') ? navigator.locks : null;
    if (locks) return locks.request(name, () => fn());
    const slot = fallbackMutex(name);
    const tail = globalThis[slot] || Promise.resolve();
    const run = tail.then(() => fn());
    globalThis[slot] = run.then(() => undefined, () => undefined);
    return run;
}

/**
 * Run `fn` holding the keystore lock — for the few writers OUTSIDE this
 * module that replace or clear `local_keys` wholesale (the replace-all
 * backup restore, the workspace reset, the workspace removal), so a key
 * write in flight on another page cannot land after them and undo
 * them. Same refusal outside an extension origin as every write. NOT
 * re-entrant: `fn` must never call a LocalKeyManager writer (it would
 * wait on itself forever).
 */
export function withKeyStoreLock(fn) {
    return withStoreLock(LOCK_NAME, fn);
}

const isPlainObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);

function replaceMap(stored) {
    const map = LocalKeyManager.keys;
    map.clear();
    for (const [name, keyData] of Object.entries(stored)) {
        if (!keyData) continue;
        // Allowlist public fields even if old metadata contains a secret.
        map.set(name, name === 'xray:user' ? keyData
            : { name, pubkey: keyData.pubkey, npub: keyData.npub });
    }
}

// Reload the Map from storage. ONE loop per module instance:
// a request made while a read is in flight marks the loop dirty and it
// reads again afterwards, so the Map always ends on a read that STARTED
// after the latest request, and `await init()` / `await refresh()` still
// mean "the Map now reflects storage". Nothing else writes the Map, so
// no newer read can be dropped or overwritten by an older view. (The
// pre-hardening write path installed what IT wrote and dropped any
// listener refresh in flight — which, after an unlocked change such as
// a workspace switch, had read NEWER state and was never retried.)
// A read that fails keeps the last good Map: an empty one would make
// every key look missing.
function refresh() {
    refreshWanted = true;
    if (!refreshLoop) {
        refreshLoop = (async () => {
            try {
                while (refreshWanted) {
                    refreshWanted = false;
                    let stored;
                    try {
                        stored = await Storage.getStrict(STORE_KEY, {});
                    } catch (err) {
                        Utils.error('LocalKeyManager: reading local_keys failed — keeping the keys loaded before:', err);
                        continue;
                    }
                    replaceMap(isPlainObject(stored) ? stored : {});
                }
            } finally {
                refreshLoop = null;
            }
        })();
    }
    return refreshLoop;
}

function touchesKeystore(changes) {
    return Object.prototype.hasOwnProperty.call(changes || {}, STORE_KEY);
}

// Listen on the SAME storage area's onChanged that storage.js uses for
// its workspace-pointer cache. storage.js registers at module load, so
// on a workspace switch its cache is invalidated before this listener
// re-reads through it (same event, listeners run in registration order).
// Falls back to chrome.storage.onChanged; no event API at all (a bare
// test stub) just means no live refresh — writes stay correct regardless.
function watchStorage() {
    if (watching) return;
    try {
        const api = (typeof browser !== 'undefined' && browser.storage) ? browser.storage
            : (typeof chrome !== 'undefined' && chrome.storage) ? chrome.storage : null;
        const onAreaChanged = api && api.local && api.local.onChanged;
        const onAnyChanged = api && api.onChanged;
        const handler = (changes) => {
            if (!touchesKeystore(changes)) return;
            refresh().catch((err) => Utils.error('LocalKeyManager refresh failed:', err));
        };
        if (onAreaChanged && typeof onAreaChanged.addListener === 'function') {
            onAreaChanged.addListener(handler);
            watching = true;
        } else if (onAnyChanged && typeof onAnyChanged.addListener === 'function') {
            onAnyChanged.addListener((changes, areaName) => {
                if (!areaName || areaName === 'local') handler(changes);
            });
            watching = true;
        }
    } catch (_) { /* no change events here — init() still loads */ }
}

export const storeRefusal = (label, why, err) => new StoreRefusedError(`${label}: ${why} — nothing written${err ? ` (${err.message || err})` : ''}`);

// Read fresh storage under its assigned lock. Any failed read aborts
// the mutation. The synchronous callback may only change this copy.
export async function lockedReadModifyWrite({ key, label, what, apply }) {
    if (!Object.hasOwn(STORE_LOCKS, key)) throw new Error(`lockedReadModifyWrite: no lock is fixed for ${key}`);
    return withStoreLock(STORE_LOCKS[key], async () => {
        let raw;
        try {
            raw = await Storage.getStrict(key, {});
        } catch (err) {
            throw storeRefusal(label, `reading ${key} failed`, err);
        }
        if (!isPlainObject(raw)) {
            throw storeRefusal(label, `stored ${key} is not an object — refusing to overwrite it`);
        }
        const stored = { ...raw };
        const { write, result: out } = apply(stored);
        if (write) {
            const ok = await Storage.set(key, stored);
            if (ok === false) throw storeRefusal(label, `writing ${key} failed`);
        }
        return out;
    }, what);
}

export const LocalKeyManager = {
    keys: new Map(),

    /**
     * Load (or reload) this page's Map from storage and start following
     * storage changes. Safe to call repeatedly: every call is a full
     * refresh, and the change listener attaches once per instance.
     */
    init: async () => {
        watchStorage();
        await refresh();
        Utils.log('LocalKeyManager initialized with', LocalKeyManager.keys.size, 'keys');
    },

    /** Reload the Map from storage without attaching the listener. */
    refresh: () => refresh(),

    getKey: (name) => LocalKeyManager.keys.get(name) || null,

    listKeys: () => Array.from(LocalKeyManager.keys.values()),

    // Explicit user action for the separate legacy decryption identity.
    forgetSyncIdentity: async () => {
        await lockedReadModifyWrite({
            key: STORE_KEY, label: 'LocalKeyManager',
            apply(stored) {
                if (!Object.hasOwn(stored, 'xray:user')) return { write: false };
                delete stored['xray:user'];
                return { write: true };
            }
        });
        await refresh();
    }
};
