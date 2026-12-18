// Unit tests for Slice J.5 (SponsorBlock-first + Jev sponsor detection fallback).

import { test } from 'node:test';
import assert from 'node:assert/strict';

const { validateJevQuestions } = await import('../src/shared/jev-config.js');
const {
    SPONSORBLOCK_API_BASE,
    videoIdHashPrefix,
    fetchSponsorBlockSegments
} = await import('../src/shared/sponsorblock-client.js');
const {
    extractTimestampedBlocks,
    partitionIntoWindows,
    buildSponsorWindowRequest,
    mergeSponsorWindowResults,
    buildBoundaryRefinementRequest,
    refineSegmentBounds,
    formatSponsorCopyText,
    maskSponsorTextForAnalysis
} = await import('../src/shared/jev-sponsors.js');

test('videoIdHashPrefix computes 4-hex SHA-256 prefix and rejects bad IDs', async () => {
    const prefix = await videoIdHashPrefix('dQw4w9WgXcQ');
    assert.match(prefix, /^[0-9a-f]{4}$/);
    assert.equal(await videoIdHashPrefix('bad/id?x=1'), null);
});

test('fetchSponsorBlockSegments queries pinned SponsorBlock prefix endpoint and fails soft on 404/error', async () => {
    const seen = [];
    const okFetch = async (url) => {
        seen.push(url);
        return {
            ok: true,
            status: 200,
            json: async () => [
                { videoID: 'otherVideo1', segments: [{ segment: [10, 20], category: 'sponsor' }] },
                { videoID: 'dQw4w9WgXcQ', segments: [{ segment: [125.4, 190.2], category: 'sponsor' }] }
            ]
        };
    };
    const hit = await fetchSponsorBlockSegments('dQw4w9WgXcQ', { fetchFn: okFetch });
    assert.equal(hit.available, true);
    assert.equal(hit.segments.length, 1);
    assert.equal(hit.segments[0].startSec, 125.4);
    assert.equal(hit.segments[0].source, 'sponsorblock');
    assert.ok(seen[0].startsWith(`${SPONSORBLOCK_API_BASE}/skipSegments/`));

    const notFound = await fetchSponsorBlockSegments('dQw4w9WgXcQ', {
        fetchFn: async () => ({ ok: false, status: 404 })
    });
    assert.equal(notFound.available, true);
    assert.deepEqual(notFound.segments, []);

    const offline = await fetchSponsorBlockSegments('dQw4w9WgXcQ', {
        fetchFn: async () => { throw new Error('offline'); }
    });
    assert.equal(offline.available, false);
    assert.deepEqual(offline.segments, []);
});

test('extractTimestampedBlocks supports timeMap, YouTube cues, and markdown paragraphs', () => {
    const body = '[00:00](https://youtube.com/watch?v=abc12345678&t=0s) Welcome to the show.\n\n[02:10](https://youtube.com/watch?v=abc12345678&t=130s) Today is sponsored by Acme VPN.\n\n[03:00](https://youtube.com/watch?v=abc12345678&t=180s) Back to the interview.';
    const fromMd = extractTimestampedBlocks({ bodyText: body });
    assert.equal(fromMd.length, 3);
    assert.equal(fromMd[1].startSec, 130);
    assert.equal(fromMd[1].endSec, 180);

    const fromCues = extractTimestampedBlocks({
        cues: [
            { startMs: 0, durationMs: 4000, text: 'Hello everyone' },
            { startMs: 4000, durationMs: 4000, text: 'welcome back' }
        ]
    });
    assert.equal(fromCues.length, 1);
    assert.equal(fromCues[0].subCues.length, 2);
});

test('windowing, coarse merge, cue boundary refinement, and non-destructive analysis masking work end-to-end', () => {
    const blocks = Array.from({ length: 6 }, (_, i) => ({
        index: i,
        startSec: i * 30,
        endSec: (i + 1) * 30,
        text: i === 2 || i === 3 ? 'Use promo code XRAY for 20% off Acme VPN today.' : 'Substantive reporting paragraph.'
    }));
    const windows = partitionIntoWindows(blocks, { maxBlocks: 4, overlap: 1 });
    assert.equal(windows.length, 2);
    const req = buildSponsorWindowRequest(windows[0], { title: 'Episode 1', channel: 'TestShow' });
    assert.equal(validateJevQuestions(req.questions).ok, true);

    const merged = mergeSponsorWindowResults(blocks, [{
        block_2: { choice: 'sponsor', probabilities: { sponsor: 0.92, content: 0.05, selfpromo: 0.02, interaction: 0.01, intro_outro: 0 } },
        block_3: { choice: 'sponsor', probabilities: { sponsor: 0.89, content: 0.08, selfpromo: 0.02, interaction: 0.01, intro_outro: 0 } }
    }]);
    assert.equal(merged.length, 1);
    assert.equal(merged[0].startSec, 60);
    assert.equal(merged[0].endSec, 120);
    assert.match(formatSponsorCopyText(merged), /01:00 - 02:00 \[Sponsor read\]/);

    const cues = [
        { startSec: 60, endSec: 65, text: 'Okay so before we move on' },
        { startSec: 65, endSec: 75, text: 'this video is sponsored by Acme VPN' },
        { startSec: 75, endSec: 112, text: 'use code XRAY for 20% off' },
        { startSec: 112, endSec: 120, text: 'now back to our guest' }
    ];
    const refReq = buildBoundaryRefinementRequest(cues, 'sponsor');
    assert.equal(validateJevQuestions(refReq.questions).ok, true);
    const refined = refineSegmentBounds(merged[0], cues, {
        cue_0: { noul: 0.2 },
        cue_1: { noul: 0.95 },
        cue_2: { noul: 0.91 },
        cue_3: { noul: 0.1 }
    });
    assert.equal(refined.startSec, 65);
    assert.equal(refined.endSec, 112);

    const masked = maskSponsorTextForAnalysis(
        '[00:10](https://youtu.be/x?t=10s) Real content.\n\n[01:20](https://youtu.be/x?t=80s) Buy Acme VPN.\n\n[02:10](https://youtu.be/x?t=130s) More real content.',
        [refined]
    );
    assert.match(masked, /Real content/);
    assert.match(masked, /More real content/);
    assert.ok(!masked.includes('Buy Acme VPN'));
});

test('respondJev detect-sponsors queries SponsorBlock first, then falls back to Jev when empty/unavailable (OQ.3)', async () => {
    const localStore = {
        'xray:flags': { jevAssist: true },
        'xray:jev:key': 'jv_sponsor_test',
        'xray:jev:model': 'jev-latest'
    };
    globalThis.chrome = {
        runtime: { getURL: (p) => `chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/${p || ''}`, lastError: null },
        storage: {
            local: {
                get(keys, cb) {
                    const out = {};
                    for (const k of [].concat(keys)) if (k in localStore) out[k] = localStore[k];
                    cb(out);
                },
                set(obj, cb) { Object.assign(localStore, obj); if (cb) cb(); },
                remove(keys, cb) { for (const k of [].concat(keys)) delete localStore[k]; if (cb) cb(); }
            }
        }
    };

    const { respondJev } = await import('../src/background/jev-handlers.js');
    const extSender = { url: 'chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/src/reader/index.html' };
    const invoke = (msg) => new Promise((resolve) => respondJev('detect-sponsors', msg, resolve, extSender));

    const prevFetch = globalThis.fetch;
    try {
        // Case 1: SponsorBlock hit -> zero calls to api.typesafe.ai
        const urlsHit = [];
        globalThis.fetch = async (url) => {
            urlsHit.push(url);
            return {
                ok: true,
                status: 200,
                json: async () => [{ videoID: 'dQw4w9WgXcQ', segments: [{ segment: [45, 95], category: 'sponsor' }] }]
            };
        };
        const sbRes = await invoke({
            videoId: 'dQw4w9WgXcQ',
            bodyText: '[01:00](https://youtube.com/watch?v=dQw4w9WgXcQ&t=60s) Sponsored by Acme.'
        });
        assert.equal(sbRes.ok, true);
        assert.equal(sbRes.source, 'sponsorblock');
        assert.equal(urlsHit.length, 1);
        assert.ok(urlsHit[0].includes('sponsor.ajay.app'));

        // Case 2: SponsorBlock 404 -> falls back to TypeSafe Jev
        const urlsFallback = [];
        globalThis.fetch = async (url) => {
            urlsFallback.push(url);
            if (url.includes('sponsor.ajay.app')) return { ok: false, status: 404 };
            return {
                ok: true,
                status: 200,
                json: async () => ({
                    model: 'jev-latest',
                    answers: {
                        block_0: { choice: 'sponsor', probabilities: { sponsor: 0.94, content: 0.04, selfpromo: 0.02, interaction: 0, intro_outro: 0 } }
                    }
                })
            };
        };
        const jevRes = await invoke({
            videoId: 'dQw4w9WgXcQ',
            bodyText: '[01:00](https://youtube.com/watch?v=dQw4w9WgXcQ&t=60s) Sponsored by Acme VPN, use promo code TEST.'
        });
        assert.equal(jevRes.ok, true);
        assert.equal(jevRes.source, 'jev');
        assert.equal(jevRes.sponsorBlockChecked, true);
        assert.equal(jevRes.segments.length, 1);
        assert.equal(urlsFallback.length, 2);
        assert.ok(urlsFallback[0].includes('sponsor.ajay.app'));
        assert.ok(urlsFallback[1].includes('api.typesafe.ai'));
    } finally {
        globalThis.fetch = prevFetch;
    }
});
