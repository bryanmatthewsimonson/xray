// State-machine unit tests for src/reader/blossom-flow.js (Slice B.1).

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
    createReaderBlossomController,
    runBlossomArchiveFlow,
    blossomJobRecordKey,
    describeBlossomProgress,
    isBlossomArchivableArticle,
    isAudioPrimaryCapture,
    buildPendingDirectAssetJobs
} from '../src/reader/blossom-flow.js';

const SHA = 'c'.repeat(64);
const SERVER = { url: 'http://127.0.0.1:3000', allowLan: false, scope: 'loopback' };

function readerWithOfflineCompanion({ article = {}, choice, continueWithoutMedia = false } = {}) {
    const state = {
        id: 'capture-1',
        article: {
            url: 'https://www.youtube.com/watch?v=abc123DEF45', platform: 'youtube',
            markdown: '## Transcript\n\nHello',
            transcription: { segments: [{ start: 0, end: 1, text: 'Hello' }] },
            ...article
        }
    };
    const messages = [], failures = [];
    const controller = createReaderBlossomController({
        getState: () => state,
        chromeApi: {
            runtime: {
                sendMessage(msg, reply) {
                    messages.push(msg);
                    if (msg.type === 'xray:blossom:config') return reply({ enabled: true, servers: [SERVER] });
                    if (msg.type === 'xray:blossom:uploadBlob') {
                        return reply({ ok: true, entry: { role: 'transcript', sha256: SHA, mime: 'text/vtt' } });
                    }
                    reply({ ok: false, unreachable: true, error: 'Companion offline' });
                }
            }
        },
        saveArchivedArticle: async () => {},
        openStartModal: async () => {
            assert.notEqual(choice, undefined, 'no media dialog unless explicitly requested');
            return choice;
        },
        confirmWithoutMedia: async error => { failures.push(error); return continueWithoutMedia; },
        toast: msg => assert.fail(msg)
    });
    return { controller, state, messages, failures };
}

test('YouTube publish uploads captions directly and reuses them on republish without contacting the companion', async () => {
    const { controller, state, messages } = readerWithOfflineCompanion();
    assert.equal(await controller.publishMediaType(), 'video');
    assert.equal(await controller.maybeArchiveBeforePublish({ archiveMedia: false }), true);
    assert.equal(await controller.maybeArchiveBeforePublish(), true);
    const ops = messages.filter(m => m.type !== 'xray:blossom:config');
    assert.deepEqual(ops.map(m => m.type), ['xray:blossom:uploadBlob']);
    assert.equal(ops[0].kind, 'transcript-vtt');
    assert.match(ops[0].text, /WEBVTT[\s\S]+Hello/);
    assert.equal(state.article.mediaArchive[0].sha256, SHA);
    assert.equal(state.article.markdown, '## Transcript\n\nHello');
});

test('an archived primary file is reused, even if attached after the review opened', async () => {
    const mediaArchive = [{ role: 'primary', sha256: SHA, mime: 'video/mp4' }];
    const { controller, messages } = readerWithOfflineCompanion({ article: { mediaArchive, transcription: null } });
    assert.equal(await controller.publishMediaType(), null);
    assert.equal(await controller.maybeArchiveBeforePublish({ archiveMedia: true }), true);
    assert.ok(messages.every(m => m.type === 'xray:blossom:config'));
});

test('optional video download failure requires a choice to publish without it and never requests transcription', async () => {
    for (const continueWithoutMedia of [false, true]) {
        const { controller, messages, failures, state } = readerWithOfflineCompanion({
            choice: { action: 'archive', server: SERVER, archiveMedia: true }, continueWithoutMedia
        });
        assert.equal(await controller.maybeArchiveBeforePublish({ archiveMedia: true }), continueWithoutMedia);
        assert.deepEqual(failures, ['Companion offline']);
        const ops = messages.filter(m => m.type !== 'xray:blossom:config');
        assert.deepEqual(ops.map(m => m.type), ['xray:blossom:uploadBlob', 'xray:blossom:prepare']);
        assert.equal(ops[1].alsoTranscribe, false);
        assert.deepEqual(state.article.mediaArchive.map(e => e.role), ['transcript']);
    }
});

test('cancel stops publication and skip continues, neither attempts a download or asks again', async () => {
    for (const choice of [null, { action: 'skip' }]) {
        const { controller, messages, failures } = readerWithOfflineCompanion({ choice });
        assert.equal(await controller.maybeArchiveBeforePublish({ archiveMedia: true }), !!choice);
        assert.equal(messages.some(m => m.type === 'xray:blossom:prepare'), false);
        assert.deepEqual(failures, []);
    }
});

function makeStubIo(overrides = {}) {
    const storage = new Map();
    const calls = { prepare: [], status: [], head: [], upload: [], cancel: [] };
    const io = {
        prepare: async (args) => { calls.prepare.push(args); return { ok: true, jobId: 'job-1' }; },
        status: async (id) => { calls.status.push(id); return { ok: true, job: { status: 'done' } }; },
        head: async (args) => { calls.head.push(args); return { ok: true, exists: false }; },
        upload: async (args) => { calls.upload.push(args); return { ok: true, status: 'queued' }; },
        cancel: async (id) => { calls.cancel.push(id); return { ok: true, status: 'cancelled' }; },
        storageGet: async (keys) => {
            const out = {};
            for (const k of keys) if (storage.has(k)) out[k] = storage.get(k);
            return out;
        },
        storageSet: async (obj) => { for (const [k, v] of Object.entries(obj)) storage.set(k, v); },
        storageRemove: async (keys) => { for (const k of keys) storage.delete(k); },
        sleep: async () => {},
        onProgress: () => {},
        ...overrides
    };
    return { io, storage, calls };
}

test('full two-phase flow: prepare -> awaiting_auth -> HEAD miss -> confirm -> upload -> done + reap key', async () => {
    const prepared = {
        sha256: SHA, size: 2048, mime: 'video/mp4', ext: 'mp4',
        width: 1280, height: 720, dim: '1280x720', duration: 10.5,
        quality: '720', faststart: true
    };
    const statusSeq = [
        { ok: true, job: { status: 'running', stage: 'downloading', progress: 0.4 } },
        { ok: true, job: { status: 'awaiting_auth', prepared } },
        { ok: true, job: { status: 'running', stage: 'uploading', progress: 0.7 } },
        { ok: true, job: { status: 'done', result: { ...prepared, url: `http://127.0.0.1:3000/${SHA}.mp4`, server: SERVER.url } } }
    ];
    let idx = 0;
    const seenStages = [];
    const { io, storage, calls } = makeStubIo({
        status: async (id) => { calls.status.push(id); return statusSeq[idx++]; },
        onProgress: (j) => seenStages.push(j.stage || j.status)
    });

    let confirmedWith = null;
    const out = await runBlossomArchiveFlow({
        mediaUrl: 'https://www.youtube.com/watch?v=abc123DEF45',
        mediaKey: 'abc123DEF45',
        quality: '720',
        server: SERVER,
        captureId: 'cap-1',
        io,
        confirmUpload: async (info) => { confirmedWith = info; return true; }
    });

    assert.equal(out.ok, true);
    assert.equal(out.deduped, false);
    assert.equal(out.entry.sha256, SHA);
    assert.equal(out.entry.faststart, true);
    assert.equal(confirmedWith.prepared.size, 2048);
    assert.equal(calls.prepare.length, 1);
    assert.equal(calls.head.length, 1);
    assert.equal(calls.upload.length, 1);
    assert.equal(calls.upload[0].captureId, 'cap-1');
    assert.equal(storage.has(blossomJobRecordKey('abc123DEF45')), false, 'job key reaped on done');
    assert.ok(seenStages.includes('downloading') && seenStages.includes('uploading'));
});

test('HEAD hit dedupes: skips confirm & upload and cancels companion job to sweep temp dir', async () => {
    const prepared = { sha256: SHA, size: 4096, mime: 'video/mp4', ext: 'mp4', dim: '1280x720', quality: '720', faststart: true };
    const { io, storage, calls } = makeStubIo({
        status: async () => ({ ok: true, job: { status: 'awaiting_auth', prepared } }),
        head: async (args) => {
            calls.head.push(args);
            return { ok: true, exists: true, url: `http://127.0.0.1:3000/${SHA}.mp4` };
        }
    });
    let confirmCalled = false;
    const out = await runBlossomArchiveFlow({
        mediaUrl: 'https://www.youtube.com/watch?v=abc123DEF45',
        mediaKey: 'abc123DEF45',
        quality: '720',
        server: SERVER,
        io,
        confirmUpload: async () => { confirmCalled = true; return true; }
    });

    assert.equal(out.ok, true);
    assert.equal(out.deduped, true);
    assert.equal(confirmCalled, false);
    assert.equal(calls.upload.length, 0);
    assert.deepEqual(calls.cancel, ['job-1']);
    assert.equal(storage.size, 0);
});

test('user cancelling at confirm modal cancels companion job and cleans storage', async () => {
    const prepared = { sha256: SHA, size: 999999999, mime: 'video/mp4', ext: 'mp4', quality: '2160' };
    const { io, storage, calls } = makeStubIo({
        status: async () => ({ ok: true, job: { status: 'awaiting_auth', prepared } })
    });
    const out = await runBlossomArchiveFlow({
        mediaUrl: 'https://www.youtube.com/watch?v=abc123DEF45',
        mediaKey: 'abc123DEF45',
        quality: '2160',
        server: SERVER,
        io,
        confirmUpload: async () => false
    });
    assert.equal(out.ok, false);
    assert.equal(out.cancelled, true);
    assert.deepEqual(calls.cancel, ['job-1']);
    assert.equal(calls.upload.length, 0);
    assert.equal(storage.size, 0);
});

test('resumes matching in-flight quality job without calling prepare again; different quality starts fresh', async () => {
    const prepared = { sha256: SHA, size: 512, mime: 'video/mp4', ext: 'mp4', quality: 'max', faststart: false };
    const { io, storage, calls } = makeStubIo({
        status: async () => ({ ok: true, job: { status: 'awaiting_auth', prepared } }),
        head: async () => ({ ok: true, exists: true, url: `http://127.0.0.1:3000/${SHA}.mp4` })
    });
    storage.set(blossomJobRecordKey('abc123DEF45'), { jobId: 'existing-job', quality: 'max', startedAt: Date.now() });

    const out = await runBlossomArchiveFlow({
        mediaUrl: 'https://www.youtube.com/watch?v=abc123DEF45',
        mediaKey: 'abc123DEF45',
        quality: 'max',
        server: SERVER,
        io,
        confirmUpload: async () => true
    });
    assert.equal(out.ok, true);
    assert.equal(calls.prepare.length, 0, 'resumed existing job instead of double-preparing');
    assert.deepEqual(calls.cancel, ['existing-job']);
});

test('describeBlossomProgress formats stages honestly', () => {
    assert.match(describeBlossomProgress({ status: 'queued', queue_position: 2 }), /2 media jobs/);
    assert.match(describeBlossomProgress({ status: 'running', stage: 'remuxing', progress: 0.72 }), /faststart MP4.*72%/);
    assert.match(describeBlossomProgress({ status: 'running', stage: 'uploading', progress: 0.5 }), /Uploading to Blossom.*50%/);
});

test('ANSI color escape codes from yt-dlp errors are stripped cleanly before surfacing', async () => {
    const { io } = makeStubIo({
        status: async () => ({
            ok: true,
            job: { status: 'failed', error: '[0;31mERROR: [0m unable to download video data: HTTP Error 403: Forbidden' }
        })
    });
    const out = await runBlossomArchiveFlow({
        mediaUrl: 'https://www.youtube.com/watch?v=abc123DEF45',
        mediaKey: 'abc123DEF45',
        quality: '720',
        server: SERVER,
        io
    });
    assert.equal(out.ok, false);
    assert.equal(out.error, 'ERROR: unable to download video data: HTTP Error 403: Forbidden');
});


test('B.2 multi-server mirroring and alsoTranscribe flow surface fallbacks and transcription', async () => {
    const MIRROR = { url: 'https://r2.example.org', allowLan: false, scope: 'public' };
    const tx = { language: 'en', segments: [{ start: 0, end: 2, speaker: 'SPEAKER_00', text: 'Hello' }] };
    const prepared = {
        sha256: SHA, size: 1024, mime: 'video/mp4', ext: 'mp4',
        dim: '1280x720', quality: '720', faststart: true, transcription: tx
    };
    const statusSeq = [
        { ok: true, job: { status: 'awaiting_auth', prepared } },
        {
            ok: true,
            job: {
                status: 'done',
                result: {
                    ...prepared,
                    url: `http://127.0.0.1:3000/${SHA}.mp4`,
                    fallbacks: [`https://r2.example.org/${SHA}.mp4`],
                    mirror_errors: [],
                    server: SERVER.url
                }
            }
        }
    ];
    let idx = 0;
    const { io, calls } = makeStubIo({
        status: async (id) => { calls.status.push(id); return statusSeq[idx++]; }
    });
    const out = await runBlossomArchiveFlow({
        mediaUrl: 'https://example.com/podcast/episode-1.mp3',
        mediaKey: 'u_abc',
        quality: 'audio',
        server: SERVER,
        mirrorServers: [MIRROR],
        alsoTranscribe: true,
        captureId: 'cap-2',
        io,
        confirmUpload: async ({ mirrorServers }) => {
            assert.equal(mirrorServers.length, 1);
            return true;
        }
    });
    assert.equal(out.ok, true);
    assert.equal(calls.prepare[0].alsoTranscribe, true);
    assert.deepEqual(calls.upload[0].mirrorServers, [{ url: 'https://r2.example.org', allowLan: false }]);
    assert.deepEqual(out.entry.fallbacks, [`https://r2.example.org/${SHA}.mp4`]);
    assert.deepEqual(out.transcription, tx);
});


test('B.2 combined archive+transcribe threads transcribeProvider and never resumes a mismatched archive-only job', async () => {
    const prepared = {
        sha256: SHA, size: 1024, mime: 'video/mp4', ext: 'mp4',
        dim: '1280x720', quality: '720', faststart: true,
        transcription: { language: 'en', segments: [{ start: 0, end: 1, speaker: 'SPEAKER_00', text: 'Hi' }] }
    };
    const { io, storage, calls } = makeStubIo({
        status: async () => ({ ok: true, job: { status: 'awaiting_auth', prepared } }),
        head: async () => ({ ok: true, exists: true, url: `http://127.0.0.1:3000/${SHA}.mp4` })
    });
    // Pre-existing archive-only job for same mediaKey & quality MUST NOT be resumed when alsoTranscribe is true.
    storage.set(blossomJobRecordKey('abc123DEF45'), {
        jobId: 'old-archive-only', quality: '720', alsoTranscribe: false, transcribeProvider: null, startedAt: Date.now()
    });

    const out = await runBlossomArchiveFlow({
        mediaUrl: 'https://www.youtube.com/watch?v=abc123DEF45',
        mediaKey: 'abc123DEF45',
        quality: '720',
        server: SERVER,
        alsoTranscribe: true,
        transcribeProvider: 'assemblyai',
        io,
        confirmUpload: async () => true
    });
    assert.equal(out.ok, true);
    assert.equal(calls.prepare.length, 1, 'started a fresh combined prepare instead of reusing archive-only job');
    assert.equal(calls.prepare[0].alsoTranscribe, true);
    assert.equal(calls.prepare[0].provider, 'assemblyai');
    assert.equal(out.transcription.segments.length, 1);
});


test('isBlossomArchivableArticle offers video/audio ONLY for primary media captures, not text articles with embeds/audio-reader', () => {
    // Substack text essay with an embedded YouTube clip and audio read-aloud player -> NOT a primary media capture!
    assert.equal(isBlossomArchivableArticle({
        url: 'https://example.substack.com/p/does-china-still-control-tiktoks',
        platform: 'substack',
        contentType: 'article',
        mediaHints: { audio: true, video: false, embeds: ['youtube'] }
    }), false);

    // News article with embedded video hint -> NOT a primary media capture
    assert.equal(isBlossomArchivableArticle({
        url: 'https://example.com/news/story',
        contentType: 'article',
        mediaHints: { video: true, embeds: ['vimeo'] }
    }), false);

    // YouTube, TikTok, direct MP4/MP3, and explicitly declared podcast/video -> YES
    assert.equal(isBlossomArchivableArticle({
        url: 'https://www.youtube.com/watch?v=abc123DEF45',
        platform: 'youtube'
    }), true);
    assert.equal(isAudioPrimaryCapture({
        url: 'https://www.youtube.com/watch?v=abc123DEF45',
        platform: 'youtube'
    }), false);

    assert.equal(isBlossomArchivableArticle({
        url: 'https://www.tiktok.com/@user/video/123456',
        platform: 'tiktok'
    }), true);

    const podcast = {
        url: 'https://example.substack.com/p/episode-42',
        platform: 'substack',
        media: 'podcast'
    };
    assert.equal(isBlossomArchivableArticle(podcast), true);
    assert.equal(isAudioPrimaryCapture(podcast), true);

    const mp3 = { url: 'https://cdn.example.org/episodes/ep1.mp3' };
    assert.equal(isBlossomArchivableArticle(mp3), true);
    assert.equal(isAudioPrimaryCapture(mp3), true);
});

test('buildPendingDirectAssetJobs collects featured/body images and small assets, skipping already archived ones', () => {
    const state = {
        htmlDraft: '<p>Text</p><img src="https://cdn.example.com/chart.png" alt="Chart 1" /><img src="xray-figure:' + 'a'.repeat(64) + '" alt="Fig A" />',
        article: {
            url: 'https://example.substack.com/p/test',
            platform: 'substack',
            title: 'Test Essay',
            featuredImage: 'https://cdn.example.com/cover.jpg',
            evidence: { screenshot: 'data:image/png;base64,iVBORw0KGgo=' },
            mediaArchive: [
                { role: 'image', sha256: '1'.repeat(64), sourceRef: 'https://cdn.example.com/cover.jpg' }
            ]
        }
    };
    const jobs = buildPendingDirectAssetJobs(state, { skipArchived: true });
    assert.deepEqual(jobs.map((j) => j.payload.kind), ['screenshot', 'image-url', 'figure']);
    assert.equal(jobs[1].payload.url, 'https://cdn.example.com/chart.png', 'cover.jpg skipped because already archived');
});

test('buildPendingDirectAssetJobs gives distinct sourceRefs to multiple inline data: images', () => {
    const imgA = 'data:image/png;base64,' + 'A'.repeat(350);
    const imgB = 'data:image/png;base64,' + 'B'.repeat(350);
    const state = {
        htmlDraft: `<p><img src="${imgA}" alt="One" /><img src="${imgB}" alt="Two" /></p>`,
        article: { url: 'https://example.com/post', title: 'Inline Data', mediaArchive: [] }
    };
    const jobs = buildPendingDirectAssetJobs(state, { skipArchived: true });
    assert.equal(jobs.length, 2);
    assert.notEqual(jobs[0].payload.sourceRef, jobs[1].payload.sourceRef);

    // Archiving the first data image does not skip the second
    state.article.mediaArchive.push({ role: 'image', sha256: '2'.repeat(64), sourceRef: jobs[0].payload.sourceRef });
    const remaining = buildPendingDirectAssetJobs(state, { skipArchived: true });
    assert.equal(remaining.length, 1);
    assert.equal(remaining[0].payload.sourceRef, jobs[1].payload.sourceRef);
});
