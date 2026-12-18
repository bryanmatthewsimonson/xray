// Unit tests for TypeSafe Jev capture triage (Slice J.2).

import { test } from 'node:test';
import assert from 'node:assert/strict';

globalThis.chrome = globalThis.chrome || {
    storage: { local: { get(_k, cb) { cb({}); }, set(_o, cb) { if (cb) cb(); }, remove(_k, cb) { if (cb) cb(); } } }
};

const { SOURCE_TYPES } = await import('../src/shared/truth-taxonomy.js');
const { BEATS, BEATS_VERSION } = await import('../src/shared/audit/beats.js');
const { isLicensedEstimate } = await import('../src/shared/estimate.js');
const { validateJevQuestions } = await import('../src/shared/jev-config.js');
const {
    JEV_TRIAGE_VERSION,
    JEV_TRIAGE_MAX_BODY_CHARS,
    SOURCE_TYPE_CRITERIA,
    BEAT_DESCRIPTIONS,
    MAX_SUGGESTED_BEATS,
    buildTriageRequest,
    interpretTriageAnswers,
    formatSourceTypeSpread
} = await import('../src/shared/jev-triage.js');
const {
    buildTriageInputFromArticle,
    hasBeatKeyword,
    addBeatKeyword
} = await import('../src/reader/jev-triage.js');

test('drift guard: SOURCE_TYPE_CRITERIA matches SOURCE_TYPES 1:1', () => {
    assert.deepEqual(Object.keys(SOURCE_TYPE_CRITERIA).sort(), [...SOURCE_TYPES].sort());
    for (const st of SOURCE_TYPES) {
        assert.ok(typeof SOURCE_TYPE_CRITERIA[st] === 'string' && SOURCE_TYPE_CRITERIA[st].length > 20);
    }
});

test('drift guard: BEAT_DESCRIPTIONS matches BEATS (beats-v1) 1:1', () => {
    assert.deepEqual(Object.keys(BEAT_DESCRIPTIONS).sort(), [...BEATS].sort());
    for (const slug of BEATS) {
        assert.ok(typeof BEAT_DESCRIPTIONS[slug] === 'string' && BEAT_DESCRIPTIONS[slug].length > 10);
    }
});

test('buildTriageRequest builds valid parallel Jev questions and bounds excerpt length', () => {
    const longBody = 'A'.repeat(JEV_TRIAGE_MAX_BODY_CHARS + 5000);
    const req = buildTriageRequest({
        title: 'Why the Fed Should Pause',
        url: 'https://example.substack.com/p/fed-pause',
        domain: 'example.substack.com',
        byline: 'Jane Analyst',
        bodyText: longBody,
        wordCount: 3200
    });

    assert.equal(req.truncated, true);
    assert.equal(req.state.excerpt_truncated, true);
    assert.equal(req.state.body_excerpt.length, JEV_TRIAGE_MAX_BODY_CHARS);
    assert.equal(validateJevQuestions(req.questions).ok, true);
    // 1 source_type + 5 integrity/opinion nouls + 24 beats = 30 parallel questions
    assert.equal(Object.keys(req.questions).length, 6 + BEATS.length);
});

test('interpretTriageAnswers classifies opinion, multi-label beats, flags, and Art. 5.2 estimate', () => {
    const raw = {
        source_type: {
            type: 'choice',
            choice: 'analysis',
            confidence: 0.89,
            probabilities: {
                'analysis': 0.84,
                'reporting': 0.11,
                'reference': 0.03,
                'primary-record': 0.01,
                'primary-research': 0.01
            }
        },
        is_opinion: { type: 'noul', noul: 0.91 },
        is_satire: { type: 'noul', noul: 0.02 },
        is_sponsored: { type: 'noul', noul: 0.04 },
        is_paywall_truncated: { type: 'noul', noul: 0.88 },
        is_broken_capture: { type: 'noul', noul: 0.03 },
        'beat_monetary-policy': { type: 'noul', noul: 0.93 },
        'beat_banking': { type: 'noul', noul: 0.81 },
        'beat_fiscal-policy': { type: 'noul', noul: 0.76 },
        'beat_bitcoin': { type: 'noul', noul: 0.72 },
        'beat_elections': { type: 'noul', noul: 0.69 },
        'beat_ai': { type: 'noul', noul: 0.12 }
    };

    const out = interpretTriageAnswers(raw, { model: 'jev-1.14', usage: { input_tokens: 4100 } });
    assert.equal(out.version, JEV_TRIAGE_VERSION);
    assert.equal(out.beatsVersion, BEATS_VERSION);
    assert.equal(out.sourceType.suggested, 'analysis');
    assert.equal(out.sourceType.recommendedAuditFamily, 'opinion');
    assert.equal(out.sourceType.mixed, false);
    assert.equal(out.beats.length, MAX_SUGGESTED_BEATS);
    assert.deepEqual(out.beats.map((b) => b.slug), ['monetary-policy', 'banking', 'fiscal-policy', 'bitcoin']);
    assert.equal(out.flags.isPaywallTruncated.flagged, true);
    assert.equal(out.flags.isSatire.flagged, false);
    assert.equal(out.flags.isBrokenCapture.flagged, false);
    assert.equal(isLicensedEstimate(out.estimate), true, 'triage output must carry a valid Art. 5.2 estimate envelope');
    assert.match(formatSourceTypeSpread(out.sourceType), /84% Analysis \/ commentary/);
});

test('interpretTriageAnswers flags mixed signal on close margins or opinion cross-check disagreement', () => {
    const closeMargin = interpretTriageAnswers({
        source_type: {
            choice: 'reporting',
            probabilities: { reporting: 0.52, analysis: 0.44, reference: 0.04, 'primary-record': 0, 'primary-research': 0 }
        },
        is_opinion: { noul: 0.48 }
    });
    assert.equal(closeMargin.sourceType.mixed, true);

    const disagrees = interpretTriageAnswers({
        source_type: {
            choice: 'reporting',
            probabilities: { reporting: 0.82, analysis: 0.12, reference: 0.06, 'primary-record': 0, 'primary-research': 0 }
        },
        is_opinion: { noul: 0.78 }
    });
    assert.equal(disagrees.sourceType.mixed, true);
});

test('reader helpers build clean input and deduplicate canonical beat tags case-insensitively', () => {
    const article = {
        title: 'Test',
        url: 'https://example.com/a',
        domain: 'example.com',
        byline: 'Reporter',
        keywords: ['Public-Health']
    };
    const inp = buildTriageInputFromArticle(article, 'Body markdown here.');
    assert.equal(inp.title, 'Test');
    assert.equal(inp.bodyText, 'Body markdown here.');

    assert.equal(hasBeatKeyword(article, 'public-health'), true);
    assert.equal(addBeatKeyword(article, 'public-health'), false);
    assert.equal(addBeatKeyword(article, 'monetary-policy'), true);
    assert.deepEqual(article.keywords, ['Public-Health', 'monetary-policy']);
});

test('respondJev triage caches by articleHash in session storage and honors force bypass', async () => {
    const localStore = {
        'xray:flags': { jevAssist: true },
        'xray:jev:key': 'jv_live_cache_test',
        'xray:jev:model': 'jev-1.14'
    };
    const sessionStore = {};
    globalThis.chrome = {
        runtime: {
            getURL: (p) => `chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/${p || ''}`,
            lastError: null
        },
        storage: {
            local: {
                get(keys, cb) {
                    const out = {};
                    for (const k of [].concat(keys)) if (k in localStore) out[k] = localStore[k];
                    cb(out);
                },
                set(obj, cb) { Object.assign(localStore, obj); if (cb) cb(); },
                remove(keys, cb) { for (const k of [].concat(keys)) delete localStore[k]; if (cb) cb(); }
            },
            session: {
                get(keys, cb) {
                    const out = {};
                    for (const k of [].concat(keys)) if (k in sessionStore) out[k] = sessionStore[k];
                    cb(out);
                },
                set(obj, cb) { Object.assign(sessionStore, obj); if (cb) cb(); }
            }
        }
    };

    let fetchCount = 0;
    const prevFetch = globalThis.fetch;
    globalThis.fetch = async () => {
        fetchCount++;
        return {
            ok: true,
            status: 200,
            json: async () => ({
                model: 'jev-1.14',
                answers: {
                    source_type: {
                        type: 'choice',
                        choice: 'reporting',
                        confidence: 0.9,
                        probabilities: { reporting: 0.9, analysis: 0.06, reference: 0.02, 'primary-record': 0.01, 'primary-research': 0.01 }
                    },
                    is_opinion: { type: 'noul', noul: 0.1 }
                }
            })
        };
    };

    try {
        const { respondJev } = await import('../src/background/jev-handlers.js');
        const extSender = { url: 'chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/src/reader/index.html' };
        const hash = 'a'.repeat(64);
        const invoke = (msg) => new Promise((resolve) => {
            respondJev('triage', msg, resolve, extSender);
        });

        const first = await invoke({
            articleHash: hash,
            input: { title: 'Breaking Dispatch', bodyText: 'Officials announced new figures today.' }
        });
        assert.equal(first.ok, true);
        assert.equal(first.cached, false);
        assert.equal(first.triage.sourceType.suggested, 'reporting');
        assert.equal(fetchCount, 1);

        const second = await invoke({
            articleHash: hash,
            input: { title: 'Breaking Dispatch', bodyText: 'Officials announced new figures today.' }
        });
        assert.equal(second.ok, true);
        assert.equal(second.cached, true);
        assert.equal(fetchCount, 1, 'second call with same articleHash must hit session cache');

        const forced = await invoke({
            articleHash: hash,
            force: true,
            input: { title: 'Breaking Dispatch', bodyText: 'Officials announced new figures today.' }
        });
        assert.equal(forced.ok, true);
        assert.equal(forced.cached, false);
        assert.equal(fetchCount, 2, 'force: true must bypass session cache');
    } finally {
        globalThis.fetch = prevFetch;
    }
});
