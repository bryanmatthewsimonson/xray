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

test('PR #2 acceptance: fragment-bearing claim r + fragment-free i, www. variant, 30072 question, and 30073 quote project, strip safely, render cards, and ignore outbound-link 30023 false positives', async () => {
    const { EventBuilder } = await import('../src/shared/event-builder.js');
    const { buildQuestionEvent, buildQuoteEvent } = await import('../src/shared/atom-builders.js');
    const { renderCard } = await import('../src/overlay/render.js');
    const { buildChipLabel } = await import('../src/content/overlay.js');

    const baseStory = 'https://example.com/story';
    const wwwStory = 'https://www.example.com/story?utm_source=newsletter#top';
    const textFragStory = 'https://example.com/story#:~:text=material%20fact';

    // 1. Claim built with a W3C text-fragment URL: r retains fragment, i is fragment-free
    const fragClaimEv = EventBuilder.buildClaimEvent({
        id: 'claim_frag_1',
        text: 'Agency confirmed zero audits occurred in 2025.',
        quote: 'zero audits occurred in 2025',
        source_url: textFragStory,
        article_hash: HASH_PRESS,
        about: []
    }, textFragStory, 'Story', PK_CIRCLE_A, []);
    fragClaimEv.id = 'ev_frag_claim';
    fragClaimEv.created_at = 1730001000;

    // 2. Kind 30072 Captured Question with wrapped `{ start, end, selector }` anchor
    const questionEv = buildQuestionEvent({
        id: 'q_01',
        verbatim: 'Why were no external audits conducted during 2025?',
        canonical_question: 'Why did the agency conduct no external audits in 2025?',
        question_type: 'causal',
        specificity: 'specific',
        asker_role: 'host_interviewer',
        answer_status: 'partially_answered',
        asked_by: 'Reporter Jane',
        directed_to: 'Agency Director',
        in_source_answer: 'We followed our internal schedule.',
        source_url: baseStory,
        article_hash: HASH_PRESS,
        anchor: {
            start: 10,
            end: 60,
            selector: [{ type: 'TextQuoteSelector', exact: 'Why were no external audits conducted during 2025?' }]
        }
    }, { userPubkey: PK_CIRCLE_A, createdAt: 1730001100 });
    questionEv.id = 'ev_q_01';

    // 3. Kind 30073 Attributed Quote
    const quoteEv = buildQuoteEvent({
        id: 'qt_01',
        verbatim: 'Every compliance check remained strictly internal.',
        normalized_summary: 'Director stated compliance checks were internal-only.',
        context_note: 'Spoken during Q3 press briefing.',
        speaker: 'Agency Director',
        cited_by: 'Daily Dispatch',
        attribution_chain: 'reported_secondary',
        quote_function: 'admission',
        verified_against_primary: 'corroborated_primary',
        original_source_url: 'https://primary.example.org/transcript',
        source_url: baseStory,
        article_hash: HASH_PRESS,
        anchor: [{ type: 'TextQuoteSelector', exact: 'Every compliance check remained strictly internal.' }]
    }, { userPubkey: PK_CIRCLE_A, createdAt: 1730001200 });
    quoteEv.id = 'ev_qt_01';

    // 4. Unrelated 30023 merely linking to baseStory in outbound `r`, plus synthetic case brief 30023
    const citingArticleEv = {
        id: 'ev_citing_other',
        kind: 30023,
        pubkey: PK_CIRCLE_A,
        created_at: 1730001300,
        tags: [
            ['d', 'other_article_d'],
            ['r', 'https://other.example.org/roundup'],
            ['r', baseStory],
            ['title', 'Weekly Roundup That Cites Story'],
            ['x', '7'.repeat(64)]
        ],
        content: 'Unrelated roundup body.'
    };
    const syntheticBriefEv = {
        id: 'ev_synth_brief',
        kind: 30023,
        pubkey: PK_CIRCLE_A,
        created_at: 1730001400,
        tags: [
            ['d', 'xray-brief:case1'],
            ['t', 'xray-case-brief'],
            ['r', baseStory],
            ['title', 'Synthetic Case Brief']
        ],
        content: 'Synthetic brief prose.'
    };

    const proj = buildPageContext(wwwStory, {
        foreign: {
            followSet: [{ pubkey: PK_CIRCLE_A, label: 'Alice' }],
            circleEvents: [fragClaimEv, questionEv, quoteEv, citingArticleEv, syntheticBriefEv]
        }
    });

    // Claim with text-fragment `r` and fragment-free `i` projects on `www.` variant
    assert.equal(proj.counts.claims, 1, 'fragment-bearing claim must match fragment-free www. page');
    assert.equal(proj.counts.questions, 1, 'kind 30072 question must project');
    assert.equal(proj.counts.quotes, 1, 'kind 30073 attributed quote must project');
    assert.equal(proj.stealthEdit, null, 'outbound-link 30023 and synthetic brief must NEVER become page snapshot');
    assert.equal(proj.pageContext.responses.length, 0, 'outbound-link 30023 without responds-to must NOT become response');

    const qItem = proj.items.find((i) => i.kind === 'question');
    const qtItem = proj.items.find((i) => i.kind === 'quote');
    assert.equal(qItem.family, 'question');
    assert.equal(qItem.allowFuzzy, false);
    assert.equal(Array.isArray(qItem.anchor), true, 'wrapped { selector } anchor must unwrap to W3C selector array');
    assert.equal(qItem.anchor[0].exact, 'Why were no external audits conducted during 2025?');
    assert.equal(qtItem.family, 'quote');
    assert.equal(qtItem.allowFuzzy, false);

    // Strict content-script lookup strip: zero forbidden keys or pubkeys leak
    const stripped = toLookupItems(proj.items);
    const summary = toLookupSummary(proj);
    assert.equal(summary.claims, 1);
    assert.equal(summary.questions, 1);
    assert.equal(summary.quotes, 1);
    const leakedKeys = collectAllKeys(stripped);
    for (const fk of LOOKUP_FORBIDDEN_KEYS) {
        assert.equal(leakedKeys.has(fk), false, `forbidden key ${fk} leaked on 30072/30073 lookup item`);
    }
    assert.equal(JSON.stringify([stripped, summary]).includes(PK_CIRCLE_A), false, 'author pubkey must not leak');

    // Overlay card rendering & corner chip label
    const qHtml = renderCard(qItem);
    assert.ok(qHtml.includes('Question'));
    assert.ok(qHtml.includes('Reporter Jane'));
    assert.ok(qHtml.includes('partially_answered'));
    const qtHtml = renderCard(qtItem);
    assert.ok(qtHtml.includes('Attributed quote'));
    assert.ok(qtHtml.includes('Agency Director'));
    assert.ok(qtHtml.includes('https://primary.example.org/transcript'));
    assert.equal(buildChipLabel({ questions: 1, quotes: 2 }), 'X-Ray · 1 question · 2 quotes');
});

test('P0 (B2 + XSS) & P1 (D3): unarchived page rejects unrelated 30070 extraction, escapes XSS in 30072/30073 cards, and prefers web i over preceding DOI in atom parsers', async () => {
    const { parseQuestionEvent, parseQuoteEvent } = await import('../src/shared/atom-builders.js');
    const { renderCard } = await import('../src/overlay/render.js');

    const pageUrl = 'https://example.com/unarchived-target';
    const unrelatedExt = {
        id: 'ev_ext_unrelated',
        kind: 30070,
        pubkey: PK_CIRCLE_A,
        created_at: 1730002000,
        tags: [['d', `xray-extraction:${'3'.repeat(64)}`], ['x', '3'.repeat(64)], ['r', 'https://other.example.org/unrelated']],
        content: JSON.stringify({
            article_hash: '3'.repeat(64),
            article_url: 'https://other.example.org/unrelated',
            assertions: [{ quote: 'Unrelated article sentence', status: 'unreviewed' }]
        })
    };
    const matchingExt = {
        id: 'ev_ext_matching',
        kind: 30070,
        pubkey: PK_CIRCLE_A,
        created_at: 1730002001,
        tags: [['d', `xray-extraction:${'4'.repeat(64)}`], ['x', '4'.repeat(64)], ['r', pageUrl]],
        content: JSON.stringify({
            article_hash: '4'.repeat(64),
            article_url: pageUrl,
            assertions: [{ quote: 'Matching article sentence', status: 'unreviewed' }]
        })
    };

    const proj = buildPageContext(pageUrl, {
        foreign: {
            followSet: [{ pubkey: PK_CIRCLE_A, label: 'Alice' }],
            circleEvents: [unrelatedExt, matchingExt]
        }
    });
    assert.equal(proj.counts.extractions, 1, 'unarchived page must reject unrelated 30070 and keep articleUrl-matched 30070');
    assert.equal(proj.items.find((i) => i.kind === 'extraction').quote, 'Matching article sentence');

    // D3: Preceding non-web `i` tag (doi:) must NOT displace a valid HTTP(S) `i` tag in atom parsers
    const qMultiI = parseQuestionEvent({
        id: 'ev_q_multi_i', kind: 30072, pubkey: PK_CIRCLE_A, created_at: 100,
        tags: [['d', 'q_mi'], ['i', 'doi:10.1234/abc'], ['i', 'https://example.com/paper']],
        content: JSON.stringify({ verbatim: 'How was the control group selected?' })
    });
    assert.equal(qMultiI.source_url, 'https://example.com/paper');

    const qtMultiI = parseQuoteEvent({
        id: 'ev_qt_multi_i', kind: 30073, pubkey: PK_CIRCLE_A, created_at: 100,
        tags: [['d', 'qt_mi'], ['i', 'doi:10.1234/abc'], ['i', 'https://example.com/paper']],
        content: JSON.stringify({ verbatim: 'Randomization was performed prior to intake.' })
    });
    assert.equal(qtMultiI.source_url, 'https://example.com/paper');

    // XSS escaping & javascript: link rejection in 30072/30073 renderCard
    const xssQHtml = renderCard({
        id: 'fquestion:xss1', kind: 'question', family: 'question', ring: 'circle', quote: '<img src=x onerror=alert(1)>',
        author: { label: '<b>Mallory</b>', isMine: false },
        detail: {
            verbatim: '<img src=x onerror=alert(1)>',
            canonical_question: '<script>alert(1)</script>',
            asked_by: '<svg onload=alert(1)>',
            in_source_answer: '<iframe src=javascript:alert(1)>'
        }
    });
    assert.equal(xssQHtml.includes('<script>'), false);
    assert.equal(xssQHtml.includes('<img '), false);
    assert.equal(xssQHtml.includes('<svg '), false);
    assert.equal(xssQHtml.includes('<iframe '), false);

    const xssQtHtml = renderCard({
        id: 'fquote:xss1', kind: 'quote', family: 'quote', ring: 'circle', quote: 'Quoted text',
        author: { label: 'Mallory', isMine: false },
        detail: {
            verbatim: 'Quoted text',
            speaker: '<script>evil()</script>',
            original_source_url: 'javascript:alert(1)'
        }
    });
    assert.equal(xssQtHtml.includes('<script>'), false);
    assert.equal(xssQtHtml.includes('javascript:'), false, 'javascript: original_source_url must be stripped by safeHref');
});


