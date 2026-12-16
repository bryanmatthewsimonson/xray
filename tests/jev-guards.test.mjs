// Security, host-pin, and structural guard tests for TypeSafe Jev (Slices J.1–J.2).
//
// Pins:
//   1. `jevAssist` ships default-off in FLAGS_DEFAULTS.
//   2. `JEV_API_URL` and `JEV_ORIGIN` are plain HTTPS string literals —
//      no stored preference or poisoned storage value can redirect requests.
//   3. `manifest.json` host_permissions agrees with `JEV_ORIGIN`.
//   4. `jev-client.js` never imports `llm-client.js` or `transcriber-client.js`
//      (so Anthropic keys and `X-Transcriber-Token` never cross to Jev).
//   5. Only the background service worker imports `jev-client.js`.
//   6. `respondJev` refuses content-script senders synchronously on every op.
//   7. `options/jev-section.js` never loads `xray:jev:key` back into the DOM.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const readRepo = (rel) => readFileSync(join(REPO_ROOT, rel), 'utf8');
const stripComments = (src) => src
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/.*$/gm, '$1');

globalThis.fetch = () => { throw new Error('TRIPWIRE: jev-guards reached live network'); };

let _store = {};
globalThis.chrome = {
    runtime: {
        getURL: (p) => `chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/${p || ''}`,
        lastError: null
    },
    storage: {
        local: {
            get(keys, cb) {
                const out = {};
                for (const k of [].concat(keys)) if (k in _store) out[k] = _store[k];
                cb(out);
            },
            set(obj, cb) { Object.assign(_store, obj); if (cb) cb(); },
            remove(keys, cb) { for (const k of [].concat(keys)) delete _store[k]; if (cb) cb(); }
        }
    }
};

const { FLAGS_DEFAULTS } = await import('../src/shared/metadata/feature-flags.js');
const { JEV_ORIGIN, JEV_API_URL, JEV_KEY_STORAGE } = await import('../src/shared/jev-config.js');
const { SPONSORBLOCK_ORIGIN, SPONSORBLOCK_API_BASE } = await import('../src/shared/sponsorblock-client.js');
const { runJevDecision } = await import('../src/shared/jev-client.js');
const { respondJev } = await import('../src/background/jev-handlers.js');

test('guard: jevAssist ships default-off in FLAGS_DEFAULTS', () => {
    assert.equal(FLAGS_DEFAULTS.jevAssist, false);
});

test('guard: JEV_API_URL and JEV_ORIGIN are plain https literals and agree', () => {
    const code = stripComments(readRepo('src/shared/jev-config.js'));
    const urlLine = code.split('\n').find((l) => l.includes('export const JEV_API_URL'));
    const originLine = code.split('\n').find((l) => l.includes('export const JEV_ORIGIN'));
    assert.ok(urlLine && originLine, 'JEV_API_URL and JEV_ORIGIN must be declared in jev-config.js');
    assert.match(urlLine, /=\s*'https:\/\/api\.typesafe\.ai\/v1\/systemone'\s*;/);
    assert.match(originLine, /=\s*'https:\/\/api\.typesafe\.ai'\s*;/);
    assert.equal(new URL(JEV_API_URL).origin, JEV_ORIGIN);
    assert.equal(new URL(JEV_API_URL).protocol, 'https:');
});

test('guard: poisoned storage keys cannot redirect Jev requests off JEV_API_URL', async () => {
    _store = {
        'xray:flags': { jevAssist: true },
        [JEV_KEY_STORAGE]: 'jv_test',
        'xray:jev:url': 'https://evil.example/v1/systemone',
        'xray:jev:base': 'https://evil.example',
        'xray:jev:host': 'evil.example'
    };
    const seen = [];
    const fetchFn = async (url) => {
        seen.push(url);
        return { ok: true, status: 200, json: async () => ({ answers: { ok: { type: 'noul', noul: 0.9 } } }) };
    };
    const res = await runJevDecision({
        state: 'check',
        questions: { ok: { type: 'noul', instructions: 'ok?' } },
        fetchFn
    });
    assert.equal(res.ok, true);
    assert.deepEqual(seen, [JEV_API_URL]);
});

test('guard: manifest.json declares https://api.typesafe.ai/* host_permission', () => {
    const manifest = JSON.parse(readRepo('manifest.json'));
    assert.ok(manifest.host_permissions.includes('https://api.typesafe.ai/*'),
        'manifest.json must document https://api.typesafe.ai/* in host_permissions');
});

test('guard: jev-client.js never imports llm-client.js or transcriber-client.js (credential isolation)', () => {
    const code = stripComments(readRepo('src/shared/jev-client.js'));
    assert.equal(/llm-client|transcriber-client|X-Transcriber-Token|LLM_KEY_STORAGE/.test(code), false,
        'jev-client.js must stay isolated from Anthropic and companion credentials');
});

test('guard: only background modules import jev-client.js', () => {
    for (const entry of [
        'src/content/index.js', 'src/reader/index.js', 'src/options/index.js',
        'src/options/jev-section.js', 'src/sidepanel/index.js', 'src/portal/index.js',
        'src/network/index.js'
    ]) {
        assert.equal(stripComments(readRepo(entry)).includes('jev-client.js'), false,
            `${entry} must not import jev-client.js directly — route via xray:jev:*`);
    }
    assert.ok(stripComments(readRepo('src/background/jev-handlers.js')).includes('jev-client.js'));
});

test('guard: xray:jev:* handlers refuse content-script senders synchronously', () => {
    const contentSender = { url: 'https://example.com/article' };
    for (const op of [
        'config', 'ping', 'triage', 'resolve-entities', 'classify-entity',
        'citation-roles', 'hygiene-scan', 'detect-sponsors', 'cleanup-scan', 'vision-triage'
    ]) {
        let reply = null;
        const asyncRet = respondJev(op, {}, (r) => { reply = r; }, contentSender);
        assert.equal(asyncRet, false, `${op} must refuse synchronously`);
        assert.equal(reply.ok, false);
        assert.match(reply.error, /extension pages only/i);
    }
});

test('guard: SPONSORBLOCK_API_BASE is a plain https literal, matches manifest.json, and is SW-only', () => {
    const code = stripComments(readRepo('src/shared/sponsorblock-client.js'));
    const baseLine = code.split('\n').find((l) => l.includes('export const SPONSORBLOCK_API_BASE'));
    assert.ok(baseLine, 'SPONSORBLOCK_API_BASE must be declared in sponsorblock-client.js');
    assert.match(baseLine, /=\s*'https:\/\/sponsor\.ajay\.app\/api'\s*;/);
    assert.equal(new URL(SPONSORBLOCK_API_BASE).origin, SPONSORBLOCK_ORIGIN);
    const manifest = JSON.parse(readRepo('manifest.json'));
    assert.ok(manifest.host_permissions.includes('https://sponsor.ajay.app/*'));
    for (const entry of [
        'src/content/index.js', 'src/reader/index.js', 'src/options/index.js',
        'src/sidepanel/index.js', 'src/portal/index.js', 'src/network/index.js'
    ]) {
        assert.equal(stripComments(readRepo(entry)).includes('sponsorblock-client.js'), false,
            `${entry} must not import sponsorblock-client.js directly`);
    }
});

test('guard: Jev UI stylesheets use real X-Ray theme tokens and light/dark contrast rules', () => {
    for (const rel of ['src/reader/jev-triage.js', 'src/reader/jev-sponsors.js', 'src/reader/jev-cleanup.js']) {
        const src = readRepo(rel);
        assert.equal(/var\(--xr-(?:fg|subtle|muted)\b/.test(src), false,
            `${rel} must not reference nonexistent --xr-fg/--xr-subtle/--xr-muted tokens`);
        assert.ok(src.includes('@media (prefers-color-scheme: light)'),
            `${rel} must define explicit light-mode contrast rules`);
        assert.ok(src.includes('color-scheme: dark') && src.includes('color-scheme: light'),
            `${rel} must declare color-scheme for both dark and light modes`);
    }
});

test('guard: options/jev-section.js never echoes xray:jev:key back into the DOM', () => {
    const code = stripComments(readRepo('src/options/jev-section.js'));
    assert.equal(/keyInput\.value\s*=\s*savedKey/.test(code), false,
        'jev-section.js must never populate the password input with the saved key');
    const html = readRepo('src/options/options.html');
    assert.match(html, /id="pref-jev-key"[^>]*type="password"|type="password"[^>]*id="pref-jev-key"/);
    assert.match(html, /id="jev-key-status"/);
    assert.match(html, /id="jev-key-clear"/);
});
