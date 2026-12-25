// Regression tests for API-hook buffer memory bounds (byte cap, single-event cap,
// count cap, and TTL expiry).

import { test } from 'node:test';
import assert from 'node:assert/strict';

const listeners = new Set();
globalThis.window = {
    addEventListener(type, fn) { if (type === 'message') listeners.add(fn); },
    removeEventListener(type, fn) { if (type === 'message') listeners.delete(fn); },
    postMessage() {}
};

function emitApiEvent(url, body) {
    for (const fn of [...listeners]) {
        fn({
            source: globalThis.window,
            data: { type: 'xr:apihook:event', url, method: 'POST', headers: {}, body }
        });
    }
}

const {
    MAX_EVENTS,
    MAX_TOTAL_BYTES,
    MAX_EVENT_BYTES,
    EVENT_TTL_MS,
    installBufferListener,
    findApiHookEvents,
    _resetForTests
} = await import('../src/shared/api-hook-buffer.js');

test('api-hook-buffer drops single events exceeding MAX_EVENT_BYTES', () => {
    _resetForTests();
    const teardown = installBufferListener();
    try {
        const tooBig = 'x'.repeat(Math.floor(MAX_EVENT_BYTES / 2) + 10);
        emitApiEvent('https://api.example/huge', tooBig);
        emitApiEvent('https://api.example/small', '{"ok":true}');
        const items = findApiHookEvents(() => true);
        assert.equal(items.length, 1);
        assert.equal(items[0].url, 'https://api.example/small');
    } finally {
        teardown();
    }
});

test('api-hook-buffer evicts oldest events to stay within MAX_TOTAL_BYTES and MAX_EVENTS', () => {
    _resetForTests();
    const teardown = installBufferListener();
    try {
        // Each event is ~1 MiB in UTF-16 (512 KiB chars); pushing 6 must cap total <= MAX_TOTAL_BYTES (4 MiB).
        const halfMibChars = 'a'.repeat(512 * 1024);
        for (let i = 0; i < 6; i++) {
            emitApiEvent(`https://api.example/batch/${i}`, halfMibChars);
        }
        const items = findApiHookEvents(() => true);
        const totalBytes = items.reduce((s, e) => s + e.body.length * 2, 0);
        assert.ok(totalBytes <= MAX_TOTAL_BYTES, `totalBytes ${totalBytes} <= ${MAX_TOTAL_BYTES}`);
        assert.equal(items.length, 4);
        assert.equal(items[0].url, 'https://api.example/batch/2', 'oldest events evicted first');

        // Small events still obey MAX_EVENTS.
        _resetForTests();
        const td2 = installBufferListener();
        try {
            for (let i = 0; i < MAX_EVENTS + 10; i++) {
                emitApiEvent(`https://api.example/tiny/${i}`, '{}');
            }
            const tiny = findApiHookEvents(() => true);
            assert.equal(tiny.length, MAX_EVENTS);
            assert.equal(tiny[0].url, 'https://api.example/tiny/10');
        } finally {
            td2();
        }
    } finally {
        teardown();
    }
});

test('api-hook-buffer prunes events older than EVENT_TTL_MS', () => {
    _resetForTests();
    const origNow = Date.now;
    let fakeNow = 1_700_000_000_000;
    Date.now = () => fakeNow;
    const teardown = installBufferListener();
    try {
        emitApiEvent('https://api.example/old', 'old-body');
        fakeNow += EVENT_TTL_MS + 1000;
        assert.equal(findApiHookEvents(() => true).length, 0, 'expired event pruned on query');
        emitApiEvent('https://api.example/fresh', 'fresh-body');
        const items = findApiHookEvents(() => true);
        assert.equal(items.length, 1);
        assert.equal(items[0].url, 'https://api.example/fresh');
    } finally {
        teardown();
        Date.now = origNow;
    }
});
