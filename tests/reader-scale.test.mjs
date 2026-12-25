// Regression tests for Reader scale & memory stability on articles with
// 400+ LLM-suggested entities, claims, and extraction proposals.
//
// Pins:
//   1. Zero N+1 chrome.storage.local read storms in renderEntitiesBar,
//      rehydrateEntityMarks, and renderClaimsBar.
//   2. Single-pass DOM indexing (1 TreeWalker, 0 container.textContent
//      re-reads) in rehydrateEntityMarks and rehydrateClaimMarks, plus
//      double-whitespace quote matching.
//   3. Progressive pagination on large entities/claims/extraction bars.
//   4. Fast exactOnly coverage in assertionClaimCoverage without fuzzy stalls.

import { test } from 'node:test';
import assert from 'node:assert/strict';

const storageData = new Map();
const getCounts = new Map();
function resetCounts() { getCounts.clear(); }
function countGet(key) { getCounts.set(key, (getCounts.get(key) || 0) + 1); }

globalThis.chrome = {
    runtime: { id: 'reader-scale-test', lastError: null },
    storage: {
        local: {
            get(keys, cb) {
                const list = keys === null || keys === undefined
                    ? [...storageData.keys()]
                    : (Array.isArray(keys) ? keys : [keys]);
                const out = {};
                for (const k of list) {
                    countGet(k);
                    if (storageData.has(k)) out[k] = storageData.get(k);
                }
                cb(out);
            },
            set(obj, cb) {
                for (const [k, v] of Object.entries(obj)) storageData.set(k, v);
                cb && cb();
            },
            remove(keys, cb) {
                for (const k of (Array.isArray(keys) ? keys : [keys])) storageData.delete(k);
                cb && cb();
            }
        }
    }
};

const { renderEntitiesBar, rehydrateEntityMarks, DEFAULT_ENTITIES_LIMIT } =
    await import('../src/reader/entity-tagger.js');
const { renderClaimsBar, rehydrateClaimMarks, DEFAULT_CLAIMS_LIMIT } =
    await import('../src/reader/claim-extractor.js');
const { renderExtractionBar } =
    await import('../src/reader/extraction-bar.js');
const { assertionClaimCoverage } =
    await import('../src/shared/map-artifacts.js');

const ARTICLE_URL = 'https://example.com/giant-report';

function seedLargeCorpus(entityCount = 200, claimCount = 200) {
    storageData.clear();
    const entities = {};
    const entityRefs = [];
    for (let i = 0; i < entityCount; i++) {
        const id = `entity_${String(i).padStart(4, '0')}`;
        entities[id] = { id, name: `Entity ${i}`, type: i % 2 === 0 ? 'person' : 'organization', created: 1000 + i };
        entityRefs.push({ entity_id: id, name: `Entity ${i}`, type: entities[id].type, context: `Entity ${i}` });
    }
    const claims = {};
    const claimList = [];
    const links = {};
    for (let i = 0; i < claimCount; i++) {
        const id = `claim_${String(i).padStart(4, '0')}`;
        const rec = {
            id,
            text: `Claim summary number ${i} about investigation findings.`,
            quote: `Exact quoted sentence number ${i} in the body.`,
            source_url: ARTICLE_URL,
            about: [
                `entity_${String(i % entityCount).padStart(4, '0')}`,
                `entity_${String((i + 1) % entityCount).padStart(4, '0')}`,
                `entity_${String((i + 2) % entityCount).padStart(4, '0')}`
            ],
            source: `entity_${String((i + 3) % entityCount).padStart(4, '0')}`,
            is_key: i < 5,
            created: 2000 + i
        };
        claims[id] = rec;
        claimList.push(rec);
        if (i > 0 && i % 4 === 0) {
            const lid = `link_${i}`;
            links[lid] = {
                id: lid,
                source_claim_id: id,
                target_claim_id: `claim_${String(i - 1).padStart(4, '0')}`,
                relationship: i % 8 === 0 ? 'contradicts' : 'supports',
                created: 3000 + i
            };
        }
    }
    storageData.set('entities', JSON.stringify(entities));
    storageData.set('article_claims', JSON.stringify(claims));
    storageData.set('evidence_links', JSON.stringify(links));
    storageData.set('claim_assessments', JSON.stringify({}));
    storageData.set('truth_propositions', JSON.stringify({}));
    storageData.set('truth_verdicts', JSON.stringify({}));
    return { entityRefs, claimList };
}

test('renderEntitiesBar on 200 refs performs 1 storage read (not 200) and paginates', async () => {
    const { entityRefs } = seedLargeCorpus(200, 10);
    resetCounts();

    const html = await renderEntitiesBar(entityRefs);
    assert.equal(getCounts.get('entities'), 1, 'entities registry read exactly once');
    assert.match(html, /Entities <span class="xr-entities__count">200<\/span>/);
    const chipCount = (html.match(/data-entity-id="/g) || []).length;
    assert.equal(chipCount, DEFAULT_ENTITIES_LIMIT, 'paginated to default cap on initial paint');
    assert.match(html, /data-action="show-more-entities"/);
    assert.match(html, /data-action="show-all-entities"/);

    // Expanding to all (limit: 0) still performs only 1 storage read.
    resetCounts();
    const fullHtml = await renderEntitiesBar(entityRefs, { limit: 0 });
    assert.equal(getCounts.get('entities'), 1);
    assert.equal((fullHtml.match(/data-entity-id="/g) || []).length, 200);
});

test('renderClaimsBar on 200 claims (800 entity refs + 50 links) avoids N+1 storage storm and paginates', async () => {
    const { claimList } = seedLargeCorpus(200, 200);
    resetCounts();

    const html = await renderClaimsBar(claimList);
    assert.equal(getCounts.get('entities'), 1, 'entities read once across all 200 claims (not 800x)');
    assert.equal(getCounts.get('evidence_links'), 1, 'evidence_links read once (not 200x)');
    assert.ok((getCounts.get('article_claims') || 0) <= 3,
        `article_claims read <= 3 times, got ${getCounts.get('article_claims')}`);

    assert.match(html, /Claims <span class="xr-claims__count">200<\/span>/);
    const renderedItems = (html.match(/class="xr-claims__item/g) || []).length;
    assert.equal(renderedItems, DEFAULT_CLAIMS_LIMIT, 'paginated to default 50 claims on load');
    assert.match(html, /data-action="show-more-claims"/);
    assert.match(html, /data-action="show-all-claims"/);

    resetCounts();
    const allHtml = await renderClaimsBar(claimList, { limit: 0 });
    assert.equal(getCounts.get('entities'), 1);
    assert.equal(getCounts.get('evidence_links'), 1);
    assert.equal((allHtml.match(/class="xr-claims__item/g) || []).length, 200);
});

test('rehydrateEntityMarks and rehydrateClaimMarks use 1 TreeWalker pass, 0 container.textContent reads, and handle double whitespace', async () => {
    const { entityRefs, claimList } = seedLargeCorpus(200, 200);

    // Build a minimal fake DOM with 200 paragraphs containing both entities and claims
    // (including double-whitespace before a claim quote to pin the rawIndexOf fix).
    const textNodes = [];
    for (let i = 0; i < 200; i++) {
        const p = { nodeType: 1, tagName: 'P', parentElement: null, closest: () => null };
        const t = {
            nodeType: 3,
            nodeValue: `Paragraph ${i}: Entity ${i} stated  that Exact quoted sentence number ${i} in the body.`,
            parentElement: p
        };
        textNodes.push(t);
    }

    let walkerCreates = 0;
    let textContentReads = 0;
    let wrappedSpans = 0;

    const fakeContainer = {
        nodeType: 1,
        tagName: 'DIV',
        get textContent() {
            textContentReads += 1;
            return textNodes.map((n) => n.nodeValue).join('');
        }
    };

    const origDocument = globalThis.document;
    const origNodeFilter = globalThis.NodeFilter;
    globalThis.NodeFilter = { SHOW_TEXT: 4 };
    globalThis.document = {
        createTreeWalker() {
            walkerCreates += 1;
            let idx = 0;
            return { nextNode() { return idx < textNodes.length ? textNodes[idx++] : null; } };
        },
        createElement(tag) {
            return {
                tagName: tag.toUpperCase(),
                className: '',
                attrs: {},
                setAttribute(k, v) { this.attrs[k] = v; },
                appendChild() {}
            };
        },
        createRange() {
            return {
                setStart(node, off) { this._s = [node, off]; },
                setEnd(node, off) { this._e = [node, off]; },
                surroundContents() { wrappedSpans += 1; },
                extractContents() { return {}; },
                insertNode() { wrappedSpans += 1; }
            };
        }
    };

    try {
        resetCounts();
        await rehydrateEntityMarks(fakeContainer, entityRefs);
        assert.equal(getCounts.get('entities'), 1, 'rehydrateEntityMarks reads entities once');
        assert.equal(walkerCreates, 1, 'rehydrateEntityMarks runs exactly 1 TreeWalker pass');
        assert.equal(textContentReads, 0, 'rehydrateEntityMarks never reads container.textContent');
        assert.equal(wrappedSpans, 200, 'all 200 entity mentions wrapped');

        walkerCreates = 0;
        wrappedSpans = 0;
        // Include a claim with double-whitespace collapsed in its quote + anchor claims.
        const claimsWithWs = claimList.map((c, i) => ({
            ...c,
            quote: i === 5
                ? `stated that Exact quoted sentence number ${i} in the body.` // single space vs double space in DOM!
                : c.quote,
            anchor: i % 2 === 0
                ? [{ type: 'TextQuoteSelector', exact: c.quote, prefix: 'that ', suffix: '' }]
                : null
        }));
        rehydrateClaimMarks(fakeContainer, claimsWithWs);
        assert.equal(walkerCreates, 1, 'rehydrateClaimMarks runs exactly 1 TreeWalker pass');
        assert.equal(textContentReads, 0, 'rehydrateClaimMarks never reads container.textContent');
        assert.equal(wrappedSpans, 200, 'all 200 claims (including double-whitespace quote) wrapped');
    } finally {
        globalThis.document = origDocument;
        globalThis.NodeFilter = origNodeFilter;
    }
});

test('renderExtractionBar collapses overflow open proposals into <details> without adding <button>s', () => {
    const assertions = Array.from({ length: 120 }, (_, i) => ({
        key: `a:${i * 10}-${i * 10 + 8}`,
        quote: `Proposal quote ${i}`,
        start: i * 10,
        end: i * 10 + 8,
        status: 'open',
        first_seen: { model: 'claude-test', producer: 'suggest', at: 1700000000 }
    }));
    const html = renderExtractionBar({
        articleHash: 'a'.repeat(64),
        assertions,
        sources: [],
        open_questions: [],
        dropped_ungrounded: 0
    });
    assert.match(html, /120 claim proposals/);
    assert.match(html, /Show 70 more open proposals/);
    assert.ok(!/<button/.test(html), 'extraction bar stays strictly read-only (no <button>)');
});

test('assertionClaimCoverage exactOnly skips fuzzy LCS on 200 missing claims over a 100 KB article', () => {
    const bigText = 'The committee examined procurement records and shipping manifests in detail. '.repeat(1400);
    const assertions = Array.from({ length: 200 }, (_, i) => ({
        key: `a:${i}`,
        quote: bigText.slice(i * 50, i * 50 + 40),
        start: i * 50,
        end: i * 50 + 40
    }));
    // Quotes that don't match verbatim (would previously trigger 200 x 24 fuzzy LCS passes!)
    const missingClaims = Array.from({ length: 200 }, (_, i) => ({
        id: `claim_${i}`,
        quote: `The committee examined altered procurement wording number ${i} not verbatim in text.`
    }));

    const t0 = Date.now();
    const cov = assertionClaimCoverage(
        { assertions },
        { text: bigText, claims: missingClaims },
        null,
        { exactOnly: true }
    );
    const elapsed = Date.now() - t0;
    assert.equal(Object.keys(cov).length, 200);
    assert.ok(elapsed < 500, `exactOnly coverage completed fast (${elapsed} ms) without fuzzy LCS stall`);
});
