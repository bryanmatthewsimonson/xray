// URL alias layer (url-aliases.js). Load-bearing pins: resolution is
// idempotent (non-aliases come back unchanged), writes flatten chains
// so lookups stay one hop, cycles are refused, and both ends go
// through the unified normalizer.

import { test } from 'node:test';
import assert from 'node:assert/strict';

// storage.js touches chrome.storage at module load; stub it first.
const _stateStore = new Map();
globalThis.chrome = {
    storage: {
        local: {
            get(keys, cb) {
                if (keys === null) { cb(Object.fromEntries(_stateStore)); return; }
                const out = {};
                for (const k of Array.isArray(keys) ? keys : [keys]) {
                    if (_stateStore.has(k)) out[k] = _stateStore.get(k);
                }
                cb(out);
            },
            set(obj, cb) {
                for (const [k, v] of Object.entries(obj)) _stateStore.set(k, v);
                cb && cb();
            },
            remove(keys, cb) {
                for (const k of Array.isArray(keys) ? keys : [keys]) _stateStore.delete(k);
                cb && cb();
            }
        }
    }
};

const { recordAlias, resolveAlias, loadAliasMap, loadDiscoveryAliasMap, resolveWithMap } =
    await import('../src/shared/url-aliases.js');
const { Utils } = await import('../src/shared/utils.js');

function resetState() { _stateStore.clear(); }

const ORIGINAL = 'https://example.com/story';
const MIRROR   = 'https://archive.ph/AbC12';
const MIRROR2  = 'https://12ft.io/proxy?q=https://example.com/story-alt';

test('resolveAlias is idempotent: a URL nobody aliased comes back as itself', async () => {
    resetState();
    assert.equal(await resolveAlias(ORIGINAL), Utils.normalizeUrl(ORIGINAL));
    assert.equal(await resolveAlias(''), '');
});

test('recordAlias + resolveAlias: basic round trip, normalized both ends', async () => {
    resetState();
    assert.equal(await recordAlias(MIRROR, ORIGINAL), true);
    assert.equal(await resolveAlias(MIRROR), Utils.normalizeUrl(ORIGINAL));
    // A differently-written form of the same alias resolves too — the
    // unified normalizer keys the map.
    assert.equal(await resolveAlias('https://archive.ph/AbC12#frag'),
        Utils.normalizeUrl(ORIGINAL));
});

test('self-aliases and invalid URLs are no-ops', async () => {
    resetState();
    assert.equal(await recordAlias(ORIGINAL, ORIGINAL), false);
    assert.equal(await recordAlias('', ORIGINAL), false);
    assert.equal(await recordAlias(MIRROR, ''), false);
    assert.deepEqual(await loadAliasMap(), {});
});

test('writes flatten chains: lookups stay one hop', async () => {
    resetState();
    // B → C first, then A → B: A must store C directly.
    await recordAlias(MIRROR, ORIGINAL);              // B → C
    await recordAlias(MIRROR2, MIRROR);               // A → B (flattens to C)
    const map = await loadAliasMap();
    assert.equal(map[Utils.normalizeUrl(MIRROR2)], Utils.normalizeUrl(ORIGINAL));
    assert.equal(await resolveAlias(MIRROR2), Utils.normalizeUrl(ORIGINAL));
});

test('re-pointing: aliasing an existing target re-points its dependents', async () => {
    resetState();
    // A → B, then B itself turns out to be an alias of C.
    await recordAlias(MIRROR2, MIRROR);               // A → B
    await recordAlias(MIRROR, ORIGINAL);              // B → C
    const map = await loadAliasMap();
    assert.equal(map[Utils.normalizeUrl(MIRROR2)], Utils.normalizeUrl(ORIGINAL), 'A re-pointed to C');
    assert.equal(map[Utils.normalizeUrl(MIRROR)], Utils.normalizeUrl(ORIGINAL));
});

test('cycles are refused', async () => {
    resetState();
    await recordAlias(MIRROR, ORIGINAL);              // B → C
    assert.equal(await recordAlias(ORIGINAL, MIRROR), false, 'C → B would cycle');
    // The map is unchanged and resolution still terminates.
    assert.equal(await resolveAlias(MIRROR), Utils.normalizeUrl(ORIGINAL));
    assert.equal(await resolveAlias(ORIGINAL), Utils.normalizeUrl(ORIGINAL));
});

test('resolveWithMap survives a hand-corrupted cyclic map', () => {
    const a = Utils.normalizeUrl('https://a.example/x');
    const b = Utils.normalizeUrl('https://b.example/y');
    const cyclic = { [a]: b, [b]: a };
    assert.equal(resolveWithMap(cyclic, a), b, 'terminates, one hop wins');
});

test('pre-sort discovery targets stay synchronized with url_aliases across mirror directives and chains', async () => {
    resetState();
    const local = 'https://library.example/article';
    const local2 = 'https://library.example/article-copy';
    // Clean aliases do not write url_discovery_aliases at all
    await recordAlias(MIRROR, ORIGINAL);
    assert.equal(_stateStore.has('url_discovery_aliases'), false);

    // Mirror alias with unsorted query + directive preserves pre-sort clean discovery URL while keeping url_aliases unchanged
    const rawDirty = `https://web.archive.org/web/20250101/${ORIGINAL}?z=9&text=glossary&a=1${encodeURIComponent('#:~:text=SAMPLE-SELECTION')}`;
    await recordAlias(local, rawDirty);
    const map = await loadAliasMap();
    const disc = await loadDiscoveryAliasMap();
    assert.equal(map[local], Utils.normalizeUrl(rawDirty));
    assert.deepEqual(disc[local], { for: map[local], url: `${ORIGINAL}?a=1&text=glossary&z=9` });

    // Chain flattening propagates clean discovery target; overwriting with a clean URL removes stale entry
    await recordAlias(local2, local);
    assert.deepEqual((await loadDiscoveryAliasMap())[local2], disc[local]);
    await recordAlias(local, ORIGINAL);
    assert.equal((await loadDiscoveryAliasMap())[local], undefined);

    // Chaining onto a legacy dirty short-mirror entry without url_discovery_aliases emits an explicit suppress marker
    resetState();
    const legacyDirty = `${ORIGINAL}?text=SAMPLE-SELECTION&z=9%23%3A~%3Afoo%3D1`;
    _stateStore.set('url_aliases', JSON.stringify({ [MIRROR]: legacyDirty }));
    await recordAlias(local, MIRROR);
    assert.deepEqual((await loadDiscoveryAliasMap())[local], { for: legacyDirty, url: '' });
});

test('alias observations queued in one page preserve both records and both clean targets', async () => {
    resetState();
    const urls = ['https://library.example/a', 'https://library.example/b'];
    const target = 'https://archive.ph/newest/' + ORIGINAL + '?z=9&a=1%23:~:text=SELECTED';
    assert.deepEqual(await Promise.all(urls.map((u) => recordAlias(u, target))), [true, true]);
    const aliases = await loadAliasMap(), hints = await loadDiscoveryAliasMap();
    for (const u of urls) {
        assert.equal(aliases[u], Utils.normalizeUrl(target));
        assert.equal(hints[u].url, ORIGINAL + '?a=1&z=9');
    }
});

test('one failed storage write leaves the last valid alias and discovery target intact', async (t) => {
    resetState();
    await recordAlias(MIRROR, ORIGINAL);
    const before = [..._stateStore];
    const store = globalThis.chrome.storage.local;
    const write = store.set;
    const intercepted = t.mock.method(store, 'set', (values, cb) => {
        if (!('url_discovery_aliases' in values)) return write(values, cb);
        globalThis.chrome.runtime = { lastError: { message: 'simulated quota error' } };
        try { cb(); } finally { delete globalThis.chrome.runtime; }
    });
    assert.equal(await recordAlias(MIRROR, ORIGINAL + '?z=9%23:~:text=S'), false);
    assert.deepEqual([..._stateStore], before);
    intercepted.mock.restore();
    assert.equal(await recordAlias(MIRROR, ORIGINAL + '?v=2'), true);
    assert.equal(await resolveAlias(MIRROR), ORIGINAL + '?v=2');
});

test('a failed map read aborts the write without dropping earlier captures', async (t) => {
    resetState();
    await recordAlias(MIRROR, ORIGINAL);
    const before = [..._stateStore], store = globalThis.chrome.storage.local, read = store.get;
    for (const failed of ['url_aliases', 'url_discovery_aliases']) {
        const intercept = t.mock.method(store, 'get', (keys, cb) => {
            if (!keys.includes(failed)) return read(keys, cb);
            globalThis.chrome.runtime = { lastError: { message: 'simulated read error' } };
            try { cb(); } finally { delete globalThis.chrome.runtime; }
        });
        await assert.rejects(recordAlias(MIRROR2, ORIGINAL), /read failed/);
        intercept.mock.restore();
        assert.deepEqual([..._stateStore], before);
    }
});

test('two extension pages keep both alias observations without taking a web page lock', async () => {
    resetState();
    const second = await import('../src/shared/url-aliases.js?secondPage');
    const originalLocation = Object.getOwnPropertyDescriptor(globalThis, 'location');
    const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    let tail = Promise.resolve();
    const locks = { request(name, work) {
        assert.equal(globalThis.location.protocol, 'chrome-extension:');
        const run = tail.then(work);
        tail = run.catch(() => {});
        return run;
    }};
    try {
        Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { locks } });
        Object.defineProperty(globalThis, 'location', { configurable: true, value: { protocol: 'chrome-extension:' } });
        const first = 'https://library.example/one', other = 'https://library.example/two';
        const mirror = 'https://archive.ph/newest/https://example.com/';
        await Promise.all([recordAlias(first, mirror + 'a%23:~:text=A'), second.recordAlias(other, mirror + 'b%23:~:text=B')]);
        const map = await loadAliasMap(), hints = await loadDiscoveryAliasMap();
        for (const [alias, slug] of [[first, 'a'], [other, 'b']]) {
            assert.ok(map[alias]);
            assert.equal(hints[alias].for, map[alias]);
            assert.equal(hints[alias].url, 'https://example.com/' + slug);
        }
        globalThis.location.protocol = 'https:';
        assert.ok(await recordAlias(MIRROR, ORIGINAL));
        assert.equal(await resolveAlias(MIRROR), ORIGINAL);
    } finally {
        if (originalLocation) Object.defineProperty(globalThis, 'location', originalLocation);
        else delete globalThis.location;
        if (originalNavigator) Object.defineProperty(globalThis, 'navigator', originalNavigator);
        else delete globalThis.navigator;
    }
});
