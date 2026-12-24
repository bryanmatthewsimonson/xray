import { request, committed } from './database.js';

const COVERS_STORE = 'covers';
export const MAX_COVER_BYTES = 128 * 1024;
const MAX_COVERS = 1024;

// Use the same DB handle on both sides of a download. A reset closes the
// handle, so an old, in-flight fetch cannot write into a new archive.
export async function getCover(db, url, now = Date.now()) {
    const tx = db.transaction(COVERS_STORE, 'readwrite');
    const store = tx.objectStore(COVERS_STORE);
    const row = await request(store.get(url));
    if (!row) return null;
    if (row.retryAfter && row.retryAfter <= now) {
        store.delete(url);
        return null;
    }
    // Avoid rewriting a blob on every search keystroke.
    if (row.blob && now - row.usedAt >= 60_000) {
        store.put({ ...row, usedAt: now });
    }
    return row;
}

export async function putCover(db, url, blob, now = Date.now()) {
    if (blob && blob.size > MAX_COVER_BYTES) return;
    const tx = db.transaction(COVERS_STORE, 'readwrite');
    const store = tx.objectStore(COVERS_STORE);
    // A broken URL should not be fetched on every rerender either.
    store.put({ url, blob, usedAt: now, retryAfter: blob ? 0 : now + 5 * 60_000 });
    const excess = (await request(store.count())) - MAX_COVERS;
    if (excess > 0) {
        const oldest = await request(store.index('usedAt').getAllKeys(null, excess));
        for (const key of oldest) store.delete(key);
    }
    await committed(tx);
}
