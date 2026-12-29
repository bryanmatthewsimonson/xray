import { Signer, requireLocalSigner } from './signer.js';
// Cloud Vault — encrypted, seamless, Nostr-native full-library sync.
//
// Syncs the user's entire local X-Ray workspace (unpublished & published
// articles, priorVersions, claims, assessments, links, entities + local
// entity keys, findings, verdicts, audits, article extractions, case briefs,
// entity pages, hypotheses, page notes, signed-event journal, non-secret
// settings, and Phase 4 encrypted Blossom PDF/EPUB source documents) over
// standard NIP-78 replaceable events (kind 30078) encrypted to the user's
// own local primary key with NIP-44 v2 + gzip compression + transparent
// chunking.
//
// Architectural invariants:
//   - PURE + storage/IDB only: ZERO DOM (`document`/`window`), ZERO
//     `nostr-client.js` imports, ZERO `console.*` (use Utils.log/error).
//     All relay and Blossom network I/O is injected by callers
//     (`src/background/vault-handlers.js` in production; mocks in tests).
//   - ZERO hardcoded operator URLs or keys (CONSTITUTION Art. 8.3).
//   - NEVER exports or imports CREDENTIAL_STORAGE_KEYS, local_primary_identity,
//     identity_profiles, transient job keys, diagnostics, or vault state.
//   - Wholesale writes to `local_keys` + `entities` nest
//     `withKeyStoreLock(() => withEntityStoreLock(...))` (never calling
//     locked LocalKeyManager / EntityModel writers inside).
//   - Fresh-install wipe protection: an uninitialized device NEVER pushes
//     tombstones or overwrites an existing remote vault without pulling first.

import { Crypto } from './crypto.js';
import { EventBuilder } from './event-builder.js';
import { Storage } from './storage.js';
import { Utils } from './utils.js';
import { WORKSPACE_CONTENT_KEYS, WORKSPACE_DATABASES, StoreRefusedError } from './workspace-keys.js';
import { CREDENTIAL_STORAGE_KEYS, toSerializable, fromSerializable } from './backup.js';
import { withKeyStoreLock } from './local-key-manager.js';
import { withEntityStoreLock } from './entity-model.js';
import { openArchiveDb, SOURCE_DOCS_STORE, ARTICLES_STORE } from './archive-cache.js';
import { openAuditDb } from './audit/audit-cache.js';
import { openEventJournalDb, normalizeImportedRow } from './event-journal.js';
import { mergeExtractionRows } from './extraction-import.js';
import { normalizeExtractionRecord } from './map-artifacts.js';
import { LLM_DISCOVERED_MODELS_STORAGE } from './llm-prompts.js';
import { isLlmJobKey } from './llm-jobs.js';
import {
    BLOSSOM_SERVERS_STORAGE,
    isBlossomJobKey,
    validateBlossomServerUrl,
    mergeBlossomServerLists
} from './blossom.js';
import {
    VAULT_CONFIG_KEY,
    VAULT_STATE_KEY,
    VAULT_LABEL,
    VAULT_MANIFEST_DTAG,
    isVaultStorageKey,
    withVaultDirtySuppressed
} from './vault-keys.js';

export const VAULT_VERSION = 1;

// NIP-44 v2 plaintext ceiling is 65,535 bytes. Chunking base64-gzipped
// payloads at 42,000 chars keeps every inner JSON envelope <= ~42.3 KB and
// every signed kind-30078 event <= ~59 KiB (comfortably below default
// 128 KiB relay max_message_length limits).
export const VAULT_CHUNK_CHARS = 42000;

// Small source documents (<= 256 KiB) can fall back to inline chunked NIP-78
// sync when the user has not configured a Blossom server yet. Larger PDFs
// require a Blossom server (Phase 4 AES-256-GCM offload) and are reported
// transparently rather than silently dropped.
export const VAULT_INLINE_DOC_MAX_BYTES = 256 * 1024;

// Clock-skew overlap window (seconds) for incremental `since` pulls.
const VAULT_SINCE_OVERLAP_S = 180;

const WORKSPACE_CONTENT_SET = new Set(WORKSPACE_CONTENT_KEYS);

// Non-credential settings safe to sync across the user's own devices when
// `syncSettings` is enabled. Primary identity (`local_primary_identity`),
// saved primary profiles (`identity_profiles`), API credentials, and
// machine-local loopback/companion ports stay off this list permanently.
export const VAULT_SETTINGS_KEYS = Object.freeze([
    'preferences',
    'xray:flags',
    'xray:blossom:servers',
    'xray:blossom:quality',
    'xray:llm:model',
    'xray:llm:suggest_kinds',
    'xray:jev:model',
    'xray:jev:auto_triage'
]);
const VAULT_SETTINGS_SET = new Set(VAULT_SETTINGS_KEYS);

const VAULT_FORBIDDEN_KEYS = new Set([
    ...CREDENTIAL_STORAGE_KEYS,
    'local_primary_identity',
    'identity_profiles',
    'workspaces',
    'active_workspace',
    'xr_signing_state',
    'xray:diagnostics',
    LLM_DISCOVERED_MODELS_STORAGE,
    VAULT_CONFIG_KEY,
    VAULT_STATE_KEY
]);

export function isForbiddenVaultKey(key) {
    if (!key || typeof key !== 'string') return true;
    if (key.startsWith('ws:')) return true;
    if (VAULT_FORBIDDEN_KEYS.has(key)) return true;
    if (isLlmJobKey(key) || isBlossomJobKey(key) || isVaultStorageKey(key)) return true;
    return false;
}

/** True ONLY for storage keys that Cloud Vault actually backs up. */
export function isSyncableVaultKey(key) {
    if (isForbiddenVaultKey(key)) return false;
    return WORKSPACE_CONTENT_SET.has(key) || VAULT_SETTINGS_SET.has(key);
}

export const VAULT_CONFIG_DEFAULTS = Object.freeze({
    enabled: false,
    autoSync: true,
    intervalMinutes: 15,
    relays: [],
    blossomServers: [],
    includeSourceDocs: true,
    syncSettings: true
});

export const VAULT_STATE_DEFAULTS = Object.freeze({
    initialized: false,
    deviceId: '',
    lastSyncAt: null,
    lastPullAt: null,
    lastPushAt: null,
    lastError: null,
    lastErrorAt: null,
    pendingChanges: false,
    recordHashes: {},
    recordDtags: {},
    blobCache: {},
    counts: {
        articles: 0,
        claims: 0,
        entities: 0,
        audits: 0,
        notes: 0,
        sourceDocs: 0,
        events: 0,
        settings: 0
    }
});

const DB_OPENERS = {
    'xray-archive': openArchiveDb,
    'xray-audits': openAuditDb,
    'xray-events': openEventJournalDb
};

const ROW_NORMALIZERS = {
    'xray-events': { published_events: normalizeImportedRow },
    'xray-audits': { 'article-extractions': normalizeExtractionRecord }
};

// ---------------------------------------------------------------------------
// Low-level storage, byte, hash, compression, and AES-GCM helpers
// ---------------------------------------------------------------------------

function storageArea() {
    if (typeof browser !== 'undefined' && browser.storage) return browser.storage.local;
    if (typeof chrome !== 'undefined' && chrome.storage) return chrome.storage.local;
    throw new Error('extension storage unavailable');
}

function areaGetAll(area) {
    return new Promise((resolve, reject) => area.get(null, (all) => {
        const err = Storage.lastError();
        if (err || !all) {
            reject(new StoreRefusedError('reading extension storage failed (' + ((err && err.message) || 'no result') + ')'));
        } else {
            resolve(all);
        }
    }));
}

function areaSet(area, obj) {
    return new Promise((resolve, reject) => area.set(obj, () => {
        const err = Storage.lastError();
        if (err) reject(new Error('writing storage failed: ' + (err.message || err)));
        else resolve();
    }));
}

function areaRemove(area, keys) {
    return new Promise((resolve, reject) => area.remove(keys, () => {
        const err = Storage.lastError();
        if (err) reject(new Error('removing storage keys failed: ' + (err.message || err)));
        else resolve();
    }));
}

function toUint8Array(input) {
    if (input instanceof Uint8Array) return input;
    if (input instanceof ArrayBuffer) return new Uint8Array(input);
    if (ArrayBuffer.isView(input)) return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
    throw new Error('Expected ArrayBuffer or TypedArray');
}

export function bytesToBase64(bytesLike) {
    const bytes = toUint8Array(bytesLike);
    let bin = '';
    const CHUNK = 0x8000;
    for (let i = 0; i < bytes.length; i += CHUNK) {
        bin += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
    }
    return btoa(bin);
}

export function base64ToBytes(b64) {
    const bin = atob(String(b64 || ''));
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return bytes;
}

function bytesToHex(bytes) {
    let hex = '';
    for (let i = 0; i < bytes.length; i++) hex += bytes[i].toString(16).padStart(2, '0');
    return hex;
}

export async function sha256HexBytes(bytesLike) {
    const bytes = toUint8Array(bytesLike);
    const digest = await crypto.subtle.digest('SHA-256', bytes);
    return bytesToHex(new Uint8Array(digest));
}

async function readStreamToBytes(readable) {
    const reader = readable.getReader();
    const chunks = [];
    let total = 0;
    while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        if (value) {
            chunks.push(value);
            total += value.byteLength;
        }
    }
    const out = new Uint8Array(total);
    let offset = 0;
    for (const c of chunks) {
        out.set(c, offset);
        offset += c.byteLength;
    }
    return out;
}

/**
 * Compress bytes with native gzip CompressionStream when available,
 * falling back cleanly to raw bytes if the runtime lacks streams.
 */
export async function gzipCompress(bytesLike) {
    const bytes = toUint8Array(bytesLike);
    const CS = globalThis.CompressionStream;
    if (typeof CS === 'function') {
        try {
            const cs = new CS('gzip');
            const writer = cs.writable.getWriter();
            const writePromise = writer.write(bytes).then(() => writer.close());
            const compressed = await readStreamToBytes(cs.readable);
            await writePromise;
            return { bytes: compressed, encoding: 'gzip-b64' };
        } catch (err) {
            Utils.error('[vault] gzip compress failed, falling back to raw-b64:', err);
        }
    }
    return { bytes, encoding: 'raw-b64' };
}

/**
 * Decompress bytes previously produced by gzipCompress.
 */
export async function gzipDecompress(bytesLike, encoding = 'gzip-b64') {
    const bytes = toUint8Array(bytesLike);
    if (encoding === 'raw-b64') return bytes;
    if (encoding !== 'gzip-b64') throw new Error(`Unsupported vault payload encoding: ${encoding}`);
    const DS = globalThis.DecompressionStream;
    if (typeof DS !== 'function') throw new Error('DecompressionStream unavailable in this runtime');
    const ds = new DS('gzip');
    const writer = ds.writable.getWriter();
    const writePromise = writer.write(bytes).then(() => writer.close());
    const decompressed = await readStreamToBytes(ds.readable);
    await writePromise;
    return decompressed;
}

/**
 * Encrypt raw binary document bytes (PDF/EPUB/figure) with a fresh random
 * 256-bit AES-GCM key and 96-bit IV for zero-knowledge Blossom offload.
 */
export async function encryptBlobAesGcm(plainBytesLike) {
    const plainBytes = toUint8Array(plainBytesLike);
    const plainSha256 = await sha256HexBytes(plainBytes);
    const rawKey = crypto.getRandomValues(new Uint8Array(32));
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const aesKey = await crypto.subtle.importKey('raw', rawKey, { name: 'AES-GCM' }, false, ['encrypt']);
    const cipherBuf = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, aesKey, plainBytes);
    const cipherBytes = new Uint8Array(cipherBuf);
    const cipherSha256 = await sha256HexBytes(cipherBytes);
    return {
        cipherBytes,
        cipherSha256,
        cipherSize: cipherBytes.byteLength,
        plainSha256,
        plainSize: plainBytes.byteLength,
        keyB64: bytesToBase64(rawKey),
        ivB64: bytesToBase64(iv)
    };
}

/**
 * Verify ciphertext SHA-256, decrypt AES-256-GCM, and verify plaintext SHA-256.
 * Rejects tampered ciphertext or key/IV mismatches before returning bytes.
 */
export async function decryptBlobAesGcm(cipherBytesLike, {
    keyB64,
    ivB64,
    expectedCipherSha256 = '',
    expectedPlainSha256 = ''
} = {}) {
    const cipherBytes = toUint8Array(cipherBytesLike);
    if (expectedCipherSha256) {
        const actualCipher = await sha256HexBytes(cipherBytes);
        if (actualCipher !== String(expectedCipherSha256).toLowerCase()) {
            throw new Error(`Blossom ciphertext SHA-256 mismatch (expected ${expectedCipherSha256.slice(0, 12)}, got ${actualCipher.slice(0, 12)})`);
        }
    }
    const rawKey = base64ToBytes(keyB64);
    const iv = base64ToBytes(ivB64);
    if (rawKey.byteLength !== 32) throw new Error('Invalid AES-256 key length');
    if (iv.byteLength !== 12) throw new Error('Invalid AES-GCM IV length');
    const aesKey = await crypto.subtle.importKey('raw', rawKey, { name: 'AES-GCM' }, false, ['decrypt']);
    const plainBuf = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, aesKey, cipherBytes);
    if (expectedPlainSha256) {
        const actualPlain = await sha256HexBytes(plainBuf);
        if (actualPlain !== String(expectedPlainSha256).toLowerCase()) {
            throw new Error(`Decrypted document SHA-256 mismatch (expected ${expectedPlainSha256.slice(0, 12)}, got ${actualPlain.slice(0, 12)})`);
        }
    }
    return plainBuf;
}

// ---------------------------------------------------------------------------
// Config & State persistence
// ---------------------------------------------------------------------------

function normalizeRelayUrl(raw) {
    const s = String(raw || '').trim();
    if (!s) return '';
    try {
        const u = new URL(s);
        const proto = u.protocol.toLowerCase();
        if (proto !== 'wss:' && proto !== 'ws:') return '';
        if (u.username || u.password) return '';
        u.protocol = proto;
        u.hostname = u.hostname.toLowerCase();
        return u.toString().replace(/\/+$/, '');
    } catch (_) {
        return '';
    }
}

export function normalizeVaultConfig(raw) {
    const cfg = (raw && typeof raw === 'object') ? raw : {};
    const interval = Number(cfg.intervalMinutes);
    const intervalMinutes = Number.isFinite(interval)
        ? Math.max(5, Math.min(1440, Math.round(interval)))
        : VAULT_CONFIG_DEFAULTS.intervalMinutes;

    const relays = [];
    const seenRelays = new Set();
    const rawRelays = Array.isArray(cfg.relays) ? cfg.relays : [];
    for (const r of rawRelays) {
        const norm = normalizeRelayUrl(typeof r === 'string' ? r : (r && r.url));
        if (norm && !seenRelays.has(norm)) {
            seenRelays.add(norm);
            relays.push(norm);
        }
    }

    const blossomServers = [];
    const seenBlossom = new Set();
    const rawBlossom = Array.isArray(cfg.blossomServers) ? cfg.blossomServers : [];
    for (const item of rawBlossom) {
        const rawUrl = typeof item === 'string' ? item : (item && item.url);
        const allowLan = !!(item && typeof item === 'object' && item.allowLan);
        const check = validateBlossomServerUrl(rawUrl, { allowLan });
        if (!check.ok || seenBlossom.has(check.url)) continue;
        seenBlossom.add(check.url);
        blossomServers.push({
            url: check.url,
            allowLan: check.scope === 'lan' ? true : allowLan,
            enabled: !(item && typeof item === 'object' && item.enabled === false)
        });
    }

    return {
        enabled: !!cfg.enabled,
        autoSync: cfg.autoSync !== false,
        intervalMinutes,
        relays,
        blossomServers,
        includeSourceDocs: cfg.includeSourceDocs !== false,
        syncSettings: cfg.syncSettings !== false
    };
}

export async function getVaultConfig() {
    const raw = await Storage.get(VAULT_CONFIG_KEY, null);
    return normalizeVaultConfig(raw);
}

export async function saveVaultConfig(partial) {
    const current = await getVaultConfig();
    const next = normalizeVaultConfig({ ...current, ...(partial || {}) });
    await Storage.set(VAULT_CONFIG_KEY, next);
    return next;
}

function generateDeviceId() {
    return bytesToHex(crypto.getRandomValues(new Uint8Array(8)));
}

export async function getVaultState() {
    const raw = await Storage.get(VAULT_STATE_KEY, null);
    const s = (raw && typeof raw === 'object') ? raw : {};
    return {
        ...VAULT_STATE_DEFAULTS,
        ...s,
        deviceId: s.deviceId || generateDeviceId(),
        recordHashes: (s.recordHashes && typeof s.recordHashes === 'object') ? { ...s.recordHashes } : {},
        recordDtags: (s.recordDtags && typeof s.recordDtags === 'object') ? { ...s.recordDtags } : {},
        blobCache: (s.blobCache && typeof s.blobCache === 'object') ? { ...s.blobCache } : {},
        counts: { ...VAULT_STATE_DEFAULTS.counts, ...((s.counts && typeof s.counts === 'object') ? s.counts : {}) }
    };
}

export async function saveVaultState(next) {
    const merged = {
        ...VAULT_STATE_DEFAULTS,
        ...(next || {}),
        deviceId: (next && next.deviceId) || generateDeviceId()
    };
    await Storage.set(VAULT_STATE_KEY, merged);
    return merged;
}

/**
 * Resolve effective relays for Cloud Vault operations.
 * Uses explicit vault relay overrides when configured; otherwise falls back
 * to the user's configured write relays (or read relays if no write relay).
 */
export async function resolveVaultRelays(config = null) {
    const cfg = config ? normalizeVaultConfig(config) : await getVaultConfig();
    if (cfg.relays.length > 0) return [...cfg.relays];
    const writeUrls = await Storage.relays.getWriteUrls();
    if (writeUrls.length > 0) return writeUrls;
    return await Storage.relays.getReadUrls();
}

/**
 * Resolve effective Blossom servers for Phase 4 encrypted source-document sync.
 * Uses explicit vault Blossom overrides when set; otherwise inherits enabled
 * servers configured in Settings -> Blossom Media Archiving.
 */
export async function resolveVaultBlossomServers(config = null) {
    const cfg = config ? normalizeVaultConfig(config) : await getVaultConfig();
    const source = cfg.blossomServers.length > 0
        ? cfg.blossomServers
        : (await Storage.get(BLOSSOM_SERVERS_STORAGE, []));
    const out = [];
    const seen = new Set();
    for (const item of (Array.isArray(source) ? source : [])) {
        if (item && typeof item === 'object' && item.enabled === false) continue;
        const rawUrl = typeof item === 'string' ? item : (item && item.url);
        const allowLan = !!(item && typeof item === 'object' && item.allowLan);
        const check = validateBlossomServerUrl(rawUrl, { allowLan });
        if (!check.ok || seen.has(check.url)) continue;
        seen.add(check.url);
        out.push({
            url: check.url,
            allowLan: check.scope === 'lan' ? true : allowLan,
            scope: check.scope,
            enabled: true
        });
    }
    return out;
}

// ---------------------------------------------------------------------------
// Wire Codec (NIP-78 kind 30078 + gzip + NIP-44 v2 + multi-chunking)
// ---------------------------------------------------------------------------

/**
 * Derive an opaque NIP-78 `d`-tag for a vault record so relays never see
 * URLs, titles, store names, or filenames.
 */
export async function vaultDTagForRecord(recordKey) {
    if (recordKey === 'manifest' || recordKey === VAULT_MANIFEST_DTAG) return VAULT_MANIFEST_DTAG;
    const key = String(recordKey || '');
    if (key.startsWith('blob:source_documents/')) {
        const docHash = key.slice('blob:source_documents/'.length).toLowerCase();
        if (/^[0-9a-f]{24,}$/.test(docHash)) return `xray-vault:b:${docHash.slice(0, 24)}`;
    }
    const digest = await Utils.sha256(key);
    if (key.startsWith('storage:')) return `xray-vault:s:${digest.slice(0, 24)}`;
    return `xray-vault:r:${digest.slice(0, 24)}`;
}

function getTagValue(event, name) {
    if (!event || !Array.isArray(event.tags)) return null;
    for (const t of event.tags) {
        if (Array.isArray(t) && t[0] === name && typeof t[1] === 'string') return t[1];
    }
    return null;
}

/**
 * Encode one logical vault envelope into 1..N signed kind-30078 events.
 * Uses gzip compression + NIP-44 v2 self-encryption with transparent
 * chunking at VAULT_CHUNK_CHARS.
 */
export async function encodeVaultRecordEvents({
    dTag,
    envelope,
    pubkey,
    privateKey,
    convKey,
    sign = unsigned => Crypto.signEvent(unsigned, privateKey),
    createdAt
}) {
    const ts = Number.isFinite(createdAt) ? Math.floor(createdAt) : Math.floor(Date.now() / 1000);
    const json = JSON.stringify(envelope);
    const utf8 = new TextEncoder().encode(json);
    const payloadHash = await sha256HexBytes(utf8);
    const { bytes: compressed, encoding } = await gzipCompress(utf8);
    const b64 = bytesToBase64(compressed);

    const totalParts = Math.max(1, Math.ceil(b64.length / VAULT_CHUNK_CHARS));
    const ck = convKey || await Crypto.nip44GetConversationKey(privateKey, pubkey);
    const events = [];

    for (let i = 0; i < totalParts; i++) {
        const slice = b64.slice(i * VAULT_CHUNK_CHARS, (i + 1) * VAULT_CHUNK_CHARS);
        const partDTag = i === 0 ? dTag : `${dTag}:p${i}`;
        const inner = JSON.stringify({
            v: VAULT_VERSION,
            enc: encoding,
            hash: payloadHash,
            p: i,
            n: totalParts,
            d: slice
        });
        const encrypted = await Crypto.nip44Encrypt(inner, ck);
        const unsigned = EventBuilder.buildVaultEvent(partDTag, encrypted, pubkey, { createdAt: ts });
        const signed = await sign(unsigned);
        events.push(signed);
    }

    return { events, parts: totalParts, payloadHash, dTag };
}

/**
 * Deduplicate, decrypt, reassemble, and verify kind-30078 vault events.
 * Rejects tampered payloads, mismatched chunk hashes, and incomplete chunks.
 */
export async function decodeVaultEvents(events, convKey) {
    const list = Array.isArray(events) ? events : [];

    // 1. Addressable replaceable dedup: newest created_at per exact d-tag wins.
    const latestByDTag = new Map();
    for (const ev of list) {
        if (!ev || ev.kind !== 30078 || typeof ev.content !== 'string') continue;
        const dTag = getTagValue(ev, 'd');
        if (!dTag || !dTag.startsWith('xray-vault:')) continue;
        const prev = latestByDTag.get(dTag);
        if (!prev
            || (ev.created_at || 0) > (prev.created_at || 0)
            || ((ev.created_at || 0) === (prev.created_at || 0) && String(ev.id || '') > String(prev.id || ''))) {
            latestByDTag.set(dTag, ev);
        }
    }

    // 2. Decrypt each unique d-tag and group chunk parts by base d-tag.
    const groups = new Map();
    let decrypted = 0;
    let failed = 0;

    for (const [dTag, ev] of latestByDTag.entries()) {
        let inner;
        try {
            const plain = await Crypto.nip44Decrypt(ev.content, convKey);
            inner = JSON.parse(plain);
            decrypted++;
        } catch (_) {
            failed++;
            continue;
        }
        if (!inner || typeof inner !== 'object' || typeof inner.d !== 'string' || typeof inner.hash !== 'string') {
            failed++;
            continue;
        }
        const match = /^(.*):p(\d+)$/.exec(dTag);
        const baseDTag = match ? match[1] : dTag;
        const partIndex = Number.isInteger(inner.p) ? inner.p : (match ? Number(match[2]) : 0);
        if (!groups.has(baseDTag)) groups.set(baseDTag, []);
        groups.get(baseDTag).push({ partIndex, inner, ev });
    }

    // 3. Reassemble each base d-tag using part 0's (n, hash) contract.
    let manifest = null;
    const records = new Map();
    const tombstones = new Map();
    let incomplete = 0;

    for (const [baseDTag, parts] of groups.entries()) {
        const p0 = parts.find((x) => x.partIndex === 0);
        if (!p0) {
            incomplete++;
            continue;
        }
        const expectedN = Number(p0.inner.n);
        const expectedHash = p0.inner.hash;
        const encoding = p0.inner.enc || 'gzip-b64';
        if (!Number.isInteger(expectedN) || expectedN < 1) {
            failed++;
            continue;
        }

        const ordered = new Array(expectedN).fill(null);
        for (const item of parts) {
            if (item.partIndex < 0 || item.partIndex >= expectedN) continue;
            if (item.inner.hash !== expectedHash || Number(item.inner.n) !== expectedN) continue;
            ordered[item.partIndex] = item.inner.d;
        }
        if (ordered.some((chunk) => typeof chunk !== 'string')) {
            incomplete++;
            continue;
        }

        let env;
        try {
            const combined = ordered.join('');
            const compressed = base64ToBytes(combined);
            const rawUtf8 = await gzipDecompress(compressed, encoding);
            const actualHash = await sha256HexBytes(rawUtf8);
            if (actualHash !== expectedHash) {
                failed++;
                continue;
            }
            env = JSON.parse(new TextDecoder().decode(rawUtf8));
        } catch (_) {
            failed++;
            continue;
        }

        if (!env || typeof env !== 'object') {
            failed++;
            continue;
        }
        const eventCreatedAt = p0.ev.created_at || 0;
        if (baseDTag === VAULT_MANIFEST_DTAG || env.t === 'manifest') {
            manifest = {
                ...(env.data || {}),
                updatedAt: env.updatedAt || eventCreatedAt,
                eventCreatedAt,
                hash: expectedHash
            };
        } else if (env.t === 'tombstone' && typeof env.k === 'string') {
            tombstones.set(env.k, {
                recordKey: env.k,
                dTag: baseDTag,
                updatedAt: env.updatedAt || eventCreatedAt,
                eventCreatedAt
            });
        } else if (env.t === 'record' && typeof env.k === 'string') {
            records.set(env.k, {
                recordKey: env.k,
                dTag: baseDTag,
                parts: expectedN,
                updatedAt: env.updatedAt || eventCreatedAt,
                eventCreatedAt,
                hash: expectedHash,
                data: env.data
            });
        }
    }

    return {
        manifest,
        records,
        tombstones,
        stats: {
            totalEvents: list.length,
            uniqueDTags: latestByDTag.size,
            decrypted,
            incomplete,
            failed
        }
    };
}

// ---------------------------------------------------------------------------
// Local Workspace Inventory (chrome.storage.local + 3 IndexedDB databases)
// ---------------------------------------------------------------------------

function getAllRows(db, storeName) {
    return new Promise((resolve, reject) => {
        const tx = db.transaction(storeName, 'readonly');
        const req = tx.objectStore(storeName).getAll();
        req.onsuccess = () => resolve(req.result || []);
        req.onerror = () => reject(req.error || new Error(`getAll ${storeName} failed`));
    });
}

function getAllStoreKeys(db, storeName) {
    return new Promise((resolve, reject) => {
        const tx = db.transaction(storeName, 'readonly');
        const req = tx.objectStore(storeName).getAllKeys();
        req.onsuccess = () => resolve(req.result || []);
        req.onerror = () => reject(req.error || new Error(`getAllKeys ${storeName} failed`));
    });
}

function getStoreRow(db, storeName, key) {
    return new Promise((resolve, reject) => {
        const tx = db.transaction(storeName, 'readonly');
        const req = tx.objectStore(storeName).get(key);
        req.onsuccess = () => resolve(req.result || null);
        req.onerror = () => reject(req.error || new Error(`get ${storeName} failed`));
    });
}

function countStoreRows(db, storeName) {
    return new Promise((resolve, reject) => {
        const tx = db.transaction(storeName, 'readonly');
        const req = tx.objectStore(storeName).count();
        req.onsuccess = () => resolve(Number(req.result) || 0);
        req.onerror = () => reject(req.error || new Error(`count ${storeName} failed`));
    });
}

function putSingleSourceDoc(db, doc) {
    return new Promise((resolve, reject) => {
        const tx = db.transaction(SOURCE_DOCS_STORE, 'readwrite');
        tx.objectStore(SOURCE_DOCS_STORE).put(doc);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error || new Error('writing restored source_document failed'));
        tx.onabort = () => reject(tx.error || new Error('writing restored source_document aborted'));
    });
}

function deleteSourceDocKeys(db, keys) {
    if (!keys || keys.length === 0) return Promise.resolve();
    return new Promise((resolve, reject) => {
        const tx = db.transaction(SOURCE_DOCS_STORE, 'readwrite');
        const store = tx.objectStore(SOURCE_DOCS_STORE);
        for (const k of keys) store.delete(k);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error || new Error('deleting stale source_documents failed'));
        tx.onabort = () => reject(tx.error || new Error('deleting stale source_documents aborted'));
    });
}

function getAllSourceDocsCursor(db) {
    return new Promise((resolve, reject) => {
        const tx = db.transaction(SOURCE_DOCS_STORE, 'readonly');
        const store = tx.objectStore(SOURCE_DOCS_STORE);
        const rows = [];
        const cur = store.openCursor();
        cur.onsuccess = () => {
            const c = cur.result;
            if (!c) return resolve(rows);
            if (c.value && c.value.hash) rows.push(c.value);
            c.continue();
        };
        cur.onerror = () => reject(cur.error || new Error('cursor source_documents failed'));
    });
}

function isVaultJournalEventRow(dbName, row) {
    if (dbName !== 'xray-events' || !row || !row.event || row.event.kind !== 30078) return false;
    const evD = getTagValue(row.event, 'd');
    const evL = getTagValue(row.event, 'L');
    return evL === VAULT_LABEL || Boolean(evD && evD.startsWith('xray-vault:'));
}

/**
 * Lightweight library summary using IDB count()/getAllKeys() so we never
 * materialize article bodies or multi-MB PDF ArrayBuffers just for counts.
 */
async function summarizeLocalLibraryFast({
    syncSettings = true,
    includeSourceDocs = true,
    collectLiveKeys = false
} = {}) {
    const area = storageArea();
    const allStorage = await areaGetAll(area);
    const counts = {
        articles: 0,
        claims: 0,
        entities: 0,
        audits: 0,
        notes: 0,
        sourceDocs: 0,
        events: 0,
        settings: 0
    };
    const liveKeys = collectLiveKeys ? new Set() : null;
    let totalRecords = 0;

    for (const [k, rawVal] of Object.entries(allStorage)) {
        if (isForbiddenVaultKey(k)) continue;
        const isContent = WORKSPACE_CONTENT_SET.has(k);
        const isSetting = syncSettings && VAULT_SETTINGS_SET.has(k);
        if (!isContent && !isSetting) continue;
        totalRecords += 1;
        if (liveKeys) liveKeys.add(`storage:${k}`);
        if (k === 'article_claims') counts.claims = countMapItems(rawVal);
        else if (k === 'entities') counts.entities = countMapItems(rawVal);
        else if (k === 'page_notes') counts.notes = countMapItems(rawVal);
        else if (isSetting) counts.settings += 1;
    }

    const dbVersions = {};
    for (const dbName of WORKSPACE_DATABASES) {
        const db = await DB_OPENERS[dbName]();
        dbVersions[dbName] = db.version;
        const storeNames = Array.from(db.objectStoreNames);
        for (const storeName of storeNames) {
            if (dbName === 'xray-archive' && storeName === SOURCE_DOCS_STORE) {
                if (!includeSourceDocs) continue;
                if (liveKeys) {
                    const keys = await getAllStoreKeys(db, storeName);
                    counts.sourceDocs += keys.length;
                    for (const h of keys) liveKeys.add(`blob:source_documents/${String(h)}`);
                } else {
                    counts.sourceDocs += await countStoreRows(db, storeName);
                }
                continue;
            }
            const keyPath = db.transaction(storeName, 'readonly').objectStore(storeName).keyPath;
            if (typeof keyPath !== 'string') continue;
            if (liveKeys) {
                const keys = await getAllStoreKeys(db, storeName);
                totalRecords += keys.length;
                for (const key of keys) {
                    liveKeys.add(`idb:${dbName}/${storeName}/${String(key)}`);
                }
                if (dbName === 'xray-archive' && storeName === ARTICLES_STORE) counts.articles += keys.length;
                else if (dbName === 'xray-audits') counts.audits += keys.length;
                else if (dbName === 'xray-events') counts.events += keys.length;
            } else {
                const n = await countStoreRows(db, storeName);
                totalRecords += n;
                if (dbName === 'xray-archive' && storeName === ARTICLES_STORE) counts.articles += n;
                else if (dbName === 'xray-audits') counts.audits += n;
                else if (dbName === 'xray-events') counts.events += n;
            }
        }
    }
    return { counts, dbVersions, totalRecords, liveKeys };
}

function decodeStorageJson(raw) {
    if (typeof raw === 'string') {
        try { return JSON.parse(raw); } catch (_) { return raw; }
    }
    return raw;
}

function stripTransientFieldsForFingerprint(dbName, storeName, row) {
    if (dbName === 'xray-archive' && storeName === ARTICLES_STORE && row && typeof row === 'object') {
        // archive-cache.js:getArticle() bumps lastAccessed on every read.
        // Excluding it from the fingerprint ensures simply reading an article
        // never triggers an unnecessary Cloud Vault upload.
        const { lastAccessed: _ignored, ...stable } = row;
        return stable;
    }
    return row;
}

async function fingerprintValue(value) {
    const bytes = new TextEncoder().encode(JSON.stringify(value));
    return await sha256HexBytes(bytes);
}

function countMapItems(raw) {
    const val = decodeStorageJson(raw);
    if (!val || typeof val !== 'object') return 0;
    if (Array.isArray(val)) return val.length;
    return Object.keys(val).length;
}

/**
 * Collect the entire local library as discrete, content-fingerprinted vault
 * records (storage keys, non-binary IDB rows, and source-document entries).
 */
export async function collectLocalVaultRecords({
    syncSettings = true,
    includeSourceDocs = true
} = {}) {
    const area = storageArea();
    const allStorage = await areaGetAll(area);

    const records = new Map();     // recordKey -> { recordKey, kind, fingerprint, payload }
    const sourceDocs = new Map();  // docHash -> raw IDB row { hash, bytes, mime, url, size, fetchedAt }
    const counts = {
        articles: 0,
        claims: 0,
        entities: 0,
        audits: 0,
        notes: 0,
        sourceDocs: 0,
        events: 0,
        settings: 0
    };

    // 1. chrome.storage.local content + optional non-credential settings
    for (const [k, rawVal] of Object.entries(allStorage)) {
        if (isForbiddenVaultKey(k)) continue;
        const isContent = WORKSPACE_CONTENT_SET.has(k);
        const isSetting = syncSettings && VAULT_SETTINGS_SET.has(k);
        if (!isContent && !isSetting) continue;

        const recordKey = `storage:${k}`;
        const payload = { key: k, value: rawVal };
        const fingerprint = await fingerprintValue(payload);
        records.set(recordKey, { recordKey, kind: 'storage', fingerprint, payload });

        if (k === 'article_claims') counts.claims = countMapItems(rawVal);
        else if (k === 'entities') counts.entities = countMapItems(rawVal);
        else if (k === 'page_notes') counts.notes = countMapItems(rawVal);
        else if (isSetting) counts.settings += 1;
    }

    // 2. Covered IndexedDB databases: xray-archive, xray-audits, xray-events
    const dbVersions = {};
    for (const dbName of WORKSPACE_DATABASES) {
        const db = await DB_OPENERS[dbName]();
        dbVersions[dbName] = db.version;
        const storeNames = Array.from(db.objectStoreNames);

        for (const storeName of storeNames) {
            if (dbName === 'xray-archive' && storeName === SOURCE_DOCS_STORE) {
                if (!includeSourceDocs) continue;
                const docRows = await getAllSourceDocsCursor(db);
                for (const row of docRows) {
                    if (!row || !row.hash || !row.bytes) continue;
                    sourceDocs.set(row.hash, row);
                    counts.sourceDocs += 1;
                }
                continue;
            }

            const tx = db.transaction(storeName, 'readonly');
            const keyPath = tx.objectStore(storeName).keyPath;
            const rows = await getAllRows(db, storeName);
            if (typeof keyPath !== 'string') continue;

            for (const row of rows) {
                if (!row || row[keyPath] === undefined || row[keyPath] === null) continue;
                if (dbName === 'xray-events' && row.event && row.event.kind === 30078) {
                    const evD = getTagValue(row.event, 'd');
                    const evL = getTagValue(row.event, 'L');
                    if (evL === VAULT_LABEL || (evD && evD.startsWith('xray-vault:'))) continue;
                }
                const rowId = String(row[keyPath]);
                const recordKey = `idb:${dbName}/${storeName}/${rowId}`;
                const serialRow = toSerializable(row);
                const stableForHash = stripTransientFieldsForFingerprint(dbName, storeName, serialRow);
                const fingerprint = await fingerprintValue(stableForHash);
                records.set(recordKey, {
                    recordKey,
                    kind: 'idb',
                    dbName,
                    storeName,
                    rowId,
                    fingerprint,
                    payload: { dbName, storeName, row: serialRow }
                });

                if (dbName === 'xray-archive' && storeName === ARTICLES_STORE) counts.articles += 1;
                else if (dbName === 'xray-audits') counts.audits += 1;
                else if (dbName === 'xray-events') counts.events += 1;
            }
        }
    }

    return { records, sourceDocs, counts, dbVersions };
}

export async function summarizeLocalLibrary() {
    const { counts } = await summarizeLocalLibraryFast({ syncSettings: true, includeSourceDocs: true });
    return counts;
}

// ---------------------------------------------------------------------------
// Merge & Apply Engine (Merge vs Replace + Phase 4 Blossom download/decrypt)
// ---------------------------------------------------------------------------

function extractRecordTimestamp(rec) {
    if (!rec || typeof rec !== 'object') return 0;
    const candidates = [
        rec.updated_at, rec.updatedAt, rec.modified_at, rec.modifiedAt,
        rec.editedAt, rec.edited_at, rec.savedAt, rec.publishedAt,
        rec.published_at, rec.runAt, rec.generatedAt, rec.cachedAt,
        rec.signedAt, rec.created_at, rec.createdAt, rec.lastSeen
    ];
    let best = 0;
    for (const c of candidates) {
        let n = 0;
        if (typeof c === 'number' && Number.isFinite(c)) {
            n = c > 1e12 ? Math.floor(c / 1000) : c;
        } else if (typeof c === 'string' && c) {
            const parsed = Date.parse(c);
            if (Number.isFinite(parsed)) n = Math.floor(parsed / 1000);
        }
        if (n > best) best = n;
    }
    return best;
}

function mergeMonotonicPublishFields(winner, loser) {
    if (!winner || typeof winner !== 'object' || !loser || typeof loser !== 'object') return winner;
    const out = { ...winner };
    if (loser.publishedToRelay && !out.publishedToRelay) out.publishedToRelay = true;
    if (loser.publishedEventId && !out.publishedEventId) out.publishedEventId = loser.publishedEventId;
    if (loser.publishedAt && !out.publishedAt) out.publishedAt = loser.publishedAt;
    if (loser.publishedPubkey && !out.publishedPubkey) out.publishedPubkey = loser.publishedPubkey;
    if (Array.isArray(loser.publishedPubkeys) || Array.isArray(out.publishedPubkeys)) {
        const set = new Set([
            ...(Array.isArray(out.publishedPubkeys) ? out.publishedPubkeys : []),
            ...(Array.isArray(loser.publishedPubkeys) ? loser.publishedPubkeys : [])
        ].filter(Boolean));
        if (set.size > 0) out.publishedPubkeys = [...set];
    }
    return out;
}

function mergeStorageEntry(key, localRaw, remoteRaw, warn) {
    const localWasString = typeof localRaw === 'string';
    const localVal = decodeStorageJson(localRaw);
    const remoteVal = decodeStorageJson(remoteRaw);

    if (localRaw === undefined || localRaw === null) {
        return { value: remoteRaw, changed: true };
    }

    // Special case: portal_identities is an array of viewer entries.
    if (Array.isArray(localVal) && Array.isArray(remoteVal)) {
        if (key === BLOSSOM_SERVERS_STORAGE) {
            const merged = mergeBlossomServerLists(
                remoteVal.map((s) => (typeof s === 'string' ? s : s && s.url)).filter(Boolean),
                localVal
            );
            // Also preserve any remote LAN/loopback Blossom servers not yet present locally.
            const seen = new Set(merged.map((s) => s.url));
            for (const item of remoteVal) {
                const rawUrl = typeof item === 'string' ? item : (item && item.url);
                const allowLan = !!(item && typeof item === 'object' && item.allowLan);
                const check = validateBlossomServerUrl(rawUrl, { allowLan });
                if (!check.ok || seen.has(check.url)) continue;
                seen.add(check.url);
                merged.push({
                    url: check.url,
                    enabled: !(item && typeof item === 'object' && item.enabled === false),
                    allowLan: check.scope === 'lan' ? true : allowLan,
                    scope: check.scope
                });
            }
            const nextStr = JSON.stringify(merged);
            const changed = nextStr !== JSON.stringify(localVal);
            return { value: localWasString ? nextStr : merged, changed };
        }
        const out = [...localVal];
        const keyOf = (item) => {
            if (typeof item === 'string') return item;
            if (item && typeof item === 'object') return item.pubkey || item.npub || item.url || JSON.stringify(item);
            return String(item);
        };
        const seen = new Set(out.map(keyOf));
        let changed = false;
        for (const item of remoteVal) {
            const k = keyOf(item);
            if (!seen.has(k)) {
                seen.add(k);
                out.push(item);
                changed = true;
            }
        }
        return { value: localWasString ? JSON.stringify(out) : out, changed };
    }

    // Preferences: union relay lists while preserving local device settings.
    if (key === 'preferences' && localVal && typeof localVal === 'object' && remoteVal && typeof remoteVal === 'object') {
        const out = { ...remoteVal, ...localVal };
        const byUrl = new Map();
        const ingestRelay = (r) => {
            const rawUrl = typeof r === 'string' ? r : (r && r.url);
            const norm = normalizeRelayUrl(rawUrl);
            if (!norm) return;
            if (!byUrl.has(norm)) {
                byUrl.set(norm, typeof r === 'object' && r
                    ? { url: norm, read: r.read !== false, write: r.write !== false, enabled: r.enabled !== false }
                    : { url: norm, read: true, write: true, enabled: true });
            }
        };
        for (const r of (Array.isArray(localVal.relays) ? localVal.relays : [])) ingestRelay(r);
        for (const r of (Array.isArray(localVal.default_relays) ? localVal.default_relays : [])) ingestRelay(r);
        for (const r of (Array.isArray(remoteVal.relays) ? remoteVal.relays : [])) ingestRelay(r);
        for (const r of (Array.isArray(remoteVal.default_relays) ? remoteVal.default_relays : [])) ingestRelay(r);
        if (byUrl.size > 0) {
            out.relays = [...byUrl.values()];
            out.default_relays = out.relays.filter((r) => r.enabled && r.write).map((r) => r.url);
        }
        const nextStr = JSON.stringify(out);
        const changed = nextStr !== JSON.stringify(localVal);
        return { value: localWasString ? nextStr : out, changed };
    }

    // Feature flags: merge keys, local explicit overrides win on conflicts.
    if (key === 'xray:flags' && localVal && typeof localVal === 'object' && remoteVal && typeof remoteVal === 'object') {
        const out = { ...remoteVal, ...localVal };
        const nextStr = JSON.stringify(out);
        const changed = nextStr !== JSON.stringify(localVal);
        return { value: localWasString ? nextStr : out, changed };
    }

    // Map-shaped content registries (entities, local_keys, claims, notes, etc.)
    if (localVal && typeof localVal === 'object' && !Array.isArray(localVal)
        && remoteVal && typeof remoteVal === 'object' && !Array.isArray(remoteVal)) {
        const out = { ...localVal };
        let changed = false;
        for (const [id, rRec] of Object.entries(remoteVal)) {
            if (!(id in out)) {
                out[id] = rRec;
                changed = true;
                continue;
            }
            const lRec = out[id];
            if (key === 'entities' && lRec && rRec &&
                (lRec.subject_pubkey !== rRec.subject_pubkey ||
                 (lRec.foreign_pubkey || null) !== (rRec.foreign_pubkey || null) ||
                 (lRec.keyName || null) !== (rRec.keyName || null) ||
                 (lRec.derived_from && rRec.derived_from && lRec.derived_from !== rRec.derived_from))) {
                warn(`[vault] conflicting subject reference on ${id}. Kept the local entity and its relationships.`);
                continue;
            }
            if (key === 'local_keys') {
                // Never clobber an existing local entity private key with a
                // different key material; keep local and warn.
                if (lRec && rRec && lRec.privateKey && rRec.privateKey && lRec.privateKey !== rRec.privateKey) {
                    warn(`[vault] local_keys conflict on ${id}: keeping local key`);
                }
                continue;
            }
            const lTs = extractRecordTimestamp(lRec);
            const rTs = extractRecordTimestamp(rRec);
            if (rTs > lTs) {
                out[id] = mergeMonotonicPublishFields(rRec, lRec);
                changed = true;
            } else {
                const enriched = mergeMonotonicPublishFields(lRec, rRec);
                if (JSON.stringify(enriched) !== JSON.stringify(lRec)) {
                    out[id] = enriched;
                    changed = true;
                }
            }
        }
        return { value: localWasString ? JSON.stringify(out) : out, changed };
    }

    // Scalar setting (e.g., xray:blossom:quality, model choice): keep local if set.
    return { value: localRaw, changed: false };
}

function mergeArticleRow(localRow, remoteRow) {
    if (!localRow) return { record: remoteRow, changed: true };
    if (!remoteRow) return { record: localRow, changed: false };

    const priorByHash = new Map();
    const addPrior = (pv) => {
        if (pv && pv.articleHash && !priorByHash.has(pv.articleHash)) {
            priorByHash.set(pv.articleHash, pv);
        }
    };
    for (const pv of (Array.isArray(localRow.priorVersions) ? localRow.priorVersions : [])) addPrior(pv);
    for (const pv of (Array.isArray(remoteRow.priorVersions) ? remoteRow.priorVersions : [])) addPrior(pv);

    const localTs = localRow.cachedAt || 0;
    const remoteTs = remoteRow.cachedAt || 0;
    const remoteWins = remoteTs > localTs;
    const primary = remoteWins ? remoteRow : localRow;
    const secondary = remoteWins ? localRow : remoteRow;

    // If the two devices captured different revisions of the same URL, keep the
    // displaced version in priorVersions so stealth-edit evidence is never lost.
    if (secondary.articleHash && primary.articleHash && secondary.articleHash !== primary.articleHash) {
        addPrior({
            article: secondary.article,
            articleHash: secondary.articleHash,
            cachedAt: secondary.cachedAt,
            source: secondary.source,
            displacedAt: Math.floor(Date.now() / 1000)
        });
    }
    priorByHash.delete(primary.articleHash);
    const mergedPriors = [...priorByHash.values()]
        .sort((a, b) => (a.displacedAt || a.cachedAt || 0) - (b.displacedAt || b.cachedAt || 0))
        .slice(-3);

    const merged = {
        ...primary,
        captureUrl: primary.captureUrl || secondary.captureUrl || null,
        priorVersions: mergedPriors,
        cachedAt: Math.min(localTs || remoteTs, remoteTs || localTs) || primary.cachedAt || 0,
        lastAccessed: Math.max(localRow.lastAccessed || 0, remoteRow.lastAccessed || 0),
        publishedToRelay: Boolean(localRow.publishedToRelay || remoteRow.publishedToRelay),
        publishedEventId: primary.publishedEventId || secondary.publishedEventId || null
    };
    const changed = JSON.stringify(stripTransientFieldsForFingerprint('xray-archive', ARTICLES_STORE, merged))
        !== JSON.stringify(stripTransientFieldsForFingerprint('xray-archive', ARTICLES_STORE, localRow));
    return { record: merged, changed };
}

function mergeEventJournalRow(localRow, remoteRow) {
    if (!localRow) return { record: remoteRow, changed: true };
    if (!remoteRow) return { record: localRow, changed: false };
    const byUrl = new Map();
    const ingest = (r) => {
        if (!r || !r.url) return;
        const k = normalizeRelayUrl(r.url) || r.url;
        const prev = byUrl.get(k);
        if (prev && prev.success && !prev.assumed) return;
        byUrl.set(k, r);
    };
    for (const r of (Array.isArray(localRow.relays) ? localRow.relays : [])) ingest(r);
    for (const r of (Array.isArray(remoteRow.relays) ? remoteRow.relays : [])) ingest(r);
    const relays = [...byUrl.values()];
    const confirmed = relays.some((r) => r && r.success && !r.assumed);
    const localState = localRow.flush && localRow.flush.state;
    const remoteState = remoteRow.flush && remoteRow.flush.state;
    let state = localState || remoteState || 'pending';
    if (localState === 'held') state = 'held';
    else if (confirmed || localState === 'flushed' || remoteState === 'flushed') state = 'flushed';

    const merged = {
        ...localRow,
        address: localRow.address || remoteRow.address || null,
        articleUrl: localRow.articleUrl || remoteRow.articleUrl || null,
        signedAt: localRow.signedAt != null ? localRow.signedAt : remoteRow.signedAt,
        publishedAt: Math.max(localRow.publishedAt || 0, remoteRow.publishedAt || 0) || null,
        relays,
        flush: {
            state,
            attempts: Math.max((localRow.flush && localRow.flush.attempts) || 0, (remoteRow.flush && remoteRow.flush.attempts) || 0),
            nextAttemptAt: state === 'pending'
                ? ((localRow.flush && localRow.flush.nextAttemptAt) || (remoteRow.flush && remoteRow.flush.nextAttemptAt) || null)
                : null
        },
        ledger: localRow.ledger || remoteRow.ledger || null
    };
    return { record: merged, changed: JSON.stringify(merged) !== JSON.stringify(localRow) };
}

function mergeGenericIdbRow(dbName, storeName, localRow, remoteRow) {
    if (dbName === 'xray-archive' && storeName === ARTICLES_STORE) {
        return mergeArticleRow(localRow, remoteRow);
    }
    if (dbName === 'xray-events' && storeName === 'published_events') {
        return mergeEventJournalRow(localRow, remoteRow);
    }
    if (!localRow) return { record: remoteRow, changed: true };
    if (!remoteRow) return { record: localRow, changed: false };
    const lTs = extractRecordTimestamp(localRow);
    const rTs = extractRecordTimestamp(remoteRow);
    if (rTs > lTs) {
        return { record: mergeMonotonicPublishFields(remoteRow, localRow), changed: true };
    }
    const enriched = mergeMonotonicPublishFields(localRow, remoteRow);
    return { record: enriched, changed: JSON.stringify(enriched) !== JSON.stringify(localRow) };
}

function runIdbStoreWrite(db, storeName, { mode, rows, deletes, normalize, dbName }) {
    return new Promise((resolve, reject) => {
        const tx = db.transaction(storeName, 'readwrite');
        const store = tx.objectStore(storeName);
        const keyPath = store.keyPath;
        const stats = { added: 0, updated: 0, deleted: 0, kept: 0, skipped: 0 };

        if (mode === 'replace') {
            store.clear();
            for (const raw of rows) {
                const decoded = fromSerializable(raw);
                const row = normalize ? normalize(decoded) : decoded;
                if (!row || typeof row !== 'object') { stats.skipped++; continue; }
                store.put(row);
                stats.added++;
            }
        } else if (typeof keyPath === 'string') {
            for (const raw of rows) {
                const decoded = fromSerializable(raw);
                const row = normalize ? normalize(decoded) : decoded;
                const key = row && row[keyPath];
                if (key === undefined || key === null) { stats.skipped++; continue; }
                const getReq = store.get(key);
                getReq.onsuccess = () => {
                    const existing = getReq.result;
                    const res = mergeGenericIdbRow(dbName, storeName, existing || null, row);
                    if (res.changed) {
                        store.put(res.record);
                        if (!existing) stats.added++;
                        else stats.updated++;
                    } else {
                        stats.kept++;
                    }
                };
            }
            for (const del of (deletes || [])) {
                if (dbName === 'xray-events') continue; // journal is append-only in merge mode
                const getReq = store.get(del.rowId);
                getReq.onsuccess = () => {
                    const existing = getReq.result;
                    if (!existing) return;
                    const localTs = extractRecordTimestamp(existing);
                    if (del.updatedAt > localTs) {
                        store.delete(del.rowId);
                        stats.deleted++;
                    }
                };
            }
        }

        tx.oncomplete = () => resolve(stats);
        tx.onerror = () => reject(tx.error || new Error(`vault write ${dbName}/${storeName} failed`));
        tx.onabort = () => reject(tx.error || new Error(`vault write ${dbName}/${storeName} aborted`));
    });
}

function runExtractionMergeChunk(db, storeName, chunkRows, deepMerge) {
    return new Promise((resolve, reject) => {
        const tx = db.transaction(storeName, 'readwrite');
        const store = tx.objectStore(storeName);
        const keyPath = store.keyPath;
        const stats = { added: 0, merged: 0, kept: 0, skipped: 0 };
        for (const raw of chunkRows || []) {
            const row = normalizeExtractionRecord(fromSerializable(raw));
            const key = row && row[keyPath];
            if (key === undefined || key === null) { stats.skipped++; continue; }
            const getReq = store.get(key);
            getReq.onsuccess = () => {
                const existing = getReq.result;
                const m = deepMerge(existing === undefined ? null : existing, row);
                if (m && m.skipped) { stats.skipped++; return; }
                if (m && m.changed) {
                    store.put(m.record);
                    if (existing === undefined) stats.added++;
                    else stats.merged++;
                } else {
                    stats.kept++;
                }
            };
        }
        tx.oncomplete = () => resolve(stats);
        tx.onerror = () => reject(tx.error || new Error(`vault merge ${storeName} failed`));
        tx.onabort = () => reject(tx.error || new Error(`vault merge ${storeName} aborted`));
    });
}

/**
 * Apply decoded vault records to local storage and IndexedDB.
 * Wrapped in `withVaultDirtySuppressed` so pulling never triggers an echo push.
 *
 * @param {object} decoded  output of decodeVaultEvents()
 * @param {object} [opts]
 */
export async function applyVaultRecords(decoded, {
    mode = 'merge',
    syncSettings = true,
    includeSourceDocs = true,
    blossomServers = [],
    downloadEncryptedBlob = null,
    pubkey = '',
    privateKey = '',
    warn = (msg) => Utils.log(msg),
    onProgress = () => {}
} = {}) {
    if (mode !== 'merge' && mode !== 'replace') {
        throw new Error(`Invalid vault apply mode: ${mode}`);
    }

    return await withVaultDirtySuppressed(async () => {
        const stats = {
            mode,
            storageWritten: 0,
            idbAdded: 0,
            idbUpdated: 0,
            idbDeleted: 0,
            sourceDocsRestored: 0,
            sourceDocsCached: 0,
            blobErrors: []
        };

        // Bucket incoming records by storage vs IDB store vs source-doc blobs.
        const incomingStorage = {};
        const idbRowsByDbStore = new Map(); // `${dbName}/${storeName}` -> [row, ...]
        const idbDeletesByDbStore = new Map();
        const incomingBlobs = [];

        for (const rec of decoded.records.values()) {
            const data = rec.data;
            if (!data || typeof data !== 'object') continue;
            if (rec.recordKey.startsWith('storage:')) {
                const key = data.key || rec.recordKey.slice('storage:'.length);
                if (isForbiddenVaultKey(key)) continue;
                const isContent = WORKSPACE_CONTENT_SET.has(key);
                const isSetting = syncSettings && VAULT_SETTINGS_SET.has(key);
                if (!isContent && !isSetting) continue;
                incomingStorage[key] = data.value;
            } else if (rec.recordKey.startsWith('idb:')) {
                const dbName = data.dbName;
                const storeName = data.storeName;
                if (!WORKSPACE_DATABASES.includes(dbName) || !storeName || !data.row) continue;
                if (dbName === 'xray-archive' && storeName === SOURCE_DOCS_STORE) continue;
                const bucketKey = `${dbName}/${storeName}`;
                if (!idbRowsByDbStore.has(bucketKey)) idbRowsByDbStore.set(bucketKey, []);
                idbRowsByDbStore.get(bucketKey).push(data.row);
            } else if (rec.recordKey.startsWith('blob:source_documents/')) {
                incomingBlobs.push(data);
            }
        }

        for (const tomb of decoded.tombstones.values()) {
            if (!tomb.recordKey.startsWith('idb:')) continue;
            const rest = tomb.recordKey.slice('idb:'.length);
            const firstSlash = rest.indexOf('/');
            const secondSlash = firstSlash >= 0 ? rest.indexOf('/', firstSlash + 1) : -1;
            if (firstSlash < 0 || secondSlash < 0) continue;
            const dbName = rest.slice(0, firstSlash);
            const storeName = rest.slice(firstSlash + 1, secondSlash);
            const rowId = rest.slice(secondSlash + 1);
            if (!WORKSPACE_DATABASES.includes(dbName) || !rowId) continue;
            const bucketKey = `${dbName}/${storeName}`;
            if (!idbDeletesByDbStore.has(bucketKey)) idbDeletesByDbStore.set(bucketKey, []);
            idbDeletesByDbStore.get(bucketKey).push({ rowId, updatedAt: tomb.updatedAt || 0 });
        }

        // 1. Apply chrome.storage.local under keystore + entity locks (backup.js ordering).
        onProgress({ stage: 'storage', message: 'Applying library records…' });
        await withKeyStoreLock(() => withEntityStoreLock(async () => {
            const area = storageArea();
            const current = await areaGetAll(area);

            if (mode === 'replace') {
                const toRemove = Object.keys(current).filter((k) => {
                    if (isForbiddenVaultKey(k)) return false;
                    if (WORKSPACE_CONTENT_SET.has(k)) return true;
                    if (syncSettings && VAULT_SETTINGS_SET.has(k)) return true;
                    return false;
                });
                if (toRemove.length) await areaRemove(area, toRemove);
                if (Object.keys(incomingStorage).length) {
                    await areaSet(area, incomingStorage);
                    stats.storageWritten = Object.keys(incomingStorage).length;
                }
            } else {
                const writes = {};
                for (const [k, remoteVal] of Object.entries(incomingStorage)) {
                    const merged = mergeStorageEntry(k, current[k], remoteVal, warn);
                    if (merged.changed) {
                        writes[k] = merged.value;
                        stats.storageWritten += 1;
                    }
                }
                if (Object.keys(writes).length) await areaSet(area, writes);
            }
        }));

        // 2. Apply IndexedDB databases in order: xray-archive FIRST (so article bodies
        //    exist for article-extractions re-grounding in xray-audits), then xray-audits,
        //    then xray-events.
        const dbOrder = ['xray-archive', 'xray-audits', 'xray-events'];
        for (const dbName of dbOrder) {
            onProgress({ stage: 'idb', database: dbName, message: `Applying ${dbName}…` });
            const db = await DB_OPENERS[dbName]();
            const liveStores = Array.from(db.objectStoreNames);
            const normalizers = ROW_NORMALIZERS[dbName] || {};

            for (const storeName of liveStores) {
                if (dbName === 'xray-archive' && storeName === SOURCE_DOCS_STORE) continue;
                const bucketKey = `${dbName}/${storeName}`;
                const rows = idbRowsByDbStore.get(bucketKey) || [];
                const deletes = idbDeletesByDbStore.get(bucketKey) || [];

                if (mode === 'merge' && rows.length === 0 && deletes.length === 0) continue;

                // MA.7 extraction planner in merge mode so incoming quotes re-ground
                // against local canonical bodies.
                if (mode === 'merge' && dbName === 'xray-audits' && storeName === 'article-extractions' && rows.length > 0) {
                    const decodedRows = rows.map((r) => normalizeExtractionRecord(fromSerializable(r))).filter(Boolean);
                    const plan = await mergeExtractionRows(
                        decodedRows,
                        (chunkRows, deepMerge) => runExtractionMergeChunk(db, storeName, chunkRows, deepMerge)
                    );
                    stats.idbAdded += (plan.stats && plan.stats.added) || 0;
                    stats.idbUpdated += (plan.stats && plan.stats.merged) || 0;
                    continue;
                }

                const res = await runIdbStoreWrite(db, storeName, {
                    mode,
                    rows,
                    deletes,
                    normalize: normalizers[storeName] || null,
                    dbName
                });
                stats.idbAdded += res.added;
                stats.idbUpdated += res.updated;
                stats.idbDeleted += res.deleted;
            }
        }

        // 3. Phase 4: Source documents (`xray-archive/source_documents`).
        //    Stream one document at a time: check presence via getAllKeys()
        //    (never loading existing 50 MB PDF ArrayBuffers into RAM) and
        //    persist each downloaded/decrypted document immediately so only
        //    one blob is ever live in memory at once.
        if (includeSourceDocs && (incomingBlobs.length > 0 || mode === 'replace')) {
            onProgress({ stage: 'blobs', message: `Restoring ${incomingBlobs.length} source document(s)…` });
            const archiveDb = await openArchiveDb();
            let existingKeys = [];
            try {
                existingKeys = await getAllStoreKeys(archiveDb, SOURCE_DOCS_STORE);
            } catch (_) { /* empty store */ }
            const existingSet = new Set(existingKeys.map((k) => String(k)));

            if (mode === 'replace') {
                const incomingSet = new Set(incomingBlobs.map((p) => p && p.hash).filter(Boolean));
                const staleKeys = existingKeys.filter((k) => !incomingSet.has(String(k)));
                if (staleKeys.length > 0) {
                    await deleteSourceDocKeys(archiveDb, staleKeys);
                    for (const k of staleKeys) existingSet.delete(String(k));
                }
            }

            for (const ptr of incomingBlobs) {
                if (!ptr || !ptr.hash) continue;
                if (existingSet.has(ptr.hash)) {
                    stats.sourceDocsCached += 1;
                    continue;
                }

                try {
                    let plainBuffer = null;
                    if (ptr.storage === 'inline-v1' && ptr.bytes) {
                        const rawBuf = fromSerializable(ptr.bytes);
                        const actual = await sha256HexBytes(rawBuf);
                        if (actual !== ptr.hash) {
                            throw new Error(`Inline document SHA-256 mismatch for ${ptr.hash.slice(0, 12)}`);
                        }
                        plainBuffer = rawBuf;
                    } else if (ptr.storage === 'blossom-aes-gcm-v1') {
                        if (typeof downloadEncryptedBlob !== 'function') {
                            throw new Error('Blossom downloader unavailable for encrypted source document');
                        }
                        const cipherBytes = await downloadEncryptedBlob({
                            servers: blossomServers,
                            sha256: ptr.cipherSha256,
                            urls: Array.isArray(ptr.urls) ? ptr.urls : [],
                            pubkey,
                            privateKey
                        });
                        plainBuffer = await decryptBlobAesGcm(cipherBytes, {
                            keyB64: ptr.keyB64,
                            ivB64: ptr.ivB64,
                            expectedCipherSha256: ptr.cipherSha256,
                            expectedPlainSha256: ptr.hash
                        });
                    } else {
                        throw new Error(`Unsupported source-document storage mode: ${ptr.storage}`);
                    }

                    await putSingleSourceDoc(archiveDb, {
                        hash: ptr.hash,
                        bytes: plainBuffer,
                        mime: ptr.mime || '',
                        url: ptr.url || '',
                        size: plainBuffer.byteLength,
                        fetchedAt: ptr.fetchedAt || Math.floor(Date.now() / 1000)
                    });
                    existingSet.add(ptr.hash);
                    stats.sourceDocsRestored += 1;
                } catch (err) {
                    const msg = (err && err.message) || String(err);
                    stats.blobErrors.push({ hash: ptr.hash, url: ptr.url || '', error: msg });
                    warn(`[vault] failed to restore source document ${ptr.hash.slice(0, 12)}: ${msg}`);
                }
            }
        }

        return stats;
    });
}

// ---------------------------------------------------------------------------
// High-Level Orchestrators: Probe, Push, Pull, Two-Way Sync
// ---------------------------------------------------------------------------

async function requireLocalIdentity() {
    const id = await Storage.primaryIdentity.get();
    if (!id || !id.privateKey || !id.pubkey) {
        throw new Error('Cloud Vault requires a local primary key (Settings ▸ Signing ▸ Local key).');
    }
    return id;
}

/**
 * Probe configured relays to detect whether an encrypted Cloud Vault already
 * exists for the active local primary key (used on fresh installs after
 * `Import nsec…` and for dry-run restore previews).
 */
export async function probeRemoteVault({
    relays = null,
    query,
    includeFullPreview = false
} = {}) {
    if (typeof query !== 'function') throw new Error('probeRemoteVault requires a query callback');
    const id = await requireLocalIdentity();
    const targetRelays = (Array.isArray(relays) && relays.length > 0)
        ? relays
        : await resolveVaultRelays();
    if (targetRelays.length === 0) {
        return { found: false, relays: [], reason: 'no_relays', manifest: null, summary: null };
    }

    const convKey = await Crypto.nip44GetConversationKey(id.privateKey, id.pubkey);
    const filter = includeFullPreview
        ? { kinds: [30078], authors: [id.pubkey], '#L': [VAULT_LABEL] }
        : { kinds: [30078], authors: [id.pubkey], '#d': [VAULT_MANIFEST_DTAG] };

    let events = await query(targetRelays, filter);
    let decoded = await decodeVaultEvents(events, convKey);

    // If manifest wasn't found via #d filter (some relays omit #d index or
    // manifest is missing while records exist), do one fallback #L scan.
    if (!decoded.manifest && !includeFullPreview) {
        events = await query(targetRelays, { kinds: [30078], authors: [id.pubkey], '#L': [VAULT_LABEL] });
        decoded = await decodeVaultEvents(events, convKey);
    }

    const found = Boolean(decoded.manifest || decoded.records.size > 0);
    const summary = decoded.manifest && decoded.manifest.counts
        ? decoded.manifest.counts
        : summarizeDecodedRecords(decoded.records);

    return {
        found,
        relays: targetRelays,
        manifest: decoded.manifest,
        recordCount: decoded.manifest ? (decoded.manifest.recordCount || decoded.records.size) : decoded.records.size,
        summary,
        updatedAt: decoded.manifest ? decoded.manifest.updatedAt : null,
        stats: decoded.stats,
        decoded: includeFullPreview ? decoded : null
    };
}

function summarizeDecodedRecords(recordsMap) {
    const counts = {
        articles: 0, claims: 0, entities: 0, audits: 0,
        notes: 0, sourceDocs: 0, events: 0, settings: 0
    };
    for (const rec of recordsMap.values()) {
        if (rec.recordKey === 'storage:article_claims') counts.claims = countMapItems(rec.data && rec.data.value);
        else if (rec.recordKey === 'storage:entities') counts.entities = countMapItems(rec.data && rec.data.value);
        else if (rec.recordKey === 'storage:page_notes') counts.notes = countMapItems(rec.data && rec.data.value);
        else if (rec.recordKey.startsWith('storage:')) {
            const k = rec.recordKey.slice('storage:'.length);
            if (VAULT_SETTINGS_SET.has(k)) counts.settings += 1;
        } else if (rec.recordKey.startsWith('idb:xray-archive/articles/')) counts.articles += 1;
        else if (rec.recordKey.startsWith('idb:xray-audits/')) counts.audits += 1;
        else if (rec.recordKey.startsWith('idb:xray-events/')) counts.events += 1;
        else if (rec.recordKey.startsWith('blob:source_documents/')) counts.sourceDocs += 1;
    }
    return counts;
}

/**
 * Push only changed local library records (and tombstones for records removed
 * locally on an already-initialized device) to the user's Vault relays +
 * optional Blossom server.
 */
export async function pushVaultChanges({
    relays = null,
    blossomServers = null,
    syncSettings = null,
    includeSourceDocs = null,
    forceFull = false,
    publish,
    uploadEncryptedBlob = null,
    headBlob = null,
    onProgress = () => {}
} = {}) {
    if (typeof publish !== 'function') throw new Error('pushVaultChanges requires a publish callback');

    const id = await requireLocalIdentity();
    await requireLocalSigner(id.pubkey);
    const cfg = await getVaultConfig();
    const state = await getVaultState();

    const targetRelays = (Array.isArray(relays) && relays.length > 0)
        ? relays
        : await resolveVaultRelays(cfg);
    if (targetRelays.length === 0) {
        throw new Error('No Vault relays configured. Add a relay in Settings ▸ Relays.');
    }

    const useSettings = syncSettings !== null ? !!syncSettings : cfg.syncSettings;
    const useDocs = includeSourceDocs !== null ? !!includeSourceDocs : cfg.includeSourceDocs;
    const targetBlossom = blossomServers !== null
        ? blossomServers
        : await resolveVaultBlossomServers(cfg);

    const convKey = await Crypto.nip44GetConversationKey(id.privateKey, id.pubkey);
    const nowSec = Math.floor(Date.now() / 1000);

    onProgress({ stage: 'scan', message: 'Scanning local library…' });

    const prevHashes = forceFull ? {} : { ...state.recordHashes };
    const nextHashes = { ...state.recordHashes };
    const nextDtags = { ...state.recordDtags };
    const nextBlobCache = { ...state.blobCache };

    let uploadedRecords = 0;
    let uploadedEvents = 0;
    let uploadedBlobs = 0;
    let deletedRecords = 0;
    let skippedLargeDocs = 0;
    const errors = [];

    const counts = {
        articles: 0,
        claims: 0,
        entities: 0,
        audits: 0,
        notes: 0,
        sourceDocs: 0,
        events: 0,
        settings: 0
    };
    const dbVersions = {};
    const liveKeys = new Set();

    const publishRecordEnvelope = async (recordKey, envelope, fingerprint) => {
        const dTag = await vaultDTagForRecord(recordKey);
        const { events, parts } = await encodeVaultRecordEvents({
            dTag,
            envelope,
            pubkey: id.pubkey,
            sign: unsigned => Signer.signEvent(unsigned, 'local'),
            convKey,
            createdAt: nowSec
        });
        let allAccepted = true;
        for (const ev of events) {
            await requireLocalSigner(ev.pubkey);
            const res = await publish(targetRelays, ev);
            const okCount = Number(res && (res.successCount ?? res.confirmedCount ?? (res.ok ? 1 : 0))) || 0;
            if (okCount <= 0) {
                allAccepted = false;
                errors.push({ recordKey, error: (res && res.error) || 'No relay accepted vault event' });
                break;
            }
            uploadedEvents += 1;
        }
        if (allAccepted) {
            if (envelope.t === 'tombstone') {
                delete nextHashes[recordKey];
                delete nextDtags[recordKey];
                deletedRecords += 1;
            } else {
                nextHashes[recordKey] = fingerprint;
                nextDtags[recordKey] = { dTag, parts };
                uploadedRecords += 1;
            }
        }
        return allAccepted;
    };

    // 1a. Stream chrome.storage.local keys — compute fingerprint and push
    //     only changed entries without holding all payloads simultaneously.
    const area = storageArea();
    const allStorage = await areaGetAll(area);
    let processedCount = 0;
    for (const [k, rawVal] of Object.entries(allStorage)) {
        if (isForbiddenVaultKey(k)) continue;
        const isContent = WORKSPACE_CONTENT_SET.has(k);
        const isSetting = useSettings && VAULT_SETTINGS_SET.has(k);
        if (!isContent && !isSetting) continue;

        if (k === 'article_claims') counts.claims = countMapItems(rawVal);
        else if (k === 'entities') counts.entities = countMapItems(rawVal);
        else if (k === 'page_notes') counts.notes = countMapItems(rawVal);
        else if (isSetting) counts.settings += 1;

        const recordKey = `storage:${k}`;
        liveKeys.add(recordKey);
        const payload = { key: k, value: rawVal };
        const fingerprint = await fingerprintValue(payload);
        if (forceFull || prevHashes[recordKey] !== fingerprint) {
            processedCount += 1;
            onProgress({ stage: 'push', current: processedCount, message: `Encrypting & syncing record #${processedCount}…` });
            await publishRecordEnvelope(recordKey, {
                v: VAULT_VERSION,
                t: 'record',
                k: recordKey,
                updatedAt: nowSec,
                data: payload
            }, fingerprint);
        }
    }

    // 1b. Stream IndexedDB stores one key at a time via getAllKeys() + get(key).
    //     Peak heap stays O(1 record) instead of O(entire archive + all PDFs).
    let sourceDocKeys = [];
    let archiveDbRef = null;
    for (const dbName of WORKSPACE_DATABASES) {
        const db = await DB_OPENERS[dbName]();
        dbVersions[dbName] = db.version;
        const storeNames = Array.from(db.objectStoreNames);

        for (const storeName of storeNames) {
            if (dbName === 'xray-archive' && storeName === SOURCE_DOCS_STORE) {
                archiveDbRef = db;
                if (useDocs) {
                    sourceDocKeys = await getAllStoreKeys(db, SOURCE_DOCS_STORE);
                }
                continue;
            }

            const keyPath = db.transaction(storeName, 'readonly').objectStore(storeName).keyPath;
            if (typeof keyPath !== 'string') continue;

            const keys = await getAllStoreKeys(db, storeName);
            for (const key of keys) {
                const row = await getStoreRow(db, storeName, key);
                if (!row || row[keyPath] === undefined || row[keyPath] === null) continue;
                if (isVaultJournalEventRow(dbName, row)) continue;

                const rowId = String(row[keyPath]);
                const recordKey = `idb:${dbName}/${storeName}/${rowId}`;
                liveKeys.add(recordKey);

                if (dbName === 'xray-archive' && storeName === ARTICLES_STORE) counts.articles += 1;
                else if (dbName === 'xray-audits') counts.audits += 1;
                else if (dbName === 'xray-events') counts.events += 1;

                const serialRow = toSerializable(row);
                const stableForHash = stripTransientFieldsForFingerprint(dbName, storeName, serialRow);
                const fingerprint = await fingerprintValue(stableForHash);

                if (forceFull || prevHashes[recordKey] !== fingerprint) {
                    processedCount += 1;
                    onProgress({ stage: 'push', current: processedCount, message: `Encrypting & syncing record #${processedCount}…` });
                    await publishRecordEnvelope(recordKey, {
                        v: VAULT_VERSION,
                        t: 'record',
                        k: recordKey,
                        updatedAt: nowSec,
                        data: { dbName, storeName, row: serialRow }
                    }, fingerprint);
                }
            }
        }
    }

    // 2. Phase 4: Stream source documents (PDFs/EPUBs/figures) one at a time.
    //    Because `hash` IS sha256(bytes) (immutable), an already-synced doc
    //    whose prevHash matches `doc:<hash>:<size>:<mode>` is skipped WITHOUT
    //    ever reading its up-to-50MB ArrayBuffer from IndexedDB.
    if (useDocs && archiveDbRef && sourceDocKeys.length > 0) {
        const modeTag = targetBlossom.length > 0 ? 'blossom' : 'inline';
        for (let i = 0; i < sourceDocKeys.length; i++) {
            const docHash = String(sourceDocKeys[i] || '');
            if (!docHash) continue;
            const recordKey = `blob:source_documents/${docHash}`;
            liveKeys.add(recordKey);
            counts.sourceDocs += 1;

            const prevFp = prevHashes[recordKey];
            if (!forceFull && typeof prevFp === 'string'
                && prevFp.startsWith(`doc:${docHash}:`)
                && prevFp.endsWith(`:${modeTag}`)) {
                continue;
            }

            const doc = await getStoreRow(archiveDbRef, SOURCE_DOCS_STORE, docHash);
            if (!doc || !doc.hash || !doc.bytes) {
                counts.sourceDocs -= 1;
                liveKeys.delete(recordKey);
                continue;
            }
            const docFingerprint = `doc:${doc.hash}:${doc.size || 0}:${modeTag}`;
            if (!forceFull && prevFp === docFingerprint) continue;

            onProgress({ stage: 'blobs', current: i + 1, total: sourceDocKeys.length, message: `Encrypting document ${i + 1}/${sourceDocKeys.length}…` });
            const rawBytes = toUint8Array(doc.bytes);

            if (targetBlossom.length > 0 && typeof uploadEncryptedBlob === 'function') {
                try {
                    let cached = nextBlobCache[doc.hash];
                    let needUpload = !cached || !cached.cipherSha256 || !cached.keyB64 || !cached.ivB64;
                    if (!needUpload && forceFull && typeof headBlob === 'function') {
                        const exists = await headBlob({ servers: targetBlossom, sha256: cached.cipherSha256 });
                        if (!exists) needUpload = true;
                    }
                    if (needUpload) {
                        const enc = await encryptBlobAesGcm(rawBytes);
                        const uploadRes = await uploadEncryptedBlob({
                            servers: targetBlossom,
                            bytes: enc.cipherBytes,
                            sha256: enc.cipherSha256,
                            mime: 'application/octet-stream',
                            pubkey: id.pubkey,
                            privateKey: id.privateKey
                        });
                        if (!uploadRes || !uploadRes.ok) {
                            throw new Error((uploadRes && uploadRes.error) || 'Blossom upload failed');
                        }
                        cached = {
                            cipherSha256: enc.cipherSha256,
                            cipherSize: enc.cipherSize,
                            keyB64: enc.keyB64,
                            ivB64: enc.ivB64,
                            urls: Array.isArray(uploadRes.urls) ? uploadRes.urls : (uploadRes.url ? [uploadRes.url] : []),
                            uploadedAt: nowSec
                        };
                        nextBlobCache[doc.hash] = cached;
                        uploadedBlobs += 1;
                    }

                    const pointerPayload = {
                        storage: 'blossom-aes-gcm-v1',
                        hash: doc.hash,
                        mime: doc.mime || '',
                        url: doc.url || '',
                        size: rawBytes.byteLength,
                        fetchedAt: doc.fetchedAt || nowSec,
                        cipherSha256: cached.cipherSha256,
                        cipherSize: cached.cipherSize,
                        keyB64: cached.keyB64,
                        ivB64: cached.ivB64,
                        urls: cached.urls || []
                    };
                    await publishRecordEnvelope(recordKey, {
                        v: VAULT_VERSION,
                        t: 'record',
                        k: recordKey,
                        updatedAt: nowSec,
                        data: pointerPayload
                    }, docFingerprint);
                } catch (err) {
                    errors.push({ recordKey, error: (err && err.message) || String(err) });
                }
            } else if (rawBytes.byteLength <= VAULT_INLINE_DOC_MAX_BYTES) {
                const inlinePayload = {
                    storage: 'inline-v1',
                    hash: doc.hash,
                    mime: doc.mime || '',
                    url: doc.url || '',
                    size: rawBytes.byteLength,
                    fetchedAt: doc.fetchedAt || nowSec,
                    bytes: toSerializable(rawBytes)
                };
                await publishRecordEnvelope(recordKey, {
                    v: VAULT_VERSION,
                    t: 'record',
                    k: recordKey,
                    updatedAt: nowSec,
                    data: inlinePayload
                }, docFingerprint);
            } else {
                skippedLargeDocs += 1;
            }
        }
    }

    // 3. Emit tombstones ONLY for records previously confirmed by this device
    //    when this device is already initialized (protects against fresh-install wipe).
    if (state.initialized) {
        for (const knownKey of Object.keys(state.recordHashes)) {
            if (liveKeys.has(knownKey)) continue;
            // Never tombstone settings if syncSettings is currently disabled, or blobs if includeSourceDocs is disabled.
            if (!useSettings && knownKey.startsWith('storage:') && VAULT_SETTINGS_SET.has(knownKey.slice('storage:'.length))) continue;
            if (!useDocs && knownKey.startsWith('blob:source_documents/')) continue;
            if (knownKey.startsWith('storage:')) continue; // storage keys are map containers; deleting inner items updates the record instead.
            await publishRecordEnvelope(knownKey, {
                v: VAULT_VERSION,
                t: 'tombstone',
                k: knownKey,
                updatedAt: nowSec
            }, '');
        }
    }

    // 4. Publish updated manifest whenever anything changed (or forceFull / first init).
    const changedAnything = uploadedRecords > 0 || deletedRecords > 0 || forceFull || !state.initialized;
    if (changedAnything) {
        const manifestEnvelope = {
            v: VAULT_VERSION,
            t: 'manifest',
            k: 'manifest',
            updatedAt: nowSec,
            data: {
                version: VAULT_VERSION,
                deviceId: state.deviceId,
                updatedAt: nowSec,
                recordCount: Object.keys(nextHashes).length,
                counts,
                dbVersions,
                blossomEnabled: targetBlossom.length > 0
            }
        };
        const { events } = await encodeVaultRecordEvents({
            dTag: VAULT_MANIFEST_DTAG,
            envelope: manifestEnvelope,
            pubkey: id.pubkey,
            sign: unsigned => Signer.signEvent(unsigned, 'local'),
            convKey,
            createdAt: nowSec
        });
        for (const ev of events) {
            await requireLocalSigner(ev.pubkey);
            const res = await publish(targetRelays, ev);
            const okCount = Number(res && (res.successCount ?? res.confirmedCount ?? (res.ok ? 1 : 0))) || 0;
            if (okCount <= 0) {
                errors.push({ recordKey: 'manifest', error: (res && res.error) || 'No relay accepted vault manifest' });
            } else {
                uploadedEvents += 1;
            }
        }
    }

    const nowMs = Date.now();
    const updatedState = await saveVaultState({
        ...state,
        initialized: errors.length === 0 ? true : state.initialized,
        lastPushAt: errors.length === 0 ? nowMs : state.lastPushAt,
        lastSyncAt: errors.length === 0 ? nowMs : state.lastSyncAt,
        lastError: errors.length > 0 ? errors[0].error : null,
        lastErrorAt: errors.length > 0 ? nowMs : null,
        pendingChanges: errors.length > 0,
        recordHashes: nextHashes,
        recordDtags: nextDtags,
        blobCache: nextBlobCache,
        counts
    });

    return {
        ok: errors.length === 0,
        uploadedRecords,
        uploadedEvents,
        uploadedBlobs,
        deletedRecords,
        skippedLargeDocs,
        counts,
        errors,
        state: updatedState
    };
}

/**
 * Pull encrypted Cloud Vault records from relays and apply them locally in
 * either `merge` (default, safe accrual/LWW) or `replace` (full restore) mode.
 * Supports `dryRun: true` to preview counts before touching local stores.
 */
export async function pullVault({
    relays = null,
    blossomServers = null,
    mode = 'merge',
    syncSettings = null,
    includeSourceDocs = null,
    fullPull = false,
    dryRun = false,
    query,
    downloadEncryptedBlob = null,
    onProgress = () => {}
} = {}) {
    if (typeof query !== 'function') throw new Error('pullVault requires a query callback');

    const id = await requireLocalIdentity();
    const cfg = await getVaultConfig();
    const state = await getVaultState();

    const targetRelays = (Array.isArray(relays) && relays.length > 0)
        ? relays
        : await resolveVaultRelays(cfg);
    if (targetRelays.length === 0) {
        throw new Error('No Vault relays configured. Add a relay in Settings ▸ Relays.');
    }

    const useSettings = syncSettings !== null ? !!syncSettings : cfg.syncSettings;
    const useDocs = includeSourceDocs !== null ? !!includeSourceDocs : cfg.includeSourceDocs;
    const targetBlossom = blossomServers !== null
        ? blossomServers
        : await resolveVaultBlossomServers(cfg);

    const convKey = await Crypto.nip44GetConversationKey(id.privateKey, id.pubkey);
    const shouldFull = fullPull || mode === 'replace' || !state.initialized || !state.lastPullAt;

    onProgress({ stage: 'fetch', message: 'Fetching encrypted Vault from relays…' });
    const filter = {
        kinds: [30078],
        authors: [id.pubkey],
        '#L': [VAULT_LABEL]
    };
    if (!shouldFull && state.lastPullAt) {
        filter.since = Math.max(0, Math.floor(state.lastPullAt) - VAULT_SINCE_OVERLAP_S);
    }

    let events = await query(targetRelays, filter);
    let decoded = await decodeVaultEvents(events, convKey);

    // If an incremental `since` pull caught a partial multi-chunk record,
    // automatically re-fetch the full vault so chunks reassemble cleanly.
    if (!shouldFull && decoded.stats.incomplete > 0) {
        events = await query(targetRelays, {
            kinds: [30078],
            authors: [id.pubkey],
            '#L': [VAULT_LABEL]
        });
        decoded = await decodeVaultEvents(events, convKey);
    }

    const found = Boolean(decoded.manifest || decoded.records.size > 0);
    const previewCounts = (decoded.manifest && decoded.manifest.counts)
        ? decoded.manifest.counts
        : summarizeDecodedRecords(decoded.records);

    if (dryRun) {
        return {
            ok: true,
            dryRun: true,
            found,
            mode,
            manifest: decoded.manifest,
            recordCount: decoded.records.size,
            tombstoneCount: decoded.tombstones.size,
            counts: previewCounts,
            decodeStats: decoded.stats
        };
    }

    if (!found && mode === 'replace') {
        throw new Error('No Cloud Vault found on the configured relays — restore aborted to protect local data.');
    }

    let applyStats = {
        mode,
        storageWritten: 0,
        idbAdded: 0,
        idbUpdated: 0,
        idbDeleted: 0,
        sourceDocsRestored: 0,
        sourceDocsCached: 0,
        blobErrors: []
    };

    if (decoded.records.size > 0 || decoded.tombstones.size > 0) {
        applyStats = await applyVaultRecords(decoded, {
            mode,
            syncSettings: useSettings,
            includeSourceDocs: useDocs,
            blossomServers: targetBlossom,
            downloadEncryptedBlob,
            pubkey: id.pubkey,
            privateKey: id.privateKey,
            onProgress
        });
    }

    // Record the REMOTE payload's fingerprint in state.recordHashes (not the
    // post-merge local fingerprint):
    //   - If local now matches remote verbatim (fresh install, replace, or no
    //     local divergence), the next push sees matching fingerprints and
    //     performs zero echo-uploads.
    //   - If merge combined remote + local edits (two devices edited the same
    //     map concurrently), the post-merge local fingerprint differs from the
    //     remote one, so the following push immediately uploads the merged
    //     result for the other device to receive.
    // Count & check tombstones using lightweight key/count scans instead of
    // re-materializing all articles and PDFs into RAM.
    const afterSummary = await summarizeLocalLibraryFast({
        syncSettings: useSettings,
        includeSourceDocs: useDocs,
        collectLiveKeys: decoded.tombstones.size > 0
    });
    const nextHashes = mode === 'replace' ? {} : { ...state.recordHashes };
    const nextBlobCache = { ...state.blobCache };
    for (const rec of decoded.records.values()) {
        if (rec.recordKey.startsWith('storage:') && rec.data) {
            nextHashes[rec.recordKey] = await fingerprintValue(rec.data);
        } else if (rec.recordKey.startsWith('idb:') && rec.data && rec.data.row) {
            const stable = stripTransientFieldsForFingerprint(rec.data.dbName, rec.data.storeName, rec.data.row);
            nextHashes[rec.recordKey] = await fingerprintValue(stable);
        } else if (rec.recordKey.startsWith('blob:source_documents/') && rec.data && rec.data.hash) {
            const ptr = rec.data;
            const modeTag = ptr.storage === 'blossom-aes-gcm-v1' ? 'blossom' : 'inline';
            nextHashes[rec.recordKey] = `doc:${ptr.hash}:${ptr.size || 0}:${modeTag}`;
            if (ptr.storage === 'blossom-aes-gcm-v1' && ptr.cipherSha256 && ptr.keyB64 && ptr.ivB64) {
                nextBlobCache[ptr.hash] = {
                    cipherSha256: ptr.cipherSha256,
                    cipherSize: ptr.cipherSize || 0,
                    keyB64: ptr.keyB64,
                    ivB64: ptr.ivB64,
                    urls: Array.isArray(ptr.urls) ? ptr.urls : [],
                    uploadedAt: ptr.fetchedAt || Math.floor(Date.now() / 1000)
                };
            }
        }
    }
    for (const tomb of decoded.tombstones.values()) {
        if (!afterSummary.liveKeys || !afterSummary.liveKeys.has(tomb.recordKey)) delete nextHashes[tomb.recordKey];
    }

    const nowSec = Math.floor(Date.now() / 1000);
    const nowMs = Date.now();
    const hasErrors = applyStats.blobErrors.length > 0;
    const updatedState = await saveVaultState({
        ...state,
        initialized: found || state.initialized || afterSummary.totalRecords > 0 || afterSummary.counts.sourceDocs > 0,
        lastPullAt: found ? nowSec : state.lastPullAt,
        lastSyncAt: nowMs,
        lastError: hasErrors ? applyStats.blobErrors[0].error : null,
        lastErrorAt: hasErrors ? nowMs : null,
        recordHashes: nextHashes,
        blobCache: nextBlobCache,
        counts: afterSummary.counts
    });

    return {
        ok: !hasErrors,
        found,
        mode,
        manifest: decoded.manifest,
        applied: applyStats,
        decodeStats: decoded.stats,
        counts: afterSummary.counts,
        state: updatedState
    };
}

/**
 * Full two-way Dropbox-style Cloud Vault sync:
 *   1. Always pulls remote changes first (safe merge, protects fresh installs
 *      from overwriting a remote vault).
 *   2. Then pushes any remaining local changes (and tombstones if initialized).
 */
export async function syncVault({
    relays = null,
    blossomServers = null,
    syncSettings = null,
    includeSourceDocs = null,
    forceFull = false,
    query,
    publish,
    uploadEncryptedBlob = null,
    downloadEncryptedBlob = null,
    headBlob = null,
    onProgress = () => {}
} = {}) {
    const pullResult = await pullVault({
        relays,
        blossomServers,
        mode: 'merge',
        syncSettings,
        includeSourceDocs,
        fullPull: forceFull,
        query,
        downloadEncryptedBlob,
        onProgress
    });

    const pushResult = await pushVaultChanges({
        relays,
        blossomServers,
        syncSettings,
        includeSourceDocs,
        forceFull,
        publish,
        uploadEncryptedBlob,
        headBlob,
        onProgress
    });

    return {
        ok: pullResult.ok && pushResult.ok,
        pulled: pullResult,
        pushed: pushResult,
        counts: pushResult.counts,
        state: pushResult.state
    };
}
