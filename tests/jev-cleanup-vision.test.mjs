// Unit tests for Slice J.6 (reviewable inline ad/boilerplate cleanup & Vision pre-triage).

import { test } from 'node:test';
import assert from 'node:assert/strict';

const { validateJevQuestions } = await import('../src/shared/jev-config.js');
const { VISION_CONTENT_KINDS } = await import('../src/shared/vision-prompts.js');
const {
    splitMarkdownBlocks,
    buildCleanupScanRequest,
    interpretCleanupAnswers,
    applyApprovedBlockRemovals
} = await import('../src/shared/jev-cleanup.js');
const {
    VISION_KIND_CRITERIA,
    buildVisionTriageRequest,
    interpretVisionTriage
} = await import('../src/shared/jev-vision.js');

test('cleanup scan flags newsletter CTAs and ads, leaves prose untouched, and strips only approved indices', () => {
    const md = [
        '# Main Headline',
        'Opening reporting paragraph with real facts and sources.',
        'Sign up for our daily newsletter to get breaking alerts in your inbox!',
        'Second substantive paragraph continuing the reporting.',
        'ADVERTISEMENT: Sponsored partner content from MegaCorp.'
    ].join('\n\n');

    const blocks = splitMarkdownBlocks(md);
    assert.equal(blocks.length, 5);

    const req = buildCleanupScanRequest({ title: 'Main Headline', domain: 'news.example', blocks });
    assert.equal(validateJevQuestions(req.questions).ok, true);

    const flagged = interpretCleanupAnswers({
        cat_0: { choice: 'body', probabilities: { body: 0.99 } },
        junk_0: { noul: 0.01 },
        cat_1: { choice: 'body', probabilities: { body: 0.98 } },
        junk_1: { noul: 0.02 },
        cat_2: { choice: 'newsletter_cta', probabilities: { newsletter_cta: 0.92, body: 0.05 } },
        junk_2: { noul: 0.91 },
        cat_3: { choice: 'body', probabilities: { body: 0.97 } },
        junk_3: { noul: 0.03 },
        cat_4: { choice: 'ad_or_sponsor', probabilities: { ad_or_sponsor: 0.80, body: 0.15 } },
        junk_4: { noul: 0.78 }
    }, req.candidates);

    assert.equal(flagged.length, 2);
    assert.equal(flagged[0].index, 2);
    assert.equal(flagged[0].defaultRemove, true, 'high-confidence junk (>= 0.85) defaults checked');
    assert.equal(flagged[1].index, 4);
    assert.equal(flagged[1].defaultRemove, false, 'borderline junk (0.72–0.84) defaults unchecked for human review');

    // User approves only block 2.
    const { markdown: cleaned, removedCount } = applyApprovedBlockRemovals(md, [2]);
    assert.equal(removedCount, 1);
    assert.ok(!cleaned.includes('daily newsletter'));
    assert.ok(cleaned.includes('Opening reporting paragraph'));
    assert.ok(cleaned.includes('ADVERTISEMENT'), 'unapproved block must stay intact');
});

test('drift guard: VISION_KIND_CRITERIA matches VISION_CONTENT_KINDS 1:1', () => {
    assert.deepEqual(Object.keys(VISION_KIND_CRITERIA).sort(), [...VISION_CONTENT_KINDS].sort());
});

test('vision pre-triage recommends skipping decorative/ad banners but never text-bearing charts/docs', () => {
    const req = buildVisionTriageRequest({
        imageBase64: 'AAAA',
        mediaType: 'image/png',
        alt: 'Subscribe banner',
        articleTitle: 'Test Article'
    });
    assert.equal(validateJevQuestions(req.questions).ok, true);
    assert.ok(req.state.image.startsWith('data:image/png;base64,'));

    const adBanner = interpretVisionTriage({
        content_kind: { choice: 'artwork' },
        has_legible_text: { noul: 0.25 },
        is_ad_or_decorative: { noul: 0.92 }
    });
    assert.equal(adBanner.recommendSkip, true);

    const textChart = interpretVisionTriage({
        content_kind: { choice: 'chart' },
        has_legible_text: { noul: 0.88 },
        is_ad_or_decorative: { noul: 0.75 }
    });
    assert.equal(textChart.recommendSkip, false, 'images with substantive legible text must never be auto-unchecked');
});
