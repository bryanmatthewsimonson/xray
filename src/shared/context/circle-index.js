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
import { dedupeReplaceable } from '../nostr-events.js';
import { widenRelays } from '../network-feed.js';
import { exactWebDiscoveryKey, discoveryUrlKey, discoveryUrlCandidates, resolveEventWebIdentity, eventMatchesPageUrls } from './anchor-resolve.js';
import { linkedRefs, isArticleSnapshotOfUrls, isSyntheticArticleEvent, isBriefOrEntityPage } from './relay-pull.js';
import { bridgeNotice } from './bridges.js';
import { articleIdentifiers } from './doi.js';
import { parseSameAsLabelEvent } from '../identity-builders.js';

export const CONTEXT_INDEX_DB = 'xray-context-index';
export const CONTEXT_INDEX_DB_VERSION = 4;
const DB_VERSION = CONTEXT_INDEX_DB_VERSION;
const EVENTS_STORE = 'events';
const PROFILES_STORE = 'profiles';
const META_STORE = 'meta';

export const CIRCLE_SYNC_KINDS = Object.freeze([
    30023, 30040, 30054, 30055,
    30056, 30057, 30058, 30059, 30061,
    30062, 30063, 30064, 30068, 30070, 30071, 30072, 30073,
    1985
]);

const MAX_EVENTS_PER_AUTHOR = 400;
const HEX64_RE = /^[0-9a-f]{64}$/i;
const HASH_SEED_ATOM_KINDS = new Set([30040, 30072, 30073]);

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
            const needsV2Reset = event && event.oldVersion > 0 && event.oldVersion < 2;
            if (!db.objectStoreNames.contains(EVENTS_STORE)) {
                const store = db.createObjectStore(EVENTS_STORE, { keyPath: 'key' });
                store.createIndex('byUrl', 'urls', { unique: false, multiEntry: true });
                store.createIndex('byHash', 'hashes', { unique: false, multiEntry: true });
                store.createIndex('byCoord', 'coords', { unique: false, multiEntry: true });
                store.createIndex('byEntity', 'entities', { unique: false, multiEntry: true });
                store.createIndex('byAuthor', 'pubkey', { unique: false });
            } else if (needsV2Reset && tx) {
                // Purge v1 rows that indexed outbound citation r tags and
                // conflicting web i tags; backfill cleanly on next author sync.
                tx.objectStore(EVENTS_STORE).clear();
            }
            // Backfill all edition keys on v2 and v3 snapshots in the upgrade
            // transaction. Preserve the sync cursor and all offline data.
            const events = tx.objectStore(EVENTS_STORE);
            if (events.indexNames.contains('byDoi')) events.deleteIndex('byDoi');
            events.createIndex('byEdition', 'editionKeys', { multiEntry: true });
            if (event.oldVersion >= 2) {
                const scan = events.openCursor();
                scan.onsuccess = () => {
                    const cursor = scan.result;
                    if (!cursor) return;
                    const row = cursor.value;
                    if (row.kind === 30023) {
                        delete row.doi;
                        row.editionKeys = articleIdentifiers(row.event).map(id => id.key);
                        cursor.update(row);
                    }
                    cursor.continue();
                };
            }
            if (!db.objectStoreNames.contains(PROFILES_STORE)) {
                db.createObjectStore(PROFILES_STORE, { keyPath: 'pubkey' });
            }
            if (!db.objectStoreNames.contains(META_STORE)) {
                db.createObjectStore(META_STORE, { keyPath: 'id' });
            } else if (needsV2Reset && tx) {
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

/**
 * Derive all local lookup keys for one verified NOSTR event. Pure.
 * Single-source kinds index ONLY their resolved own web identity (plus
 * explicit `responds-to` targets on `kind 30023`), preventing outbound
 * citations and conflicting web `i` tags from polluting `byUrl`.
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
        const exact = exactWebDiscoveryKey(raw);
        if (exact) urlSet.add(exact);
        const disc = discoveryUrlKey(raw);
        if (disc) urlSet.add(disc);
    };

    const isSynthetic = ev.kind === 30023 && isSyntheticArticleEvent(ev);
    if (ev.kind === 30055) {
        for (const t of ev.tags || []) {
            if (!Array.isArray(t) || !t[0] || !t[1]) continue;
            if (t[0] === 'r' || (t[0] === 'i' && /^https?:\/\//i.test(String(t[1])))) addUrl(String(t[1]));
        }
    } else if (!isSynthetic) {
        const { ownUrls } = resolveEventWebIdentity(ev);
        for (const u of ownUrls) addUrl(u);
    }

    const hashSet = new Set();
    const coordSet = new Set();
    if (ownCoord) coordSet.add(ownCoord);
    const entitySet = new Set();

    for (const t of ev.tags || []) {
        if (!Array.isArray(t) || !t[0] || !t[1]) continue;
        const name = t[0];
        const val = String(t[1]);
        if (name === 'responds-to' && ev.kind === 30023 && !isBriefOrEntityPage(ev)) {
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
        editionKeys: articleIdentifiers(ev).map(id => id.key),
        hashes: [...hashSet],
        coords: [...coordSet],
        entities: [...entitySet],
        event: ev
    };
}

// ------------------------------------------------------------------
// Write & read API
// ------------------------------------------------------------------

// Never feed another edition into queryCircleForUrl's graph traversal.
export async function queryCircleForEdition(key) {
    if (!key) return [];
    const db = await openContextIndexDb();
    const store = db.transaction(EVENTS_STORE).objectStore(EVENTS_STORE);
    return (await req(store.index('byEdition').getAll(key, 50))).map(row => row.event);
}

// Addressable event keys already contain kind and signer. Limit candidate
// scans to current follows even if the index retains an old Follow Pack.
export async function circleClaims(authors) {
    if (!authors.length) return [];
    const db = await openContextIndexDb();
    const store = db.transaction(EVENTS_STORE).objectStore(EVENTS_STORE);
    const groups = await Promise.all(authors.filter(a => HEX64_RE.test(a)).map(pk => {
        const range = IDBKeyRange.bound('30040:' + pk + ':', '30040:' + pk + ';', false, true);
        return req(store.getAll(range, MAX_EVENTS_PER_AUTHOR));
    }));
    return groups.flat().map(row => row.event);
}

export async function circleJudgments(ref, authors, dismissed) {
    const db = await openContextIndexDb();
    const index = db.transaction(EVENTS_STORE).objectStore(EVENTS_STORE).index('byCoord');
    const rows = await req(index.getAll(ref, 150));
    return rows.filter(r => [30055, 30063].includes(r.kind) && authors.has(r.event.pubkey)
        && !dismissed[r.key]).map(r => r.event);
}

export async function circleMatches(subject, follows) {
    if (!subject || !follows.length) return [];
    const db = await openContextIndexDb();
    const rows = await req(db.transaction(EVENTS_STORE).objectStore(EVENTS_STORE).index('byEntity').getAll(subject));
    const trusted = new Set(follows.map(f => f.pubkey));
    return rows.flatMap(({ event }) => {
        const label = parseSameAsLabelEvent(event);
        if (!label || !trusted.has(label.signer) || !label.keys.includes(subject)) return [];
        return [{ event, key: label.keys.find(k => k !== subject), signer: label.signer, name: label.reason }];
    }).slice(0, 12);
}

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

/** Read only the requested signing keys from the existing offline profile store. */
export async function circleProfiles(keys) {
    const db = await openContextIndexDb();
    const store = db.transaction(PROFILES_STORE, 'readonly').objectStore(PROFILES_STORE);
    const rows = await Promise.all(keys.map(key => req(store.get(key))));
    return Object.fromEntries(rows.filter(Boolean).map(row => [row.pubkey, row]));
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
            lastAttemptAt: (rec && rec.lastAttemptAt) || 0,
            authorCount: (rec && rec.authorCount) || 0,
            relaysAnswered: (rec && rec.relaysAnswered) || 0,
            relaysFailed: (rec && rec.relaysFailed) || 0,
            eventCount: Number(eventCount) || 0
        };
    } catch (_) {
        return { lastSyncedAt: 0, lastAttemptAt: 0, authorCount: 0, relaysAnswered: 0, relaysFailed: 0, eventCount: 0 };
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
export async function queryCircleForUrl(urlOrCandidates, extraHashes = [], paired = []) {
    const raw = Array.isArray(urlOrCandidates) ? urlOrCandidates.filter(Boolean) : discoveryUrlCandidates(urlOrCandidates);
    const candidates = [...new Set(raw.flatMap((u) => [u, exactWebDiscoveryKey(u), discoveryUrlKey(u)]).filter(Boolean))];
    const candSet = new Set(candidates);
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

    // Collect discovered hashes ONLY from verified page snapshots and page-matched source atoms
    const coords = new Set();
    const entities = new Set();
    for (const row of collected.values()) {
        const isSnap = row.kind === 30023 && isArticleSnapshotOfUrls(row.event, candSet);
        const isAtom = HASH_SEED_ATOM_KINDS.has(row.kind) && eventMatchesPageUrls(row.event, candSet);
        if (isSnap || isAtom) {
            for (const h of row.hashes || []) hashes.add(h);
        }
        const isPageMatched = row.kind === 30055 || isSnap || (row.kind !== 30023 && eventMatchesPageUrls(row.event, candSet));
        if (isPageMatched) {
            for (const c of row.coords || []) coords.add(c);
            for (const e of row.entities || []) entities.add(e);
        }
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
    const localPairs = paired.filter(c => /^30040:[0-9a-f]{64}:.+/.test(c)).slice(0, 40);
    for (const ref of localPairs) extraCoords.add(ref);
    for (const c of extraCoords) {
        addRows(await req(byCoord.getAll(c)));
    }

    // byCoord includes the judgments on each paired claim. If a duplicate
    // turned up in hop 2, resolve a further contradiction's source only.
    const edges = [...collected.values()].filter(r => r.kind === 30055).map(r => r.event);
    const roots = new Set([...collected.values()].filter(r => r.kind === 30040
        && eventMatchesPageUrls(r.event, candSet)).map(r => r.key));
    const equivalents = linkedRefs(edges, roots, 'duplicates');
    for (const ref of localPairs) equivalents.add(ref);
    for (const ref of linkedRefs(edges, equivalents, 'contradicts')) {
        if (!collected.has(ref)) addRows([await req(evStore.get(ref))]);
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

    const bots = new Map((followEntries || []).filter(f => f?.bridge).map(f => [f.pubkey, f.bridge]));
    const hintLists = (followEntries || []).map((f) => (f && Array.isArray(f.relayHints) ? f.relayHints : []));
    const relays = widenRelays(configuredRelays, hintLists);
    if (!relays.length) {
        return { ok: false, error: 'No relays configured', authors: authors.length, stored: 0, profiles: 0, relaysAnswered: 0, relaysFailed: 0 };
    }

    const prevMeta = await getCircleMeta();
    const baseFilter = since > 0 ? { since: Math.max(0, Math.floor(since) - 60) } : {};
    const filters = [
        { kinds: [30040], authors, limit: Math.min(1000, authors.length * MAX_EVENTS_PER_AUTHOR), ...baseFilter },
        { kinds: CIRCLE_SYNC_KINDS.filter((k) => k !== 30040), authors, limit: Math.min(1000, authors.length * MAX_EVENTS_PER_AUTHOR), ...baseFilter },
        { kinds: [0], authors, limit: authors.length * 2 }
    ];

    const allEvents = [];
    let relaysAnswered = 0;
    let relaysFailed = 0;
    let requiredOk = 0;
    let requiredFailed = false;

    for (let idx = 0; idx < filters.length; idx += 1) {
        const isRequired = idx < 2;
        try {
            const res = await queryRelays(filters[idx], relays, timeoutMs);
            // The transport verifies signatures. A valid signature alone
            // does not put an unsolicited author in the reader's Circle.
            if (Array.isArray(res?.events)) {
                for (const event of res.events) {
                    if (authors.includes(event?.pubkey) && filters[idx].kinds.includes(event.kind)
                        && !bridgeNotice(event, bots.get(event.pubkey))?.hidden) allEvents.push(event);
                }
            }
            const ans = (res && typeof res.relaysAnswered === 'number') ? res.relaysAnswered : 0;
            const fail = (res && typeof res.relaysFailed === 'number') ? res.relaysFailed : 0;
            relaysAnswered = Math.max(relaysAnswered, ans);
            relaysFailed = Math.max(relaysFailed, fail);
            if (isRequired) {
                if (ans > 0) requiredOk += 1;
                else requiredFailed = true;
            }
            if (ans === 0 && fail > 0) break;
        } catch (err) {
            Utils.error('circle-index: sync filter failed', err);
            relaysFailed = Math.max(relaysFailed, relays.length);
            if (isRequired) requiredFailed = true;
        }
    }

    const { stored, profiles } = await upsertCircleEvents(allEvents);
    const now = Math.floor(Date.now() / 1000);
    // B4: Advance `lastSyncedAt` ONLY when both required event queries got at
    // least one usable relay answer without throwing; record `lastAttemptAt`
    // separately so auto-sync still throttles retries without stranding backfill.
    const syncSucceeded = requiredOk === 2 && !requiredFailed && relaysAnswered > 0;
    const nextLastSyncedAt = syncSucceeded ? now : (prevMeta.lastSyncedAt || 0);
    await saveCircleMeta({
        lastSyncedAt: nextLastSyncedAt,
        lastAttemptAt: now,
        authorCount: authors.length,
        relaysAnswered,
        relaysFailed
    });

    return {
        ok: syncSucceeded,
        authors: authors.length,
        stored,
        profiles,
        relaysAnswered,
        relaysFailed,
        lastSyncedAt: nextLastSyncedAt,
        lastAttemptAt: now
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
