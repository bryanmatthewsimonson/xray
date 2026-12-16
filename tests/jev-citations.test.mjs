// Unit tests for Slice J.4 (outbound citation intent `EVIDENCE_ROLES`).

import { test } from 'node:test';
import assert from 'node:assert/strict';

const { EVIDENCE_ROLES } = await import('../src/shared/truth-taxonomy.js');
const { validateJevQuestions } = await import('../src/shared/jev-config.js');
const {
    EVIDENCE_ROLE_CRITERIA,
    extractLinkContext,
    buildCitationRolesRequest,
    interpretCitationRoles
} = await import('../src/shared/jev-citations.js');

test('drift guard: EVIDENCE_ROLE_CRITERIA covers all EVIDENCE_ROLES plus none', () => {
    assert.deepEqual(Object.keys(EVIDENCE_ROLE_CRITERIA).sort(), [...EVIDENCE_ROLES, 'none'].sort());
});

test('extractLinkContext finds surrounding sentences by URL or anchor text', () => {
    const body = 'Intro paragraph. According to [the 2025 CDC report](https://cdc.gov/study), cases fell by 12% across five regions. Closing note.';
    const ctx = extractLinkContext(body, { url: 'https://cdc.gov/study', text: 'the 2025 CDC report' });
    assert.match(ctx, /cases fell by 12%/);
});

test('buildCitationRolesRequest & interpretCitationRoles map high-confidence roles and skip none/internal', () => {
    const links = [
        { url: 'https://cdc.gov/study', text: 'CDC study', internal: false },
        { url: 'https://blog.example/rebuttal', text: 'flawed critique', internal: false },
        { url: 'https://news.example/subscribe', text: 'Subscribe', internal: false },
        { url: 'https://self.example/about', text: 'About', internal: true }
    ];
    const req = buildCitationRolesRequest({
        title: 'Health Analysis',
        bodyText: 'We rely on https://cdc.gov/study while rejecting https://blog.example/rebuttal.',
        links
    });
    assert.equal(req.links.length, 3, 'internal links must be excluded');
    assert.equal(validateJevQuestions(req.questions).ok, true);

    const parsed = interpretCitationRoles({
        role_0: { choice: 'evidence', confidence: 0.91, probabilities: { evidence: 0.91, mention: 0.05, supports: 0.02, disputes: 0, reviews: 0.02, none: 0 } },
        role_1: { choice: 'disputes', confidence: 0.85, probabilities: { disputes: 0.85, reviews: 0.10, mention: 0.05, evidence: 0, supports: 0, none: 0 } },
        role_2: { choice: 'none', confidence: 0.95, probabilities: { none: 0.95, mention: 0.05, evidence: 0, supports: 0, disputes: 0, reviews: 0 } }
    }, req.links);

    assert.equal(parsed.suggestions['https://cdc.gov/study'].role, 'evidence');
    assert.equal(parsed.suggestions['https://blog.example/rebuttal'].role, 'disputes');
    assert.equal(parsed.suggestions['https://news.example/subscribe'], undefined, 'none must not become a suggestion');
});
