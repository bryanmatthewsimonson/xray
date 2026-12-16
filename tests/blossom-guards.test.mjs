// Security & structural guard tests for Blossom binary archiving (Slice B.1).
//
// Pins the invariants declared in docs/BLOSSOM_ARCHIVING_KICKOFF.md §3 and
// docs/THREAT_MODEL.md B14/B15:
//   1. `blossom-client.js` NEVER imports `transcriber-client.js` (so
//      `X-Transcriber-Token` can never leak to a Blossom server).
//   2. `blossomArchiving` defaults to `false` in FLAGS_DEFAULTS.
//   3. `respondBlossom` refuses content-script senders on every op.
//   4. `xray:blossom:job:*` keys are excluded from `backup.js` exports.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));

// Minimal chrome stub for background handler sender-check test
// (Chrome Extensions runtime.getURL contract).
globalThis.chrome = {
    runtime: {
        getURL: (p) => `chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/${p || ''}`,
        lastError: null
    },
    storage: {
        local: {
            get(_k, cb) { cb({}); },
            set(_o, cb) { if (cb) cb(); },
            remove(_k, cb) { if (cb) cb(); }
        }
    }
};

const { FLAGS_DEFAULTS } = await import('../src/shared/metadata/feature-flags.js');
const { respondBlossom } = await import('../src/background/blossom-handlers.js');

const stripComments = (src) => src.replace(/(^|[^:'"`\\])\/\/[^\n]*/g, '$1').replace(/\/\*[\s\S]*?\*\//g, '');

test('guard: blossom-client.js imports nothing from transcriber-client.js (no X-Transcriber-Token leak)', () => {
    const code = stripComments(readFileSync(join(REPO_ROOT, 'src/shared/blossom-client.js'), 'utf8'));
    assert.ok(code.includes("from './blossom.js'"), 'sanity: guard reads blossom-client.js');
    assert.equal(/transcriber-client/.test(code), false,
        'blossom-client.js must never import transcriber-client.js (THREAT_MODEL B15)');
    assert.equal(/X-Transcriber-Token/.test(code), false,
        'blossom-client.js must never reference X-Transcriber-Token');
});

test('guard: blossomArchiving ships default-off in FLAGS_DEFAULTS', () => {
    assert.equal(FLAGS_DEFAULTS.blossomArchiving, false);
});

test('guard: xray:blossom:* handlers refuse content-script senders (extension pages only)', () => {
    const contentSender = { url: 'https://www.youtube.com/watch?v=abc123DEF45' };
    for (const op of ['config', 'probe', 'prepare', 'status', 'head', 'upload', 'cancel', 'uploadBlob', 'mirror', 'syncServers']) {
        let reply = null;
        const asyncRet = respondBlossom(op, {}, (r) => { reply = r; }, contentSender);
        assert.equal(asyncRet, false, `${op} must refuse synchronously`);
        assert.equal(reply.ok, false);
        assert.match(reply.error, /extension pages only/i);
    }
});

test('guard: backup.js excludes transient xray:blossom:job:* keys', () => {
    const src = readFileSync(join(REPO_ROOT, 'src/shared/backup.js'), 'utf8');
    assert.ok(src.includes('isBlossomJobKey'), 'backup.js must exclude xray:blossom:job:* keys via isBlossomJobKey');
});


test('guard: Blossom UI stylesheets use real X-Ray theme tokens and define light-mode contrast rules', () => {
    const uiFiles = [
        'src/reader/blossom-modal.js',
        'src/reader/blossom-player.js',
        'src/portal/blossom-view.js',
        'src/network/blossom-card.js'
    ];
    for (const rel of uiFiles) {
        const src = readFileSync(join(REPO_ROOT, rel), 'utf8');
        assert.equal(/var\(--xr-(?:fg|subtle|muted)\b/.test(src), false,
            `${rel} must not reference nonexistent --xr-fg/--xr-subtle/--xr-muted tokens`);
        assert.ok(src.includes('@media (prefers-color-scheme: light)'),
            `${rel} must provide explicit light-mode contrast rules alongside dark-mode defaults`);
        assert.ok(src.includes('color-scheme: dark') && src.includes('color-scheme: light'),
            `${rel} must set color-scheme for both dark and light modes`);
    }
});


test('guard: Blossom overlays and players force [hidden] { display: none !important }', () => {
    for (const rel of ['src/reader/blossom-modal.js', 'src/reader/blossom-player.js']) {
        const src = readFileSync(join(REPO_ROOT, rel), 'utf8');
        assert.match(src, /\[hidden\]\s*\{\s*display:\s*none\s*!important/,
            `${rel} must enforce [hidden] { display: none !important } so display:flex boxes actually hide`);
    }
});
