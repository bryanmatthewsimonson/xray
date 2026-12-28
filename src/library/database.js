// Rebuildable Library data. Capture bodies, authored work and signing keys
// stay in their respective X-Ray stores.
import { dedupeReplaceable, replaceableKey } from '../shared/nostr-events.js';

const DB_NAME = 'xray-library';
const DB_VERSION = 1;
let connection;

export function request(operation) {
    return new Promise((resolve, reject) => {
        operation.addEventListener('success', () => resolve(operation.result));
        operation.addEventListener('error', () => reject(operation.error));
    });
}

export function committed(transaction) {
    return new Promise((resolve, reject) => {
        transaction.oncomplete = resolve;
        transaction.onabort = () => reject(transaction.error || new Error('Library write cancelled'));
    });
}

export function openLibrary() {
    if (connection) return connection;
    const opening = indexedDB.open(DB_NAME, DB_VERSION);
    opening.onupgradeneeded = () => {
        const db = opening.result;
        db.createObjectStore('publications', { keyPath: 'address' }).createIndex('author', 'event.pubkey');
        db.createObjectStore('covers', { keyPath: 'url' }).createIndex('usedAt', 'usedAt');
        db.createObjectStore('checks', { keyPath: 'key' });
    };
    connection = request(opening).then(db => {
        db.onversionchange = () => { db.close(); connection = null; };
        return db;
    }).catch(error => { connection = null; throw error; });
    return connection;
}

export async function cachedPublications(db, keys) {
    const index = db.transaction('publications').objectStore('publications').index('author');
    const groups = await Promise.all(keys.map(author => request(index.getAll(author))));
    return groups.flat().map(row => row.event);
}

// A case can be tagged by a previous signer. Check the local cache directly
// without contacting a signer or reconstructing the publication feed.
export async function hasCasePublication(db, pubkeys) {
    if (!pubkeys.size) return false;
    const store = db.transaction('publications').objectStore('publications');
    const size = 512;
    let range;
    for (;;) {
        const rows = await request(store.getAll(range, size));
        if (rows.some(({event}) => pubkeys.has(event.pubkey) ||
            event.tags?.some(t => t[0] === 'p' && pubkeys.has(t[1])))) return true;
        if (rows.length < size) return false;
        range = IDBKeyRange.lowerBound(rows.at(-1).address, true);
    }
}

// An address is scoped to its author. Concurrent refreshes may finish in
// any order. Compare against the live row inside the write transaction.
export async function storePublications(db, events, check) {
    const tx = db.transaction(['publications', 'checks'], 'readwrite');
    const store = tx.objectStore('publications');
    // Reduce each page first. All the reads below can finish before any
    // put, so two editions in the same batch must not race each other.
    for (const event of dedupeReplaceable(events)) {
        const address = replaceableKey(event) || event.id;
        const read = store.get(address);
        read.onsuccess = () => {
            if (!read.result || event.created_at > read.result.event.created_at) store.put({ address, event });
        };
    }
    if (check) tx.objectStore('checks').put(check);
    await committed(tx);
}

export async function lastCheck(db, key) {
    const row = await request(db.transaction('checks').objectStore('checks').get(key));
    return row?.time;
}

export async function clearCovers(db) {
    const tx = db.transaction('covers', 'readwrite');
    tx.objectStore('covers').clear();
    await committed(tx);
}

export async function _resetForTests() {
    if (connection) (await connection).close();
    connection = null;
}
