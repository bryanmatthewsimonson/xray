// Blossom media & asset archiving flow — reader-side orchestration (Slices B.1–B.3).
//
// Pure state machine + injectable `io` (mirroring ./transcribe-flow.js):
//   - Persists job handle under `xray:blossom:job:<mediaKey>` scoped by
//     (quality, alsoTranscribe, transcribeProvider) so closing/reloading the
//     reader resumes matching runs without hijacking archive-only jobs.
//   - Integrates directly with X-Ray's existing Transcription system: honors
//     configured engines & API keys, drives the Reader transcription banner
//     while combined transcription runs, locks the standalone Transcribe button
//     to prevent duplicate parallel runs, adopts diarized transcripts in the
//     proper order (preserving mediaArchive), refreshes Speakers / Claim Drafts
//     / Transcribe tooltip, and updates the session record for F5 reload safety.
//   - Supports B.3 direct SW asset archiving (screenshots, PDF/EPUB source docs,
//     extracted figures, article images, WebVTT transcript sidecars, local files)
//     on ANY capture with zero companion needed.
//   - Renders the embedded playable `<video>`/`<audio>` player via
//     `./blossom-player.js` outside `.xr-article__body`.

import {
    BLOSSOM_JOB_PREFIX,
    normalizeBlossomQuality,
    upsertMediaArchiveEntry,
    buildWebVttFromSegments,
    isPublicBlossomUrl,
    formatBytes
} from '../shared/blossom.js';
import { mediaKeyForUrl, youtubeVideoId } from '../shared/media-key.js';
import { collectArticleImages } from '../shared/vision-notes.js';
import { bytesToBase64 } from '../shared/vision-image.js';
import { localBlockedByHealth } from '../shared/companion-status.js';
import { cleanProviderError, providerPhrase, hasMediaSignal, transcribeSourceUrl } from './transcribe-flow.js';
import { openBlossomStartModal, openBlossomConfirmModal } from './blossom-modal.js';
import { renderBlossomPlayer } from './blossom-player.js';

export const BLOSSOM_JOB_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const BLOSSOM_POLL_INTERVAL_MS = 2500;
export const BLOSSOM_MAX_UNREACHABLE_POLLS = 5;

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
export function chromeBlossomIo(chromeApi, onProgress) {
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
            send({ type: 'xray:blossom:upload', jobId, serverUrl, allowLan, sha256, captureId, mirrorServers }),
        cancel: (jobId) => send({ type: 'xray:blossom:cancel', jobId }),
        uploadBlob: (payload) => send({ type: 'xray:blossom:uploadBlob', ...payload }),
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

/** True when `article` carries streamable video/audio the companion can download. */
export function isBlossomArchivableArticle(article) {
    if (!article || !article.url) return false;
    return article.platform === 'youtube' || !!youtubeVideoId(article.url) || hasMediaSignal(article);
}

/** Return the primary archived media entry on `article`, or null. */
export function primaryMediaArchiveOf(article) {
    if (!article || !Array.isArray(article.mediaArchive)) return null;
    return article.mediaArchive.find((e) => e && (e.role || 'primary') === 'primary' && e.sha256) || null;
}

function collectDirectCandidates(state) {
    const a = (state && state.article) || {};
    const body = (state && state.htmlDraft) || a.content || a.markdown || '';
    const isHtml = Boolean((state && state.htmlDraft) || a.content);
    let images = [];
    try {
        images = collectArticleImages(body, { isHtml }).filter((img) => {
            if (!img || !img.ref) return false;
            if (img.ref.startsWith('data:')) return img.ref.length > 300;
            return img.ref.startsWith('xray-figure:') || /^https?:\/\//i.test(img.ref);
        });
    } catch (_) { images = []; }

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
 * Wire the reader's "📦 Archive…" button, embedded playable media player, and
 * optional pre-publish prompt (keeping reader/index.js tiny under rule 5).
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
    toast,
    buttonEl
}) {
    let _cfg = { enabled: false, servers: [], quality: '720' };
    let _busy = false;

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
            buttonEl.title = `${archive.length} Blossom asset${archive.length === 1 ? '' : 's'} attached — click to archive more`;
        } else if (isBlossomArchivableArticle(art)) {
            buttonEl.textContent = '📦 Archive media…';
            buttonEl.title = 'Archive video/audio and page assets to NOSTR Blossom (BUD-01/02)';
        } else {
            buttonEl.textContent = '📦 Archive assets…';
            buttonEl.title = 'Archive page images, PDF/EPUB, screenshot, or local files to NOSTR Blossom';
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
        let localBlocked = false;
        let envProviders = {};
        try {
            const probe = await Promise.race([
                sendMsg({ type: 'xray:transcribe:ping' }),
                new Promise((resolve) => setTimeout(() => resolve(null), 1500))
            ]);
            if (probe && probe.ok && probe.health) {
                localBlocked = localBlockedByHealth(probe.health);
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

    const executeArchive = async (choice) => {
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

        const targetServers = [server, ...mirrorServers].filter((s) => s && s.url);
        _busy = true;
        if (buttonEl) buttonEl.disabled = true;

        // Park the standalone Transcribe controls while a combined archive+transcribe runs
        // so the user cannot start two competing transcription jobs on the same capture.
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
        });

        let mediaRes = null;
        let uploadedDirect = 0;
        let failedDirect = 0;
        let lastDirectError = '';
        let adoptedTxSummary = '';

        try {
            // 1. Companion two-phase streamable media archive (if selected).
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

                // Attach primary mediaArchive FIRST (when upload succeeded) so adoptTranscript's
                // ArchiveCache save + renderReader() include BOTH the video and the transcript!
                if (mediaRes && mediaRes.ok && mediaRes.entry) {
                    st.article.mediaArchive = upsertMediaArchiveEntry(st.article.mediaArchive, mediaRes.entry);
                }

                // Adopt any freshly produced diarized transcript (even if user cancelled upload).
                if (mediaRes && mediaRes.transcription && typeof adoptTranscript === 'function') {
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
                } else if (mediaRes && mediaRes.transcriptionError) {
                    toast(`Combined transcription skipped: ${cleanProviderError(mediaRes.transcriptionError)}`, 'info', 7000);
                }

                if (!mediaRes.ok) {
                    if (mediaRes.cancelled) {
                        toast(adoptedTxSummary
                            ? `Upload cancelled (temp file cleaned up); transcript adopted${adoptedTxSummary.slice(2)}.`
                            : 'Blossom archive cancelled (temp file cleaned up).', 'info', 5000);
                    } else {
                        toast(`Blossom archive failed: ${mediaRes.error}`, 'error', 7000);
                    }
                    if (adoptedTxSummary) await persistSessionArticle(chromeApi, st.id, st.article);
                    return mediaRes;
                }
                if (Array.isArray(mediaRes.mirrorErrors) && mediaRes.mirrorErrors.length > 0) {
                    toast(`Primary upload succeeded, but ${mediaRes.mirrorErrors.length} mirror(s) failed: ${mediaRes.mirrorErrors[0].error}`, 'info', 7000);
                }
            }

            // 2. Direct SW asset uploads (Slice B.3 + B.2 WebVTT transcript sidecar).
            const directJobs = [];
            if (direct.transcriptVtt && st.article.transcription && Array.isArray(st.article.transcription.segments) && st.article.transcription.segments.length > 0) {
                const vttText = buildWebVttFromSegments(st.article.transcription.segments);
                if (vttText) {
                    directJobs.push({
                        label: 'transcript WebVTT',
                        payload: { kind: 'transcript-vtt', text: vttText, role: 'transcript', alt: 'Diarized transcript (WebVTT)' }
                    });
                }
            }
            if (direct.screenshot && st.article.evidence && st.article.evidence.screenshot) {
                directJobs.push({
                    label: 'screenshot',
                    payload: { kind: 'screenshot', dataUrl: st.article.evidence.screenshot, role: 'screenshot', alt: 'Captured page screenshot' }
                });
            }
            if (direct.sourceDoc && st.article.extraction && st.article.extraction.source_hash) {
                directJobs.push({
                    label: 'source document',
                    payload: {
                        kind: 'source-doc',
                        hash: st.article.extraction.source_hash,
                        role: 'source-doc',
                        alt: `Source ${st.article.extraction.source_format || 'document'}`
                    }
                });
            }
            for (const img of (direct.images || [])) {
                if (!img || !img.ref) continue;
                if (img.ref.startsWith('xray-figure:')) {
                    const hash = img.ref.slice('xray-figure:'.length);
                    directJobs.push({
                        label: img.alt || 'figure',
                        payload: { kind: 'figure', hash, role: 'figure', alt: img.alt || img.captionText || 'Extracted figure', sourceRef: img.ref }
                    });
                } else if (img.ref.startsWith('data:')) {
                    directJobs.push({
                        label: img.alt || 'inline image',
                        payload: { kind: 'screenshot', dataUrl: img.ref, role: 'image', alt: img.alt || 'Embedded image', sourceRef: 'data-inline' }
                    });
                } else if (/^https?:\/\//i.test(img.ref)) {
                    directJobs.push({
                        label: img.alt || 'image',
                        payload: { kind: 'image-url', url: img.ref, role: 'image', alt: img.alt || img.captionText || 'Article image', sourceRef: img.ref }
                    });
                }
            }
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
        buttonEl.onclick = async () => {
            if (_busy) return;
            const latest = await loadConfig();
            if (!latest.enabled) { buttonEl.hidden = true; return; }
            const curState = getState();
            const art = curState && curState.article;
            const hasStreamable = isBlossomArchivableArticle(art);
            const transcribeInfo = hasStreamable ? await loadTranscribeInfo(art) : null;
            const archive = art && Array.isArray(art.mediaArchive) ? art.mediaArchive.filter((e) => e && e.sha256) : [];
            const choice = await openBlossomStartModal({
                article: art,
                servers: latest.servers,
                defaultQuality: latest.quality,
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

    const maybeArchiveBeforePublish = async () => {
        const st = getState();
        if (!st || st.readOnlyOpen || !isBlossomArchivableArticle(st.article)) return true;
        if (primaryMediaArchiveOf(st.article)) return true;
        const cfg = await loadConfig();
        const activeServers = cfg.servers.filter((s) => s && s.enabled !== false);
        if (!cfg.enabled || activeServers.length === 0) return true;

        const choice = await openBlossomStartModal({
            article: st.article,
            servers: activeServers,
            defaultQuality: cfg.quality,
            existingArchive: null,
            hasStreamable: true,
            mode: 'publish'
        });
        if (!choice) return false;
        if (choice.action === 'skip') return true;
        const res = await executeArchive(choice);
        return !!res.ok;
    };

    return { setup, maybeArchiveBeforePublish, refreshButtonLabel, renderPlayer };
}
