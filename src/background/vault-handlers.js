// Cloud Vault background worker & auto-sync coordinator (Phases 1, 2 & 4).
//
// Sits beside src/background/index.js (respecting structure-guards Rule 5's
// surface ceiling, mirroring ./blossom-handlers.js and ./rag-handlers.js).
//
// Responsibilities:
//   1. Message dispatch (`respondVault`) for `xray:vault:*` messages from
//      extension pages only (`fromExtensionPage(sender)` enforced synchronously).
//   2. Relay transport wiring: paginated `NostrClient.queryRelays` (handles
//      libraries with >500 records) and `publishConfirmed` (requires real relay
//      OK confirmation; never pollutes the public xray-events journal).
//   3. Phase 4 encrypted Blossom transport (`uploadEncryptedBlob`,
//      `downloadEncryptedBlob`, `headBlob`) using BUD-02 kind-24242 auth signed
//      with the user's local primary key and strict URL + SHA-256 verification.
//   4. Dropbox/iCloud-like automatic background sync:
//      - `chrome.alarms` periodic sync (`VAULT_ALARM_PERIODIC`)
//      - Debounced auto-push on `chrome.storage.onChanged` & IndexedDB dirty
//        notifications (`VAULT_ALARM_DEBOUNCE` + fast 10s in-memory timer)
//      - Startup / install gentle sync
//      - Single-flight concurrency lock so overlapping triggers coalesce cleanly.

import { fromExtensionPage } from './llm-jobs.js';
import { NostrClient } from '../shared/nostr-client.js';
import { publishConfirmed } from '../shared/confirmed-publish.js';
import { Signer, requireLocalSigner } from '../shared/signer.js';
import { Storage } from '../shared/storage.js';
import { Utils } from '../shared/utils.js';
import {
    buildBlossomAuthEvent,
    encodeAuthHeader,
    validateBlossomServerUrl,
    validateBlobDescriptor
} from '../shared/blossom.js';
import {
    VAULT_ALARM_PERIODIC,
    VAULT_ALARM_DEBOUNCE,
    setLocalVaultDirtyHook,
    isVaultDirtySuppressed
} from '../shared/vault-keys.js';
import {
    isSyncableVaultKey,
    getVaultConfig,
    saveVaultConfig,
    getVaultState,
    saveVaultState,
    resolveVaultRelays,
    resolveVaultBlossomServers,
    probeRemoteVault,
    pullVault,
    pushVaultChanges,
    syncVault
} from '../shared/vault-sync.js';

const QUERY_PAGE_LIMIT = 500;
const QUERY_MAX_PAGES = 20;
const DEBOUNCE_MEMORY_MS = 10000;
const DEBOUNCE_ALARM_MIN = 0.5;
const STARTUP_DELAY_MS = 4000;
const MAX_ENCRYPTED_BLOB_BYTES = 55 * 1024 * 1024; // 50 MB source + AES-GCM overhead

let _inFlightSync = null;
let _resyncRequested = false;
let _debounceTimer = null;
let _initialized = false;

// ---------------------------------------------------------------------------
// Relay & Encrypted Blossom Transports
// ---------------------------------------------------------------------------

/**
 * Paginated relay query so large libraries (>500 kind-30078 vault events)
 * always pull completely without hitting a relay's per-REQ limit.
 */
async function queryVaultRelays(relays, filter) {
    const seen = new Map();
    let until = Number.isFinite(filter && filter.until) ? filter.until : undefined;

    for (let page = 0; page < QUERY_MAX_PAGES; page++) {
        const pageFilter = {
            ...filter,
            limit: QUERY_PAGE_LIMIT,
            ...(until !== undefined ? { until } : {})
        };
        const out = await NostrClient.queryRelays(relays, pageFilter, 15000);
        const batch = (out && Array.isArray(out.events)) ? out.events : [];
        let added = 0;
        let minCreated = Infinity;

        for (const ev of batch) {
            if (!ev || !ev.id) continue;
            if (!seen.has(ev.id)) {
                seen.set(ev.id, ev);
                added += 1;
            }
            if (Number.isFinite(ev.created_at) && ev.created_at < minCreated) {
                minCreated = ev.created_at;
            }
        }

        if (batch.length < QUERY_PAGE_LIMIT || added === 0 || !Number.isFinite(minCreated) || minCreated <= 0) {
            break;
        }
        // Step cursor backward; overlap by 1s only if needed, otherwise step cleanly.
        const nextUntil = minCreated - 1;
        if (until !== undefined && nextUntil >= until) break;
        until = nextUntil;
    }

    return [...seen.values()];
}

/**
 * Confirmed-OK relay publish for Vault events. Uses `publishConfirmed`
 * directly so encrypted backup frames are never written into the public
 * `xray-events` outbox/journal.
 */
async function publishVaultEvent(relays, signedEvent) {
    await requireLocalSigner(signedEvent.pubkey);
    const pc = await publishConfirmed(relays, signedEvent, { retries: 1, delayMs: 1200 });
    const confirmed = (pc.result && typeof pc.result.confirmed === 'number')
        ? pc.result.confirmed
        : (pc.ok ? 1 : 0);
    const successful = (pc.result && typeof pc.result.successful === 'number')
        ? pc.result.successful
        : confirmed;
    return {
        ok: pc.ok || successful > 0,
        confirmedCount: confirmed,
        successCount: confirmed > 0 ? confirmed : successful,
        result: pc.result,
        error: pc.ok ? null : 'No Vault relay confirmed acceptance of encrypted event'
    };
}

/**
 * Phase 4: BUD-01 existence check (`HEAD <server>/<cipherSha256>`) across
 * configured Blossom servers.
 */
async function headEncryptedBlob({ servers = [], sha256 }) {
    const hash = String(sha256 || '').trim().toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(hash)) return false;
    for (const srv of servers) {
        const rawUrl = typeof srv === 'string' ? srv : (srv && srv.url);
        const allowLan = !!(srv && typeof srv === 'object' && srv.allowLan);
        const check = validateBlossomServerUrl(rawUrl, { allowLan });
        if (!check.ok) continue;
        try {
            const resp = await fetch(`${check.url}/${hash}`, {
                method: 'HEAD',
                signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(8000) : undefined
            });
            if (resp.ok) return true;
        } catch (_) { /* try next server */ }
    }
    return false;
}

/**
 * Phase 4: Upload an AES-256-GCM encrypted blob to configured Blossom servers
 * using a BUD-02 kind-24242 auth event signed with the user's primary key.
 */
async function uploadEncryptedBlob({ servers = [], bytes, sha256, mime = 'application/octet-stream', pubkey }) {
    if (!Array.isArray(servers) || servers.length === 0) {
        return { ok: false, error: 'No Blossom servers configured for encrypted documents' };
    }
    const hash = String(sha256 || '').trim().toLowerCase();
    const unsignedAuth = buildBlossomAuthEvent({
        action: 'upload',
        sha256: hash,
        pubkey,
        content: `Upload encrypted Vault blob ${hash.slice(0, 12)}`
    });
    const signedAuth = await Signer.signEvent(unsignedAuth, 'local');
    const authHeader = encodeAuthHeader(signedAuth);

    const uploadedUrls = [];
    const errors = [];

    for (const srv of servers) {
        const rawUrl = typeof srv === 'string' ? srv : (srv && srv.url);
        const allowLan = !!(srv && typeof srv === 'object' && srv.allowLan);
        const check = validateBlossomServerUrl(rawUrl, { allowLan });
        if (!check.ok) {
            errors.push(check.error);
            continue;
        }
        try {
            // Skip re-uploading if this server already pins the exact ciphertext hash.
            const headResp = await fetch(`${check.url}/${hash}`, {
                method: 'HEAD',
                signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(6000) : undefined
            }).catch(() => null);
            if (headResp && headResp.ok) {
                uploadedUrls.push(`${check.url}/${hash}`);
                continue;
            }

            const resp = await fetch(`${check.url}/upload`, {
                method: 'PUT',
                headers: {
                    'Content-Type': mime,
                    Authorization: authHeader
                },
                body: bytes,
                signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(120000) : undefined
            });
            let body = null;
            try { body = await resp.json(); } catch (_) { /* non-JSON body */ }
            if (!resp.ok) {
                const reason = (resp.headers && resp.headers.get('x-reason'))
                    || (body && (body.message || body.error))
                    || `HTTP ${resp.status}`;
                errors.push(`${check.url}: ${reason}`);
                continue;
            }
            const valid = validateBlobDescriptor(body, hash);
            if (!valid.ok) {
                errors.push(`${check.url}: ${valid.error}`);
                continue;
            }
            uploadedUrls.push(valid.descriptor.url || `${check.url}/${hash}`);
        } catch (err) {
            errors.push(`${check.url}: ${(err && err.message) || err}`);
        }
    }

    if (uploadedUrls.length === 0) {
        return { ok: false, error: errors.join('; ') || 'Blossom encrypted upload failed' };
    }
    return { ok: true, urls: uploadedUrls, url: uploadedUrls[0] };
}

/**
 * Phase 4: Download an encrypted blob by ciphertext SHA-256 from configured
 * Blossom servers (plus pointer URLs as fallbacks). Automatically retries with
 * a BUD-02 `get` auth header if a private Blossom server replies 401/403.
 */
async function downloadEncryptedBlob({ servers = [], sha256, urls = [], pubkey = '', privateKey = '' }) {
    const hash = String(sha256 || '').trim().toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(hash)) throw new Error('Invalid ciphertext sha256');

    const candidates = [];
    const seen = new Set();
    const pushUrl = (rawUrl, allowLan = false) => {
        const check = validateBlossomServerUrl(rawUrl, { allowLan });
        if (!check.ok) return;
        const full = check.url.endsWith(`/${hash}`) ? check.url : `${check.url}/${hash}`;
        if (!seen.has(full)) {
            seen.add(full);
            candidates.push(full);
        }
    };

    for (const srv of (Array.isArray(servers) ? servers : [])) {
        const rawUrl = typeof srv === 'string' ? srv : (srv && srv.url);
        const allowLan = !!(srv && typeof srv === 'object' && srv.allowLan);
        pushUrl(rawUrl, allowLan);
    }
    for (const u of (Array.isArray(urls) ? urls : [])) {
        if (typeof u !== 'string') continue;
        // Validate pointer URL against public/loopback policy (or LAN if any configured server allows LAN).
        const anyLan = (Array.isArray(servers) ? servers : []).some((s) => s && typeof s === 'object' && s.allowLan);
        const check = validateBlossomServerUrl(u, { allowLan: anyLan });
        if (check.ok && !seen.has(check.url)) {
            seen.add(check.url);
            candidates.push(check.url);
        }
    }

    if (candidates.length === 0) {
        throw new Error('No reachable Blossom server configured to download encrypted document');
    }

    let getAuthHeader = null;
    const ensureGetAuth = async () => {
        if (getAuthHeader) return getAuthHeader;
        if (!privateKey || !pubkey) return null;
        const unsigned = buildBlossomAuthEvent({
            action: 'get',
            sha256: hash,
            pubkey,
            content: `Download encrypted Vault blob ${hash.slice(0, 12)}`
        });
        const signed = await Signer.signEvent(unsigned, 'local');
        getAuthHeader = encodeAuthHeader(signed);
        return getAuthHeader;
    };

    const errors = [];
    for (const url of candidates) {
        try {
            let resp = await fetch(url, {
                method: 'GET',
                signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(120000) : undefined
            });
            if ((resp.status === 401 || resp.status === 403) && privateKey && pubkey) {
                const auth = await ensureGetAuth();
                if (auth) {
                    resp = await fetch(url, {
                        method: 'GET',
                        headers: { Authorization: auth },
                        signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(120000) : undefined
                    });
                }
            }
            if (!resp.ok) {
                errors.push(`${url}: HTTP ${resp.status}`);
                continue;
            }
            const lenHdr = resp.headers && resp.headers.get('content-length');
            if (lenHdr && /^\d+$/.test(lenHdr) && Number(lenHdr) > MAX_ENCRYPTED_BLOB_BYTES) {
                errors.push(`${url}: blob exceeds 55 MB limit`);
                continue;
            }
            const buf = await resp.arrayBuffer();
            if (buf.byteLength > MAX_ENCRYPTED_BLOB_BYTES) {
                errors.push(`${url}: blob exceeds 55 MB limit`);
                continue;
            }
            return new Uint8Array(buf);
        } catch (err) {
            errors.push(`${url}: ${(err && err.message) || err}`);
        }
    }

    throw new Error(`Could not download encrypted document from Blossom: ${errors.join('; ')}`);
}

// ---------------------------------------------------------------------------
// Single-Flight Sync Coordinator & Alarm Scheduling
// ---------------------------------------------------------------------------

function alarmsApi() {
    const api = (typeof browser !== 'undefined' && browser.alarms) ? browser
        : ((typeof chrome !== 'undefined' && chrome.alarms) ? chrome : null);
    return api ? api.alarms : null;
}

async function schedulePeriodicAlarm(cfg = null) {
    const alarms = alarmsApi();
    if (!alarms) return;
    const config = cfg || await getVaultConfig();
    try {
        if (config.enabled && config.autoSync) {
            alarms.create(VAULT_ALARM_PERIODIC, {
                periodInMinutes: Math.max(5, Number(config.intervalMinutes) || 15)
            });
        } else {
            alarms.clear(VAULT_ALARM_PERIODIC);
            alarms.clear(VAULT_ALARM_DEBOUNCE);
        }
    } catch (err) {
        Utils.error('[vault] failed to update alarms:', err);
    }
}

async function canAutoSyncSilently() {
    const cfg = await getVaultConfig();
    if (!cfg.enabled || !cfg.autoSync || await Signer.getMethod() !== 'local') return false;
    const id = await Storage.primaryIdentity.get();
    if (!id || !id.privateKey || !id.pubkey) return false;
    const relays = await resolveVaultRelays(cfg);
    return relays.length > 0;
}

async function runSingleFlight(fn) {
    if (_inFlightSync) {
        _resyncRequested = true;
        return await _inFlightSync;
    }
    const runner = (async () => {
        try {
            return await fn();
        } finally {
            _inFlightSync = null;
            if (_resyncRequested) {
                _resyncRequested = false;
                scheduleDebouncedPush('coalesced');
            }
        }
    })();
    _inFlightSync = runner;
    return await runner;
}

async function runBackgroundAutoSync({ pushOnly = false } = {}) {
    if (!(await canAutoSyncSilently())) return { ok: true, skipped: true };
    return await runSingleFlight(async () => {
        try {
            const state = await getVaultState();
            if (pushOnly && state.initialized) {
                return await pushVaultChanges({
                    publish: publishVaultEvent,
                    uploadEncryptedBlob,
                    headBlob: headEncryptedBlob
                });
            }
            return await syncVault({
                query: queryVaultRelays,
                publish: publishVaultEvent,
                uploadEncryptedBlob,
                downloadEncryptedBlob,
                headBlob: headEncryptedBlob
            });
        } catch (err) {
            const msg = (err && err.message) || String(err);
            Utils.error('[vault] background sync failed:', msg);
            try {
                const st = await getVaultState();
                await saveVaultState({
                    ...st,
                    lastError: msg,
                    lastErrorAt: Date.now()
                });
            } catch (_) { /* best-effort */ }
            return { ok: false, error: msg };
        }
    });
}

function scheduleDebouncedPush(hint = 'change') {
    (async () => {
        if (!(await canAutoSyncSilently())) return;
        try {
            const st = await getVaultState();
            if (!st.pendingChanges) {
                await saveVaultState({ ...st, pendingChanges: true });
            }
        } catch (_) { /* best-effort */ }

        if (_debounceTimer) clearTimeout(_debounceTimer);
        _debounceTimer = setTimeout(() => {
            _debounceTimer = null;
            runBackgroundAutoSync({ pushOnly: true }).catch(() => {});
        }, DEBOUNCE_MEMORY_MS);

        // Durable backup alarm in case the MV3 service worker suspends before
        // the 10-second in-memory timer fires.
        const alarms = alarmsApi();
        if (alarms) {
            try {
                alarms.create(VAULT_ALARM_DEBOUNCE, { delayInMinutes: DEBOUNCE_ALARM_MIN });
            } catch (_) { /* best-effort */ }
        }
        Utils.log('[vault] scheduled debounced sync:', hint);
    })().catch(() => {});
}

// ---------------------------------------------------------------------------
// Message Handlers (`xray:vault:*`)
// ---------------------------------------------------------------------------

async function handleStatus() {
    const config = await getVaultConfig();
    const state = await getVaultState();
    const relays = await resolveVaultRelays(config);
    const blossomServers = await resolveVaultBlossomServers(config);
    const id = await Storage.primaryIdentity.get();
    return {
        ok: true,
        config,
        state,
        syncing: Boolean(_inFlightSync),
        hasLocalIdentity: Boolean(id && id.privateKey && id.pubkey),
        effectiveRelays: relays,
        effectiveBlossomServers: blossomServers
    };
}

async function handleSaveConfig(message) {
    const next = await saveVaultConfig(message && message.config ? message.config : {});
    await schedulePeriodicAlarm(next);
    return {
        ok: true,
        config: next,
        effectiveRelays: await resolveVaultRelays(next),
        effectiveBlossomServers: await resolveVaultBlossomServers(next)
    };
}

async function handleProbe(message) {
    const relays = (message && Array.isArray(message.relays) && message.relays.length > 0)
        ? message.relays
        : null;
    const res = await probeRemoteVault({
        relays,
        query: queryVaultRelays,
        includeFullPreview: !!(message && message.includeFullPreview)
    });
    return {
        ok: true,
        found: res.found,
        relays: res.relays,
        manifest: res.manifest,
        recordCount: res.recordCount,
        summary: res.summary,
        updatedAt: res.updatedAt,
        stats: res.stats
    };
}

async function handleSync(message) {
    const forceFull = !!(message && message.forceFull);
    const relays = (message && Array.isArray(message.relays) && message.relays.length > 0)
        ? message.relays
        : null;
    return await runSingleFlight(async () => {
        const res = await syncVault({
            relays,
            forceFull,
            query: queryVaultRelays,
            publish: publishVaultEvent,
            uploadEncryptedBlob,
            downloadEncryptedBlob,
            headBlob: headEncryptedBlob
        });
        return {
            ok: res.ok,
            pulled: {
                found: res.pulled.found,
                applied: res.pulled.applied,
                decodeStats: res.pulled.decodeStats
            },
            pushed: {
                uploadedRecords: res.pushed.uploadedRecords,
                uploadedEvents: res.pushed.uploadedEvents,
                uploadedBlobs: res.pushed.uploadedBlobs,
                deletedRecords: res.pushed.deletedRecords,
                skippedLargeDocs: res.pushed.skippedLargeDocs,
                errors: res.pushed.errors
            },
            counts: res.counts,
            state: res.state
        };
    });
}

async function handleRestore(message) {
    const mode = (message && message.mode === 'replace') ? 'replace' : 'merge';
    const dryRun = !!(message && message.dryRun);
    const relays = (message && Array.isArray(message.relays) && message.relays.length > 0)
        ? message.relays
        : null;
    return await runSingleFlight(async () => {
        return await pullVault({
            relays,
            mode,
            fullPull: true,
            dryRun,
            query: queryVaultRelays,
            downloadEncryptedBlob
        });
    });
}

async function handleNotifyDirty(message) {
    scheduleDebouncedPush((message && message.hint) || 'idb');
    return { ok: true, scheduled: true };
}

const OPS = Object.freeze({
    status: [handleStatus, 'Cloud Vault status lookup failed'],
    saveConfig: [handleSaveConfig, 'Saving Cloud Vault settings failed'],
    probe: [handleProbe, 'Checking Cloud Vault on relays failed'],
    sync: [handleSync, 'Cloud Vault sync failed'],
    restore: [handleRestore, 'Cloud Vault restore failed'],
    notifyDirty: [handleNotifyDirty, 'Scheduling Cloud Vault sync failed']
});

/**
 * Answer one `xray:vault:<op>` runtime message.
 * Refuses content scripts synchronously (`return false`); answers extension
 * pages asynchronously (`return true`).
 */
export function respondVault(op, message, sendResponse, sender) {
    if (!Object.hasOwn(OPS, op)) throw new Error(`respondVault: unknown op ${String(op)}`);
    if (!fromExtensionPage(sender)) {
        sendResponse({ ok: false, error: 'Cloud Vault answers extension pages only' });
        return false;
    }
    const [run, fallbackError] = OPS[op];
    run(message).then(
        (res) => sendResponse(res),
        (err) => sendResponse({ ok: false, error: (err && err.message) || fallbackError })
    );
    return true;
}

/**
 * Initialize Cloud Vault background hooks (alarms, storage change watcher,
 * IDB in-process dirty hook, and startup sync). Idempotent.
 */
export function initVaultBackground() {
    if (_initialized) return;
    _initialized = true;

    setLocalVaultDirtyHook((hint) => scheduleDebouncedPush(hint));

    const alarms = alarmsApi();
    if (alarms && alarms.onAlarm && alarms.onAlarm.addListener) {
        alarms.onAlarm.addListener((alarm) => {
            if (!alarm || !alarm.name) return;
            if (alarm.name === VAULT_ALARM_DEBOUNCE) {
                if (_debounceTimer) { clearTimeout(_debounceTimer); _debounceTimer = null; }
                runBackgroundAutoSync({ pushOnly: true }).catch(() => {});
            } else if (alarm.name === VAULT_ALARM_PERIODIC) {
                runBackgroundAutoSync({ pushOnly: false }).catch(() => {});
            }
        });
    }

    if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.onChanged) {
        chrome.storage.onChanged.addListener((changes, area) => {
            if (area !== 'local' || !changes) return;
            if (_inFlightSync || isVaultDirtySuppressed()) return;
            const changedKeys = Object.keys(changes);
            const hasSyncableChange = changedKeys.some((k) => isSyncableVaultKey(k));
            if (hasSyncableChange) {
                scheduleDebouncedPush('storage');
            }
        });
    }

    const triggerStartup = () => {
        schedulePeriodicAlarm().catch(() => {});
        setTimeout(() => {
            runBackgroundAutoSync({ pushOnly: false }).catch(() => {});
        }, STARTUP_DELAY_MS);
    };

    if (typeof chrome !== 'undefined' && chrome.runtime) {
        if (chrome.runtime.onInstalled) chrome.runtime.onInstalled.addListener(triggerStartup);
        if (chrome.runtime.onStartup) chrome.runtime.onStartup.addListener(triggerStartup);
    }

    // Ensure alarms stay registered across MV3 service-worker wakes.
    schedulePeriodicAlarm().catch(() => {});
}
