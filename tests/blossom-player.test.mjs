// Unit tests for src/reader/blossom-player.js timestamp seek parsing and
// header/inline image Blossom hydration.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
    parseSeekSecondsFromLink,
    hydrateBlossomArticleImages
} from '../src/reader/blossom-player.js';

function makeMockImg(initialAttrs = {}) {
    const attrs = new Map(Object.entries(initialAttrs));
    const listeners = new Map();
    return {
        getAttribute: (k) => (attrs.has(k) ? attrs.get(k) : null),
        setAttribute: (k, v) => { attrs.set(k, String(v)); },
        get src() { return attrs.get('src') || ''; },
        set src(v) { attrs.set('src', String(v)); },
        addEventListener: (ev, fn) => {
            if (!listeners.has(ev)) listeners.set(ev, new Set());
            listeners.get(ev).add(fn);
        },
        removeEventListener: (ev, fn) => {
            if (listeners.has(ev)) listeners.get(ev).delete(fn);
        },
        triggerError: () => {
            for (const fn of [...(listeners.get('error') || [])]) fn();
        }
    };
}

test('parseSeekSecondsFromLink parses query, hash, and [MM:SS] / [H:MM:SS] transcript timestamps', () => {
    assert.equal(parseSeekSecondsFromLink('https://www.youtube.com/watch?v=abc123DEF45&t=95s', '[01:35]'), 95);
    assert.equal(parseSeekSecondsFromLink('https://youtu.be/abc123DEF45?t=42', '0:42'), 42);
    assert.equal(parseSeekSecondsFromLink('https://example.com/ep.mp3#t=12.5', 'jump'), 12.5);
    assert.equal(parseSeekSecondsFromLink('https://example.com/post', '[02:15]'), 135);
    assert.equal(parseSeekSecondsFromLink('https://example.com/post', '[1:02:03]'), 3723);
    assert.equal(parseSeekSecondsFromLink('https://example.com/article', 'Read more'), null);
    assert.equal(parseSeekSecondsFromLink('', ''), null);
});

test('hydrateBlossomArticleImages links header + inline images to Blossom with origin-src preservation and error fallback', () => {
    const coverSha = 'a'.repeat(64);
    const inlineSha = 'b'.repeat(64);
    const figSha = 'c'.repeat(64);
    const coverOrigin = 'https://cdn.example.com/cover.jpg';
    const inlineOrigin = 'https://cdn.example.com/chart.png';
    const unarchivedOrigin = 'https://cdn.example.com/other.png';

    const headerImg = makeMockImg({ src: coverOrigin });
    const inlineImg = makeMockImg({ src: inlineOrigin });
    const unarchivedImg = makeMockImg({ src: unarchivedOrigin });
    const figureImg = makeMockImg({ src: `xray-figure:${figSha}` });
    const hydratedBlobFig = makeMockImg({ src: 'blob:chrome-extension://abc/123', 'data-xray-figure': figSha });

    const articleEl = {
        querySelectorAll: (sel) => (sel.includes('.xr-article__featured') ? [headerImg] : [])
    };
    const bodyEl = {
        querySelectorAll: () => [inlineImg, unarchivedImg, figureImg, hydratedBlobFig]
    };

    const article = {
        featuredImage: coverOrigin,
        mediaArchive: [
            {
                role: 'image',
                sha256: coverSha,
                mime: 'image/jpeg',
                url: `http://127.0.0.1:3000/${coverSha}.jpg`,
                fallbacks: [`https://mirror.example.org/${coverSha}.jpg`],
                sourceRef: coverOrigin
            },
            {
                role: 'image',
                sha256: inlineSha,
                mime: 'image/png',
                sourceRef: inlineOrigin
            },
            {
                role: 'figure',
                sha256: figSha,
                mime: 'image/png',
                sourceRef: `xray-figure:${figSha}`
            }
        ]
    };
    const servers = [{ url: 'http://127.0.0.1:3000', enabled: true, scope: 'loopback' }];

    const linked = hydrateBlossomArticleImages(articleEl, article, servers, { bodyEl });
    assert.equal(linked, 3, 'linked header, inline, and unhydrated figure (skipped unarchived and blob-hydrated figure)');

    // Header image points to Blossom, preserves origin, and falls back on error -> mirror -> bare -> origin
    assert.equal(headerImg.src, `http://127.0.0.1:3000/${coverSha}.jpg`);
    assert.equal(headerImg.getAttribute('data-xray-origin-src'), coverOrigin);
    assert.equal(headerImg.getAttribute('data-xray-blossom-sha256'), coverSha);
    headerImg.triggerError();
    assert.equal(headerImg.src, `https://mirror.example.org/${coverSha}.jpg`);
    headerImg.triggerError();
    assert.equal(headerImg.src, `http://127.0.0.1:3000/${coverSha}`);
    headerImg.triggerError();
    assert.equal(headerImg.src, coverOrigin, 'falls back to original URL when all Blossom mirrors fail');

    // Hash-only inline image resolved against configured Blossom server
    assert.equal(inlineImg.src, `http://127.0.0.1:3000/${inlineSha}.png`);
    assert.equal(inlineImg.getAttribute('data-xray-origin-src'), inlineOrigin);

    // Unarchived image untouched
    assert.equal(unarchivedImg.src, unarchivedOrigin);
    assert.equal(unarchivedImg.getAttribute('data-xray-origin-src'), null);

    // Unhydrated xray-figure falls back to Blossom while preserving data-xray-figure
    assert.equal(figureImg.src, `http://127.0.0.1:3000/${figSha}.png`);
    assert.equal(figureImg.getAttribute('data-xray-figure'), figSha);

    // Already blob-hydrated local figure left alone
    assert.equal(hydratedBlobFig.src, 'blob:chrome-extension://abc/123');
});
