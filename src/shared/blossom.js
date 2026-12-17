// Blossom (BUD-01 / BUD-02 / BUD-03) protocol + NIP-92 `imeta` helpers.
//
// PURE module — zero DOM, zero network, zero chrome.* dependencies.
// Lives in the wire lane and is registered in tests/wire-fixtures.test.mjs's
// BUILDER_MODULES because it builds ephemeral BUD-02 kind-24242 auth events.
//
// See docs/BLOSSOM_ARCHIVING_KICKOFF.md for the design contract:
//   - Blossom BUD-01/02/03 only (NIP-96 is deprecated and deliberately omitted).
//   - Loopback self-hosted Blossom servers (http://127.0.0.1 / localhost / [::1])
//     are allowed out of the box; private LAN requires explicit allowLan opt-in;
//     public servers require https://; link-local / cloud metadata / embedded
//     credentials are always refused.
//   - Signed kind-30023 `imeta` tags omit non-routable loopback/LAN URLs by
//     default while pinning `x <sha256>` + media metadata; local IndexedDB
//     retains the full local URL.

export const KIND_BLOSSOM_AUTH = 24242;
export const KIND_BLOSSOM_SERVERS = 10063;

export const BLOSSOM_SERVERS_STORAGE = 'xray:blossom:servers';
export const BLOSSOM_QUALITY_STORAGE = 'xray:blossom:quality';
export const BLOSSOM_JOB_PREFIX = 'xray:blossom:job:';

export const BLOSSOM_QUALITY_PRESETS = Object.freeze([
    'audio', '480', '720', '1080', '2160', 'max'
]);
export const BLOSSOM_DEFAULT_QUALITY = '720';

export const BLOSSOM_QUALITY_LABELS = Object.freeze({
    audio: 'Audio only (~30–60 MB/hr)',
    '480': '480p compact (~150–300 MB/hr)',
    '720': '720p default (~400–800 MB/hr)',
    '1080': '1080p HD (~1–2.5 GB/hr)',
    '2160': '4K / 2160p (~5–15 GB/hr)',
    max: 'Original / max available'
});

const SHA256_RE = /^[0-9a-f]{64}$/i;
const VALID_ACTIONS = new Set(['upload', 'delete', 'list', 'get']);
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

/** True when `key` is a transient Blossom job record key (excluded from backups). */
export function isBlossomJobKey(key) {
    return typeof key === 'string' && key.startsWith(BLOSSOM_JOB_PREFIX);
}

/** Normalize a quality preset value; unknown/empty falls back to BLOSSOM_DEFAULT_QUALITY. */
export function normalizeBlossomQuality(value) {
    const q = String(value == null ? '' : value).trim().toLowerCase();
    return BLOSSOM_QUALITY_PRESETS.includes(q) ? q : BLOSSOM_DEFAULT_QUALITY;
}

/** Strict quality check — returns normalized preset or null if invalid. */
export function parseBlossomQuality(value) {
    const q = String(value == null ? '' : value).trim().toLowerCase();
    return BLOSSOM_QUALITY_PRESETS.includes(q) ? q : null;
}

/** Human-readable byte size (e.g. "142.3 MB"). */
export function formatBytes(bytes) {
    const n = Number(bytes);
    if (!Number.isFinite(n) || n < 0) return '0 B';
    if (n < 1024) return `${Math.round(n)} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
    return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

// ------------------------------------------------------------------
// Server URL classification & validation (SSRF + TLS hygiene)
// ------------------------------------------------------------------

function classifyIpv4(ip) {
    const o = ip.split('.').map(Number);
    if (o.length !== 4 || o.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return 'forbidden';
    if (o[0] === 0) return 'forbidden';
    if (o[0] === 169 && o[1] === 254) return 'forbidden'; // link-local / cloud metadata
    if (o[0] >= 224) return 'forbidden';                  // multicast / reserved
    if (o[0] === 127) return 'loopback';
    if (o[0] === 10) return 'lan';
    if (o[0] === 172 && o[1] >= 16 && o[1] <= 31) return 'lan';
    if (o[0] === 192 && o[1] === 168) return 'lan';
    if (o[0] === 100 && o[1] >= 64 && o[1] <= 127) return 'lan'; // CGNAT
    return 'public';
}

function classifyIpv6Bracketed(host) {
    const h = host.slice(1, -1).toLowerCase();
    if (h === '::1') return 'loopback';
    if (h === '::' || h === '0:0:0:0:0:0:0:0') return 'forbidden';
    // v4-mapped (::ffff:a.b.c.d or canonical hex ::ffff:xxxx:yyyy)
    const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(h);
    if (mapped) return classifyIpv4(mapped[1]);
    const mappedHex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(h);
    if (mappedHex) {
        const hi = parseInt(mappedHex[1], 16);
        const lo = parseInt(mappedHex[2], 16);
        return classifyIpv4(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`);
    }
    // RFC 6052 NAT64 well-known prefix (64:ff9b::/96)
    const nat64Hex = /^64:ff9b::([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(h);
    if (nat64Hex) {
        const hi = parseInt(nat64Hex[1], 16);
        const lo = parseInt(nat64Hex[2], 16);
        return classifyIpv4(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`);
    }
    const head = h.split(':')[0].padStart(4, '0');
    if (/^fe[89ab]/.test(head)) return 'forbidden'; // link-local
    if (/^ff/.test(head)) return 'forbidden';       // multicast
    if (/^f[cd]/.test(head)) return 'lan';          // unique-local (ULA)
    return 'public';
}

/**
 * Validate and normalize a Blossom server base URL.
 *
 * - Loopback (`localhost`, `127.0.0.1`, `[::1]`): allows `http:` and `https:`.
 * - Private LAN (`10/8`, `172.16/12`, `192.168/16`, `*.local`, ULA): allowed
 *   only when `allowLan` is true.
 * - Link-local / cloud metadata / unspecified / multicast / embedded creds:
 *   ALWAYS refused.
 * - Public hosts: require `https:`.
 *
 * @param {string} raw
 * @param {{allowLan?: boolean}} [opts]
 * @returns {{ok: true, url: string, scope: 'loopback'|'lan'|'public'} | {ok: false, error: string}}
 */
export function validateBlossomServerUrl(raw, { allowLan = false } = {}) {
    const trimmed = String(raw || '').trim();
    if (!trimmed) return { ok: false, error: 'Blossom server URL is empty' };
    let u;
    try { u = new URL(trimmed); } catch (_) {
        return { ok: false, error: 'Not a valid URL' };
    }
    const scheme = u.protocol.toLowerCase();
    if (scheme !== 'http:' && scheme !== 'https:') {
        return { ok: false, error: 'Blossom server URL must use https:// (or http:// for loopback)' };
    }
    if (u.username || u.password) {
        return { ok: false, error: 'Blossom server URLs with embedded credentials are not allowed' };
    }
    let host = u.hostname.toLowerCase();
    if (host.endsWith('.') && !host.endsWith(']')) host = host.replace(/\.+$/, '');
    if (!host) return { ok: false, error: 'Blossom server URL has no host' };

    let scope;
    if (LOOPBACK_HOSTS.has(host) || host.endsWith('.localhost')) {
        scope = 'loopback';
    } else if (host.startsWith('[') && host.endsWith(']')) {
        scope = classifyIpv6Bracketed(host);
    } else if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)) {
        scope = classifyIpv4(host);
    } else if (host.endsWith('.local')) {
        scope = 'lan';
    } else {
        scope = 'public';
    }

    if (scope === 'forbidden') {
        return { ok: false, error: `Refused forbidden address (${host})` };
    }
    if (scope === 'lan' && !allowLan) {
        return { ok: false, error: `Private LAN host (${host}) requires enabling LAN Blossom servers` };
    }
    if (scope === 'public' && scheme !== 'https:') {
        return { ok: false, error: `Public Blossom server (${host}) must use https://` };
    }

    const cleanPath = u.pathname.replace(/\/+$/, '');
    return {
        ok: true,
        url: `${scheme}//${u.host}${cleanPath}`,
        scope
    };
}

/** True ONLY for routable public https:// Blossom URLs (safe to emit in wire imeta `url`). */
export function isPublicBlossomUrl(rawUrl) {
    const res = validateBlossomServerUrl(rawUrl, { allowLan: false });
    return !!(res.ok && res.scope === 'public' && res.url.startsWith('https://'));
}

/**
 * True for routable public http:// or https:// source image URLs (never
 * loopback, private LAN, link-local, data:, or embedded credentials). Used
 * to preserve original article image correlation (`source <url>`) in wire
 * NIP-92 `imeta` tags without leaking local network addresses.
 */
export function isPublicHttpSourceUrl(rawUrl) {
    const trimmed = String(rawUrl || '').trim();
    if (!trimmed) return false;
    let u;
    try { u = new URL(trimmed); } catch (_) { return false; }
    const scheme = u.protocol.toLowerCase();
    if (scheme !== 'http:' && scheme !== 'https:') return false;
    if (u.username || u.password) return false;
    const asHttps = scheme === 'http:' ? 'https://' + trimmed.slice(7) : trimmed;
    const res = validateBlossomServerUrl(asHttps, { allowLan: false });
    return !!(res.ok && res.scope === 'public');
}

// ------------------------------------------------------------------
// BUD-02 kind-24242 Authorization event + header encoding
// ------------------------------------------------------------------

/**
 * Build an unsigned BUD-02 Blossom authorization event (kind 24242).
 * Ephemeral HTTP auth only — never published to Nostr relays.
 *
 * @param {object} opts
 * @param {'upload'|'delete'|'list'|'get'} [opts.action='upload']
 * @param {string} [opts.sha256]          64-char hex (required for upload/delete)
 * @param {string} [opts.pubkey='']
 * @param {number} [opts.createdAt]       unix seconds (default now)
 * @param {number} [opts.expirationSec=600]
 * @param {string} [opts.content]
 */
export function buildBlossomAuthEvent({
    action = 'upload',
    sha256 = '',
    pubkey = '',
    createdAt,
    expirationSec = 600,
    content
} = {}) {
    const act = String(action || '').trim().toLowerCase();
    if (!VALID_ACTIONS.has(act)) {
        throw new Error(`Invalid Blossom auth action: ${action}`);
    }
    const hash = String(sha256 || '').trim().toLowerCase();
    if ((act === 'upload' || act === 'delete') && !SHA256_RE.test(hash)) {
        throw new Error(`Blossom ${act} auth requires a 64-hex sha256`);
    }
    if (hash && !SHA256_RE.test(hash)) {
        throw new Error('Invalid sha256 in Blossom auth event');
    }
    const now = Number.isFinite(createdAt) ? Math.floor(createdAt) : Math.floor(Date.now() / 1000);
    const ttl = Math.max(30, Math.min(3600, Math.floor(Number(expirationSec) || 600)));
    const tags = [['t', act]];
    if (hash) tags.push(['x', hash]);
    tags.push(['expiration', String(now + ttl)]);

    const defaultContent = hash
        ? `${act === 'upload' ? 'Upload' : act === 'delete' ? 'Delete' : 'Authorize'} blob ${hash.slice(0, 12)}`
        : `Blossom ${act}`;

    return {
        kind: 24242,
        pubkey: String(pubkey || ''),
        created_at: now,
        tags,
        content: typeof content === 'string' && content.trim() ? content.trim() : defaultContent
    };
}

function utf8ToBase64(str) {
    const bytes = new TextEncoder().encode(str);
    let bin = '';
    for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return btoa(bin);
}

/** Encode a signed kind-24242 event into a BUD-02 `Authorization` header value. */
export function encodeAuthHeader(signedEvent) {
    if (!signedEvent || typeof signedEvent !== 'object' || signedEvent.kind !== KIND_BLOSSOM_AUTH
        || !signedEvent.id || !signedEvent.sig) {
        throw new Error('encodeAuthHeader requires a signed kind-24242 event');
    }
    return 'Nostr ' + utf8ToBase64(JSON.stringify(signedEvent));
}

// ------------------------------------------------------------------
// BUD-03 kind-10063 User Blossom Server List (fetch-and-UNION safe)
// ------------------------------------------------------------------

/**
 * Build an unsigned BUD-03 user Blossom server list event (kind 10063).
 * ONLY routable public `https://` servers are emitted — local loopback and
 * private LAN Blossom servers are deliberately never published to relays.
 */
export function buildBlossomServerListEvent(servers, { pubkey = '', createdAt } = {}) {
    const list = Array.isArray(servers) ? servers : [];
    const seen = new Set();
    const tags = [];
    for (const item of list) {
        if (item && typeof item === 'object' && item.enabled === false) continue;
        const raw = typeof item === 'string' ? item : (item && item.url);
        const check = validateBlossomServerUrl(raw, { allowLan: false });
        if (!check.ok || check.scope !== 'public' || !check.url.startsWith('https://')) continue;
        if (seen.has(check.url)) continue;
        seen.add(check.url);
        tags.push(['server', check.url]);
    }
    if (tags.length === 0) return null;
    const now = Number.isFinite(createdAt) ? Math.floor(createdAt) : Math.floor(Date.now() / 1000);
    return {
        kind: 10063,
        pubkey: String(pubkey || ''),
        created_at: now,
        tags,
        content: ''
    };
}

/** Tolerantly parse public https:// server URLs from a BUD-03 kind-10063 event. */
export function parseBlossomServerListEvent(event) {
    if (!event || typeof event !== 'object' || !Array.isArray(event.tags)) return [];
    const seen = new Set();
    const out = [];
    for (const tag of event.tags) {
        if (!Array.isArray(tag) || tag[0] !== 'server' || !tag[1]) continue;
        const check = validateBlossomServerUrl(tag[1], { allowLan: false });
        if (!check.ok || check.scope !== 'public' || !check.url.startsWith('https://')) continue;
        if (seen.has(check.url)) continue;
        seen.add(check.url);
        out.push(check.url);
    }
    return out;
}

/**
 * Fetch-and-UNION merge (ecosystem-pm Standard 7): preserves every local
 * server (including loopback/LAN) and appends any remote kind-10063 servers
 * not already configured locally.
 */
export function mergeBlossomServerLists(remoteUrls, localServers) {
    const out = [];
    const seen = new Set();
    for (const item of (Array.isArray(localServers) ? localServers : [])) {
        const raw = typeof item === 'string' ? item : (item && item.url);
        const allowLan = !!(item && typeof item === 'object' && item.allowLan);
        const enabled = !(item && typeof item === 'object' && item.enabled === false);
        const check = validateBlossomServerUrl(raw, { allowLan });
        if (!check.ok || seen.has(check.url)) continue;
        seen.add(check.url);
        out.push({ url: check.url, enabled, allowLan: check.scope === 'lan' ? true : allowLan, scope: check.scope });
    }
    for (const raw of (Array.isArray(remoteUrls) ? remoteUrls : [])) {
        const check = validateBlossomServerUrl(raw, { allowLan: false });
        if (!check.ok || check.scope !== 'public' || seen.has(check.url)) continue;
        seen.add(check.url);
        out.push({ url: check.url, enabled: true, allowLan: false, scope: 'public' });
    }
    return out;
}

// ------------------------------------------------------------------
// MIME helpers, playback URL resolution, & WebVTT RAG sidecar
// ------------------------------------------------------------------

const EXT_BY_MIME = Object.freeze({
    'video/mp4': 'mp4',
    'video/webm': 'webm',
    'video/x-matroska': 'mkv',
    'video/quicktime': 'mov',
    'audio/mp4': 'm4a',
    'audio/mpeg': 'mp3',
    'audio/opus': 'opus',
    'audio/ogg': 'ogg',
    'audio/wav': 'wav',
    'audio/flac': 'flac',
    'text/vtt': 'vtt',
    'application/json': 'json',
    'application/pdf': 'pdf',
    'application/epub+zip': 'epub',
    'image/png': 'png',
    'image/jpeg': 'jpg',
    'image/webp': 'webp',
    'image/gif': 'gif',
    'image/avif': 'avif'
});

/** Canonical file extension for a MIME type (no leading dot), or ''. */
export function extForMime(mime) {
    const clean = String(mime || '').split(';')[0].trim().toLowerCase();
    return EXT_BY_MIME[clean] || '';
}

/**
 * Resolve an ordered, deduplicated list of playable HTTP(S) candidate URLs
 * for an archived media entry.
 *
 * Works seamlessly even for relay-reconstructed `kind: 30023` events whose
 * `imeta` omitted a local loopback URL and pinned only `x <sha256>` — every
 * enabled configured Blossom server yields `<server>/<sha256>.<ext>` (and
 * `<server>/<sha256>` as bare BUD-01 fallback).
 */
export function resolveBlossomPlaybackUrls(entry, configuredServers = []) {
    if (!entry || typeof entry !== 'object') return [];
    const seen = new Set();
    const out = [];
    const push = (u) => {
        const s = String(u || '').trim();
        if (!/^https?:\/\/\S+$/i.test(s) || seen.has(s)) return;
        seen.add(s);
        out.push(s);
    };
    if (entry.url) push(entry.url);
    if (Array.isArray(entry.fallbacks)) {
        for (const fb of entry.fallbacks) push(fb);
    }
    const sha = String(entry.sha256 || '').trim().toLowerCase();
    if (SHA256_RE.test(sha) && Array.isArray(configuredServers)) {
        const ext = String(entry.ext || extForMime(entry.mime) || '').replace(/^\.+/, '');
        for (const srv of configuredServers) {
            if (srv && typeof srv === 'object' && srv.enabled === false) continue;
            const rawUrl = typeof srv === 'string' ? srv : (srv && srv.url);
            const allowLan = !!(srv && typeof srv === 'object' && srv.allowLan);
            const check = validateBlossomServerUrl(rawUrl, { allowLan });
            if (!check.ok) continue;
            if (ext) push(`${check.url}/${sha}.${ext}`);
            push(`${check.url}/${sha}`);
        }
    }
    return out;
}

/**
 * Deterministic, collision-resistant `sourceRef` for an inline `data:` image URL
 * so multiple embedded data-URL images in one article do not collide on a single
 * `'data-inline'` key during deduplication or hydration.
 */
export function inlineDataSourceRef(dataUrl) {
    const s = String(dataUrl || '');
    let h1 = 0x811c9dc5;
    let h2 = 0x9e3779b9;
    for (let i = 0; i < s.length; i++) {
        const c = s.charCodeAt(i);
        h1 = Math.imul(h1 ^ c, 0x01000193);
        h2 = Math.imul(h2 ^ c, 0x85ebca6b);
    }
    return `data-inline:${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}:${s.length}`;
}

/**
 * Find the archived `mediaArchive` entry matching a given original image/asset
 * reference (`sourceRef`, `url`, `fallbacks`, or `xray-figure:<sha256>`).
 */
export function findArchivedMediaForSource(mediaArchive, sourceRef) {
    if (!Array.isArray(mediaArchive) || mediaArchive.length === 0) return null;
    const ref = String(sourceRef || '').trim();
    if (!ref) return null;
    const figHash = ref.startsWith('xray-figure:') ? ref.slice('xray-figure:'.length).toLowerCase() : null;
    for (const entry of mediaArchive) {
        if (!entry || typeof entry !== 'object') continue;
        if (entry.sourceRef && String(entry.sourceRef).trim() === ref) return entry;
        if (entry.url && String(entry.url).trim() === ref) return entry;
        if (Array.isArray(entry.fallbacks) && entry.fallbacks.some((u) => String(u || '').trim() === ref)) {
            return entry;
        }
        if (figHash && SHA256_RE.test(figHash) && String(entry.sha256 || '').toLowerCase() === figHash) {
            return entry;
        }
    }
    return null;
}

/**
 * Resolve ordered Blossom candidate URLs for an article's header or inline
 * image `sourceRef`. Returns `{ entry, urls }` when archived and resolvable,
 * or `null` otherwise.
 */
export function resolveArchivedImageUrls(sourceRef, article, configuredServers = []) {
    if (!article || !Array.isArray(article.mediaArchive)) return null;
    const entry = findArchivedMediaForSource(article.mediaArchive, sourceRef);
    if (!entry) return null;
    const urls = resolveBlossomPlaybackUrls(entry, configuredServers);
    if (urls.length === 0) return null;
    return { entry, urls };
}

function formatVttTime(seconds) {
    const totalMs = Math.max(0, Math.round((Number(seconds) || 0) * 1000));
    const hrs = Math.floor(totalMs / 3600000);
    const mins = Math.floor((totalMs % 3600000) / 60000);
    const secs = Math.floor((totalMs % 60000) / 1000);
    const ms = totalMs % 1000;
    return `${String(hrs).padStart(2, '0')}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}.${String(ms).padStart(3, '0')}`;
}

/**
 * Convert diarized transcript segments (`[{ start, end, speaker, text }]`)
 * into a standard WebVTT document for Slice B.2 portable RAG sidecar upload.
 */
export function buildWebVttFromSegments(segments, speakerNames = null) {
    if (!Array.isArray(segments) || segments.length === 0) return '';
    const map = speakerNames && typeof speakerNames === 'object' ? speakerNames : {};
    const lines = ['WEBVTT', ''];
    let cueCount = 0;
    for (const seg of segments) {
        if (!seg || typeof seg !== 'object') continue;
        const text = String(seg.text || '').replace(/\r?\n/g, ' ').trim();
        if (!text) continue;
        const start = Number(seg.start);
        const end = Number(seg.end);
        if (!Number.isFinite(start)) continue;
        const safeEnd = Number.isFinite(end) && end > start ? end : start + 0.5;
        const rawSpeaker = seg.speaker ? String(seg.speaker).trim() : '';
        const named = rawSpeaker && map[rawSpeaker] ? String(map[rawSpeaker]).trim() : rawSpeaker;
        const safeSpeaker = named.replace(/[<>]/g, '');
        lines.push(`${formatVttTime(start)} --> ${formatVttTime(safeEnd)}`);
        lines.push(safeSpeaker ? `<v ${safeSpeaker}>${text}</v>` : text);
        lines.push('');
        cueCount++;
    }
    return cueCount > 0 ? lines.join('\n') : '';
}

// ------------------------------------------------------------------
// Receiver-side Blossom Blob Descriptor validation
// ------------------------------------------------------------------

/**
 * Validate a Blossom server's Blob Descriptor response against the
 * locally computed SHA-256. Never trust a server's hash unchecked.
 */
export function validateBlobDescriptor(desc, expectedSha256) {
    const expected = String(expectedSha256 || '').trim().toLowerCase();
    if (!SHA256_RE.test(expected)) {
        return { ok: false, error: 'Invalid expected sha256' };
    }
    if (!desc || typeof desc !== 'object') {
        return { ok: false, error: 'Blossom server returned a non-object descriptor' };
    }
    const actual = String(desc.sha256 || '').trim().toLowerCase();
    if (actual !== expected) {
        return {
            ok: false,
            error: `Blossom server sha256 mismatch: expected ${expected.slice(0, 12)}…, got ${actual ? actual.slice(0, 12) + '…' : 'none'}`
        };
    }
    const url = String(desc.url || '').trim();
    if (!/^https?:\/\/\S+$/i.test(url)) {
        return { ok: false, error: 'Blossom server returned an invalid blob URL' };
    }
    const size = Number(desc.size);
    if (desc.size != null && (!Number.isFinite(size) || size < 0)) {
        return { ok: false, error: 'Blossom server returned an invalid blob size' };
    }
    return {
        ok: true,
        descriptor: {
            url,
            sha256: actual,
            size: Number.isFinite(size) ? Math.floor(size) : null,
            mime: typeof desc.type === 'string' && desc.type.trim() ? desc.type.trim() : null,
            uploaded: Number.isFinite(Number(desc.uploaded)) ? Math.floor(Number(desc.uploaded)) : null
        }
    };
}

// ------------------------------------------------------------------
// NIP-92 `imeta` serialization & tolerant parsing
// ------------------------------------------------------------------

function cleanImetaVal(v) {
    return String(v == null ? '' : v).replace(/[\r\n]+/g, ' ').trim();
}

/**
 * Serialize one archived media entry into a standard NIP-92 `imeta` tag array.
 *
 * Local-vs-wire hygiene (docs/BLOSSOM_ARCHIVING_KICKOFF.md §6):
 *   - Public https:// URLs are emitted as `url <https_url>` + `fallback <https_url>`.
 *   - Non-routable loopback/LAN URLs are omitted from signed wire events by
 *     default so LAN topology and dead localhost ports are never baked into
 *     immutable Nostr events, while `x <sha256>` + `m`/`size`/`dim`/`dur`/`alt`
 *     pin the exact content-addressed artifact.
 *
 * @param {object} entry
 * @returns {string[]|null}
 */
export function buildImetaTag(entry) {
    if (!entry || typeof entry !== 'object') return null;
    const sha256 = String(entry.sha256 || '').trim().toLowerCase();
    if (!SHA256_RE.test(sha256)) return null;

    const fields = ['imeta'];
    const publicUrl = isPublicBlossomUrl(entry.url) ? String(entry.url).trim() : null;
    if (publicUrl) fields.push(`url ${publicUrl}`);

    const mime = cleanImetaVal(entry.mime || entry.type);
    if (mime) fields.push(`m ${mime}`);

    fields.push(`x ${sha256}`);

    const size = Number(entry.size);
    if (Number.isFinite(size) && size > 0) fields.push(`size ${Math.floor(size)}`);

    const dim = cleanImetaVal(
        entry.dim || (entry.width > 0 && entry.height > 0 ? `${Math.round(entry.width)}x${Math.round(entry.height)}` : '')
    );
    if (dim && /^\d+x\d+$/.test(dim)) fields.push(`dim ${dim}`);

    const dur = Number(entry.duration ?? entry.dur);
    if (Number.isFinite(dur) && dur > 0) fields.push(`dur ${Number(dur.toFixed(3))}`);

    const alt = cleanImetaVal(entry.alt);
    if (alt) fields.push(`alt ${alt}`);

    const sourceRef = cleanImetaVal(entry.sourceRef);
    if (sourceRef && sourceRef !== publicUrl && isPublicHttpSourceUrl(sourceRef)) {
        fields.push(`source ${sourceRef}`);
    }

    const seenFallbacks = new Set(publicUrl ? [publicUrl] : []);
    if (Array.isArray(entry.fallbacks)) {
        for (const fb of entry.fallbacks) {
            if (!isPublicBlossomUrl(fb)) continue;
            const clean = String(fb).trim();
            if (seenFallbacks.has(clean)) continue;
            seenFallbacks.add(clean);
            fields.push(`fallback ${clean}`);
        }
    }
    return fields;
}

/**
 * Tolerantly parse a single NIP-92 `imeta` tag array into a structured entry.
 * Unknown key/value items are ignored (ecosystem-pm Standard 6).
 */
export function parseImetaTag(tag) {
    if (!Array.isArray(tag) || tag[0] !== 'imeta' || tag.length < 2) return null;
    const entry = {
        role: 'primary',
        url: null,
        sha256: null,
        mime: null,
        size: null,
        width: null,
        height: null,
        dim: null,
        duration: null,
        alt: null,
        sourceRef: null,
        fallbacks: []
    };
    for (let i = 1; i < tag.length; i++) {
        const raw = String(tag[i] || '').trim();
        const sp = raw.indexOf(' ');
        if (sp <= 0) continue;
        const key = raw.slice(0, sp).toLowerCase();
        const val = raw.slice(sp + 1).trim();
        if (!val) continue;
        if (key === 'url' && !entry.url) {
            entry.url = val;
        } else if (key === 'x' && SHA256_RE.test(val)) {
            entry.sha256 = val.toLowerCase();
        } else if (key === 'm') {
            entry.mime = val;
        } else if (key === 'size') {
            const n = parseInt(val, 10);
            if (Number.isFinite(n) && n >= 0) entry.size = n;
        } else if (key === 'dim') {
            const m = /^(\d+)x(\d+)$/.exec(val);
            if (m) {
                entry.dim = val;
                entry.width = parseInt(m[1], 10);
                entry.height = parseInt(m[2], 10);
            }
        } else if (key === 'dur') {
            const d = Number(val);
            if (Number.isFinite(d) && d > 0) entry.duration = d;
        } else if (key === 'alt') {
            entry.alt = val;
        } else if (key === 'source' && !entry.sourceRef && isPublicHttpSourceUrl(val)) {
            entry.sourceRef = val;
        } else if (key === 'fallback') {
            entry.fallbacks.push(val);
        }
    }
    if (!entry.sha256 && !entry.url) return null;
    entry.role = inferImetaRole(entry);
    return entry;
}

export function inferImetaRole(entry) {
    const mime = String(entry.mime || '').toLowerCase();
    const alt = String(entry.alt || '').toLowerCase();
    if (mime === 'text/vtt' || alt.includes('transcript')) return 'transcript';
    if (mime === 'application/pdf' || mime === 'application/epub+zip' || alt.includes('source document')) return 'source-doc';
    if (mime.startsWith('image/')) {
        if (alt.includes('screenshot')) return 'screenshot';
        if (alt.includes('figure')) return 'figure';
        return 'image';
    }
    if (mime.startsWith('video/') || mime.startsWith('audio/')) return 'primary';
    return 'attachment';
}

/** Parse every valid `imeta` tag in an event's `tags` array. */
export function parseImetaTags(tags) {
    if (!Array.isArray(tags)) return [];
    const out = [];
    for (const t of tags) {
        if (Array.isArray(t) && t[0] === 'imeta') {
            const parsed = parseImetaTag(t);
            if (parsed) out.push(parsed);
        }
    }
    return out;
}

const SINGLETON_ROLES = new Set(['primary', 'transcript', 'screenshot', 'source-doc']);

/**
 * Return a new `article.mediaArchive` array with `entry` upserted by `role`.
 * Singleton roles (`primary`, `transcript`, `screenshot`, `source-doc`) replace
 * any prior entry of the same role; multi-item roles (`figure`, `image`,
 * `attachment`) dedupe by `(role, sha256)` so multiple figures/images coexist.
 */
export function upsertMediaArchiveEntry(existingList, entry) {
    const list = Array.isArray(existingList) ? existingList.filter((e) => e && typeof e === 'object') : [];
    if (!entry || typeof entry !== 'object') return list;
    const role = entry.role || 'primary';
    const next = { ...entry, role };
    const filtered = SINGLETON_ROLES.has(role)
        ? list.filter((e) => (e.role || 'primary') !== role)
        : list.filter((e) => e.sha256 !== next.sha256 || (e.role || 'primary') !== role);
    return role === 'primary' ? [next, ...filtered] : [...filtered, next];
}
