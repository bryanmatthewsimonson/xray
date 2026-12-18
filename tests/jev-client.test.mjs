// Unit tests for TypeSafe Jev config & SW client (Slice J.1).
//
// Tripwires global fetch so no test can ever hit the real network.

import { test } from 'node:test';
import assert from 'node:assert/strict';

globalThis.fetch = () => { throw new Error('TRIPWIRE: jev-client test reached live network'); };

let _store = {};
globalThis.chrome = {
    storage: {
        local: {
            get(keys, cb) {
                const out = {};
                const list = Array.isArray(keys) ? keys : [keys];
                for (const k of list) if (k in _store) out[k] = _store[k];
                cb(out);
            },
            set(obj, cb) { Object.assign(_store, obj); if (cb) cb(); },
            remove(keys, cb) {
                for (const k of [].concat(keys)) delete _store[k];
                if (cb) cb();
            }
        }
    }
};

const {
    JEV_ORIGIN, JEV_API_URL, JEV_KEY_STORAGE, JEV_MODEL_STORAGE, JEV_AUTO_TRIAGE_STORAGE,
    DEFAULT_JEV_MODEL, resolveJevModel, validateJevQuestions
} = await import('../src/shared/jev-config.js');
const { getJevConfig, runJevDecision, pingJev } = await import('../src/shared/jev-client.js');

const instantSleep = async () => {};

function seedEnabled({ key = 'jv_test_key', model = 'jev-latest', autoTriage = false, enabled = true } = {}) {
    _store = {};
    if (enabled) _store['xray:flags'] = { jevAssist: true };
    if (key) _store[JEV_KEY_STORAGE] = key;
    if (model) _store[JEV_MODEL_STORAGE] = model;
    if (autoTriage) _store[JEV_AUTO_TRIAGE_STORAGE] = true;
}

test('resolveJevModel maps known ids and falls back to DEFAULT_JEV_MODEL', () => {
    assert.equal(resolveJevModel('jev-1.14'), 'jev-1.14');
    assert.equal(resolveJevModel('jev-1.13'), 'jev-1.13');
    assert.equal(resolveJevModel('jev-latest'), 'jev-latest');
    assert.equal(resolveJevModel('unknown-model'), DEFAULT_JEV_MODEL);
    assert.equal(resolveJevModel(''), DEFAULT_JEV_MODEL);
});

test('validateJevQuestions accepts valid noul/choice/score/box questions and rejects bad shapes', () => {
    assert.equal(validateJevQuestions({
        flag: { type: 'noul', instructions: 'Is this true?' },
        cat: { type: 'choice', instructions: 'Pick one.', criteria: { a: 'Option A', b: 'Option B' } },
        rank: { type: 'score', instructions: 'Score it.', legend: { '0': 'Low', '1': 'High' } },
        loc: { type: 'box', instructions: 'Find the chart.' }
    }).ok, true);

    assert.equal(validateJevQuestions({}).ok, false);
    assert.equal(validateJevQuestions({ x: { type: 'text', instructions: 'nope' } }).ok, false);
    assert.equal(validateJevQuestions({ x: { type: 'choice', instructions: 'one', criteria: { only: '1' } } }).ok, false);
    assert.equal(validateJevQuestions({ x: { type: 'score', instructions: 'one', legend: { '0': 'only' } } }).ok, false);
    assert.equal(validateJevQuestions({ x: { type: 'noul', instructions: '   ' } }).ok, false);
});

test('getJevConfig never returns the raw key and reports readiness accurately', async () => {
    seedEnabled({ enabled: false, key: '' });
    const off = await getJevConfig();
    assert.deepEqual(off, { enabled: false, hasKey: false, ready: false, model: DEFAULT_JEV_MODEL, autoTriage: false });
    assert.equal('key' in off, false);

    seedEnabled({ enabled: true, key: 'jv_secret_value', model: 'jev-1.14', autoTriage: true });
    const on = await getJevConfig();
    assert.deepEqual(on, { enabled: true, hasKey: true, ready: true, model: 'jev-1.14', autoTriage: true });
    assert.ok(!JSON.stringify(on).includes('jv_secret_value'));
});

test('runJevDecision refuses when flag is off or key is missing (zero network calls)', async () => {
    let called = 0;
    const fetchFn = async () => { called++; return { ok: true, json: async () => ({ answers: {} }) }; };

    seedEnabled({ enabled: false, key: 'jv_test' });
    const r1 = await runJevDecision({
        state: 'hello',
        questions: { q: { type: 'noul', instructions: 'Yes?' } },
        fetchFn
    });
    assert.equal(r1.ok, false);
    assert.match(r1.error, /disabled/i);
    assert.equal(called, 0);

    seedEnabled({ enabled: true, key: '' });
    const r2 = await runJevDecision({
        state: 'hello',
        questions: { q: { type: 'noul', instructions: 'Yes?' } },
        fetchFn
    });
    assert.equal(r2.ok, false);
    assert.match(r2.error, /key/i);
    assert.equal(called, 0);
});

test('runJevDecision posts to pinned JEV_API_URL with Bearer auth and returns parsed answers', async () => {
    seedEnabled({ key: 'jv_live_abc', model: 'jev-1.14' });
    const calls = [];
    const fetchFn = async (url, init) => {
        calls.push({ url, init });
        return {
            ok: true,
            status: 200,
            json: async () => ({
                model: 'jev-1.14',
                answers: { is_op: { type: 'noul', noul: 0.91 } },
                usage: { input_tokens: 120, cost: 0.000005 }
            })
        };
    };

    const res = await runJevDecision({
        state: { title: 'Test', body: 'Opinion text' },
        questions: { is_op: { type: 'noul', instructions: 'Is this opinion?' } },
        fetchFn,
        sleepFn: instantSleep
    });

    assert.equal(res.ok, true);
    assert.equal(res.model, 'jev-1.14');
    assert.equal(res.answers.is_op.noul, 0.91);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, JEV_API_URL);
    assert.equal(new URL(calls[0].url).origin, JEV_ORIGIN);
    assert.equal(calls[0].init.headers.Authorization, 'Bearer jv_live_abc');
    assert.equal(calls[0].init.headers['TypeSafe-Danger-Zone-Long-Context'], undefined);
});

test('runJevDecision retries once on HTTP 429 and surfaces clean 401 message without key leak', async () => {
    seedEnabled({ key: 'jv_super_secret' });
    let attempts = 0;
    const retryFetch = async () => {
        attempts++;
        if (attempts === 1) {
            return { ok: false, status: 429, headers: { get: () => '0' }, text: async () => 'rate limit' };
        }
        return {
            ok: true,
            status: 200,
            json: async () => ({ model: 'jev-latest', answers: { ok: { type: 'noul', noul: 0.99 } } })
        };
    };

    const recovered = await runJevDecision({
        state: 'hello',
        questions: { ok: { type: 'noul', instructions: 'ok?' } },
        fetchFn: retryFetch,
        sleepFn: instantSleep
    });
    assert.equal(recovered.ok, true);
    assert.equal(attempts, 2);

    const unauthFetch = async () => ({
        ok: false,
        status: 401,
        text: async () => JSON.stringify({ error: 'unauthorized' })
    });
    const failed = await pingJev({ fetchFn: unauthFetch, sleepFn: instantSleep });
    assert.equal(failed.ok, false);
    assert.equal(failed.status, 401);
    assert.match(failed.error, /rejected the API key/i);
    assert.ok(!failed.error.includes('jv_super_secret'));
});
