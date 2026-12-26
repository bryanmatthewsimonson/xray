// Circle Context Index — derived IndexedDB cache (`xray-context-index`).
//
// Solves the browse-time privacy dilemma (THREAT_MODEL Asset 3):
// Instead of sending every visited URL to relays, X-Ray syncs events
// strictly by `{ authors: [followedPubkeys], kinds, since }` in the
// background and indexes them locally by normalized URL, canonical
// YouTube video URL, canonical article hash (`x`), claim coordinate
// (`a`), and entity pubkey (`p`).
//
// Matching any browser tab against this index is 100% local (<5 ms),
// zero network traffic, and zero browsing-history leak to relays.
//
// Derived & droppable: listed on `DERIVED_CACHE_DATABASES` so archive
// reset clears it cleanly, never included in backups.

import { Utils } from '../utils.js';
import { normalize as normalizeUrl } from '../metadata/url-normalizer.js';
import { dedupeReplaceable } from '../nostr-events.js';
import { widenRelays } from '../network-feed.js';
import { canonicalYouTubeUrl, discoveryUrlKey, discoveryUrlCandidates } from './anchor-resolve.js';
import { isArticleSnapshotOfUrls } from './relay-pull.js';

export const CONTEXT_INDEX_DB = 'xray-context-index';
export const CONTEXT_INDEX_DB_VERSION = 2;
const DB_VERSION = CONTEXT_INDEX_DB_VERSION;
const EVENTS_STORE = 'events';
const PROFILES_STORE = 'profiles';
const META_STORE = 'meta';

export const CIRCLE_SYNC_KINDS = Object.freeze([
    30023, 30040, 30054, 30055,
    30056, 30057, 30058, 30059, 30061,
    30062, 30063, 30064, 30068, 30070, 30071,
    30072, 30073,
    1985
]);

const MAX_EVENTS_PER_AUTHOR = 400;
const HEX64_RE = /^[0-9a-f]{64}$/i;

function idb() {
    if (typeof indexedDB === 'undefined') {
        throw new Error('IndexedDB is not available in this context');
    }
    return indexedDB;
}

function req(r) {
    return new Promise((resolve, reject) => {
        r.onsuccess = () => resolve(r.result);
        r.onerror = () => reject(r.error);
    });
}

function txDone(transaction) {
    return new Promise((resolve, reject) => {
        transaction.oncomplete = () => resolve();
        transaction.onabort = () => reject(transaction.error);
        transaction.onerror = () => reject(transaction.error);
    });
}

let _dbPromise = null;
let _db = null;

export function openContextIndexDb() {
    if (_dbPromise) return _dbPromise;
    _dbPromise = new Promise((resolve, reject) => {
        let open;
        try { open = idb().open(CONTEXT_INDEX_DB, DB_VERSION); }
        catch (err) { _dbPromise = null; reject(err); return; }

        open.onupgradeneeded = (event) => {
            const db = open.result;
            const tx = open.transaction;
            if (!db.objectStoreNames.contains(EVENTS_STORE)) {
                const store = db.createObjectStore(EVENTS_STORE, { keyPath: 'key' });
                store.createIndex('byUrl', 'urls', { unique: false, multiEntry: true });
                store.createIndex('byHash', 'hashes', { unique: false, multiEntry: true });
                store.createIndex('byCoord', 'coords', { unique: false, multiEntry: true });
                store.createIndex('byEntity', 'entities', { unique: false, multiEntry: true });
                store.createIndex('byAuthor', 'pubkey', { unique: false });
            } else if (event && event.oldVersion > 0 && event.oldVersion < 2 && tx) {
                // v1 -> v2: derived cache rebuild — drop stale v1 rows that indexed
                // outbound 30023 links and reset sync cursor so 30072/30073 backfill.
                tx.objectStore(EVENTS_STORE).clear();
            }
            if (!db.objectStoreNames.contains(PROFILES_STORE)) {
                db.createObjectStore(PROFILES_STORE, { keyPath: 'pubkey' });
            }
            if (!db.objectStoreNames.contains(META_STORE)) {
                db.createObjectStore(META_STORE, { keyPath: 'id' });
            } else if (event && event.oldVersion > 0 && event.oldVersion < 2 && tx) {
                tx.objectStore(META_STORE).clear();
            }
        };
        open.onsuccess = () => {
            const db = open.result;
            _db = db;
            db.onversionchange = () => {
                try { db.close(); } catch (_) { /* noop */ }
                if (_db === db) _db = null;
                _dbPromise = null;
            };
            resolve(db);
        };
        open.onerror = () => { _dbPromise = null; reject(open.error); };
    });
    return _dbPromise;
}

// ------------------------------------------------------------------
// Event indexing (pure extraction of lookup keys)
// ------------------------------------------------------------------

function firstTag(ev, name) {
    const t = (ev && ev.tags || []).find((x) => Array.isArray(x) && x[0] === name);
    return t ? (t[1] || '') : '';
}

function normUrlSafe(raw) {
    if (typeof raw !== 'string' || !/^https?:\/\//i.test(raw)) return '';
    try { return normalizeUrl(raw); } catch (_) { return ''; }
}

/**
 * Derive all local lookup keys for one verified NOSTR event. Pure.
 */
export function indexRowForEvent(ev) {
    if (!ev || typeof ev.kind !== 'number' || !ev.pubkey) return null;
    const pk = ev.pubkey.toLowerCase();
    const d = firstTag(ev, 'd');
    const isAddressable = ev.kind >= 30000 && ev.kind < 40000;
    const ownCoord = isAddressable && d ? `${ev.kind}:${pk}:${d}` : null;
    const key = ownCoord || ev.id;
    if (!key) return null;

    const urlSet = new Set();
    const addUrl = (raw) => {
        const n = normUrlSafe(raw);
        if (n) urlSet.add(n);
        const dKey = discoveryUrlKey(raw);
        if (dKey) urlSet.add(dKey);
        const yt = canonicalYouTubeUrl(raw);
        if (yt) {
            const yn = normUrlSafe(yt);
            if (yn) urlSet.add(yn);
        }
    };

    const hashSet = new Set();
    const coordSet = new Set();
    if (ownCoord) coordSet.add(ownCoord);
    const entitySet = new Set();

    // On kind-30023 articles, only the FIRST `r` tag is the article's own URL;
    // subsequent `r` tags are outbound links or responds-to copies (`responds-to`
    // is indexed explicitly below). Skipping outbound `r` prevents citation-only
    // articles from polluting URL lookups and Hop-2 hash joins.
    let seenPrimaryArticleR = false;
    for (const t of ev.tags || []) {
        if (!Array.isArray(t) || !t[0] || !t[1]) continue;
        const name = t[0];
        const val = String(t[1]);
        if (name === 'r') {
            if (ev.kind === 30023) {
                if (!seenPrimaryArticleR) {
                    seenPrimaryArticleR = true;
                    addUrl(val);
                }
            } else {
                addUrl(val);
            }
        } else if (name === 'i' || name === 'capture-url' || name === 'responds-to') {
            addUrl(val);
        } else if (name === 'x' && HEX64_RE.test(val)) {
            hashSet.add(val.toLowerCase());
        } else if (name === 'a' && /^\d+:[0-9a-f]{64}:.+$/i.test(val)) {
            const parts = val.split(':');
            coordSet.add(`${parts[0]}:${parts[1].toLowerCase()}:${parts.slice(2).join(':')}`);
        } else if (name === 'p' && HEX64_RE.test(val)) {
            const role = t[3] || '';
            if (role !== 'author' && role !== 'commenter' && role !== 'auditor') {
                entitySet.add(val.toLowerCase());
            }
        }
    }

    return {
        key,
        id: ev.id || key,
        kind: ev.kind,
        pubkey: pk,
        created_at: ev.created_at || 0,
        urls: [...urlSet],
        hashes: [...hashSet],
        coords: [...coordSet],
        entities: [...entitySet],
        event: ev
    };
}

// ------------------------------------------------------------------
// Write & read API
// ------------------------------------------------------------------

/**
 * Upsert verified events into the Circle Context Index (newer replaces older
 * for addressable coordinates). Also ingests kind-0 profile metadata.
 */
export async function upsertCircleEvents(events) {
    const list = dedupeReplaceable((events || []).filter((e) => e && typeof e.kind === 'number' && e.pubkey));
    if (!list.length) return { stored: 0, profiles: 0 };

    const db = await openContextIndexDb();
    const transaction = db.transaction([EVENTS_STORE, PROFILES_STORE], 'readwrite');
    const evStore = transaction.objectStore(EVENTS_STORE);
    const profStore = transaction.objectStore(PROFILES_STORE);
    let stored = 0;
    let profiles = 0;

    for (const ev of list) {
        if (ev.kind === 0) {
            try {
                const parsed = JSON.parse(ev.content || '{}');
                if (parsed && typeof parsed === 'object') {
                    const pk = ev.pubkey.toLowerCase();
                    const prev = await req(profStore.get(pk));
                    if (!prev || (ev.created_at || 0) >= (prev.created_at || 0)) {
                        profStore.put({
                            pubkey: pk,
                            name: typeof parsed.name === 'string' ? parsed.name.slice(0, 80) : '',
                            display_name: typeof parsed.display_name === 'string' ? parsed.display_name.slice(0, 80) : '',
                            created_at: ev.created_at || 0
                        });
                        profiles += 1;
                    }
                }
            } catch (_) { /* ignore malformed kind 0 */ }
            continue;
        }
        const row = indexRowForEvent(ev);
        if (!row) continue;
        const prev = await req(evStore.get(row.key));
        if (prev && (prev.created_at || 0) > row.created_at) continue;
        evStore.put(row);
        stored += 1;
    }

    await txDone(transaction);
    return { stored, profiles };
}

/**
 * Save Circle Sync summary metadata.
 */
export async function saveCircleMeta(meta) {
    const db = await openContextIndexDb();
    const transaction = db.transaction([META_STORE], 'readwrite');
    transaction.objectStore(META_STORE).put({ id: 'sync', ...meta });
    await txDone(transaction);
}

/**
 * Read Circle Sync summary metadata.
 */
export async function getCircleMeta() {
    try {
        const db = await openContextIndexDb();
        const store = db.transaction([META_STORE], 'readonly').objectStore(META_STORE);
        const rec = await req(store.get('sync'));
        const evStore = db.transaction([EVENTS_STORE], 'readonly').objectStore(EVENTS_STORE);
        const eventCount = await req(evStore.count());
        return {
            lastSyncedAt: (rec && rec.lastSyncedAt) || 0,
            authorCount: (rec && rec.authorCount) || 0,
            relaysAnswered: (rec && rec.relaysAnswered) || 0,
            relaysFailed: (rec && rec.relaysFailed) || 0,
            eventCount: Number(eventCount) || 0
        };
    } catch (_) {
        return { lastSyncedAt: 0, authorCount: 0, relaysAnswered: 0, relaysFailed: 0, eventCount: 0 };
    }
}

/**
 * Instant local multi-hop lookup in `xray-context-index` for a URL.
 * Zero network I/O; never leaks the URL outside the browser.
 *
 *   Hop 1: match `byUrl` for all canonical URL candidates.
 *   Hop 2: follow discovered `x` hashes (`byHash` -> CaseBriefs 30068,
 *          Audits 30056/30057, Extractions 30070), discovered claim &
 *          counterpart coordinates (`byCoord` -> 30054/30055/30063/30064
 *          + paired contradicting 30040 claims!), and entity pubkeys
 *          (`byEntity` -> Entity Pages & 30064 words-vs-deeds).
 *
 * @param {string|string[]} urlOrCandidates
 * @param {string[]} [extraHashes]  optional known local article hashes
 */
export async function queryCircleForUrl(urlOrCandidates, extraHashes = []) {
    const candSet = new Set();
    const rawInputs = Array.isArray(urlOrCandidates)
        ? urlOrCandidates
        : (typeof urlOrCandidates === 'string' && urlOrCandidates ? [urlOrCandidates] : []);
    for (const u of rawInputs) {
        if (typeof u !== 'string' || !u) continue;
        candSet.add(u);
        for (const d of discoveryUrlCandidates(u)) candSet.add(d);
    }
    const candidates = [...candSet];
    const hashes = new Set((extraHashes || []).filter((h) => typeof h === 'string' && HEX64_RE.test(h)).map((h) => h.toLowerCase()));
    if (!candidates.length && hashes.size === 0) {
        return { events: [], profiles: {} };
    }

    const db = await openContextIndexDb();
    const transaction = db.transaction([EVENTS_STORE, PROFILES_STORE], 'readonly');
    const evStore = transaction.objectStore(EVENTS_STORE);
    const profStore = transaction.objectStore(PROFILES_STORE);
    const byUrl = evStore.index('byUrl');
    const byHash = evStore.index('byHash');
    const byCoord = evStore.index('byCoord');
    const byEntity = evStore.index('byEntity');

    const collected = new Map();
    const addRows = (rows) => {
        for (const row of rows || []) {
            if (!row || !row.event) continue;
            if (!collected.has(row.key)) collected.set(row.key, row);
        }
    };

    // Hop 1: URL matches
    for (const u of candidates) {
        addRows(await req(byUrl.getAll(u)));
    }

    // Collect discovered hashes, coordinates (including 30055 counterparts!), and entities.
    // Rebuttal (`responds-to`) and synthetic `30023` rows stay in `collected` for
    // relationship rendering, but ONLY verified snapshots of `candSet` seed Hop-2 `#x` joins.
    const coords = new Set();
    const entities = new Set();
    for (const row of collected.values()) {
        const maySeedHash = row.kind !== 30023 || isArticleSnapshotOfUrls(row.event, candSet);
        if (maySeedHash) {
            for (const h of row.hashes || []) hashes.add(h);
        }
        for (const c of row.coords || []) coords.add(c);
        for (const e of row.entities || []) entities.add(e);
    }

    // Hop 2: Hash joins (CaseBriefs 30068, Audits 30056/30057, Extractions 30070)
    for (const h of hashes) {
        addRows(await req(byHash.getAll(h)));
    }

    // Hop 2: Coordinate joins (judgments on claims + paired contradicting 30040s!)
    for (const c of coords) {
        addRows(await req(byCoord.getAll(c)));
    }
    // Second tiny pass for counterparts discovered via Hop 2 30055 links
    const extraCoords = new Set();
    for (const row of collected.values()) {
        if (row.kind === 30055) {
            for (const c of row.coords || []) {
                if (c.startsWith('30040:') && !coords.has(c)) extraCoords.add(c);
            }
        }
    }
    for (const c of extraCoords) {
        addRows(await req(byCoord.getAll(c)));
    }

    // Hop 2: Entity context (Entity Pages & 30064 words-vs-deeds, capped to keep fast)
    let entLookups = 0;
    for (const epk of entities) {
        if (entLookups >= 12) break;
        entLookups += 1;
        const entRows = await req(byEntity.getAll(epk));
        for (const r of entRows || []) {
            if (r && (r.kind === 30064 || r.kind === 30023)) addRows([r]);
        }
    }

    // Load kind-0 profile display names for every author present
    const authorPks = new Set();
    for (const row of collected.values()) if (row.pubkey) authorPks.add(row.pubkey);
    const profiles = {};
    for (const pk of authorPks) {
        const p = await req(profStore.get(pk));
        if (p) profiles[pk] = p;
    }

    return {
        events: [...collected.values()].map((r) => r.event),
        profiles
    };
}

/**
 * Author-axis Circle Sync: pulls events authored by the user's followed
 * pubkeys from configured + NIP-65 widened relays and populates the local
 * `xray-context-index`. Never discloses any browsed URL to any relay.
 *
 * @param {object} opts
 * @param {Array<{pubkey: string, relayHints?: string[]}>} opts.followEntries
 * @param {string[]} opts.configuredRelays
 * @param {(filter: object, relays: string[], timeoutMs?: number) => Promise<{events: Array, relaysAnswered?: number, relaysFailed?: number}>} opts.queryRelays
 * @param {number} [opts.since]
 * @param {number} [opts.timeoutMs=10000]
 */
export async function syncCircleIndex({
    followEntries = [],
    configuredRelays = [],
    queryRelays,
    since = 0,
    timeoutMs = 10000
} = {}) {
    const authors = [...new Set(
        (followEntries || [])
            .map((f) => (typeof f === 'string' ? f : (f && f.pubkey)))
            .filter((pk) => typeof pk === 'string' && HEX64_RE.test(pk))
            .map((pk) => pk.toLowerCase())
    )];
    if (!authors.length || typeof queryRelays !== 'function') {
        return { ok: true, authors: 0, stored: 0, profiles: 0, relaysAnswered: 0, relaysFailed: 0 };
    }

    const hintLists = (followEntries || []).map((f) => (f && Array.isArray(f.relayHints) ? f.relayHints : []));
    const relays = widenRelays(configuredRelays, hintLists);
    if (!relays.length) {
        return { ok: false, error: 'No relays configured', authors: authors.length, stored: 0, profiles: 0, relaysAnswered: 0, relaysFailed: 0 };
    }

    const baseFilter = since > 0 ? { since: Math.max(0, Math.floor(since) - 60) } : {};
    const filters = [
        { kinds: [30040], authors, limit: Math.min(1000, authors.length * MAX_EVENTS_PER_AUTHOR), ...baseFilter },
        { kinds: CIRCLE_SYNC_KINDS.filter((k) => k !== 30040), authors, limit: Math.min(1000, authors.length * MAX_EVENTS_PER_AUTHOR), ...baseFilter },
        { kinds: [0], authors, limit: authors.length * 2 }
    ];

    const allEvents = [];
    let relaysAnswered = 0;
    let relaysFailed = 0;

    for (const filter of filters) {
        try {
            const res = await queryRelays(filter, relays, timeoutMs);
            if (res && Array.isArray(res.events)) allEvents.push(...res.events);
            const ans = (res && typeof res.relaysAnswered === 'number') ? res.relaysAnswered : 0;
            const fail = (res && typeof res.relaysFailed === 'number') ? res.relaysFailed : 0;
            relaysAnswered = Math.max(relaysAnswered, ans);
            relaysFailed = Math.max(relaysFailed, fail);
            if (ans === 0 && fail > 0) break;
        } catch (err) {
            Utils.error('circle-index: sync filter failed', err);
        }
    }

    const { stored, profiles } = await upsertCircleEvents(allEvents);
    const now = Math.floor(Date.now() / 1000);
    await saveCircleMeta({
        lastSyncedAt: now,
        authorCount: authors.length,
        relaysAnswered,
        relaysFailed
    });

    return {
        ok: true,
        authors: authors.length,
        stored,
        profiles,
        relaysAnswered,
        relaysFailed,
        lastSyncedAt: now
    };
}

/** Wipe the derived Circle Context Index (called on archive reset / clear). */
export async function clearCircleIndex() {
    const db = await openContextIndexDb();
    const transaction = db.transaction([EVENTS_STORE, PROFILES_STORE, META_STORE], 'readwrite');
    transaction.objectStore(EVENTS_STORE).clear();
    transaction.objectStore(PROFILES_STORE).clear();
    transaction.objectStore(META_STORE).clear();
    await txDone(transaction);
}

/** Test hook: drop the memoized IDB handle so a fresh fake DB attaches. */
export function _resetCircleIndexForTests() {
    if (_db) { try { _db.close(); } catch (_) { /* noop */ } _db = null; }
    if (_dbPromise) {
        _dbPromise.then((db) => { try { db.close(); } catch (_) { /* noop */ } }).catch(() => { /* noop */ });
    }
    _dbPromise = null;
}
