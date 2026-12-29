// Blossom binary media archiving dispatch for the service worker (Slices B.1–B.4).
//
// Sits beside index.js rather than inside it (respecting structure-guards
// rule 5's surface ceiling on background/index.js, mirroring ./llm-jobs.js).
//
// Security contract (docs/BLOSSOM_ARCHIVING_KICKOFF.md §3, THREAT_MODEL B14/B15):
//   - Extension pages only (`fromExtensionPage(sender)` — content scripts
//     are refused before any flag or network read).
//   - Re-checks `loadFlags()` + `isEnabled('blossomArchiving')` on every
//     operational op (MV3 wake safety).
//   - Never exposes private keys to the companion: signs a single-hash,
//     short-TTL BUD-02 kind-24242 auth event via Signer (or source-tab
//     NIP-07 bridge) and forwards only the base64 `Authorization: Nostr …`
//     header to loopback POST /media/jobs/{id}/upload.
//   - Direct blob fetches enforce `blockedImageUrl()` SSRF guard + 50 MB cap.
//   - BUD-03 kind-10063 publishing excludes local/LAN servers and uses
//     fetch-and-UNION merge so other devices' servers are never wiped.

import { fromExtensionPage } from './llm-jobs.js';
import { loadFlags, isEnabled } from '../shared/metadata/feature-flags.js';
import {
    KIND_BLOSSOM_SERVERS,
    buildBlossomAuthEvent,
    encodeAuthHeader,
    validateBlossomServerUrl,
    normalizeBlossomQuality,
    buildBlossomServerListEvent,
    parseBlossomServerListEvent,
    mergeBlossomServerLists,
    extForMime
} from '../shared/blossom.js';
import {
    getBlossomConfig,
    saveBlossomSettings,
    checkBlobExists,
    probeBlossomServer,
    uploadBlobDirect,
    mirrorBlob,
    fetchVerifiedBlobBytes
} from '../shared/blossom-client.js';
import {
    getTranscriberPort,
    prepareMediaArchive,
    getJobStatus,
    uploadPreparedMedia,
    cancelCompanionJob
} from '../shared/transcriber-client.js';
import { getSourceDocument } from '../shared/archive-cache.js';
import { decodeDataUrl, blockedImageUrl, sniffImageMediaType } from '../shared/vision-image.js';
import { NostrClient } from '../shared/nostr-client.js';
import { gatePublish } from '../shared/publish-gate.js';
import { publishConfirmed } from '../shared/confirmed-publish.js';
import { Signer, verifySignedPayload } from '../shared/signer.js';

const MAX_DIRECT_BLOB_BYTES = 50 * 1024 * 1024;
const DEFAULT_RELAYS = ['wss://relay.damus.io', 'wss://nos.lol', 'wss://relay.nostr.band'];

async function requireBlossomEnabled() {
    await loadFlags();
    if (!isEnabled('blossomArchiving')) {
        return { ok: false, error: 'Blossom archiving is disabled (enable it in Settings → Relays → Media archiving).' };
    }
    return null;
}

async function getConfiguredRelays() {
    const prefs = await new Promise((resolve) => {
        try {
            chrome.storage.local.get(['preferences'], (res) => {
                const raw = res && res.preferences;
                try { resolve(typeof raw === 'string' ? JSON.parse(raw) : (raw || {})); }
                catch (_) { resolve({}); }
            });
        } catch (_) { resolve({}); }
    });
    return Array.isArray(prefs.default_relays) && prefs.default_relays.length > 0
        ? prefs.default_relays
        : DEFAULT_RELAYS;
}

async function sha256HexBytes(bytes) {
    const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    const buf = await crypto.subtle.digest('SHA-256', u8);
    return Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, '0')).join('');
}

function decodeBase64ToBytes(b64) {
    const clean = String(b64 || '').replace(/\s+/g, '');
    const bin = atob(clean);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
}

async function signAuthEventForCapture(captureId, unsignedEvent, reviewed) {
    const method = await Signer.getMethod();
    if (reviewed) {
        if (reviewed.method !== method || !reviewed.pubkey) return { ok: false, error: 'Signing identity changed. Review again.' };
        unsignedEvent = { ...unsignedEvent, pubkey: reviewed.pubkey };
    }
    let sourceTabId = null;
    if (Signer.methodRequiresPageContext(method) && captureId) {
        const area = chrome.storage.session || chrome.storage.local;
        const rec = await new Promise((resolve) => {
            try {
                area.get(['xray:article:' + captureId], (res) => resolve(res && res['xray:article:' + captureId]));
            } catch (_) { resolve(null); }
        });
        sourceTabId = rec && rec.sourceTabId != null ? rec.sourceTabId : null;
    }

    if (!Signer.methodRequiresPageContext(method) || sourceTabId == null) {
        try {
            const signed = await Signer.signEvent(unsignedEvent, method);
            return { ok: true, event: signed };
        } catch (err) {
            return { ok: false, error: (err && err.message) || 'Could not sign Blossom authorization event' };
        }
    }

    try {
        const resp = await chrome.tabs.sendMessage(sourceTabId, {
            type: 'xray:sign',
            event: unsignedEvent
        });
        if (!resp || !resp.ok || !resp.event) {
            return { ok: false, error: (resp && resp.error) || 'NIP-07 Blossom signing failed' };
        }
        if (await Signer.getMethod() !== method) return { ok: false, error: 'Signing method changed.' };
        const event = await verifySignedPayload({ ...unsignedEvent, pubkey: unsignedEvent.pubkey || resp.event.pubkey }, resp.event);
        return { ok: true, event };
    } catch (_) {
        return {
            ok: false,
            error: 'Source tab unreachable for NIP-07 signing. Keep the source tab open while archiving, or switch Settings → Signing to Local.'
        };
    }
}

async function buildSignedUploadHeader(sha256, captureId, reviewed, contentLabel = null) {
    let authEvent;
    try {
        authEvent = buildBlossomAuthEvent({
            action: 'upload',
            sha256,
            expirationSec: 600,
            content: contentLabel || `Archive media ${sha256.slice(0, 12)}`
        });
    } catch (err) {
        return { ok: false, error: (err && err.message) || 'Invalid Blossom auth parameters' };
    }

    const signed = await signAuthEventForCapture(captureId, authEvent, reviewed);
    if (!signed.ok || !signed.event) {
        return { ok: false, error: signed.error || 'Failed to sign Blossom authorization' };
    }

    try {
        return { ok: true, authHeader: encodeAuthHeader(signed.event) };
    } catch (err) {
        return { ok: false, error: (err && err.message) || 'Could not encode Blossom Authorization header' };
    }
}

async function handleConfig() {
    const cfg = await getBlossomConfig();
    return { ok: true, ...cfg };
}

async function handleProbe(message) {
    const serverUrl = String((message && message.serverUrl) || '').trim();
    const allowLan = !!(message && message.allowLan);
    return await probeBlossomServer(serverUrl, { allowLan });
}

async function handlePrepare(message) {
    const gate = await requireBlossomEnabled();
    if (gate) return gate;
    const url = String((message && message.url) || '').trim();
    if (!url) return { ok: false, error: 'Missing media URL' };
    const quality = normalizeBlossomQuality(message && message.quality);
    const alsoTranscribe = !!(message && message.alsoTranscribe);
    const provider = message && message.provider ? String(message.provider) : null;
    const port = await getTranscriberPort();
    return await prepareMediaArchive(url, { quality, alsoTranscribe, provider, port });
}

async function handleStatus(message) {
    const gate = await requireBlossomEnabled();
    if (gate) return gate;
    const jobId = String((message && message.jobId) || '').trim();
    if (!jobId) return { ok: false, error: 'Missing job id' };
    const port = await getTranscriberPort();
    return await getJobStatus(jobId, { port });
}

async function handleHead(message) {
    const gate = await requireBlossomEnabled();
    if (gate) return gate;
    const serverUrl = String((message && message.serverUrl) || '').trim();
    const sha256 = String((message && message.sha256) || '').trim();
    const ext = String((message && message.ext) || '').trim();
    const allowLan = !!(message && message.allowLan);
    return await checkBlobExists(serverUrl, sha256, { ext, allowLan });
}

async function handleUpload(message) {
    const gate = await requireBlossomEnabled();
    if (gate) return gate;

    const jobId = String((message && message.jobId) || '').trim();
    const sha256 = String((message && message.sha256) || '').trim().toLowerCase();
    const serverUrlRaw = String((message && message.serverUrl) || '').trim();
    const allowLan = !!(message && message.allowLan);
    const captureId = message && message.captureId ? String(message.captureId) : null;

    if (!jobId) return { ok: false, error: 'Missing media job id' };
    const serverCheck = validateBlossomServerUrl(serverUrlRaw, { allowLan });
    if (!serverCheck.ok) return { ok: false, error: serverCheck.error };

    // Optional Slice-B.2 mirror servers (streamed sequentially from companion disk).
    const mirrorTargets = [];
    const seen = new Set([serverCheck.url]);
    if (Array.isArray(message && message.mirrorServers)) {
        for (const m of message.mirrorServers) {
            if (!m || !m.url) continue;
            const mc = validateBlossomServerUrl(m.url, { allowLan: !!m.allowLan });
            if (mc.ok && !seen.has(mc.url)) {
                seen.add(mc.url);
                mirrorTargets.push({ serverUrl: mc.url });
            }
        }
    }

    const signed = await buildSignedUploadHeader(sha256, captureId, message.reviewed);
    if (!signed.ok) return signed;

    const mirrors = mirrorTargets.length > 0
        ? mirrorTargets.map((m) => ({ serverUrl: m.serverUrl, authorization: signed.authHeader }))
        : null;

    const port = await getTranscriberPort();
    return await uploadPreparedMedia(jobId, serverCheck.url, signed.authHeader, { mirrors, port });
}

async function handleCancel(message) {
    const gate = await requireBlossomEnabled();
    if (gate) return gate;
    const jobId = String((message && message.jobId) || '').trim();
    if (!jobId) return { ok: false, error: 'Missing job id' };
    const port = await getTranscriberPort();
    return await cancelCompanionJob(jobId, { port });
}

async function resolveDirectBlobBytes(message) {
    const kind = String((message && message.kind) || '').trim();

    if (kind === 'figure' || kind === 'source-doc') {
        const hash = String((message && message.hash) || '').trim().toLowerCase();
        if (!hash) return { ok: false, error: 'Missing source document hash' };
        const doc = await getSourceDocument(hash);
        if (!doc || !doc.bytes) {
            return { ok: false, error: `Cached ${kind} (${hash.slice(0, 12)}…) not found in local archive.` };
        }
        const bytes = new Uint8Array(doc.bytes);
        if (bytes.byteLength === 0) return { ok: false, error: 'Cached asset is empty' };
        if (bytes.byteLength > MAX_DIRECT_BLOB_BYTES) {
            return { ok: false, error: `Asset exceeds ${Math.round(MAX_DIRECT_BLOB_BYTES / (1024 * 1024))} MB direct upload cap.` };
        }
        const mime = doc.mime || (kind === 'figure' ? (sniffImageMediaType(bytes) || 'image/png') : 'application/pdf');
        return { ok: true, bytes, mime };
    }

    if (kind === 'screenshot') {
        const decoded = decodeDataUrl(message && message.dataUrl);
        if (!decoded || !decoded.bytes || decoded.bytes.byteLength === 0) {
            return { ok: false, error: 'Invalid screenshot data URL' };
        }
        if (decoded.bytes.byteLength > MAX_DIRECT_BLOB_BYTES) {
            return { ok: false, error: 'Screenshot exceeds direct upload cap' };
        }
        const mime = sniffImageMediaType(decoded.bytes) || decoded.mediaType || 'image/png';
        return { ok: true, bytes: decoded.bytes, mime };
    }

    if (kind === 'image-url') {
        const rawUrl = String((message && message.url) || '').trim();
        const blocked = blockedImageUrl(rawUrl);
        if (blocked) return { ok: false, error: `Refused to fetch image URL (${blocked})` };
        let resp;
        try {
            const init = { method: 'GET' };
            if (typeof AbortSignal !== 'undefined' && AbortSignal.timeout) {
                init.signal = AbortSignal.timeout(30000);
            }
            resp = await fetch(rawUrl, init);
        } catch (err) {
            return { ok: false, error: `Could not fetch image: ${(err && err.message) || err}` };
        }
        if (!resp.ok) return { ok: false, error: `Image server returned HTTP ${resp.status}` };
        const lenHdr = resp.headers && typeof resp.headers.get === 'function' ? resp.headers.get('content-length') : null;
        if (lenHdr && /^\d+$/.test(lenHdr) && parseInt(lenHdr, 10) > MAX_DIRECT_BLOB_BYTES) {
            return { ok: false, error: 'Image exceeds 50 MB direct upload cap' };
        }
        const bytes = new Uint8Array(await resp.arrayBuffer());
        if (bytes.byteLength === 0) return { ok: false, error: 'Fetched image is empty' };
        if (bytes.byteLength > MAX_DIRECT_BLOB_BYTES) {
            return { ok: false, error: 'Image exceeds 50 MB direct upload cap' };
        }
        const headerMime = resp.headers && typeof resp.headers.get === 'function'
            ? String(resp.headers.get('content-type') || '').split(';')[0].trim() : '';
        const mime = sniffImageMediaType(bytes) || headerMime || 'application/octet-stream';
        return { ok: true, bytes, mime };
    }

    if (kind === 'transcript-vtt') {
        const text = String((message && message.text) || '');
        if (!text.trim()) return { ok: false, error: 'Empty WebVTT transcript' };
        const bytes = new TextEncoder().encode(text);
        return { ok: true, bytes, mime: 'text/vtt' };
    }

    if (kind === 'file') {
        let bytes;
        try {
            bytes = decodeBase64ToBytes(message && message.base64);
        } catch (_) {
            return { ok: false, error: 'Invalid base64 file payload' };
        }
        if (bytes.byteLength === 0) return { ok: false, error: 'File is empty' };
        if (bytes.byteLength > MAX_DIRECT_BLOB_BYTES) {
            return { ok: false, error: 'File exceeds 50 MB direct upload cap' };
        }
        const mime = String((message && message.mime) || '').trim() || sniffImageMediaType(bytes) || 'application/octet-stream';
        return { ok: true, bytes, mime };
    }

    return { ok: false, error: `Unknown Blossom blob kind: ${kind || '<empty>'}` };
}

/**
 * Direct SW upload for non-YouTube / extension-local assets (Slice B.3 & B.2 WebVTT):
 * figures, source PDFs/EPUBs, screenshots, remote article images, WebVTT transcripts,
 * and user-attached files (up to 50 MB).
 */
async function handleUploadBlob(message) {
    const gate = await requireBlossomEnabled();
    if (gate) return gate;

    const resolved = await resolveDirectBlobBytes(message);
    if (!resolved.ok) return resolved;
    const { bytes, mime } = resolved;

    const requestedServers = Array.isArray(message && message.servers) && message.servers.length > 0
        ? message.servers
        : (await getBlossomConfig()).servers.filter((s) => s && s.enabled !== false);

    const targets = [];
    const seen = new Set();
    for (const srv of requestedServers) {
        if (!srv || !srv.url) continue;
        const v = validateBlossomServerUrl(srv.url, { allowLan: !!srv.allowLan });
        if (v.ok && !seen.has(v.url)) {
            seen.add(v.url);
            targets.push({ url: v.url, allowLan: !!srv.allowLan, scope: v.scope });
        }
    }
    if (targets.length === 0) {
        return { ok: false, error: 'No enabled Blossom server configured (Settings → Relays).' };
    }

    const sha256 = await sha256HexBytes(bytes);
    const ext = extForMime(mime);
    const captureId = message && message.captureId ? String(message.captureId) : null;
    const role = String((message && message.role) || 'attachment').trim();
    const alt = message && message.alt ? String(message.alt).trim() : null;
    const sourceRef = message && message.sourceRef ? String(message.sourceRef).trim() : null;

    let authHeader = null;
    const ensureAuth = async () => {
        if (authHeader) return { ok: true, authHeader };
        const signed = await buildSignedUploadHeader(sha256, captureId, message.reviewed, `Archive ${role} ${sha256.slice(0, 12)}`);
        if (!signed.ok) return signed;
        authHeader = signed.authHeader;
        return signed;
    };

    const primary = targets[0];
    let primaryUrl = null;
    let deduped = false;

    const head = await checkBlobExists(primary.url, sha256, { ext, allowLan: primary.allowLan });
    if (head.ok && head.exists && head.url) {
        primaryUrl = head.url;
        deduped = true;
    } else {
        const auth = await ensureAuth();
        if (!auth.ok) return auth;
        const up = await uploadBlobDirect(primary.url, bytes, mime, auth.authHeader, sha256, {
            allowLan: primary.allowLan
        });
        if (!up.ok) return up;
        primaryUrl = up.descriptor.url;
    }

    const fallbacks = [];
    const mirrorErrors = [];
    for (let i = 1; i < targets.length; i++) {
        const m = targets[i];
        try {
            const mHead = await checkBlobExists(m.url, sha256, { ext, allowLan: m.allowLan });
            if (mHead.ok && mHead.exists && mHead.url) {
                if (mHead.url !== primaryUrl && !fallbacks.includes(mHead.url)) fallbacks.push(mHead.url);
                continue;
            }
            const auth = await ensureAuth();
            if (!auth.ok) {
                mirrorErrors.push({ server: m.url, error: auth.error });
                continue;
            }
            const mUp = await uploadBlobDirect(m.url, bytes, mime, auth.authHeader, sha256, {
                allowLan: m.allowLan
            });
            if (mUp.ok && mUp.descriptor && mUp.descriptor.url) {
                if (mUp.descriptor.url !== primaryUrl && !fallbacks.includes(mUp.descriptor.url)) {
                    fallbacks.push(mUp.descriptor.url);
                }
            } else {
                mirrorErrors.push({ server: m.url, error: mUp.error || 'Mirror upload failed' });
            }
        } catch (err) {
            mirrorErrors.push({ server: m.url, error: (err && err.message) || String(err) });
        }
    }

    return {
        ok: true,
        deduped,
        mirrorErrors,
        entry: {
            role,
            url: primaryUrl,
            fallbacks,
            server: primary.url,
            scope: primary.scope,
            sha256,
            mime,
            ext: ext || null,
            size: bytes.byteLength,
            alt,
            sourceRef,
            deduped,
            archivedAt: Math.floor(Date.now() / 1000)
        }
    };
}

/**
 * Mirror an existing Blossom blob onto another configured Blossom server
 * (Slice B.2 / B.4 — supports both public→public BUD-04 `PUT /mirror` and
 * local self-hosted → remote Cloudflare R2 verified re-upload).
 */
async function handleMirror(message) {
    const gate = await requireBlossomEnabled();
    if (gate) return gate;

    const sha256 = String((message && message.sha256) || '').trim().toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(sha256)) return { ok: false, error: 'Invalid sha256' };

    const targetUrlRaw = String((message && message.targetServerUrl) || '').trim();
    const targetAllowLan = !!(message && message.targetAllowLan);
    const targetCheck = validateBlossomServerUrl(targetUrlRaw, { allowLan: targetAllowLan });
    if (!targetCheck.ok) return { ok: false, error: targetCheck.error };

    const sourceUrl = String((message && message.sourceUrl) || '').trim();
    const sourceAllowLan = !!(message && message.sourceAllowLan);
    const ext = String((message && message.ext) || '').trim();
    const mimeHint = String((message && message.mime) || '').trim();
    const captureId = message && message.captureId ? String(message.captureId) : null;

    // 1. Already pinned on target? Skip work cleanly.
    const existing = await checkBlobExists(targetCheck.url, sha256, { ext, allowLan: targetAllowLan });
    if (existing.ok && existing.exists) {
        return {
            ok: true,
            method: 'already-present',
            url: existing.url,
            sha256,
            server: targetCheck.url
        };
    }

    const signed = await buildSignedUploadHeader(sha256, captureId, message.reviewed, `Mirror media ${sha256.slice(0, 12)}`);
    if (!signed.ok) return signed;

    // 2. Try BUD-04 PUT /mirror first when sourceUrl is a public https:// URL.
    const srcPubCheck = validateBlossomServerUrl(sourceUrl, { allowLan: false });
    if (srcPubCheck.ok && srcPubCheck.scope === 'public') {
        const mirrored = await mirrorBlob(targetCheck.url, sourceUrl, sha256, signed.authHeader, {
            allowLan: targetAllowLan
        });
        if (mirrored.ok && mirrored.descriptor) {
            return {
                ok: true,
                method: 'bud-04',
                url: mirrored.descriptor.url,
                sha256,
                server: targetCheck.url
            };
        }
        // If server explicitly rejected for auth/quota (not unsupported endpoint), surface it;
        // if /mirror isn't implemented (404/405/501), fall through to verified re-upload.
        if (!mirrored.unsupportedMirror && !mirrored.unsupportedSource) {
            return mirrored;
        }
    }

    // 3. Verified fetch + direct PUT /upload (handles local Blossom -> Cloudflare R2
    //    or servers that do not implement BUD-04 /mirror).
    if (!sourceUrl) {
        return { ok: false, error: 'No reachable source URL to mirror from' };
    }
    const fetched = await fetchVerifiedBlobBytes(sourceUrl, sha256, { allowLan: sourceAllowLan });
    if (!fetched.ok) return fetched;

    const up = await uploadBlobDirect(
        targetCheck.url,
        fetched.bytes,
        mimeHint || fetched.mime || 'application/octet-stream',
        signed.authHeader,
        sha256,
        { allowLan: targetAllowLan }
    );
    if (!up.ok) return up;
    return {
        ok: true,
        method: 'reupload',
        url: up.descriptor.url,
        sha256,
        server: targetCheck.url
    };
}

/**
 * BUD-03 kind: 10063 Blossom server list sync (Slice B.4):
 *   - `mode: 'pull'`: fetch newest kind: 10063 from configured relays, merge
 *     with local servers (preserving local loopback/LAN entries), and save.
 *   - `mode: 'publish'`: fetch-and-UNION remote kind: 10063 with local enabled
 *     public `https://` servers (never leaking loopback/LAN), sign, and publish.
 */
async function handleSyncServers(message) {
    const mode = String((message && message.mode) || 'pull').trim().toLowerCase();
    if (mode !== 'pull' && mode !== 'publish') {
        return { ok: false, error: `Unknown Blossom sync mode: ${mode}` };
    }
    if (mode === 'publish') {
        const gate = await requireBlossomEnabled();
        if (gate) return gate;
    }

    let pubkey;
    try {
        pubkey = await Signer.getPublicKey();
    } catch (err) {
        return {
            ok: false,
            error: (err && err.message) || 'Could not determine your Nostr pubkey (check Settings → Signing).'
        };
    }
    if (!pubkey) return { ok: false, error: 'No active Nostr pubkey configured.' };

    const relays = await getConfiguredRelays();
    const cfg = await getBlossomConfig();

    const fetchRemoteUrls = async (timeoutMs) => {
        try {
            const { events } = await NostrClient.queryRelays(
                relays,
                { kinds: [KIND_BLOSSOM_SERVERS], authors: [pubkey], limit: 5 },
                timeoutMs
            );
            const list = Array.isArray(events) ? events.filter((e) => e && e.kind === KIND_BLOSSOM_SERVERS) : [];
            if (list.length === 0) return { urls: [], found: false };
            list.sort((a, b) => (Number(b.created_at) || 0) - (Number(a.created_at) || 0));
            return { urls: parseBlossomServerListEvent(list[0]), found: true };
        } catch (_) {
            return { urls: [], found: false };
        }
    };

    if (mode === 'pull') {
        const { urls: remoteUrls, found } = await fetchRemoteUrls(6000);
        const merged = mergeBlossomServerLists(remoteUrls, cfg.servers);
        const addedCount = Math.max(0, merged.length - cfg.servers.length);
        if (addedCount > 0) {
            await saveBlossomSettings({ servers: merged });
        }
        return {
            ok: true,
            mode: 'pull',
            foundEvent: found,
            remoteCount: remoteUrls.length,
            addedCount,
            servers: merged
        };
    }

    // mode === 'publish' — fetch-and-UNION merge first so other devices' servers survive.
    const { urls: remoteUrls } = await fetchRemoteUrls(4000);
    const localPublicEnabled = cfg.servers.filter((s) => s && s.enabled !== false && s.scope === 'public');
    const mergedPublic = mergeBlossomServerLists(remoteUrls, localPublicEnabled)
        .filter((s) => s && s.scope === 'public' && s.enabled !== false);

    if (mergedPublic.length === 0) {
        return {
            ok: false,
            error: 'No public https:// Blossom server is enabled. Local/LAN servers stay private and are never published to kind 10063.'
        };
    }

    const unsigned = buildBlossomServerListEvent(mergedPublic);
    if (!unsigned) {
        return { ok: false, error: 'Could not build kind 10063 server list event.' };
    }

    let signed;
    try {
        signed = await Signer.signEvent(unsigned);
    } catch (err) {
        return {
            ok: false,
            error: (err && err.message) || 'Could not sign kind 10063 event (switch Settings → Signing to Local or NSecBunker).'
        };
    }

    const gated = await gatePublish({
        signedEvent: signed,
        relays,
        publish: async (rl, ev) => (await publishConfirmed(rl, ev)).result,
        ledger: null,
        legacyJournalOnSuccess: false
    });
    return {
        ok: true,
        mode: 'publish',
        eventId: signed.id,
        serverUrls: mergedPublic.map((s) => s.url),
        results: gated.results
    };
}

const OPS = Object.freeze({
    config: [handleConfig, 'Blossom config lookup failed'],
    probe: [handleProbe, 'Blossom server probe failed'],
    prepare: [handlePrepare, 'Blossom media prepare failed'],
    status: [handleStatus, 'Blossom media status check failed'],
    head: [handleHead, 'Blossom existence check failed'],
    upload: [handleUpload, 'Blossom upload failed'],
    cancel: [handleCancel, 'Blossom cancel failed'],
    uploadBlob: [handleUploadBlob, 'Blossom blob upload failed'],
    mirror: [handleMirror, 'Blossom blob mirror failed'],
    syncServers: [handleSyncServers, 'Blossom server list sync failed']
});

/**
 * Answer one `xray:blossom:<op>` runtime message.
 * Refuses content scripts synchronously (`return false`); answers extension
 * pages asynchronously (`return true`).
 */
export function respondBlossom(op, message, sendResponse, sender) {
    if (!Object.hasOwn(OPS, op)) throw new Error(`respondBlossom: unknown op ${String(op)}`);
    if (!fromExtensionPage(sender)) {
        sendResponse({ ok: false, error: 'Blossom archiving answers extension pages only' });
        return false;
    }
    const [run, fallbackError] = OPS[op];
    run(message).then(
        (res) => sendResponse(res),
        (err) => sendResponse({ ok: false, error: (err && err.message) || fallbackError })
    );
    return true;
}
