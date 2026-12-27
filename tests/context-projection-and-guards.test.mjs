// Unit & security-guard tests for unified Page Context Projection
// (`src/shared/context/projection.js`), strict content-script boundary
// stripping (`src/shared/context/lookup-strip.js`), and YouTube/media
// timestamp resolution (`src/shared/context/media-time.js`).
//
// Includes an end-to-end "self-serving press release vs prior court perjury"
// investigative scenario using authentic X-Ray NOSTR wire event shapes
// (matching `tests/fixtures/wire/*.json`), proving every X-Ray NOSTR kind
// surfaces in context while honoring CONSTITUTION Art. 4.4 / 5 / 6 / 7
// and R-017 / R-026.

import { test } from 'node:test';
import assert from 'node:assert/strict';

globalThis.chrome = globalThis.chrome || {
    runtime: { getURL: (p) => `chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/${p || ''}`, lastError: null },
    storage: { local: { get(_k, cb) { cb({}); }, set(_o, cb) { if (cb) cb(); }, remove(_k, cb) { if (cb) cb(); } } }
};

const { buildPageContext } = await import('../src/shared/context/projection.js');
const {
    LOOKUP_ALLOWED_KEYS,
    LOOKUP_FORBIDDEN_KEYS,
    sanitizeAnchor,
    toLookupItems,
    toLookupSummary
} = await import('../src/shared/context/lookup-strip.js');
const {
    timeRangeFromSelectors,
    quoteToMediaRange,
    resolveItemMediaTime
} = await import('../src/shared/context/media-time.js');

const PK_SELF = '1'.repeat(64);
const PK_CIRCLE_A = 'a'.repeat(64);
const PK_CIRCLE_B = 'b'.repeat(64);
const PK_STRANGER = 'c'.repeat(64);
const PK_ENTITY = 'e'.repeat(64);
const HASH_PRESS = '9'.repeat(64);
const PRESS_URL = 'https://example.com/press-release-2026';
const COURT_URL = 'https://example.org/court-deposition-2024';
const REBUTTAL_URL = 'https://example.org/rebuttal-post';

function collectAllKeys(obj, out = new Set()) {
    if (!obj || typeof obj !== 'object') return out;
    if (Array.isArray(obj)) {
        for (const el of obj) collectAllKeys(el, out);
        return out;
    }
    for (const [k, v] of Object.entries(obj)) {
        out.add(k);
        collectAllKeys(v, out);
    }
    return out;
}

function buildPressReleaseScenario() {
    const pressClaimCoord = `30040:${PK_CIRCLE_A}:claim_press_0001`;
    const courtClaimCoord = `30040:${PK_CIRCLE_A}:claim_court_2024`;

    // 1. Foreign 30040 claim on the self-serving press release (authentic wire format)
    const evPressClaim = {
        id: 'ev_claim_press',
        kind: 30040,
        pubkey: PK_CIRCLE_A,
        created_at: 1730000100,
        tags: [
            ['d', 'claim_press_0001'],
            ['r', PRESS_URL],
            ['title', 'Official 2026 Press Release'],
            ['x', HASH_PRESS],
            ['quote', 'we had zero contact with the offshore broker prior to 2025'],
            ['anchor', JSON.stringify([{
                type: 'TextQuoteSelector',
                prefix: 'To be clear, ',
                exact: 'we had zero contact with the offshore broker prior to 2025',
                suffix: '.'
            }])],
            ['p', PK_ENTITY, '', 'about']
        ],
        content: 'Company states it had zero contact with the offshore broker prior to 2025.'
    };

    // 2. Foreign 30040 claim from an earlier 2024 sworn court deposition (DIFFERENT URL!)
    const evCourtClaim = {
        id: 'ev_claim_court',
        kind: 30040,
        pubkey: PK_CIRCLE_A,
        created_at: 1710000000,
        tags: [
            ['d', 'claim_court_2024'],
            ['r', COURT_URL],
            ['title', '2024 Sworn Deposition Transcript'],
            ['quote', 'Yes, I met with the broker three times in 2023 to arrange the wire.']
        ],
        content: 'Under oath in 2024 deposition, CFO confirmed three wire meetings with the offshore broker in 2023.'
    };

    // 3. Foreign 30055 cross-claim link exposing perjury contradiction
    const evContradiction = {
        id: 'ev_link_perjury',
        kind: 30055,
        pubkey: PK_CIRCLE_A,
        created_at: 1730000200,
        tags: [
            ['d', 'rel:perjury001'],
            ['a', pressClaimCoord, '', 'source'],
            ['a', courtClaimCoord, '', 'target'],
            ['relationship', 'contradicts'],
            ['r', PRESS_URL],
            ['r', COURT_URL],
            ['suggested-by', 'user']
        ],
        content: 'Directly contradicts the CFO’s 2024 sworn testimony — potential perjury omission.'
    };

    // 4. Two disagreeing 30063 verdicts from two Circle adjudicators (rendered side-by-side, NEVER averaged!)
    const evVerdictA = {
        id: 'ev_verdict_a',
        kind: 30063,
        pubkey: PK_CIRCLE_A,
        created_at: 1730000300,
        tags: [
            ['d', 'verdict:aaa001'],
            ['a', pressClaimCoord, '', 'proposition-claim'],
            ['L', 'xray/adjudication'],
            ['l', 'established-false', 'xray/adjudication'],
            ['proposition-class', 'event-fact'],
            ['criteria', 'Sworn deposition transcript and bank wire records.'],
            ['standard', 'clear-and-convincing'],
            ['evidence-against', 'Deposition p. 14: met three times in 2023.', 'tier-1', COURT_URL],
            ['caveat', 'Transcript excerpt covers parent entity only; subsidiary filings pending.'],
            ['r', PRESS_URL]
        ],
        content: 'Refuted by signed 2024 deposition transcript and bank wire exhibits.'
    };
    const evVerdictB = {
        id: 'ev_verdict_b',
        kind: 30063,
        pubkey: PK_CIRCLE_B,
        created_at: 1730000350,
        tags: [
            ['d', 'verdict:bbb002'],
            ['a', pressClaimCoord, '', 'proposition-claim'],
            ['L', 'xray/adjudication'],
            ['l', 'contested', 'xray/adjudication'],
            ['proposition-class', 'event-fact'],
            ['criteria', 'Unredacted corporate registry plus deposition exhibits.'],
            ['standard', 'beyond-reasonable-doubt'],
            ['evidence-for', '2025 internal counsel letter denying parent-level contract.', 'tier-2', PRESS_URL],
            ['evidence-against', '2024 sworn deposition referencing 2023 broker meetings.', 'tier-1', COURT_URL],
            ['caveat', 'Awaiting unredacted Exhibit C to confirm corporate entity match.'],
            ['r', PRESS_URL]
        ],
        content: 'Awaiting unredacted Exhibit C to confirm the broker corporate identity.'
    };

    // 5. Foreign 30064 Words-vs-Deeds integrity finding
    const evIntegrity = {
        id: 'ev_integrity_1',
        kind: 30064,
        pubkey: PK_CIRCLE_A,
        created_at: 1730000400,
        tags: [
            ['d', 'integrity:int001'],
            ['p', PK_ENTITY, '', 'subject'],
            ['L', 'xray/adjudication'],
            ['l', 'broken', 'xray/adjudication'],
            ['word', pressClaimCoord, 'stated-commitment'],
            ['a', pressClaimCoord, '', 'word'],
            ['deed', courtClaimCoord, 'event-fact'],
            ['a', courtClaimCoord, '', 'deed'],
            ['standard', 'clear-and-convincing'],
            ['evidence-for', 'SEC Form 8-K wire ledger shows $4.2M transfer in Nov 2023.', 'tier-1'],
            ['caveat', 'Parent-subsidiary attribution disputed by defense counsel.']
        ],
        content: 'Sworn deposition and SEC ledger refute the press release denial.'
    };

    // 6. Foreign 30062 Forensic omission with mandatory counter_note (Art. 7)
    const evForensic = {
        id: 'ev_forensic_1',
        kind: 30062,
        pubkey: PK_CIRCLE_A,
        created_at: 1730000500,
        tags: [
            ['d', 'find:for001'],
            ['p', PK_ENTITY, '', 'subject'],
            ['L', 'xray/forensic'],
            ['l', 'framing/selective-omission', 'xray/forensic'],
            ['role', 'spokesperson'],
            ['r', PRESS_URL],
            ['basis', 'quoted'],
            ['maneuver-step', '0', 'following our comprehensive 2025 internal review',
                JSON.stringify([{ type: 'TextQuoteSelector', exact: 'following our comprehensive 2025 internal review' }]), '']
        ],
        content: 'Press release cites 2025 internal review while omitting the 2024 court deposition.\n\n### Counter-read\n\nPR counsel may have limited the statement strictly to post-restructuring parent entity.'
    };

    // 7. Foreign 30056 Epistemic Audit module — MUST stay hard-fenced & railOnly: true!
    const evAudit = {
        id: 'ev_audit_1',
        kind: 30056,
        pubkey: PK_CIRCLE_A,
        created_at: 1730000600,
        tags: [
            ['d', 'mod:aud001'],
            ['x', HASH_PRESS],
            ['r', PRESS_URL],
            ['t', 'internal_coherence'],
            ['module-version', '1.0'],
            ['run-at', '2026-12-17T00:00:00Z'],
            ['score', '22'],
            ['confidence', '0.84'],
            ['auditor', 'model', 'anthropic/claude-sonnet-4-6']
        ],
        content: JSON.stringify({
            module: 'internal_coherence',
            score: 22,
            confidence: 0.84,
            version: '1.0',
            evidence_quotes: [{ quote: 'independent external review confirmed our compliance' }]
        })
    };

    // 8. Foreign 30068 CaseBrief naming glaring omission + anchored load-bearing quote
    const evCaseBrief = {
        id: 'ev_brief_1',
        kind: 30068,
        pubkey: PK_CIRCLE_A,
        created_at: 1730000700,
        tags: [
            ['d', 'xray-brief:case_perjury_01'],
            ['title', 'Case brief — Offshore Wire Perjury'],
            ['t', 'xray-case-brief'],
            ['x', HASH_PRESS]
        ],
        content: JSON.stringify({
            case_name: 'Offshore Wire Perjury Case Brief',
            summary: 'Cross-references 2026 press release against 2024 sworn court filings.',
            coverage_gaps: ['Press release completely omits the 2024 deposition admission under oath.'],
            cruxes: [{
                question: 'Is the 2023 broker legally identical to the 2025 vendor?',
                sides: [{ position_label: 'Plaintiffs', view: 'Same controlling beneficiary.' }]
            }],
            positions: [{ label: 'Plaintiffs', core_argument: 'Prior testimony proves willful misstatement.', holders: [{ article_hash: HASH_PRESS }] }],
            load_bearing: [{ article_hash: HASH_PRESS, quote: 'we had zero contact with the offshore broker prior to 2025', why: 'Central disputed assertion' }]
        })
    };

    // 9. Foreign 30023 archived snapshot WITH Blossom imeta + SEPARATE 30023 responds-to rebuttal
    const evSnapshot = {
        id: 'ev_snap_1',
        kind: 30023,
        pubkey: PK_CIRCLE_A,
        created_at: 1730000050,
        tags: [
            ['d', 'snap-press-1'],
            ['r', PRESS_URL],
            ['x', HASH_PRESS],
            ['title', 'Original Press Release (Before Stealth Edit)'],
            ['imeta', 'url https://blossom.example.org/deadbeef.mp4', 'm video/mp4', 'x ' + '7'.repeat(64)]
        ],
        content: 'Original archived body with zero contact statement and original paragraph.'
    };
    const evRebuttal = {
        id: 'ev_rebuttal_1',
        kind: 30023,
        pubkey: PK_CIRCLE_B,
        created_at: 1730000800,
        tags: [
            ['d', 'rebuttal-1'],
            ['r', REBUTTAL_URL],
            ['responds-to', PRESS_URL, 'rebuts'],
            ['title', 'Fact-Check: Court Filing Contradicts Press Release']
        ],
        content: 'Detailed public rebuttal linking to the 2024 court docket.'
    };

    // 10. Unfollowed stranger event (Everyone ring) — MUST be collapsed by default!
    const evStranger = {
        id: 'ev_stranger_1',
        kind: 30040,
        pubkey: PK_STRANGER,
        created_at: 1730000900,
        tags: [
            ['d', 'stranger-claim-1'],
            ['r', PRESS_URL],
            ['quote', 'independent external review confirmed our compliance']
        ],
        content: 'Unfollowed drive-by spam claim.'
    };

    return buildPageContext(PRESS_URL, {
        selfPubkeys: [PK_SELF],
        local: {
            notes: [{
                id: 'pn_0123456789abcdef',
                url: PRESS_URL,
                quote: 'we had zero contact with the offshore broker prior to 2025',
                text: 'Compare directly to page 14 of the 2024 transcript!'
            }]
        },
        foreign: {
            followSet: [
                { pubkey: PK_CIRCLE_A, label: 'CourtWatch' },
                { pubkey: PK_CIRCLE_B, label: 'DocketCheck' }
            ],
            profiles: {
                [PK_CIRCLE_A]: { display_name: 'CourtWatch' },
                [PK_CIRCLE_B]: { display_name: 'DocketCheck' },
                [PK_STRANGER]: { display_name: 'RandomAnon' }
            },
            circleEvents: [
                evPressClaim, evCourtClaim, evContradiction,
                evVerdictA, evVerdictB, evIntegrity, evForensic,
                evAudit, evCaseBrief, evSnapshot, evRebuttal
            ],
            everyoneEvents: [evStranger],
            networkChecked: true,
            everyoneChecked: true,
            relaysAnswered: 3
        }
    });
}

test('end-to-end press release perjury scenario surfaces contradictions, disagreeing verdicts, omissions, counter-reads, audits, briefs, rebuttals, stealth-edit & Blossom', () => {
    const proj = buildPressReleaseScenario();

    // Cross-document contradiction spotlight resolved the paired 2024 court testimony claim!
    assert.equal(proj.pageContext.contradictions.length, 1);
    const contra = proj.pageContext.contradictions[0];
    assert.equal(contra.relationship, 'contradicts');
    assert.ok(contra.counterpart, 'paired counterpart 30040 claim must be resolved');
    assert.equal(contra.counterpart.url, COURT_URL);
    assert.match(contra.counterpart.quote, /met with the broker three times in 2023/);

    // Foreign claim carries BOTH disagreeing verdicts side-by-side + integrity finding + allowFuzzy: false
    const foreignClaim = proj.items.find((i) => i.kind === 'claim' && i.ring === 'circle');
    assert.ok(foreignClaim);
    assert.equal(foreignClaim.allowFuzzy, false, 'foreign claim must refuse fuzzy matching');
    assert.equal(foreignClaim.hasContradiction, true);
    assert.equal(foreignClaim.detail.verdicts.length, 2, 'both disagreeing verdicts preserved side-by-side');
    assert.deepEqual(
        foreignClaim.detail.verdicts.map((v) => v.verdict).sort(),
        ['contested', 'established-false']
    );
    assert.equal(foreignClaim.detail.integrityFindings.length, 1);

    // Forensic omission carries mandatory counter_note
    const forensicItem = proj.items.find((i) => i.family === 'forensic');
    assert.ok(forensicItem);
    assert.match(forensicItem.detail.counter_note, /post-restructuring parent entity/);

    // Epistemic Audit stays hard-fenced & railOnly: true
    const auditItem = proj.items.find((i) => i.family === 'audit');
    assert.ok(auditItem);
    assert.equal(auditItem.railOnly, true, 'audit quotes MUST be railOnly: true (never tint body text)');
    assert.equal(proj.pageContext.audits.length, 1);

    // CaseBrief surfaces coverage_gaps (glaring omission) + load-bearing quote item
    assert.equal(proj.pageContext.caseBriefs.length, 1);
    assert.match(proj.pageContext.caseBriefs[0].coverage_gaps[0], /2024 deposition admission/);
    assert.ok(proj.items.some((i) => i.kind === 'brief-quote'));

    // Rebuttal 30023 cleanly separated from snapshot 30023 (and Blossom imeta surfaced)
    assert.equal(proj.pageContext.responses.length, 1);
    assert.match(proj.pageContext.responses[0].title, /Fact-Check/);
    assert.ok(proj.stealthEdit);
    assert.equal(proj.stealthEdit.snapshotHash, HASH_PRESS);
    assert.equal(proj.stealthEdit.hasBlossomMedia, true);

    // Local personal note stays Mine ring with allowFuzzy: true
    const noteItem = proj.items.find((i) => i.kind === 'note');
    assert.ok(noteItem);
    assert.equal(noteItem.ring, 'mine');
    assert.equal(noteItem.allowFuzzy, true);

    // Evil-relay defense: unfollowed stranger collapsed, NOT in active items!
    assert.equal(proj.unfollowedCollapsed.length, 1);
    assert.equal(proj.unfollowedCollapsed[0].pubkey, PK_STRANGER);
    assert.ok(!proj.items.some((i) => i.author && i.author.pubkey === PK_STRANGER));
});

test('SECURITY GUARD: toLookupItems and toLookupSummary NEVER leak any LOOKUP_FORBIDDEN_KEYS or unfollowed items', () => {
    const proj = buildPressReleaseScenario();
    const poisoned = [
        ...proj.items,
        {
            id: 'poison-1',
            kind: 'claim',
            family: 'claim',
            ring: 'circle',
            quote: 'exact quote',
            anchor: [{ type: 'TextQuoteSelector', exact: 'exact quote', note: 'SECRET', pubkey: PK_CIRCLE_A }],
            text: 'SECRET CLAIM TEXT',
            verdicts: [{ verdict: 'established-false' }],
            rationale: 'SECRET RATIONALE',
            pubkey: PK_CIRCLE_A,
            author: { pubkey: PK_CIRCLE_A, label: 'Secret' },
            counter_note: 'SECRET COUNTER',
            detail: { note: 'SECRET DETAIL' }
        },
        {
            id: 'collapsed-1',
            kind: 'claim',
            family: 'claim',
            ring: 'everyone',
            quote: 'spam',
            collapsedUnfollowed: true
        }
    ];

    const stripped = toLookupItems(poisoned);
    const summary = toLookupSummary(proj);

    assert.ok(!stripped.some((i) => i.id === 'collapsed-1'));

    const allowedSet = new Set(LOOKUP_ALLOWED_KEYS);
    for (const item of stripped) {
        for (const k of Object.keys(item)) {
            assert.ok(allowedSet.has(k), `unexpected key in lookup item: ${k}`);
        }
    }

    // Recursively verify ZERO forbidden keys exist anywhere in lookup items OR summary
    const itemKeys = collectAllKeys(stripped);
    const summaryKeys = collectAllKeys(summary);
    for (const forbidden of LOOKUP_FORBIDDEN_KEYS) {
        assert.equal(itemKeys.has(forbidden), false, `FORBIDDEN key leaked in lookup items: ${forbidden}`);
        assert.equal(summaryKeys.has(forbidden), false, `FORBIDDEN key leaked in lookup summary: ${forbidden}`);
    }

    const serialized = JSON.stringify([stripped, summary]);
    assert.equal(serialized.includes(PK_CIRCLE_A), false, 'circle pubkey leaked');
    assert.equal(serialized.includes(PK_STRANGER), false, 'stranger pubkey leaked');
    assert.equal(serialized.includes('SECRET'), false, 'private text leaked');

    const cleanAnchor = sanitizeAnchor([{ type: 'TextQuoteSelector', exact: 'hi', note: 'evil', extra: 1 }]);
    assert.deepEqual(cleanAnchor, [{ type: 'TextQuoteSelector', exact: 'hi' }]);
});

test('media-time.js resolves W3C FragmentSelector with ZERO local capture, then explicit seconds, timeMap, and markdown timestamp links', () => {
    // 1. Foreign kind-30040 FragmentSelector with article = null (zero local capture!)
    const fromFrag = resolveItemMediaTime({
        anchor: [
            { type: 'TextQuoteSelector', exact: 'we never met the broker' },
            { type: 'FragmentSelector', conformsTo: 'http://www.w3.org/TR/media-frags/', value: 't=124.5,148.2' }
        ]
    }, null);
    assert.deepEqual(fromFrag, { startSec: 124.5, endSec: 148.2 });

    // Point FragmentSelector (start only)
    assert.deepEqual(
        timeRangeFromSelectors({ type: 'FragmentSelector', value: 't=75' }),
        { startSec: 75, endSec: null }
    );

    // 2. Explicit numeric seconds (30062 maneuver-step or page_notes)
    assert.deepEqual(
        resolveItemMediaTime({ seconds: 42, endSeconds: 55 }, null),
        { startSec: 42, endSec: 55 }
    );

    // 3. Local article timeMap resolution (`{ start, end, startSec, endSec }`)
    const articleWithTimeMap = {
        markdown: 'Opening remarks. Then the speaker denied knowing the vendor completely.',
        timeMap: [
            { start: 0, end: 16, startSec: 0, endSec: 10 },
            { start: 17, end: 71, startSec: 65, endSec: 79 }
        ]
    };
    const fromMap = resolveItemMediaTime({ quote: 'speaker denied knowing the vendor' }, articleWithTimeMap);
    assert.deepEqual(fromMap, { startSec: 65, endSec: 79 });

    // 4. Markdown timestamp link fallback when no timeMap exists
    const articleWithLinks = {
        markdown: '[0:00](https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=0s) Intro.\n\n[3:15](https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=195s) Exact admission happened right here.'
    };
    assert.deepEqual(
        quoteToMediaRange('Exact admission happened right here', articleWithLinks),
        { startSec: 195, endSec: null }
    );

    // 5. Missing timing returns null honestly
    assert.equal(resolveItemMediaTime({ quote: 'not present' }, articleWithLinks), null);

    // 6. Performance guard: 60 claims against a 360KB transcript cache the index once (must stay fast, never O(N * |body|))
    const largeTranscript = ('[1:23](https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=83s) Speaker discusses sworn court testimony. ').repeat(3500);
    const largeArticle = { markdown: largeTranscript, content: largeTranscript };
    const t0 = Date.now();
    for (let i = 0; i < 60; i++) {
        resolveItemMediaTime({ quote: `unmatched quote number ${i}` }, largeArticle);
    }
    const elapsedMs = Date.now() - t0;
    assert.ok(elapsedMs < 1500, `Expected cached WeakMap media-time resolution < 1500ms, took ${elapsedMs}ms`);
});

test('PR #2b P0/P1: order-independent pageHashes, B2 conflicting r/i, B3 two-page 30055 + i-only 30062, 30070 camelCase, and 30072/30073 privacy/XSS/timed rendering', async () => {
    const { renderCard } = await import('../src/overlay/render.js');
    const { buildChipLabel } = await import('../src/content/overlay.js');
    const { buildExtractionAnalysisEvent } = await import('../src/shared/extraction-publish.js');
    const { buildBehavioralFindingEvent } = await import('../src/shared/metadata/builders.js');
    const { buildQuestionEvent, buildQuoteEvent } = await import('../src/shared/atom-builders.js');
    const { CASE_BRIEF_MARKER } = await import('../src/shared/corpus-publish.js');

    const urlA = 'https://example.com/page-alpha';
    const urlB = 'https://example.org/page-beta';
    const hashA = '1'.repeat(64);
    const hashB = '2'.repeat(64);
    const foreignHash = '3'.repeat(64);
    const authorPk = PK_CIRCLE_A;

    // 1. Order-independent projection: 30040/30072/30073 from mirror URL with snapshot hash H
    const snapA = {
        id: 'snap_a', kind: 30023, pubkey: authorPk, created_at: 200,
        tags: [['d', 'snap-a'], ['r', urlA], ['x', hashA], ['title', 'Alpha']],
        content: 'Alpha body text'
    };
    const mirrorClaim = {
        id: 'mc_1', kind: 30040, pubkey: authorPk, created_at: 201,
        tags: [['d', 'mc1'], ['r', 'https://syndicated.example.net/copy'], ['x', hashA]],
        content: JSON.stringify({ text: 'Mirrored claim by hash', quote: 'Alpha body text' })
    };
    const q30072 = {
        id: 'ev_q_timed',
        pubkey: authorPk,
        ...buildQuestionEvent({
            id: 'q_timed',
            verbatim: 'Who approved <script>alert(1)</script> the release?',
            canonical_question: 'Who approved the release?',
            question_type: 'factual',
            answer_status: 'open',
            asked_by: 'Reporter <b>X</b>',
            source_url: 'https://syndicated.example.net/copy',
            article_hash: hashA,
            anchor: { selector: [{ type: 'FragmentSelector', value: 't=12,16' }] }
        }, { userPubkey: authorPk })
    };
    const qt30073 = {
        id: 'ev_qt_timed',
        pubkey: authorPk,
        ...buildQuoteEvent({
            id: 'qt_timed',
            verbatim: 'We archived every draft verbatim.',
            speaker: 'Witness <img src=x onerror=alert(1)>',
            original_source_url: 'javascript:alert(1)',
            source_url: urlA,
            article_hash: hashA,
            anchor: { selector: [{ type: 'FragmentSelector', value: 't=12,16' }] }
        }, { userPubkey: authorPk })
    };
    const unfollowedQ = { ...q30072, id: 'q_unfollowed', pubkey: PK_STRANGER };

    const projSnapFirst = buildPageContext(urlA, {
        foreign: { circleEvents: [snapA, mirrorClaim, q30072, qt30073], everyoneEvents: [unfollowedQ], followSet: [{ pubkey: authorPk }] },
        resolveTime: resolveItemMediaTime
    });
    const projSnapLast = buildPageContext(urlA, {
        foreign: { circleEvents: [mirrorClaim, q30072, qt30073, snapA], everyoneEvents: [unfollowedQ], followSet: [{ pubkey: authorPk }] },
        resolveTime: resolveItemMediaTime
    });
    assert.equal(projSnapFirst.counts.claims, 1);
    assert.equal(projSnapLast.counts.claims, 1, 'order-independent claim hash match when snapshot arrives last');
    assert.equal(projSnapFirst.counts.questions, 1);
    assert.equal(projSnapLast.counts.questions, 1, 'order-independent 30072 question hash match when snapshot arrives last');
    assert.equal(projSnapFirst.counts.quotes, 1);
    assert.equal(projSnapLast.counts.quotes, 1, 'order-independent 30073 quote hash match when snapshot arrives last');

    // Privacy strip + timed anchors (12-16s) + XSS escaping + javascript: rejection + chip labels
    const qItem = projSnapLast.items.find((i) => i.kind === 'question');
    const qtItem = projSnapLast.items.find((i) => i.kind === 'quote');
    assert.equal(qItem.allowFuzzy, false);
    assert.equal(qtItem.allowFuzzy, false);
    assert.ok(qItem.id.startsWith('fquestion:') && !qItem.id.includes(authorPk));
    assert.equal(qItem.seconds, 12);
    assert.equal(qItem.endSeconds, 16);
    assert.equal(qtItem.seconds, 12);
    assert.equal(qtItem.endSeconds, 16);
    const stripped = toLookupItems(projSnapLast.items);
    for (const s of stripped) {
        for (const k of LOOKUP_FORBIDDEN_KEYS) assert.equal(k in s, false, `lookup item must not expose ${k}`);
    }
    const summary = toLookupSummary(projSnapLast);
    assert.equal(summary.questions, 1);
    assert.equal(summary.quotes, 1);
    assert.equal(summary.unfollowedAuthors, 1, 'unfollowed question remains collapsed');
    assert.match(buildChipLabel(summary), /1 question/);
    assert.match(buildChipLabel(summary), /1 quote/);
    const qHtml = renderCard(qItem);
    assert.equal(qHtml.includes('<script>'), false, 'question card must escape script tags');
    const qtHtml = renderCard(qtItem);
    assert.equal(qtHtml.includes('<img '), false, 'quote card must escape img tags');
    assert.equal(qtHtml.includes('javascript:'), false, 'quote card must reject javascript: original_source_url');

    // 2. B2: Conflicting r=A, i=B on 30023/30040/30072/30073 + synthetic case-brief 30023 MUST NOT attach records to B
    const conflictSnap = {
        id: 'cf_snap', kind: 30023, pubkey: authorPk, created_at: 300,
        tags: [['d', 'cf-a'], ['r', urlA], ['i', urlB], ['x', foreignHash], ['title', 'Alpha']],
        content: 'Alpha body'
    };
    const syntheticBrief30023 = {
        id: 'syn_b', kind: 30023, pubkey: authorPk, created_at: 305,
        tags: [['d', 'cb-b'], ['r', urlB], ['t', CASE_BRIEF_MARKER], ['x', foreignHash], ['title', 'Synthetic']],
        content: 'Synthetic narrative'
    };
    const conflictClaim = {
        id: 'cf_c', kind: 30040, pubkey: authorPk, created_at: 301,
        tags: [['d', 'cf-c'], ['r', urlA], ['i', urlB], ['x', foreignHash]],
        content: JSON.stringify({ text: 'Alpha claim' })
    };
    const foreignBrief = {
        id: 'fb_1', kind: 30068, pubkey: authorPk, created_at: 302,
        tags: [['d', 'fb1'], ['x', foreignHash], ['title', 'Foreign Brief']],
        content: JSON.stringify({ summary: 'Foreign', load_bearing: [] })
    };
    const foreignPred = {
        id: 'fp_1', kind: 30058, pubkey: authorPk, created_at: 303,
        tags: [['d', 'fp1'], ['x', foreignHash], ['resolution-date', '2027-01-01']],
        content: JSON.stringify({ claim: 'Foreign pred' })
    };
    const projBConflict = buildPageContext(urlB, {
        foreign: {
            circleEvents: [conflictSnap, syntheticBrief30023, conflictClaim, foreignBrief, foreignPred],
            followSet: [{ pubkey: authorPk }]
        }
    });
    assert.equal(projBConflict.stealthEdit, null, 'conflicting and synthetic 30023 must NEVER become stealthEdit snapshot');
    assert.equal(projBConflict.counts.claims, 0);
    assert.equal(projBConflict.counts.briefs, 0);
    assert.equal(projBConflict.pageContext.predictions.length, 0);

    // 3. B3: Two-page 30055 + real 30062 finding with r stripped (web i=B only) stays strictly on B, never leaks to A
    const relAB = {
        id: 'rel_ab', kind: 30055, pubkey: authorPk, created_at: 400,
        tags: [['d', 'rel-ab'], ['r', urlA], ['r', urlB], ['rel', 'contradicts']],
        content: JSON.stringify({ relationship: 'contradicts', note: 'A contradicts B' })
    };
    const builtFindingB = {
        id: 'ev_find_b',
        pubkey: authorPk,
        ...(await buildBehavioralFindingEvent({
            subjectPubkey: PK_ENTITY,
            maneuver: 'framing/selective-omission',
            role: 'official',
            basis: 'quoted',
            sourceUrl: urlB,
            relationshipCoord: `30055:${authorPk}:rel-ab`,
            anchors: [{ quote: 'Page B specific quote' }],
            note: 'Observed only on page B',
            counterNote: 'Alternative benign reading on page B'
        })).event
    };
    // Strip `r` while retaining web `i` (simulating NIP-73 i-only finding)
    const iOnlyFindingB = {
        ...builtFindingB,
        tags: builtFindingB.tags.filter((t) => t[0] !== 'r')
    };
    assert.ok(iOnlyFindingB.tags.some((t) => t[0] === 'i' && t[1] === urlB), 'finding retains web i for page B');
    const projA = buildPageContext(urlA, {
        foreign: { circleEvents: [relAB, iOnlyFindingB], followSet: [{ pubkey: authorPk }] }
    });
    const projB = buildPageContext(urlB, {
        foreign: { circleEvents: [relAB, iOnlyFindingB], followSet: [{ pubkey: authorPk }] }
    });
    assert.equal(projA.counts.findings, 0, 'B3: page B web-i-only 30062 finding must NEVER leak onto page A');
    assert.equal(projB.counts.findings, 1, 'B3: page B web-i-only 30062 finding MUST display on page B');
    assert.equal(projB.items.find((i) => i.kind === 'finding').detail.counter_note, 'Alternative benign reading on page B');

    // 4. 30070 camelCase preservation (openQuestions, modelNote, modelProposedText)
    const ext30070 = {
        id: 'ev_ext_b',
        pubkey: authorPk,
        ...buildExtractionAnalysisEvent({
            articleTitle: 'Beta',
            articleUrl: urlB,
            record: {
                articleHash: hashB,
                assertions: [{
                    quote: 'Exact verbatim quote from Beta',
                    status: 'unreviewed',
                    text: 'Proposed normalized claim text',
                    why: 'Model quarantine note'
                }],
                open_questions: [{ text: 'Where is the raw appendix?', status: 'unreviewed' }]
            }
        })
    };
    const projBExt = buildPageContext(urlB, {
        foreign: { circleEvents: [ext30070], followSet: [{ pubkey: authorPk }] }
    });
    assert.equal(projBExt.counts.extractions, 1);
    const extItem = projBExt.items.find((i) => i.kind === 'extraction');
    assert.equal(extItem.detail.text, 'Proposed normalized claim text');
    assert.equal(extItem.detail.model_note, 'Model quarantine note');
    assert.equal(projBExt.pageContext.openQuestions.length, 1, '30070 openQuestions must survive projection');
    assert.equal(projBExt.pageContext.openQuestions[0].text, 'Where is the raw appendix?');
});
