// Blossom direct HTTP client — Service Worker sibling of transcriber-client.js.
//
// SECURITY INVARIANT (THREAT_MODEL B15, docs/BLOSSOM_ARCHIVING_KICKOFF.md §3):
//   This module NEVER imports anything from `transcriber-client.js` (so
//   `companionFetch` and `X-Transcriber-Token` can never leak to a Blossom
//   server). Guard-tested by `tests/blossom-guards.test.mjs`.
//
// Every network call re-checks `loadFlags()` + `isEnabled('blossomArchiving')`
// (MV3 wake safety — a credentialed or network request must not outlive the
// flag that authorized it) and validates both the server URL and any returned
// Blob Descriptor against the locally computed SHA-256.
//
// Returns `{ ok: true, ... }` / `{ ok: false, error }`, never throws.

import { loadFlags, isEnabled } from './metadata/feature-flags.js';
import {
    BLOSSOM_SERVERS_STORAGE,
    BLOSSOM_QUALITY_STORAGE,
    normalizeBlossomQuality,
    validateBlossomServerUrl,
    validateBlobDescriptor
} from './blossom.js';

function storageArea() {
    const api = (typeof browser !== 'undefined' && browser.storage) ? browser
        : (typeof chrome !== 'undefined' ? chrome : null);
    return api && api.storage && api.storage.local ? api.storage.local : null;
}

function storageGet(keys) {
    return new Promise((resolve) => {
        const area = storageArea();
        if (!area) { resolve({}); return; }
        try { area.get(keys, (res) => resolve(res || {})); }
        catch (_) { resolve({}); }
    });
}

function storageSet(obj) {
    return new Promise((resolve, reject) => {
        const area = storageArea();
        if (!area) { resolve(); return; }
        try {
            area.set(obj, () => {
                const err = (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.lastError);
                if (err) reject(new Error(err.message)); else resolve();
            });
        } catch (err) { reject(err); }
    });
}

/**
 * Parse and sanitize stored `xray:blossom:servers` JSON/array into a clean
 * list of `{ url, enabled, allowLan, scope }` entries.
 */
export function normalizeBlossomServers(raw) {
    let arr = raw;
    if (typeof raw === 'string') {
        try { arr = JSON.parse(raw); } catch (_) { arr = []; }
    }
    if (!Array.isArray(arr)) return [];
    const seen = new Set();
    const out = [];
    for (const item of arr) {
        const urlRaw = typeof item === 'string' ? item : (item && item.url);
        const allowLan = !!(item && typeof item === 'object' && item.allowLan);
        const enabled = !(item && typeof item === 'object' && item.enabled === false);
        const check = validateBlossomServerUrl(urlRaw, { allowLan });
        if (!check.ok) continue;
        if (seen.has(check.url)) continue;
        seen.add(check.url);
        out.push({
            url: check.url,
            enabled,
            allowLan: check.scope === 'lan' ? true : allowLan,
            scope: check.scope
        });
    }
    return out;
}

/** Storage-only config snapshot (never probes the network). */
export async function getBlossomConfig() {
    await loadFlags();
    const res = await storageGet([BLOSSOM_SERVERS_STORAGE, BLOSSOM_QUALITY_STORAGE]);
    const servers = normalizeBlossomServers(res[BLOSSOM_SERVERS_STORAGE]);
    const quality = normalizeBlossomQuality(res[BLOSSOM_QUALITY_STORAGE]);
    return {
        enabled: isEnabled('blossomArchiving'),
        servers,
        quality
    };
}

/** Persist normalized Blossom server list + default quality preset. */
export async function saveBlossomSettings({ servers, quality } = {}) {
    const toWrite = {};
    if (servers !== undefined) {
        const clean = normalizeBlossomServers(servers).map(({ url, enabled, allowLan }) => ({
            url, enabled, ...(allowLan ? { allowLan: true } : {})
        }));
        toWrite[BLOSSOM_SERVERS_STORAGE] = JSON.stringify(clean);
    }
    if (quality !== undefined) {
        toWrite[BLOSSOM_QUALITY_STORAGE] = normalizeBlossomQuality(quality);
    }
    if (Object.keys(toWrite).length > 0) await storageSet(toWrite);
}

/**
 * BUD-01 existence probe: `HEAD <server>/<sha256>`.
 * Lets the reader skip re-uploading bytes that the target Blossom server
 * already pins.
 */
export async function checkBlobExists(serverUrl, sha256, {
    ext = '',
    allowLan = false,
    fetchFn = fetch,
    timeoutMs = 8000
} = {}) {
    await loadFlags();
    if (!isEnabled('blossomArchiving')) {
        return { ok: false, error: 'Blossom archiving is disabled.' };
    }
    const v = validateBlossomServerUrl(serverUrl, { allowLan });
    if (!v.ok) return { ok: false, error: v.error };
    const hash = String(sha256 || '').trim().toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(hash)) {
        return { ok: false, error: 'Invalid sha256' };
    }

    const suffix = ext ? `.${String(ext).replace(/^\.+/, '')}` : '';
    const candidateUrl = `${v.url}/${hash}${suffix}`;
    const init = { method: 'HEAD' };
    if (timeoutMs > 0 && typeof AbortSignal !== 'undefined' && AbortSignal.timeout) {
        init.signal = AbortSignal.timeout(timeoutMs);
    }
    try {
        const resp = await fetchFn(candidateUrl, init);
        if (resp.ok) {
            const sizeHdr = resp.headers && typeof resp.headers.get === 'function'
                ? resp.headers.get('content-length') : null;
            const typeHdr = resp.headers && typeof resp.headers.get === 'function'
                ? resp.headers.get('content-type') : null;
            return {
                ok: true,
                exists: true,
                url: candidateUrl,
                sha256: hash,
                size: sizeHdr != null && /^\d+$/.test(sizeHdr) ? parseInt(sizeHdr, 10) : null,
                mime: typeHdr ? typeHdr.split(';')[0].trim() : null
            };
        }
        if (resp.status === 404) {
            return { ok: true, exists: false };
        }
        return { ok: false, status: resp.status, error: `Blossom HEAD returned HTTP ${resp.status}` };
    } catch (err) {
        return { ok: false, error: `Could not reach Blossom server ${v.url}: ${(err && err.message) || err}` };
    }
}

/**
 * Reachability probe for Settings → Test server button.
 * Runs `OPTIONS <server>/upload` (or falls back to `HEAD <server>/`). Any HTTP
 * response (including 401/404/405) proves the server is reachable; network
 * failure or invalid URL returns `{ ok: false, reachable: false, error }`.
 */
export async function probeBlossomServer(serverUrl, {
    allowLan = false,
    fetchFn = fetch,
    timeoutMs = 6000
} = {}) {
    const v = validateBlossomServerUrl(serverUrl, { allowLan });
    if (!v.ok) return { ok: false, reachable: false, error: v.error };
    const init = { method: 'OPTIONS' };
    if (timeoutMs > 0 && typeof AbortSignal !== 'undefined' && AbortSignal.timeout) {
        init.signal = AbortSignal.timeout(timeoutMs);
    }
    try {
        const resp = await fetchFn(`${v.url}/upload`, init);
        return {
            ok: true,
            reachable: true,
            url: v.url,
            scope: v.scope,
            status: resp.status
        };
    } catch (err) {
        return {
            ok: false,
            reachable: false,
            url: v.url,
            scope: v.scope,
            error: `Could not reach ${v.url}: ${(err && err.message) || err}`
        };
    }
}

/**
 * Direct SW `PUT <server>/upload` for small extension-local blobs (Slice B.3:
 * screenshots, PDF/EPUB figures, transcript sidecars). Verifies returned
 * descriptor `sha256` matches `expectedSha256`.
 */
export async function uploadBlobDirect(serverUrl, bytes, mime, authHeader, expectedSha256, {
    allowLan = false,
    fetchFn = fetch,
    timeoutMs = 120000
} = {}) {
    await loadFlags();
    if (!isEnabled('blossomArchiving')) {
        return { ok: false, error: 'Blossom archiving is disabled.' };
    }
    const v = validateBlossomServerUrl(serverUrl, { allowLan });
    if (!v.ok) return { ok: false, error: v.error };
    const auth = String(authHeader || '').trim();
    if (!auth.startsWith('Nostr ')) {
        return { ok: false, error: 'Missing BUD-02 Nostr Authorization header' };
    }
    const init = {
        method: 'PUT',
        headers: {
            'Content-Type': String(mime || 'application/octet-stream'),
            Authorization: auth
        },
        body: bytes
    };
    if (timeoutMs > 0 && typeof AbortSignal !== 'undefined' && AbortSignal.timeout) {
        init.signal = AbortSignal.timeout(timeoutMs);
    }
    let resp;
    try {
        resp = await fetchFn(`${v.url}/upload`, init);
    } catch (err) {
        return { ok: false, error: `Blossom upload failed: ${(err && err.message) || err}` };
    }
    let body = null;
    try { body = await resp.json(); } catch (_) { /* non-JSON body */ }
    if (!resp.ok) {
        const reason = (resp.headers && typeof resp.headers.get === 'function' && resp.headers.get('x-reason'))
            || (body && (body.message || body.error))
            || `HTTP ${resp.status}`;
        return { ok: false, status: resp.status, error: `Blossom upload rejected: ${reason}` };
    }
    const checked = validateBlobDescriptor(body, expectedSha256);
    if (!checked.ok) return checked;
    return { ok: true, descriptor: { ...checked.descriptor, server: v.url } };
}

/**
 * BUD-04 remote mirror: `PUT <targetServer>/mirror` with `{ url: sourceUrl }`.
 * Used when mirroring between public HTTPS Blossom servers without pulling
 * bytes through the browser.
 */
export async function mirrorBlob(targetServerUrl, sourceUrl, expectedSha256, authHeader, {
    allowLan = false,
    fetchFn = fetch,
    timeoutMs = 120000
} = {}) {
    await loadFlags();
    if (!isEnabled('blossomArchiving')) {
        return { ok: false, error: 'Blossom archiving is disabled.' };
    }
    const target = validateBlossomServerUrl(targetServerUrl, { allowLan });
    if (!target.ok) return { ok: false, error: target.error };
    const src = validateBlossomServerUrl(sourceUrl, { allowLan: false });
    if (!src.ok || src.scope !== 'public') {
        return { ok: false, unsupportedSource: true, error: 'BUD-04 /mirror requires a public https:// source URL' };
    }
    const auth = String(authHeader || '').trim();
    if (!auth.startsWith('Nostr ')) {
        return { ok: false, error: 'Missing BUD-02 Nostr Authorization header' };
    }
    const init = {
        method: 'PUT',
        headers: {
            'Content-Type': 'application/json',
            Authorization: auth
        },
        body: JSON.stringify({ url: String(sourceUrl).trim() })
    };
    if (timeoutMs > 0 && typeof AbortSignal !== 'undefined' && AbortSignal.timeout) {
        init.signal = AbortSignal.timeout(timeoutMs);
    }
    let resp;
    try {
        resp = await fetchFn(`${target.url}/mirror`, init);
    } catch (err) {
        return { ok: false, error: `Blossom mirror failed: ${(err && err.message) || err}` };
    }
    let body = null;
    try { body = await resp.json(); } catch (_) { /* non-JSON body */ }
    if (!resp.ok) {
        const reason = (resp.headers && typeof resp.headers.get === 'function' && resp.headers.get('x-reason'))
            || (body && (body.message || body.error))
            || `HTTP ${resp.status}`;
        return {
            ok: false,
            status: resp.status,
            unsupportedMirror: resp.status === 404 || resp.status === 405 || resp.status === 501,
            error: `Blossom mirror rejected: ${reason}`
        };
    }
    const checked = validateBlobDescriptor(body, expectedSha256);
    if (!checked.ok) return checked;
    return { ok: true, descriptor: { ...checked.descriptor, server: target.url } };
}

async function sha256HexBytes(bytes) {
    const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    const buf = await crypto.subtle.digest('SHA-256', u8);
    return Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Fetch blob bytes from a Blossom server (e.g. local self-hosted Blossom) and
 * cryptographically verify SHA-256 equality before returning them. Used for
 * local -> remote (e.g. Cloudflare R2) mirroring when BUD-04 /mirror cannot
 * pull from loopback.
 */
export async function fetchVerifiedBlobBytes(blobUrl, expectedSha256, {
    allowLan = false,
    maxBytes = 100 * 1024 * 1024,
    fetchFn = fetch,
    timeoutMs = 120000
} = {}) {
    await loadFlags();
    if (!isEnabled('blossomArchiving')) {
        return { ok: false, error: 'Blossom archiving is disabled.' };
    }
    const expected = String(expectedSha256 || '').trim().toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(expected)) {
        return { ok: false, error: 'Invalid expected sha256' };
    }
    const v = validateBlossomServerUrl(blobUrl, { allowLan });
    if (!v.ok) return { ok: false, error: v.error };
    const init = { method: 'GET' };
    if (timeoutMs > 0 && typeof AbortSignal !== 'undefined' && AbortSignal.timeout) {
        init.signal = AbortSignal.timeout(timeoutMs);
    }
    let resp;
    try {
        resp = await fetchFn(String(blobUrl).trim(), init);
    } catch (err) {
        return { ok: false, error: `Could not fetch source blob: ${(err && err.message) || err}` };
    }
    if (!resp.ok) {
        return { ok: false, status: resp.status, error: `Source blob returned HTTP ${resp.status}` };
    }
    const lenHdr = resp.headers && typeof resp.headers.get === 'function' ? resp.headers.get('content-length') : null;
    if (lenHdr && /^\d+$/.test(lenHdr) && parseInt(lenHdr, 10) > maxBytes) {
        return { ok: false, error: `Blob exceeds in-browser mirror limit (${Math.round(maxBytes / (1024 * 1024))} MB); mirror directly between servers instead.` };
    }
    const bytes = new Uint8Array(await resp.arrayBuffer());
    if (bytes.byteLength > maxBytes) {
        return { ok: false, error: `Blob exceeds in-browser mirror limit (${Math.round(maxBytes / (1024 * 1024))} MB)` };
    }
    const actual = await sha256HexBytes(bytes);
    if (actual !== expected) {
        return { ok: false, error: `Source blob sha256 mismatch (expected ${expected.slice(0, 12)}…, got ${actual.slice(0, 12)}…)` };
    }
    const typeHdr = resp.headers && typeof resp.headers.get === 'function' ? resp.headers.get('content-type') : null;
    return {
        ok: true,
        bytes,
        sha256: actual,
        mime: typeHdr ? typeHdr.split(';')[0].trim() : 'application/octet-stream'
    };
}

