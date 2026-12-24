// The only remote input for an Archive card is a cover URL. Never insert
// it into the page: fetch once, decode as a raster and keep a small copy.
import { sniffImageMediaType } from '../shared/vision-image.js';
import { coverUrl } from './browse-model.js';
import { getCover, putCover, MAX_COVER_BYTES } from './thumbnails.js';
import { openLibrary } from './database.js';

const MAX_INPUT_BYTES = 8 * 1024 * 1024;
const MAX_EDGE = 640;

async function thumbnail(bytes, type) {
    const image = await createImageBitmap(new Blob([bytes], { type }));
    try {
        if (Math.min(image.width, image.height) < 32) return null;
        const scale = Math.min(1, MAX_EDGE / Math.max(image.width, image.height));
        const canvas = new OffscreenCanvas(Math.max(1, Math.round(image.width * scale)),
            Math.max(1, Math.round(image.height * scale)));
        const ctx = canvas.getContext('2d');
        ctx.imageSmoothingQuality = 'high';
        ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
        for (const quality of [0.84, 0.62, 0.42]) {
            const blob = await canvas.convertToBlob({ type: 'image/webp', quality });
            if (blob.size && blob.size <= MAX_COVER_BYTES) return blob;
        }
        return null;
    } finally {
        image.close();
    }
}

// The extension has cross-origin privileges. Never send credentials or
// follow an untrusted redirect, and enforce the size cap even without a
// Content-Length header (or when it describes compressed bytes).
export async function fetchCover(raw, { fetcher = fetch, resize = thumbnail } = {}) {
    const url = coverUrl(raw);
    if (!url) return null;
    const response = await fetcher(url, {
        credentials: 'omit', referrerPolicy: 'no-referrer', redirect: 'error', cache: 'force-cache',
        signal: AbortSignal.timeout(10000)
    });
    if (!response.ok || Number(response.headers.get('content-length')) > MAX_INPUT_BYTES) {
        await response.body?.cancel();
        return null;
    }
    const reader = response.body?.getReader();
    if (!reader) return null;
    const chunks = [];
    let size = 0;
    while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > MAX_INPUT_BYTES) {
            await reader.cancel();
            return null;
        }
        chunks.push(value);
    }
    const bytes = await new Blob(chunks).arrayBuffer();
    const type = sniffImageMediaType(bytes);
    return type ? resize(bytes, type) : null;
}

export function createCoverLoader(download = fetchCover) {
    const pending = new Map();
    // If storage is unavailable, still share recent results within this tab.
    const temporary = new Map();

    async function lookup(db, url) {
        const row = temporary.get(url);
        if (row && (!row.retryAfter || row.retryAfter > Date.now())) return row;
        return db ? getCover(db, url).catch(() => null) : null;
    }

    async function load(db, url) {
        // Another tab may have filled the cache while we waited for the lock.
        const hit = await lookup(db, url);
        if (hit) return hit.blob;
        if (globalThis.navigator?.onLine === false) return null;
        const blob = await download(url).catch(() => null);
        if (!blob && globalThis.navigator?.onLine === false) return null;
        try {
            await putCover(db, url, blob);
        } catch {
            if (temporary.size >= 64) temporary.delete(temporary.keys().next().value);
            temporary.set(url, { blob, retryAfter: blob ? 0 : Date.now() + 300_000 });
        }
        return blob;
    }

    return async (sources, allowDownload) => {
        const db = await openLibrary().catch(() => null);
        const missing = [];
        // Look for every usable local copy (including a previously cached
        // alternate YouTube thumbnail) before asking any host for bytes.
        for (const url of sources) {
            const hit = await lookup(db, url);
            if (hit?.blob) return hit.blob;
            if (!hit) missing.push(url);
        }
        if (!allowDownload) return null;
        for (const url of missing) {
            if (!pending.has(url)) {
                const locks = globalThis.navigator?.locks;
                const task = locks ? locks.request('xray.cover:' + url, () => load(db, url)) : load(db, url);
                pending.set(url, task.finally(() => pending.delete(url)));
            }
            const blob = await pending.get(url);
            if (blob) return blob;
        }
        return null;
    };
}
