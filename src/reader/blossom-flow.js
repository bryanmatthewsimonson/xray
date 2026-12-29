// Blossom media & asset archiving flow — reader-side orchestration (Slices B.1–B.3).
//
// UX policy:
//   - Images and other small page assets (featured image, article images,
//     extracted PDF/EPUB figures, captured screenshots, source PDFs/EPUBs,
//     WebVTT transcripts) archive AUTOMATICALLY in the background (and finish
//     before Publish) whenever `blossomArchiving` is enabled and a Blossom
//     server is configured — zero modal nagging on text articles like Substack.
//   - Large streamable video/audio binaries are ONLY offered (in the toolbar
//     modal and publish review) when the capture itself IS a primary
//     video/audio capture (YouTube, TikTok, dedicated video hosts, direct
//     media files, or explicitly declared video/podcast captures) — never on
//     normal text articles that merely contain an embedded clip or audio player.
//
// Pure state machine + injectable `io` (mirroring ./transcribe-flow.js).

import {
    BLOSSOM_JOB_PREFIX,
    normalizeBlossomQuality,
    upsertMediaArchiveEntry,
    buildWebVttFromSegments,
    isPublicBlossomUrl,
    inlineDataSourceRef,
    formatBytes
} from '../shared/blossom.js';
import { mediaKeyForUrl, youtubeVideoId } from '../shared/media-key.js';
import { collectArticleImages } from '../shared/vision-notes.js';
import { bytesToBase64 } from '../shared/vision-image.js';
import { localBlockReason } from '../shared/companion-status.js';
import { confirmPublishWithoutMedia } from '../share/controls.js';
import { cleanProviderError, providerPhrase, isFetchableMediaUrl, transcribeSourceUrl } from './transcribe-flow.js';
import { openBlossomStartModal, openBlossomConfirmModal } from './blossom-modal.js';
import { renderBlossomPlayer } from './blossom-player.js';

export const BLOSSOM_JOB_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const BLOSSOM_POLL_INTERVAL_MS = 2500;
export const BLOSSOM_MAX_UNREACHABLE_POLLS = 5;

const DIRECT_VIDEO_EXT_RE = /\.(mp4|m4v|webm|mov)$/i;
const DIRECT_AUDIO_EXT_RE = /\.(mp3|m4a|aac|ogg|oga|opus|wav|flac)$/i;
const VIDEO_WATCH_HOST_RE = /(?:^|\.)(?:vimeo\.com|rumble\.com|odysee\.com|dailymotion\.com|bitchute\.com)$/i;

export function blossomJobRecordKey(mediaKey) {
    return BLOSSOM_JOB_PREFIX + String(mediaKey || '');
}

export function isBlossomRecordStale(record, now = Date.now()) {
    if (!record || typeof record !== 'object') return true;
    const started = Number(record.startedAt) || 0;
    return now - started > BLOSSOM_JOB_TTL_MS;
}

const STAGE_LABELS = {
    downloading: 'Downloading media',
    remuxing: 'Remuxing (faststart MP4)',
    hashing: 'Computing SHA-256',
    transcribing: 'Transcribing audio',
    aligning: 'Aligning timestamps',
    diarizing: 'Identifying speakers',
    uploading: 'Uploading to Blossom'
};

export function describeBlossomProgress(job) {
    if (!job || typeof job !== 'object') return 'Contacting companion service…';
    if (job.status === 'queued') {
        const pos = Number(job.queue_position);
        return pos > 0 ? `Queued behind ${pos} media job${pos === 1 ? '' : 's'}…` : 'Queued…';
    }
    if (job.status === 'awaiting_auth') return 'Prepared — confirming upload…';
    const label = STAGE_LABELS[job.stage] || 'Preparing media';
    if (job.progress == null) return `${label}…`;
    const pct = Math.round(Math.min(1, Math.max(0, Number(job.progress) || 0)) * 100);
    return `${label}… ${pct}%`;
}

export function buildMediaArchiveEntry(result, { server, deduped = false } = {}) {
    const r = result || {};
    const q = r.quality ? `${r.quality === 'max' ? 'original' : r.quality === 'audio' ? 'audio' : r.quality + 'p'}` : '';
    const container = r.faststart ? 'faststart MP4' : (r.ext ? String(r.ext).toUpperCase() : 'media');
    const alt = `Archived source ${r.quality === 'audio' ? 'audio' : 'video'}${q ? ` (${q} ${container})` : ''}`;
    const fallbacks = Array.isArray(r.fallbacks) ? r.fallbacks.filter(Boolean) : [];
    return {
        role: 'primary',
        url: r.url || null,
        fallbacks,
        server: r.server || (server && server.url) || null,
        scope: (server && server.scope) || null,
        sha256: String(r.sha256 || '').toLowerCase(),
        mime: r.mime || r.type || (r.quality === 'audio' ? 'audio/mp4' : 'video/mp4'),
        ext: r.ext || (r.quality === 'audio' ? 'm4a' : 'mp4'),
        size: Number.isFinite(Number(r.size)) ? Math.floor(Number(r.size)) : null,
        width: r.width || null,
        height: r.height || null,
        dim: r.dim || (r.width && r.height ? `${r.width}x${r.height}` : null),
        duration: r.duration != null ? Number(r.duration) : null,
        quality: r.quality || null,
        vcodec: r.vcodec || null,
        acodec: r.acodec || null,
        faststart: !!r.faststart,
        alt,
        deduped: !!deduped,
        archivedAt: Math.floor(Date.now() / 1000)
    };
}

/**
 * Pure two-phase Blossom archive state machine (testable with stub `io`).
 */
export async function runBlossomArchiveFlow({
    mediaUrl,
    mediaKey,
    quality = '720',
    server,
    mirrorServers = [],
    alsoTranscribe = false,
    transcribeProvider = null,
    captureId = null,
    io,
    confirmUpload
}) {
    const q = normalizeBlossomQuality(quality);
    const txWanted = Boolean(alsoTranscribe);
    const txProv = txWanted && transcribeProvider ? String(transcribeProvider) : null;
    const mirrors = Array.isArray(mirrorServers) ? mirrorServers.filter((m) => m && m.url && m.url !== server.url) : [];
    const key = blossomJobRecordKey(mediaKey);
    const report = (job) => { if (io && typeof io.onProgress === 'function') io.onProgress(job); };

    const pollUntil = async (jobId, stopStatuses) => {
        let unreachable = 0;
        for (;;) {
            const st = await io.status(jobId);
            if (!st || !st.ok) {
                if (st && st.unreachable && unreachable < BLOSSOM_MAX_UNREACHABLE_POLLS) {
                    unreachable++;
                    await io.sleep(BLOSSOM_POLL_INTERVAL_MS);
                    continue;
                }
                return { ok: false, error: (st && st.error) || 'Media status check failed' };
            }
            unreachable = 0;
            const job = st.job;
            report(job);
            if (job && stopStatuses.includes(job.status)) {
                return { ok: true, job };
            }
            await io.sleep(BLOSSOM_POLL_INTERVAL_MS);
        }
    };

    // 1. Check whether an in-flight prepared/running job already matches (quality + transcription choice).
    let jobId = null;
    const stored = await io.storageGet([key]);
    const rec = stored && stored[key];
    if (
        rec
        && !isBlossomRecordStale(rec)
        && rec.jobId
        && rec.quality === q
        && Boolean(rec.alsoTranscribe) === txWanted
        && (rec.transcribeProvider || null) === txProv
    ) {
        const probe = await io.status(rec.jobId);
        if (probe && probe.ok && probe.job) {
            if (probe.job.status === 'done' && probe.job.result && probe.job.result.sha256) {
                await io.storageRemove([key]);
                return {
                    ok: true,
                    deduped: false,
                    entry: buildMediaArchiveEntry(probe.job.result, { server }),
                    transcription: probe.job.result.transcription || null,
                    transcriptionError: probe.job.result.transcription_error || null,
                    mirrorErrors: probe.job.result.mirror_errors || []
                };
            }
            if (['queued', 'running', 'awaiting_auth'].includes(probe.job.status)) {
                jobId = rec.jobId;
                report(probe.job);
            }
        }
    }

    // 2. Start Phase A (prepare) if not resuming.
    if (!jobId) {
        const prepareArgs = { url: mediaUrl, quality: q };
        if (txWanted) {
            prepareArgs.alsoTranscribe = true;
            if (txProv) prepareArgs.provider = txProv;
        }
        const started = await io.prepare(prepareArgs);
        if (!started || !started.ok || !started.jobId) {
            return { ok: false, error: (started && started.error) || 'Could not start media prepare job' };
        }
        jobId = started.jobId;
        await io.storageSet({
            [key]: {
                jobId,
                quality: q,
                alsoTranscribe: txWanted,
                transcribeProvider: txProv,
                startedAt: Date.now()
            }
        });
    }

    // 3. Poll Phase A until awaiting_auth (or terminal).
    const phaseA = await pollUntil(jobId, ['awaiting_auth', 'done', 'failed', 'cancelled']);
    if (!phaseA.ok) return phaseA;
    const jobA = phaseA.job;
    if (jobA.status === 'failed') {
        await io.storageRemove([key]);
        return { ok: false, error: cleanProviderError(jobA.error) || 'Media preparation failed' };
    }
    if (jobA.status === 'cancelled') {
        await io.storageRemove([key]);
        return { ok: false, cancelled: true, error: 'Media archiving cancelled' };
    }
    if (jobA.status === 'done' && jobA.result) {
        await io.storageRemove([key]);
        return {
            ok: true,
            deduped: false,
            entry: buildMediaArchiveEntry(jobA.result, { server }),
            transcription: jobA.result.transcription || null,
            transcriptionError: jobA.result.transcription_error || null,
            mirrorErrors: jobA.result.mirror_errors || []
        };
    }

    const prepared = jobA.prepared;
    if (!prepared || !prepared.sha256) {
        await io.storageRemove([key]);
        return { ok: false, error: 'Companion prepared job returned no sha256 metadata' };
    }

    // 4. BUD-01 HEAD dedupe: skip upload ONLY when primary (and no mirrors selected)
    //    already pins this hash.
    try {
        const head = await io.head({
            serverUrl: server.url,
            sha256: prepared.sha256,
            ext: prepared.ext || '',
            allowLan: !!server.allowLan
        });
        if (head && head.ok && head.exists && mirrors.length === 0) {
            await io.cancel(jobId).catch(() => {});
            await io.storageRemove([key]);
            return {
                ok: true,
                deduped: true,
                entry: buildMediaArchiveEntry({ ...prepared, url: head.url, server: server.url }, { server, deduped: true }),
                transcription: prepared.transcription || null,
                transcriptionError: prepared.transcription_error || null,
                mirrorErrors: []
            };
        }
    } catch (_) { /* best-effort dedupe; proceed to normal upload */ }

    // 5. Explicit user confirmation showing exact prepared size, codecs, and server disclosure.
    const approved = typeof confirmUpload === 'function'
        ? await confirmUpload({ prepared, server, mirrorServers: mirrors })
        : true;
    if (!approved) {
        await io.cancel(jobId).catch(() => {});
        await io.storageRemove([key]);
        return {
            ok: false,
            cancelled: true,
            transcription: prepared.transcription || null,
            transcriptionError: prepared.transcription_error || null
        };
    }

    // 6. Phase B: sign BUD-02 kind-24242 in worker/tab and stream upload from companion.
    const uploadArgs = {
        jobId,
        serverUrl: server.url,
        allowLan: !!server.allowLan,
        sha256: prepared.sha256,
        captureId
    };
    if (mirrors.length > 0) {
        uploadArgs.mirrorServers = mirrors.map((m) => ({ url: m.url, allowLan: !!m.allowLan }));
    }
    const up = await io.upload(uploadArgs);
    if (!up || !up.ok) {
        return { ok: false, error: (up && up.error) || 'Could not start Blossom upload' };
    }

    const phaseB = await pollUntil(jobId, ['done', 'failed', 'cancelled']);
    if (!phaseB.ok) return phaseB;
    const jobB = phaseB.job;
    await io.storageRemove([key]);
    if (jobB.status === 'done' && jobB.result) {
        return {
            ok: true,
            deduped: false,
            entry: buildMediaArchiveEntry(jobB.result, { server }),
            transcription: jobB.result.transcription || prepared.transcription || null,
            transcriptionError: jobB.result.transcription_error || prepared.transcription_error || null,
            mirrorErrors: jobB.result.mirror_errors || []
        };
    }
    if (jobB.status === 'cancelled') return { ok: false, cancelled: true };
    return { ok: false, error: cleanProviderError(jobB.error) || 'Blossom upload failed' };
}

/** Concrete chrome.* IO adapter for extension pages. */
export function chromeBlossomIo(chromeApi, onProgress, reviewed = null) {
    const send = (msg) => new Promise((resolve) => {
        try {
            chromeApi.runtime.sendMessage(msg, (resp) => {
                const err = chromeApi.runtime.lastError;
                if (err) resolve({ ok: false, error: err.message });
                else resolve(resp || { ok: false, error: 'No response from background worker' });
            });
        } catch (err) {
            resolve({ ok: false, error: (err && err.message) || String(err) });
        }
    });
    const area = chromeApi.storage && chromeApi.storage.local;
    return {
        prepare: ({ url, quality, alsoTranscribe, provider }) =>
            send({ type: 'xray:blossom:prepare', url, quality, alsoTranscribe: !!alsoTranscribe, provider }),
        status: (jobId) => send({ type: 'xray:blossom:status', jobId }),
        head: ({ serverUrl, sha256, ext, allowLan }) =>
            send({ type: 'xray:blossom:head', serverUrl, sha256, ext, allowLan }),
        upload: ({ jobId, serverUrl, allowLan, sha256, captureId, mirrorServers }) =>
            send({ type: 'xray:blossom:upload', reviewed, jobId, serverUrl, allowLan, sha256, captureId, mirrorServers }),
        cancel: (jobId) => send({ type: 'xray:blossom:cancel', jobId }),
        uploadBlob: (payload) => send({ type: 'xray:blossom:uploadBlob', ...payload, reviewed }),
        storageGet: (keys) => new Promise((resolve) => {
            if (!area) { resolve({}); return; }
            area.get(keys, (res) => resolve(res || {}));
        }),
        storageSet: (obj) => new Promise((resolve) => {
            if (!area) { resolve(); return; }
            area.set(obj, () => resolve());
        }),
        storageRemove: (keys) => new Promise((resolve) => {
            if (!area) { resolve(); return; }
            area.remove(keys, () => resolve());
        }),
        sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
        onProgress
    };
}

/**
 * True ONLY when `article` itself IS a primary streamable video or audio
 * capture (YouTube, TikTok, dedicated video hosts, direct audio/video file
 * URLs, or explicitly declared video/podcast captures).
 *
 * Deliberately excludes normal text articles (such as Substack essays or
 * news posts) that merely contain an audio read-aloud player or an embedded
 * clip in `mediaHints` — those should never pop up a video-archiving modal.
 */
export function isBlossomArchivableArticle(article) {
    if (!article || !article.url || !isFetchableMediaUrl(article.url)) return false;
    if (article.platform === 'youtube' || !!youtubeVideoId(article.url)) return true;
    if (article.platform === 'tiktok') return true;
    if (article.contentType === 'video' || article.contentType === 'audio') return true;
    if (article.media === 'video' || article.media === 'podcast') return true;
    if (article.podcast && Object.keys(article.podcast).length > 0) return true;
    try {
        const parsed = new URL(article.url);
        if (VIDEO_WATCH_HOST_RE.test(parsed.hostname)) return true;
        const path = parsed.pathname || '';
        if (DIRECT_VIDEO_EXT_RE.test(path) || DIRECT_AUDIO_EXT_RE.test(path)) return true;
    } catch (_) { /* ignore */ }
    return false;
}

/** True when a primary media capture is audio-only (podcast or direct audio file). */
export function isAudioPrimaryCapture(article) {
    if (!article) return false;
    if (article.media === 'podcast' || article.contentType === 'audio') return true;
    if (article.podcast && Object.keys(article.podcast).length > 0 && article.media !== 'video' && article.contentType !== 'video') {
        return true;
    }
    try {
        const path = new URL(String(article.url || '')).pathname || '';
        if (DIRECT_AUDIO_EXT_RE.test(path)) return true;
    } catch (_) { /* ignore */ }
    return false;
}

/** Return the primary archived media entry on `article`, or null. */
export function primaryMediaArchiveOf(article) {
    if (!article || !Array.isArray(article.mediaArchive)) return null;
    return article.mediaArchive.find((e) => e && (e.role || 'primary') === 'primary' && e.sha256) || null;
}

/**
 * Collect small page assets eligible for direct SW Blossom archiving
 * (WebVTT transcript, screenshot, source PDF/EPUB, featured image, extracted
 * figures, and inline article images).
 */
export function collectDirectCandidates(state) {
    const a = (state && state.article) || {};
    const body = (state && state.htmlDraft) || a.content || a.markdown || '';
    const isHtml = Boolean((state && state.htmlDraft) || a.content);
    const seenImg = new Set();
    const images = [];
    const pushImg = (img) => {
        if (!img || !img.ref) return;
        const ref = String(img.ref).trim();
        if (!ref || seenImg.has(ref)) return;
        if (ref.startsWith('data:')) {
            if (ref.length <= 300 || /^data:image\/svg\+xml/i.test(ref)) return;
        } else if (!ref.startsWith('xray-figure:') && !/^https?:\/\//i.test(ref)) {
            return;
        }
        seenImg.add(ref);
        images.push({ ref, alt: img.alt || '', captionText: img.captionText || '' });
    };

    // Include hero/featured image on non-video articles (e.g. Substack cover art).
    if (a.featuredImage && /^https?:\/\//i.test(a.featuredImage) && !isBlossomArchivableArticle(a)) {
        pushImg({ ref: a.featuredImage, alt: a.title ? `Featured image: ${a.title}` : 'Featured image' });
    }
    try {
        for (const img of collectArticleImages(body, { isHtml })) pushImg(img);
    } catch (_) { /* keep featured image if any */ }

    const hasSourceDoc = Boolean(a.extraction && a.extraction.source_hash);
    const sourceDocLabel = a.extraction && a.extraction.source_format === 'epub'
        ? 'Original source EPUB'
        : 'Original source PDF / document';
    return {
        hasTranscriptVtt: Boolean(a.transcription && Array.isArray(a.transcription.segments) && a.transcription.segments.length > 0),
        hasScreenshot: Boolean(a.evidence && typeof a.evidence.screenshot === 'string' && a.evidence.screenshot.startsWith('data:')),
        hasSourceDoc,
        sourceDocLabel,
        images
    };
}

/**
 * Build the list of direct small-asset upload jobs for `article`, skipping
 * anything already archived in `article.mediaArchive` when `skipArchived` is true.
 */
export function buildPendingDirectAssetJobs(state, {
    skipArchived = true,
    includeImages = true,
    includeScreenshot = true,
    includeSourceDoc = true,
    includeTranscriptVtt = true,
    explicitImages = null
} = {}) {
    const a = (state && state.article) || {};
    const existing = Array.isArray(a.mediaArchive) ? a.mediaArchive.filter((e) => e && e.sha256) : [];
    const hasRole = (role) => existing.some((e) => (e.role || 'primary') === role);
    const archivedRefs = new Set(existing.map((e) => e.sourceRef).filter(Boolean));

    const cand = collectDirectCandidates(state);
    const jobs = [];

    if (includeTranscriptVtt && cand.hasTranscriptVtt && (!skipArchived || !hasRole('transcript'))) {
        const vttText = buildWebVttFromSegments(a.transcription.segments);
        if (vttText) {
            jobs.push({
                label: 'transcript WebVTT',
                payload: { kind: 'transcript-vtt', text: vttText, role: 'transcript', alt: 'Diarized transcript (WebVTT)' }
            });
        }
    }
    if (includeScreenshot && cand.hasScreenshot && (!skipArchived || !hasRole('screenshot'))) {
        jobs.push({
            label: 'screenshot',
            payload: { kind: 'screenshot', dataUrl: a.evidence.screenshot, role: 'screenshot', alt: 'Captured page screenshot' }
        });
    }
    if (includeSourceDoc && cand.hasSourceDoc && (!skipArchived || !hasRole('source-doc'))) {
        jobs.push({
            label: 'source document',
            payload: {
                kind: 'source-doc',
                hash: a.extraction.source_hash,
                role: 'source-doc',
                alt: `Source ${a.extraction.source_format || 'document'}`
            }
        });
    }
    const imgs = explicitImages != null ? explicitImages : (includeImages ? cand.images : []);
    for (const img of imgs) {
        if (!img || !img.ref) continue;
        const sourceRef = img.ref.startsWith('data:') ? inlineDataSourceRef(img.ref) : img.ref;
        if (skipArchived && archivedRefs.has(sourceRef)) continue;
        if (img.ref.startsWith('xray-figure:')) {
            const hash = img.ref.slice('xray-figure:'.length);
            jobs.push({
                label: img.alt || 'figure',
                payload: { kind: 'figure', hash, role: 'figure', alt: img.alt || img.captionText || 'Extracted figure', sourceRef }
            });
        } else if (img.ref.startsWith('data:')) {
            jobs.push({
                label: img.alt || 'inline image',
                payload: { kind: 'screenshot', dataUrl: img.ref, role: 'image', alt: img.alt || 'Embedded image', sourceRef }
            });
        } else if (/^https?:\/\//i.test(img.ref)) {
            jobs.push({
                label: img.alt || 'image',
                payload: { kind: 'image-url', url: img.ref, role: 'image', alt: img.alt || img.captionText || 'Article image', sourceRef }
            });
        }
    }
    return jobs;
}

async function persistSessionArticle(chromeApi, captureId, article) {
    if (!captureId || !article || !chromeApi || !chromeApi.storage) return;
    const area = chromeApi.storage.session || chromeApi.storage.local;
    if (!area) return;
    const skey = 'xray:article:' + captureId;
    try {
        const rec = await new Promise((r) => area.get([skey], (res) => r(res && res[skey])));
        if (rec && typeof rec === 'object' && rec.article) {
            await new Promise((r) => area.set({ [skey]: { ...rec, article, transcribe: false } }, () => r()));
        }
    } catch (_) { /* best-effort; ArchiveCache holds the durable copy */ }
}

/**
 * Wire the reader's "📦 Archive…" button, automatic background small-asset
 * archiving, embedded playable media player, and pre-publish hook (for
 * primary video/audio captures only).
 */
export function createReaderBlossomController({
    chromeApi,
    getState,
    saveArchivedArticle,
    adoptTranscript = null,
    isTranscribeRunning = null,
    setTranscribeBanner = null,
    clearTranscribeBanner = null,
    onTranscribeAdopted = null,
    openStartModal = openBlossomStartModal,
    confirmWithoutMedia = confirmPublishWithoutMedia,
    toast,
    buttonEl
}) {
    let _cfg = { enabled: false, servers: [], quality: '720' };
    let _busy = false;
    let _autoArchivePromise = null;

    const sendMsg = (msg) => new Promise((resolve) => {
        try {
            chromeApi.runtime.sendMessage(msg, (r) => resolve(r || {}));
        } catch (_) { resolve({}); }
    });

    const renderPlayer = () => {
        if (typeof document === 'undefined') return;
        const host = document.getElementById('xr-blossom-player-host');
        if (!host) return;
        const st = getState();
        const bodyEl = document.querySelector('.xr-article__body');
        renderBlossomPlayer(host, st && st.article, _cfg.servers, { bodyEl });
    };

    const refreshButtonLabel = () => {
        if (!buttonEl) return;
        const st = getState();
        const art = st && st.article;
        const archive = art && Array.isArray(art.mediaArchive) ? art.mediaArchive.filter((e) => e && e.sha256) : [];
        const existing = primaryMediaArchiveOf(art);
        if (existing) {
            const suffix = archive.length > 1 ? ` +${archive.length - 1}` : '';
            buttonEl.textContent = `📦 Archived (${existing.dim || existing.quality || 'Blossom'}${suffix})`;
            buttonEl.title = `Archived to Blossom (${existing.sha256.slice(0, 12)}…) — click to archive more assets or re-archive`;
        } else if (archive.length > 0) {
            buttonEl.textContent = `📦 Archived (${archive.length})`;
            buttonEl.title = `${archive.length} Blossom asset${archive.length === 1 ? '' : 's'} archived — click to attach local files or manage assets`;
        } else if (isBlossomArchivableArticle(art)) {
            buttonEl.textContent = isAudioPrimaryCapture(art) ? '📦 Archive audio…' : '📦 Archive video…';
            buttonEl.title = 'Archive video/audio and page assets to NOSTR Blossom (BUD-01/02)';
        } else {
            buttonEl.textContent = '📦 Archive assets…';
            buttonEl.title = 'Images & small media archive automatically; click to attach local files';
        }
    };

    const loadConfig = async () => {
        const resp = await sendMsg({ type: 'xray:blossom:config' });
        _cfg = {
            enabled: !!resp.enabled,
            servers: Array.isArray(resp.servers) ? resp.servers : [],
            quality: normalizeBlossomQuality(resp.quality)
        };
        return _cfg;
    };

    const loadTranscribeInfo = async (art) => {
        const txCfg = await sendMsg({ type: 'xray:transcribe:config' });
        let localBlocked = '';
        let envProviders = {};
        try {
            const probe = await Promise.race([
                sendMsg({ type: 'xray:transcribe:ping' }),
                new Promise((resolve) => setTimeout(() => resolve(null), 1500))
            ]);
            if (probe && probe.ok && probe.health) {
                localBlocked = localBlockReason(probe.health);
                envProviders = probe.health.providers || {};
            }
        } catch (_) { /* best-effort only */ }
        const segs = art && art.transcription && Array.isArray(art.transcription.segments)
            ? art.transcription.segments.length : 0;
        const speakers = art && art.transcript_meta && art.transcript_meta.speaker_count
            ? art.transcript_meta.speaker_count : 0;
        return {
            enabled: Boolean(txCfg && txCfg.enabled),
            directEnabled: Boolean(txCfg && txCfg.direct && txCfg.direct.enabled),
            defaultEngine: (txCfg && txCfg.engine) || null,
            keys: (txCfg && txCfg.keys) || {},
            localBlocked,
            envProviders,
            alreadyTranscribed: segs > 0,
            segmentCount: segs,
            speakerCount: speakers,
            onOpenSettings: () => {
                try { chromeApi.runtime.openOptionsPage(); } catch (_) { /* ignore */ }
            }
        };
    };

    /**
     * Silently auto-archive any unarchived small page assets (images, figures,
     * screenshots, source PDF/EPUB, WebVTT transcript) to the primary enabled
     * Blossom server. Safe to call on capture open and again right before Publish
     * (idempotent; skips already-archived assets).
     */
    const autoArchiveSmallAssets = async (reviewed = null) => {
        if (_autoArchivePromise) return _autoArchivePromise;
        const run = (async () => {
            const st = getState();
            if (!st || st.readOnlyOpen || !st.article) return { uploaded: 0 };
            const cfg = await loadConfig();
            const activeServers = cfg.servers.filter((s) => s && s.enabled !== false);
            if (!cfg.enabled || activeServers.length === 0) return { uploaded: 0 };

            const jobs = buildPendingDirectAssetJobs(st, { skipArchived: true });
            if (jobs.length === 0) return { uploaded: 0 };

            const io = chromeBlossomIo(chromeApi, () => {}, reviewed);
            const targetServers = [activeServers[0]];
            let uploaded = 0;

            for (let i = 0; i < jobs.length; i++) {
                const job = jobs[i];
                if (buttonEl && !_busy) {
                    buttonEl.textContent = `⏳ Archiving ${i + 1}/${jobs.length}…`;
                }
                const resp = await io.uploadBlob({
                    ...job.payload,
                    servers: targetServers,
                    captureId: st.id || null
                });
                if (resp && resp.ok && resp.entry) {
                    uploaded++;
                    st.article.mediaArchive = upsertMediaArchiveEntry(st.article.mediaArchive, resp.entry);
                    if (resp.entry.role === 'screenshot' && isPublicBlossomUrl(resp.entry.url)) {
                        st.article.evidence = { ...(st.article.evidence || {}), screenshotUrl: resp.entry.url };
                    }
                }
            }

            if (uploaded > 0) {
                await saveArchivedArticle(st.article);
                await persistSessionArticle(chromeApi, st.id, st.article);
                renderPlayer();
            }
            if (!_busy) refreshButtonLabel();
            return { uploaded };
        })();

        _autoArchivePromise = run.finally(() => { _autoArchivePromise = null; });
        return _autoArchivePromise;
    };

    const executeArchive = async (choice, { publishing = false, reviewed = null } = {}) => {
        const st = getState();
        if (!st || !st.article) return { ok: false, error: 'No article loaded' };
        const {
            server,
            mirrorServers = [],
            archiveMedia = true,
            quality = _cfg.quality,
            alsoTranscribe = false,
            transcribeProvider = null,
            direct = {}
        } = choice || {};

        if (alsoTranscribe && typeof isTranscribeRunning === 'function' && isTranscribeRunning()) {
            toast('A standalone transcription is already running for this capture — wait for it to finish.', 'error', 6000);
            return { ok: false, error: 'Transcription already running' };
        }

        // Let any background small-asset upload settle before mutating mediaArchive.
        if (_autoArchivePromise) {
            try { await _autoArchivePromise; } catch (_) { /* ignore */ }
        }

        const targetServers = [server, ...mirrorServers].filter((s) => s && s.url);
        _busy = true;
        if (buttonEl) buttonEl.disabled = true;

        const txBtn = alsoTranscribe && typeof document !== 'undefined' ? document.getElementById('xr-transcribe') : null;
        const txCaret = alsoTranscribe && typeof document !== 'undefined' ? document.getElementById('xr-transcribe-engine') : null;
        const txBtnOrigLabel = txBtn ? txBtn.textContent : '';
        if (txBtn) { txBtn.disabled = true; txBtn.textContent = '🎙 Transcribing…'; }
        if (txCaret) txCaret.disabled = true;

        const io = chromeBlossomIo(chromeApi, (job) => {
            const label = describeBlossomProgress(job);
            if (buttonEl) buttonEl.textContent = `⏳ ${label}`;
            if (alsoTranscribe && typeof setTranscribeBanner === 'function') {
                const prov = (job && job.transcribe_provider) || transcribeProvider;
                setTranscribeBanner(`Archive + Transcribe (${providerPhrase(prov)}) — ${label}`);
            }
        }, reviewed);

        let mediaRes = null;
        let uploadedDirect = 0;
        let failedDirect = 0;
        let lastDirectError = '';
        let adoptedTxSummary = '';

        try {
            // 1. Companion two-phase streamable media archive (if selected on a primary media capture).
            if (archiveMedia && isBlossomArchivableArticle(st.article)) {
                if (buttonEl) buttonEl.textContent = '⏳ Preparing media…';
                if (alsoTranscribe && typeof setTranscribeBanner === 'function') {
                    setTranscribeBanner(`Archive + Transcribe (${providerPhrase(transcribeProvider)}) — downloading media…`);
                }
                const sourceUrl = transcribeSourceUrl(st.article) || st.article.url;
                const mediaKey = await mediaKeyForUrl(sourceUrl);
                mediaRes = await runBlossomArchiveFlow({
                    mediaUrl: sourceUrl,
                    mediaKey,
                    quality,
                    server,
                    mirrorServers,
                    alsoTranscribe,
                    transcribeProvider,
                    captureId: st.id || null,
                    io,
                    confirmUpload: openBlossomConfirmModal
                });

                if (alsoTranscribe && typeof clearTranscribeBanner === 'function') {
                    clearTranscribeBanner();
                }

                if (mediaRes && mediaRes.ok && mediaRes.entry) {
                    st.article.mediaArchive = upsertMediaArchiveEntry(st.article.mediaArchive, mediaRes.entry);
                }

                if (alsoTranscribe && mediaRes && mediaRes.transcription && typeof adoptTranscript === 'function') {
                    try {
                        await adoptTranscript(mediaRes.transcription);
                        if (typeof onTranscribeAdopted === 'function') onTranscribeAdopted();
                        const meta = mediaRes.transcription.model_info || {};
                        const segs = Array.isArray(mediaRes.transcription.segments) ? mediaRes.transcription.segments.length : 0;
                        const spk = st.article.transcript_meta ? st.article.transcript_meta.speaker_count : 0;
                        adoptedTxSummary = ` + transcribed ${providerPhrase(meta.provider)} (${segs} segments${spk ? `, ${spk} speaker(s)` : ''})`;
                    } catch (err) {
                        toast(`Transcript ready, but could not auto-adopt: ${(err && err.message) || err}`, 'info', 7000);
                    }
                } else if (alsoTranscribe && mediaRes && mediaRes.transcriptionError) {
                    toast(`Combined transcription skipped: ${cleanProviderError(mediaRes.transcriptionError)}`, 'info', 7000);
                }

                if (!mediaRes.ok) {
                    if (mediaRes.cancelled) {
                        toast(adoptedTxSummary
                            ? `Upload cancelled (temp file cleaned up); transcript adopted${adoptedTxSummary.slice(2)}.`
                            : 'Blossom archive cancelled (temp file cleaned up).', 'info', 5000);
                    } else if (!publishing) {
                        toast(`Could not archive the media file. ${mediaRes.error}`, 'error', 7000);
                    }
                    if (adoptedTxSummary) await persistSessionArticle(chromeApi, st.id, st.article);
                    return mediaRes;
                }
                if (Array.isArray(mediaRes.mirrorErrors) && mediaRes.mirrorErrors.length > 0) {
                    toast(`Primary upload succeeded, but ${mediaRes.mirrorErrors.length} mirror(s) failed: ${mediaRes.mirrorErrors[0].error}`, 'info', 7000);
                }
            }

            // 2. Direct SW asset uploads (Slice B.3 + B.2 WebVTT transcript sidecar + local files).
            const directJobs = buildPendingDirectAssetJobs(st, {
                skipArchived: false,
                includeTranscriptVtt: Boolean(direct.transcriptVtt),
                includeScreenshot: Boolean(direct.screenshot),
                includeSourceDoc: Boolean(direct.sourceDoc),
                includeImages: Array.isArray(direct.images) && direct.images.length > 0,
                explicitImages: Array.isArray(direct.images) ? direct.images : []
            });
            for (const file of (direct.files || [])) {
                if (!file) continue;
                const buf = await file.arrayBuffer();
                directJobs.push({
                    label: file.name || 'file',
                    payload: {
                        kind: 'file',
                        base64: bytesToBase64(new Uint8Array(buf)),
                        mime: file.type || 'application/octet-stream',
                        role: 'attachment',
                        alt: file.name || 'Attached file'
                    }
                });
            }

            for (let i = 0; i < directJobs.length; i++) {
                const job = directJobs[i];
                if (buttonEl) buttonEl.textContent = `⏳ Uploading ${i + 1}/${directJobs.length}: ${job.label}…`;
                const resp = await io.uploadBlob({
                    ...job.payload,
                    servers: targetServers,
                    captureId: st.id || null
                });
                if (resp && resp.ok && resp.entry) {
                    uploadedDirect++;
                    st.article.mediaArchive = upsertMediaArchiveEntry(st.article.mediaArchive, resp.entry);
                    if (resp.entry.role === 'screenshot' && isPublicBlossomUrl(resp.entry.url)) {
                        st.article.evidence = { ...(st.article.evidence || {}), screenshotUrl: resp.entry.url };
                    }
                } else {
                    failedDirect++;
                    lastDirectError = (resp && resp.error) || `Failed to upload ${job.label}`;
                }
            }

            if (mediaRes || uploadedDirect > 0) {
                await saveArchivedArticle(st.article);
                await persistSessionArticle(chromeApi, st.id, st.article);
                renderPlayer();
            }

            if (mediaRes && mediaRes.ok) {
                const extra = uploadedDirect > 0 ? ` + ${uploadedDirect} asset${uploadedDirect === 1 ? '' : 's'}` : '';
                const note = mediaRes.deduped
                    ? `Already pinned on Blossom (${mediaRes.entry.sha256.slice(0, 12)}…)${extra}${adoptedTxSummary}.`
                    : `Archived to Blossom: ${formatBytes(mediaRes.entry.size)} · ${mediaRes.entry.dim || mediaRes.entry.quality} · ${mediaRes.entry.sha256.slice(0, 12)}…${extra}${adoptedTxSummary}`;
                toast(note, 'success', 7000);
            } else if (uploadedDirect > 0 && failedDirect === 0) {
                toast(`Archived ${uploadedDirect} asset${uploadedDirect === 1 ? '' : 's'} to Blossom.`, 'success', 5500);
            } else if (uploadedDirect > 0 && failedDirect > 0) {
                toast(`Archived ${uploadedDirect} asset(s); ${failedDirect} failed (${lastDirectError}).`, 'info', 7000);
            } else if (failedDirect > 0) {
                toast(`Blossom asset upload failed: ${lastDirectError}`, 'error', 7000);
                return { ok: false, error: lastDirectError };
            }

            return { ok: true, entry: mediaRes ? mediaRes.entry : null, uploadedDirect };
        } finally {
            _busy = false;
            if (alsoTranscribe && typeof clearTranscribeBanner === 'function') clearTranscribeBanner();
            if (txBtn) { txBtn.disabled = false; txBtn.textContent = txBtnOrigLabel; }
            if (txCaret) txCaret.disabled = false;
            if (buttonEl) buttonEl.disabled = false;
            refreshButtonLabel();
        }
    };

    const setup = async () => {
        const cfg = await loadConfig();
        renderPlayer();

        if (!buttonEl) return;
        const st = getState();
        if (!st || st.readOnlyOpen || !cfg.enabled) {
            buttonEl.hidden = true;
            return;
        }
        buttonEl.hidden = false;
        buttonEl.disabled = false;
        refreshButtonLabel();

        // Automatically archive images & small page assets in the background
        // whenever Blossom archiving is enabled and a server is configured.
        const activeServers = cfg.servers.filter((s) => s && s.enabled !== false);
        if (activeServers.length > 0) {
            autoArchiveSmallAssets().catch(() => {});
        }

        buttonEl.onclick = async () => {
            if (_busy) return;
            const latest = await loadConfig();
            if (!latest.enabled) { buttonEl.hidden = true; return; }
            const curState = getState();
            const art = curState && curState.article;
            const hasStreamable = isBlossomArchivableArticle(art);
            const transcribeInfo = hasStreamable ? await loadTranscribeInfo(art) : null;
            const archive = art && Array.isArray(art.mediaArchive) ? art.mediaArchive.filter((e) => e && e.sha256) : [];
            const choice = await openStartModal({
                article: art,
                servers: latest.servers,
                defaultQuality: isAudioPrimaryCapture(art) ? 'audio' : latest.quality,
                existingArchive: primaryMediaArchiveOf(art),
                existingCount: archive.length,
                hasStreamable,
                canTranscribe: Boolean(transcribeInfo && (transcribeInfo.enabled || transcribeInfo.directEnabled)),
                transcribeInfo,
                directCandidates: collectDirectCandidates(curState),
                mode: 'archive'
            });
            if (choice && choice.action === 'archive') {
                await executeArchive(choice);
            }
        };
    };

    // Offer an optional file download in the release review. Checking the
    // configuration reads storage only, even when the companion is offline.
    const publishMediaType = async () => {
        const st = getState();
        if (!st || st.readOnlyOpen || !isBlossomArchivableArticle(st.article)
                || primaryMediaArchiveOf(st.article)) return null;
        const cfg = await loadConfig();
        if (!cfg.enabled || !cfg.servers.some(s => s && s.url && s.enabled !== false)) return null;
        return isAudioPrimaryCapture(st.article) ? 'audio' : 'video';
    };

    const maybeArchiveBeforePublish = async ({ archiveMedia = false, reviewed = null } = {}) => {
        const st = getState();
        if (!st || st.readOnlyOpen || !st.article) return true;

        // Captions and small assets go straight to Blossom. A missing video
        // file is never a request to download it or regenerate a transcript.
        try { await autoArchiveSmallAssets(reviewed); } catch (_) { /* best-effort; never block publish */ }
        if (!archiveMedia || !isBlossomArchivableArticle(st.article) || primaryMediaArchiveOf(st.article)) return true;

        const cfg = await loadConfig();
        const activeServers = cfg.servers.filter(s => s && s.url && s.enabled !== false);
        if (!cfg.enabled || activeServers.length === 0) {
            return confirmWithoutMedia('No Blossom server is enabled.');
        }

        const choice = await openStartModal({
            article: st.article,
            servers: activeServers,
            defaultQuality: isAudioPrimaryCapture(st.article) ? 'audio' : cfg.quality,
            existingArchive: null,
            hasStreamable: true,
            mode: 'publish'
        });
        if (!choice) return false;
        if (choice.action === 'skip') return true;
        const res = await executeArchive(choice, { publishing: true, reviewed });
        if (res.cancelled) return false;
        return res.ok || confirmWithoutMedia(res.error);
    };

    return { setup, publishMediaType, maybeArchiveBeforePublish, refreshButtonLabel, renderPlayer, autoArchiveSmallAssets };
}
