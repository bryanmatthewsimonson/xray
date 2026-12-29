// Unit tests for Blossom BUD-01/02 protocol, direct client, companion
// media-archive methods, and kind-30023 additive NIP-92 `imeta` tags (Slice B.1).

import { test } from 'node:test';
import assert from 'node:assert/strict';

// Minimal chrome.storage.local stub (Chrome Extensions StorageArea contract:
// https://developer.chrome.com/docs/extensions/reference/api/storage).
const store = new Map();
globalThis.chrome = {
    runtime: { lastError: null },
    storage: {
        local: {
            get(keys, cb) {
                const list = Array.isArray(keys) ? keys : [keys];
                const out = {};
                for (const k of list) if (store.has(k)) out[k] = store.get(k);
                cb(out);
            },
            set(obj, cb) {
                for (const [k, v] of Object.entries(obj || {})) store.set(k, v);
                if (cb) cb();
            },
            remove(keys, cb) {
                for (const k of (Array.isArray(keys) ? keys : [keys])) store.delete(k);
                if (cb) cb();
            }
        }
    }
};

const {
    KIND_BLOSSOM_AUTH,
    KIND_BLOSSOM_SERVERS,
    BLOSSOM_QUALITY_PRESETS,
    BLOSSOM_DEFAULT_QUALITY,
    normalizeBlossomQuality,
    validateBlossomServerUrl,
    isPublicBlossomUrl,
    buildBlossomAuthEvent,
    encodeAuthHeader,
    validateBlobDescriptor,
    buildImetaTag,
    parseImetaTag,
    parseImetaTags,
    upsertMediaArchiveEntry,
    isBlossomJobKey,
    buildBlossomServerListEvent,
    parseBlossomServerListEvent,
    mergeBlossomServerLists,
    resolveBlossomPlaybackUrls,
    findArchivedMediaForSource,
    resolveArchivedImageUrls,
    inlineDataSourceRef,
    buildWebVttFromSegments,
    inferImetaRole
} = await import('../src/shared/blossom.js');
const { collectArticleImages } = await import('../src/shared/vision-notes.js');
const {
    getBlossomConfig,
    saveBlossomSettings,
    checkBlobExists,
    probeBlossomServer,
    uploadBlobDirect,
    mirrorBlob,
    fetchVerifiedBlobBytes
} = await import('../src/shared/blossom-client.js');
const {
    prepareMediaArchive,
    uploadPreparedMedia,
    cancelCompanionJob
} = await import('../src/shared/transcriber-client.js');
const { EventBuilder } = await import('../src/shared/event-builder.js');
const { Crypto } = await import('../src/shared/crypto.js');
const { setOverride, resetOverrides } = await import('../src/shared/metadata/feature-flags.js');

const SAMPLE_SHA = 'a'.repeat(64);
const SAMPLE_SHA_2 = 'b'.repeat(64);

test('blossom URL validation: loopback allowed, LAN opt-in, public HTTPS only, metadata/creds refused', () => {
    const lb1 = validateBlossomServerUrl('http://127.0.0.1:3000/');
    assert.deepEqual(lb1, { ok: true, url: 'http://127.0.0.1:3000', scope: 'loopback' });
    const lb2 = validateBlossomServerUrl('http://localhost:8080/blossom/');
    assert.deepEqual(lb2, { ok: true, url: 'http://localhost:8080/blossom', scope: 'loopback' });
    const lb3 = validateBlossomServerUrl('https://[::1]:8443');
    assert.deepEqual(lb3, { ok: true, url: 'https://[::1]:8443', scope: 'loopback' });

    const pub = validateBlossomServerUrl('https://blossom.example.com/');
    assert.deepEqual(pub, { ok: true, url: 'https://blossom.example.com', scope: 'public' });
    assert.equal(isPublicBlossomUrl('https://blossom.example.com/abc.mp4'), true);
    assert.equal(isPublicBlossomUrl('http://127.0.0.1:3000/abc.mp4'), false);

    assert.equal(validateBlossomServerUrl('http://blossom.example.com').ok, false);
    assert.equal(validateBlossomServerUrl('http://192.168.1.50:3000').ok, false);
    assert.deepEqual(
        validateBlossomServerUrl('http://192.168.1.50:3000/', { allowLan: true }),
        { ok: true, url: 'http://192.168.1.50:3000', scope: 'lan' }
    );

    for (const bad of [
        'http://169.254.169.254/latest',
        'https://[fe80::1]/',
        'https://[::ffff:169.254.169.254]/',
        'https://[64:ff9b::a9fe:a9fe]/',
        'https://user:pass@blossom.example.com',
        'ftp://blossom.example.com'
    ]) {
        assert.equal(validateBlossomServerUrl(bad, { allowLan: true }).ok, false, `must refuse ${bad}`);
    }
});

test('quality presets include audio, 480, 720 (default), 1080, 2160 (4K), and max (Original)', () => {
    assert.equal(BLOSSOM_DEFAULT_QUALITY, '720');
    assert.deepEqual([...BLOSSOM_QUALITY_PRESETS], ['audio', '480', '720', '1080', '2160', 'max']);
    assert.equal(normalizeBlossomQuality(''), '720');
    assert.equal(normalizeBlossomQuality('invalid'), '720');
    assert.equal(normalizeBlossomQuality('2160'), '2160');
    assert.equal(normalizeBlossomQuality('MAX'), 'max');
});

test('BUD-02 auth event and Authorization: Nostr header round-trip with real BIP-340 signature', async () => {
    const privateKey = Crypto.generatePrivateKey();
    const pubkey = Crypto.getPublicKey(privateKey);
    const unsigned = buildBlossomAuthEvent({
        action: 'upload',
        sha256: SAMPLE_SHA,
        pubkey,
        createdAt: 1700000000,
        expirationSec: 600,
        content: 'Archive test clip'
    });
    assert.equal(unsigned.kind, KIND_BLOSSOM_AUTH);
    assert.deepEqual(unsigned.tags, [
        ['t', 'upload'],
        ['x', SAMPLE_SHA],
        ['expiration', '1700000600']
    ]);

    assert.throws(() => encodeAuthHeader(unsigned)); // unsigned rejected before signing
    const signed = await Crypto.signEvent({ ...unsigned }, privateKey);
    assert.equal(await Crypto.verifySignature(signed), true);

    const header = encodeAuthHeader(signed);
    assert.ok(header.startsWith('Nostr '));
    const decoded = JSON.parse(Buffer.from(header.slice(6), 'base64').toString('utf8'));
    assert.deepEqual(decoded, signed);

    assert.throws(() => buildBlossomAuthEvent({ action: 'upload', sha256: 'not-a-hash' }));
});

test('validateBlobDescriptor enforces exact sha256 match and valid URL', () => {
    const ok = validateBlobDescriptor({
        url: `https://blossom.example.com/${SAMPLE_SHA}.mp4`,
        sha256: SAMPLE_SHA,
        size: 12345,
        type: 'video/mp4'
    }, SAMPLE_SHA);
    assert.equal(ok.ok, true);
    assert.equal(ok.descriptor.sha256, SAMPLE_SHA);

    const badHash = validateBlobDescriptor({
        url: `https://blossom.example.com/${SAMPLE_SHA_2}.mp4`,
        sha256: SAMPLE_SHA_2,
        size: 12345
    }, SAMPLE_SHA);
    assert.equal(badHash.ok, false);
    assert.match(badHash.error, /mismatch/i);
});

test('imeta serialization: public HTTPS includes url+fallbacks; local/LAN omits non-routable url; tolerant parse', () => {
    const pubTag = buildImetaTag({
        url: `https://blossom.example.com/${SAMPLE_SHA}.mp4`,
        sha256: SAMPLE_SHA,
        mime: 'video/mp4',
        size: 1000000,
        dim: '1280x720',
        duration: 62.5,
        alt: 'Archived source video (720p faststart MP4)',
        fallbacks: [
            `https://mirror.example.org/${SAMPLE_SHA}.mp4`,
            `http://127.0.0.1:3000/${SAMPLE_SHA}.mp4` // local fallback omitted from wire
        ]
    });
    assert.deepEqual(pubTag, [
        'imeta',
        `url https://blossom.example.com/${SAMPLE_SHA}.mp4`,
        'm video/mp4',
        `x ${SAMPLE_SHA}`,
        'size 1000000',
        'dim 1280x720',
        'dur 62.5',
        'alt Archived source video (720p faststart MP4)',
        `fallback https://mirror.example.org/${SAMPLE_SHA}.mp4`
    ]);

    const localTag = buildImetaTag({
        url: `http://127.0.0.1:3000/${SAMPLE_SHA}.mp4`,
        sha256: SAMPLE_SHA,
        mime: 'video/mp4',
        size: 1000000,
        dim: '1280x720',
        duration: 62.5
    });
    assert.equal(localTag.some((f) => f.startsWith('url ')), false, 'local loopback URL omitted from wire imeta');
    assert.ok(localTag.includes(`x ${SAMPLE_SHA}`));

    // Tolerant read: unknown future NIP-92 keys never throw
    const parsed = parseImetaTag([...pubTag, 'blurhash LEHV6nWB2yk8pyo0adR*.7kCMdnj', 'future_key some value']);
    assert.equal(parsed.url, `https://blossom.example.com/${SAMPLE_SHA}.mp4`);
    assert.equal(parsed.sha256, SAMPLE_SHA);
    assert.equal(parsed.width, 1280);
    assert.equal(parsed.height, 720);
    assert.equal(parsed.duration, 62.5);
    assert.deepEqual(parsed.fallbacks, [`https://mirror.example.org/${SAMPLE_SHA}.mp4`]);
    assert.equal(parseImetaTags([['t', 'video'], localTag]).length, 1);
});

test('kind 30023 emits additive imeta without touching top-level x canonical hash or d tag', async () => {
    const baseArticle = {
        url: 'https://www.youtube.com/watch?v=abc123DEF45',
        title: 'Test Video',
        content: 'Transcript body text.',
        markdown: 'Transcript body text.',
        _contentIsMarkdown: true,
        platform: 'youtube'
    };
    const withoutMedia = await EventBuilder.buildArticleEvent(baseArticle, [], '1'.repeat(64));
    const withMedia = await EventBuilder.buildArticleEvent({
        ...baseArticle,
        mediaArchive: [{
            role: 'primary',
            url: `https://blossom.example.com/${SAMPLE_SHA}.mp4`,
            sha256: SAMPLE_SHA,
            mime: 'video/mp4',
            size: 54321,
            dim: '1280x720',
            duration: 15.2
        }]
    }, [], '1'.repeat(64));

    const xBefore = withoutMedia.tags.filter((t) => t[0] === 'x');
    const xAfter = withMedia.tags.filter((t) => t[0] === 'x');
    assert.deepEqual(xAfter, xBefore, 'top-level canonical article hash x tag must be identical');
    assert.deepEqual(
        withMedia.tags.find((t) => t[0] === 'd'),
        withoutMedia.tags.find((t) => t[0] === 'd'),
        'd tag must be identical'
    );
    assert.equal(withMedia.tags.filter((t) => t[0] === 'imeta').length, 1);

    const rebuilt = EventBuilder.reconstructArticleFromEvent({
        ...withMedia,
        id: '2'.repeat(64),
        sig: '3'.repeat(128)
    });
    assert.equal(rebuilt.mediaArchive.length, 1);
    assert.equal(rebuilt.mediaArchive[0].sha256, SAMPLE_SHA);
    assert.equal(rebuilt.mediaArchive[0].dim, '1280x720');

    // Public HTTPS primary video URL is embedded inside the --- metadata header
    // (for third-party NOSTR clients) while stripped cleanly before hashing and
    // reconstruction so the body and canonical `x` tag never drift.
    const expectedUrl = `https://blossom.example.com/${SAMPLE_SHA}.mp4`;
    assert.ok(withMedia.content.includes(`\n${expectedUrl}\n---\n\n`),
        'public HTTPS primary media URL must appear inside the kind-30023 metadata header');
    assert.equal(rebuilt.textContent.includes(expectedUrl), false,
        'reconstructed article body must not duplicate the metadata-header media URL');

    // Local loopback URLs must NEVER appear in event.content or imeta url
    const withLocalOnly = await EventBuilder.buildArticleEvent({
        ...baseArticle,
        mediaArchive: [{
            role: 'primary',
            url: `http://127.0.0.1:3000/${SAMPLE_SHA}.mp4`,
            sha256: SAMPLE_SHA,
            mime: 'video/mp4',
            size: 54321
        }]
    }, [], '1'.repeat(64));
    assert.equal(withLocalOnly.content.includes('127.0.0.1'), false,
        'local loopback Blossom URL must never appear in signed event content');
    assert.deepEqual(withLocalOnly.tags.filter((t) => t[0] === 'x'), xBefore);
});

test('blossom-client enforces blossomArchiving flag, HEAD dedupe, probe, and direct upload hash check', async () => {
    store.clear();
    await resetOverrides();

    await saveBlossomSettings({
        servers: [
            { url: 'http://127.0.0.1:3000/', enabled: true },
            { url: 'https://blossom.example.com/', enabled: true }
        ],
        quality: '2160'
    });
    const cfgOff = await getBlossomConfig();
    assert.equal(cfgOff.enabled, false);
    assert.equal(cfgOff.servers.length, 2);
    assert.equal(cfgOff.quality, '2160');

    // Flag off refuses HEAD and direct upload before touching fetchFn
    let called = false;
    const failFetch = async () => { called = true; throw new Error('must not be called'); };
    const headOff = await checkBlobExists('http://127.0.0.1:3000', SAMPLE_SHA, { fetchFn: failFetch });
    assert.equal(headOff.ok, false);
    const upOff = await uploadBlobDirect('http://127.0.0.1:3000', new Uint8Array([1]), 'video/mp4', 'Nostr abc', SAMPLE_SHA, { fetchFn: failFetch });
    assert.equal(upOff.ok, false);
    assert.equal(called, false);

    // Enable flag -> HEAD 200 reports exists
    await setOverride('blossomArchiving', true);
    const headHit = await checkBlobExists('http://127.0.0.1:3000', SAMPLE_SHA, {
        ext: 'mp4',
        fetchFn: async (url, init) => {
            assert.equal(init.method, 'HEAD');
            assert.equal(url, `http://127.0.0.1:3000/${SAMPLE_SHA}.mp4`);
            return { ok: true, status: 200, headers: new Map([['content-length', '999'], ['content-type', 'video/mp4']]) };
        }
    });
    assert.equal(headHit.ok, true);
    assert.equal(headHit.exists, true);
    assert.equal(headHit.size, 999);

    const probe = await probeBlossomServer('http://127.0.0.1:3000', {
        fetchFn: async () => ({ ok: false, status: 204 })
    });
    assert.equal(probe.ok, true);
    assert.equal(probe.reachable, true);

    await resetOverrides();
});

test('an offline media companion stops at the health check without blaming transcription', async () => {
    const calls = [];
    const res = await prepareMediaArchive('https://www.youtube.com/watch?v=abc123DEF45', {
        port: 8765,
        fetchFn: async url => { calls.push(url); throw new Error('offline'); }
    });
    assert.deepEqual(calls, ['http://127.0.0.1:8765/health']);
    assert.equal(res.unreachable, true);
    assert.match(res.error, /companion.*127\.0\.0\.1:8765/i);
    assert.match(res.error, /on-demand startup/);
    assert.doesNotMatch(res.error, /transcription service/i);
});

test('base companion accepts full video and explains the optional local install for combined local jobs', async () => {
    const url = 'https://www.youtube.com/watch?v=abc123DEF45';
    const posts = [];
    const fetchFn = async (path, init) => {
        if (path.endsWith('/health')) {
            return Response.json({ media_archive: true, media_archive_v2: true, local_available: false });
        }
        posts.push(JSON.parse(init.body));
        return Response.json({ job_id: 'media-1' });
    };
    const prep = await prepareMediaArchive(url, { quality: 'max', fetchFn });
    assert.equal(prep.jobId, 'media-1');
    const tx = await prepareMediaArchive(url, { alsoTranscribe: true, provider: 'local', fetchFn });
    assert.equal(tx.ok, false);
    assert.match(tx.error, /--local/);
    assert.deepEqual(posts, [{ url, quality: 'max' }]);
});

test('transcriber-client gates prepareMediaArchive on /health media_archive capability', async () => {
    const oldCompanion = async (url) => ({
        ok: true,
        status: 200,
        json: async () => (url.endsWith('/health') ? { status: 'ok', generic_urls: true } : {})
    });
    const refused = await prepareMediaArchive('https://www.youtube.com/watch?v=abc123DEF45', { fetchFn: oldCompanion });
    assert.equal(refused.ok, false);
    assert.match(refused.error, /RESTART/i);

    const calls = [];
    const newCompanion = async (url, init) => {
        calls.push({ url, method: init && init.method, body: init && init.body });
        if (url.endsWith('/health')) {
            return { ok: true, status: 200, json: async () => ({ status: 'ok', media_archive: true }) };
        }
        if (url.endsWith('/media/prepare')) {
            return { ok: true, status: 202, json: async () => ({ job_id: 'job-1', quality: 'max', status: 'queued' }) };
        }
        if (url.includes('/upload')) {
            return { ok: true, status: 202, json: async () => ({ job_id: 'job-1', status: 'queued' }) };
        }
        return { ok: true, status: 200, json: async () => ({ status: 'cancelled' }) };
    };
    const prep = await prepareMediaArchive('https://www.youtube.com/watch?v=abc123DEF45', { quality: 'max', fetchFn: newCompanion });
    assert.equal(prep.ok, true);
    assert.equal(prep.jobId, 'job-1');
    const up = await uploadPreparedMedia('job-1', 'http://127.0.0.1:3000', 'Nostr ZmFrZQ==', { fetchFn: newCompanion });
    assert.equal(up.ok, true);
    const can = await cancelCompanionJob('job-1', { fetchFn: newCompanion });
    assert.equal(can.ok, true);
});

test('upsertMediaArchiveEntry replaces primary entry and isBlossomJobKey matches prefix only', () => {
    const first = upsertMediaArchiveEntry([], { role: 'primary', sha256: SAMPLE_SHA, quality: '720' });
    const upgraded = upsertMediaArchiveEntry(first, { role: 'primary', sha256: SAMPLE_SHA_2, quality: 'max' });
    assert.equal(upgraded.length, 1);
    assert.equal(upgraded[0].sha256, SAMPLE_SHA_2);
    assert.equal(isBlossomJobKey('xray:blossom:job:abc123'), true);
    assert.equal(isBlossomJobKey('xray:blossom:servers'), false);
});


test('BUD-03 kind 10063 build/parse/merge omits local/LAN servers from wire while preserving them locally', () => {
    const ev = buildBlossomServerListEvent([
        { url: 'http://127.0.0.1:3000', enabled: true },
        { url: 'http://192.168.1.50:3000', enabled: true, allowLan: true },
        { url: 'https://blossom.example.com/', enabled: true },
        { url: 'https://r2.media.example.org', enabled: true },
        { url: 'https://disabled.example.com', enabled: false }
    ], { pubkey: '1'.repeat(64), createdAt: 1700000000 });

    assert.equal(ev.kind, KIND_BLOSSOM_SERVERS);
    assert.deepEqual(ev.tags, [
        ['server', 'https://blossom.example.com'],
        ['server', 'https://r2.media.example.org']
    ]);
    assert.deepEqual(parseBlossomServerListEvent(ev), [
        'https://blossom.example.com',
        'https://r2.media.example.org'
    ]);
    assert.equal(buildBlossomServerListEvent([{ url: 'http://127.0.0.1:3000', enabled: true }]), null);

    const merged = mergeBlossomServerLists(
        ['https://remote.example.com', 'http://127.0.0.1:9999'],
        [{ url: 'http://127.0.0.1:3000', enabled: true }]
    );
    assert.deepEqual(merged.map((s) => s.url), ['http://127.0.0.1:3000', 'https://remote.example.com']);
});

test('resolveBlossomPlaybackUrls resolves direct URL, fallbacks, and hash-only imeta against configured servers', () => {
    const urls = resolveBlossomPlaybackUrls(
        { sha256: SAMPLE_SHA, mime: 'video/mp4', ext: 'mp4' },
        [
            { url: 'http://127.0.0.1:3000', enabled: true },
            { url: 'https://r2.example.org/', enabled: true },
            { url: 'https://off.example.org', enabled: false }
        ]
    );
    assert.deepEqual(urls, [
        `http://127.0.0.1:3000/${SAMPLE_SHA}.mp4`,
        `http://127.0.0.1:3000/${SAMPLE_SHA}`,
        `https://r2.example.org/${SAMPLE_SHA}.mp4`,
        `https://r2.example.org/${SAMPLE_SHA}`
    ]);
});

test('buildWebVttFromSegments emits valid WebVTT cues with speaker voice tags', () => {
    const vtt = buildWebVttFromSegments([
        { start: 0, end: 3.25, speaker: 'Speaker 1', text: 'Welcome back.' },
        { start: 3661.5, end: 3665, text: 'Second cue.' }
    ]);
    assert.ok(vtt.startsWith('WEBVTT\n\n'));
    assert.ok(vtt.includes('00:00:00.000 --> 00:00:03.250\n<v Speaker 1>Welcome back.'));
    assert.ok(vtt.includes('01:01:01.500 --> 01:01:05.000\nSecond cue.'));
});

test('inferImetaRole and upsertMediaArchiveEntry handle singleton vs multi-asset roles', () => {
    assert.equal(inferImetaRole({ mime: 'text/vtt' }), 'transcript');
    assert.equal(inferImetaRole({ mime: 'application/pdf' }), 'source-doc');
    assert.equal(inferImetaRole({ mime: 'image/png', alt: 'Captured page screenshot' }), 'screenshot');
    assert.equal(inferImetaRole({ mime: 'image/jpeg', alt: 'Figure 1' }), 'figure');
    assert.equal(inferImetaRole({ mime: 'image/jpeg', alt: 'Article photo' }), 'image');
    assert.equal(inferImetaRole({ mime: 'video/mp4' }), 'primary');

    const sha1 = 'a'.repeat(64);
    const sha2 = 'b'.repeat(64);
    let list = upsertMediaArchiveEntry([], { role: 'primary', sha256: sha1 });
    list = upsertMediaArchiveEntry(list, { role: 'primary', sha256: sha2 });
    assert.equal(list.length, 1, 'singleton primary role replaces in place');
    assert.equal(list[0].sha256, sha2);

    list = upsertMediaArchiveEntry(list, { role: 'image', sha256: sha1 });
    list = upsertMediaArchiveEntry(list, { role: 'image', sha256: sha2 });
    list = upsertMediaArchiveEntry(list, { role: 'image', sha256: sha1 });
    assert.equal(list.filter((e) => e.role === 'image').length, 2, 'multi-item image role dedupes by sha256');
});

test('mirrorBlob (BUD-04) and fetchVerifiedBlobBytes enforce SHA-256 integrity', async () => {
    await setOverride('blossomArchiving', true);

    // BUD-04 refuses loopback source URL (signals caller to fall back to re-upload)
    const localSrc = await mirrorBlob('https://r2.example.org', `http://127.0.0.1:3000/${SAMPLE_SHA}.mp4`, SAMPLE_SHA, 'Nostr abc');
    assert.equal(localSrc.ok, false);
    assert.equal(localSrc.unsupportedSource, true);

    // BUD-04 404 flags unsupportedMirror
    const notImpl = await mirrorBlob('https://r2.example.org', `https://a.example.org/${SAMPLE_SHA}.mp4`, SAMPLE_SHA, 'Nostr abc', {
        fetchFn: async () => ({ ok: false, status: 404, headers: new Map(), json: async () => ({}) })
    });
    assert.equal(notImpl.ok, false);
    assert.equal(notImpl.unsupportedMirror, true);

    // fetchVerifiedBlobBytes verifies real SHA-256 and rejects tampered bytes
    const payload = new TextEncoder().encode('blossom-r2-migration-bytes');
    const digestBuf = await crypto.subtle.digest('SHA-256', payload);
    const realSha = Array.from(new Uint8Array(digestBuf)).map((b) => b.toString(16).padStart(2, '0')).join('');

    const okFetch = await fetchVerifiedBlobBytes(`http://127.0.0.1:3000/${realSha}.bin`, realSha, {
        fetchFn: async () => ({
            ok: true,
            status: 200,
            headers: new Map([['content-type', 'video/mp4']]),
            arrayBuffer: async () => payload.buffer
        })
    });
    assert.equal(okFetch.ok, true);
    assert.equal(okFetch.sha256, realSha);

    const tampered = await fetchVerifiedBlobBytes(`http://127.0.0.1:3000/${realSha}.bin`, 'f'.repeat(64), {
        fetchFn: async () => ({
            ok: true,
            status: 200,
            headers: new Map([['content-type', 'video/mp4']]),
            arrayBuffer: async () => payload.buffer
        })
    });
    assert.equal(tampered.ok, false);
    assert.match(tampered.error, /sha256 mismatch/i);

    await resetOverrides();
});

test('imeta source correlation, header image Blossom linking, and vision-notes origin-src preservation', async () => {
    const coverOrigin = 'https://cdn.example.com/articles/cover.jpg';
    const inlineOrigin = 'https://cdn.example.com/articles/chart.png';
    const pubCoverBlossom = `https://blossom.example.org/${SAMPLE_SHA}.jpg`;
    const localInlineBlossom = `http://127.0.0.1:3000/${SAMPLE_SHA_2}.png`;

    // 1. buildImetaTag emits `source <orig>` for public http(s) URLs, omits data:/xray-figure:/loopback
    const coverImeta = buildImetaTag({
        role: 'image',
        url: pubCoverBlossom,
        sha256: SAMPLE_SHA,
        mime: 'image/jpeg',
        alt: 'Featured image: Essay',
        sourceRef: coverOrigin
    });
    assert.ok(coverImeta.includes(`source ${coverOrigin}`));
    const parsedCover = parseImetaTag(coverImeta);
    assert.equal(parsedCover.sourceRef, coverOrigin);

    const localInlineImeta = buildImetaTag({
        role: 'image',
        url: localInlineBlossom,
        sha256: SAMPLE_SHA_2,
        mime: 'image/png',
        alt: 'Chart 1',
        sourceRef: inlineOrigin
    });
    assert.equal(localInlineImeta.some((f) => f.startsWith('url ')), false, 'loopback url omitted');
    assert.ok(localInlineImeta.includes(`source ${inlineOrigin}`), 'public source URL kept for correlation');

    const figImeta = buildImetaTag({
        role: 'figure',
        url: localInlineBlossom,
        sha256: SAMPLE_SHA_2,
        mime: 'image/png',
        sourceRef: `xray-figure:${SAMPLE_SHA_2}`
    });
    assert.equal(figImeta.some((f) => f.startsWith('source ')), false, 'non-HTTP sourceRef omitted from wire');

    const loopbackSrcImeta = buildImetaTag({
        role: 'image',
        url: localInlineBlossom,
        sha256: SAMPLE_SHA_2,
        mime: 'image/png',
        sourceRef: 'http://127.0.0.1:8080/private.png'
    });
    assert.equal(loopbackSrcImeta.some((f) => f.startsWith('source ')), false, 'loopback sourceRef omitted from wire');

    // 2. kind 30023 links `image` tag to public Blossom URL when available, keeps origin URL when local-only,
    //    and never alters canonical article hash `x`
    const baseArticle = {
        url: 'https://example.substack.com/p/test-linking',
        title: 'Test Linking',
        featuredImage: coverOrigin,
        content: `Intro\n\n![Chart 1](${inlineOrigin})`,
        _contentIsMarkdown: true
    };
    const plainEv = await EventBuilder.buildArticleEvent(baseArticle, [], '1'.repeat(64));

    const publicArchivedEv = await EventBuilder.buildArticleEvent({
        ...baseArticle,
        mediaArchive: [
            { role: 'image', url: pubCoverBlossom, sha256: SAMPLE_SHA, mime: 'image/jpeg', sourceRef: coverOrigin },
            { role: 'image', url: localInlineBlossom, sha256: SAMPLE_SHA_2, mime: 'image/png', sourceRef: inlineOrigin }
        ]
    }, [], '1'.repeat(64));

    assert.deepEqual(
        publicArchivedEv.tags.find((t) => t[0] === 'image'),
        ['image', pubCoverBlossom],
        'header `image` tag switches to public Blossom URL when archived publicly'
    );
    assert.deepEqual(
        publicArchivedEv.tags.filter((t) => t[0] === 'x'),
        plainEv.tags.filter((t) => t[0] === 'x'),
        'canonical article hash `x` is untouched'
    );

    const localOnlyEv = await EventBuilder.buildArticleEvent({
        ...baseArticle,
        mediaArchive: [
            { role: 'image', url: `http://127.0.0.1:3000/${SAMPLE_SHA}.jpg`, sha256: SAMPLE_SHA, mime: 'image/jpeg', sourceRef: coverOrigin }
        ]
    }, [], '1'.repeat(64));
    assert.deepEqual(
        localOnlyEv.tags.find((t) => t[0] === 'image'),
        ['image', coverOrigin],
        'local-only Blossom cover never leaks loopback URL into `image` tag'
    );

    // 3. Relay reconstruction preserves `sourceRef` so `resolveArchivedImageUrls` works across devices
    const rebuilt = EventBuilder.reconstructArticleFromEvent({
        ...publicArchivedEv,
        id: '2'.repeat(64),
        sig: '3'.repeat(128)
    });
    const servers = [{ url: 'http://127.0.0.1:3000', enabled: true, scope: 'loopback' }];
    const resolvedHeader = resolveArchivedImageUrls(rebuilt.featuredImage, rebuilt, servers);
    assert.ok(resolvedHeader && resolvedHeader.urls[0] === pubCoverBlossom);
    const resolvedInline = resolveArchivedImageUrls(inlineOrigin, rebuilt, servers);
    assert.ok(resolvedInline && resolvedInline.urls[0] === `http://127.0.0.1:3000/${SAMPLE_SHA_2}.png`);
    assert.ok(findArchivedMediaForSource(rebuilt.mediaArchive, `xray-figure:${SAMPLE_SHA_2}`));

    // 4. collectArticleImages prefers data-xray-origin-src over hydrated Blossom src
    const hydratedHtml = `<p><img src="${localInlineBlossom}" data-xray-origin-src="${inlineOrigin}" alt="Chart 1" /></p>`;
    const collected = collectArticleImages(hydratedHtml, { isHtml: true });
    assert.equal(collected.length, 1);
    assert.equal(collected[0].ref, inlineOrigin);

    // 5. inlineDataSourceRef distinguishes different data: URLs deterministically
    const d1 = inlineDataSourceRef('data:image/png;base64,' + 'A'.repeat(400));
    const d2 = inlineDataSourceRef('data:image/png;base64,' + 'B'.repeat(400));
    assert.notEqual(d1, d2);
    assert.equal(d1, inlineDataSourceRef('data:image/png;base64,' + 'A'.repeat(400)));
});
