// Unit & guard tests for pure anchor resolution and canonical URL equivalence
// (`src/shared/context/anchor-resolve.js`).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
    ACCEPT_CONFIDENCE,
    FUZZY_MAX_QUOTE,
    MAX_PAGE_CHARS,
    extractYouTubeVideoId,
    canonicalYouTubeUrl,
    canonicalUrlCandidates,
    normalizeForMatch,
    buildTextIndex,
    locate,
    resolve
} from '../src/shared/context/anchor-resolve.js';

test('normalizeForMatch folds smart quotes, dashes, NFKC, whitespace, and strips Markdown links/emphasis', () => {
    const raw = '“We **never** met — see [the filing](https://example.org/doc) — on ‘that’ date.”';
    assert.equal(normalizeForMatch(raw), '"We never met - see the filing - on \'that\' date."');
});

test('TextQuoteSelector resolves duplicate phrase accurately using prefix & suffix context', () => {
    const segs = [
        { ref: 'p1', text: 'In 2022 the board denied any knowledge of the transfer to offshore accounts.' },
        { ref: 'p2', text: 'In 2025 the spokesperson again denied any knowledge of the transfer during the press briefing.' }
    ];
    const idx = buildTextIndex(segs);
    const res = resolve(idx, {
        anchor: [{
            type: 'TextQuoteSelector',
            prefix: 'spokesperson again ',
            exact: 'denied any knowledge of the transfer',
            suffix: ' during the press'
        }],
        allowFuzzy: false
    });
    assert.ok(res.range, 'expected resolved range');
    assert.equal(res.confidence, 1.0);
    assert.equal(res.method, 'quote-context');
    const loc = locate(idx, res.range.start, res.range.end);
    assert.equal(loc.startRef, 'p2');
    assert.equal(loc.endRef, 'p2');
    assert.equal(segs[1].text.slice(loc.startOffset, loc.endOffset), 'denied any knowledge of the transfer');
});

test('ambiguous repeated quote without disambiguating context returns reason=ambiguous (NEVER guesses first occurrence)', () => {
    const idx = buildTextIndex([
        { ref: 'a', text: 'The filing states no wrongdoing occurred in Q1.' },
        { ref: 'b', text: 'Later it repeats that no wrongdoing occurred in Q2.' }
    ]);
    const res = resolve(idx, { quote: 'no wrongdoing occurred', allowFuzzy: true });
    assert.equal(res.range, null);
    assert.equal(res.reason, 'ambiguous');
});

test('foreign records (allowFuzzy: false) strictly refuse fuzzy fallback; own records (allowFuzzy: true) allow bounded fuzzy <= 200 chars', () => {
    const idx = buildTextIndex([
        { ref: 'n1', text: 'The executive claimed under oath that zero payments were routed through the subsidiary.' }
    ]);
    const slightlyEditedQuote = 'executive claimed under oath that zero payment were routed through subsidiary';

    const foreignRes = resolve(idx, { quote: slightlyEditedQuote, allowFuzzy: false });
    assert.equal(foreignRes.range, null);
    assert.equal(foreignRes.reason, 'not-found');

    const ownRes = resolve(idx, { quote: slightlyEditedQuote, allowFuzzy: true });
    assert.ok(ownRes.range, 'expected bounded fuzzy match for own record');
    assert.equal(ownRes.method, 'fuzzy');
    assert.ok(ownRes.confidence >= ACCEPT_CONFIDENCE);

    // Quotes longer than FUZZY_MAX_QUOTE must NOT fuzzy-match even for own records
    const longQuote = slightlyEditedQuote + ' ' + 'x'.repeat(FUZZY_MAX_QUOTE);
    const tooLongRes = resolve(idx, { quote: longQuote, allowFuzzy: true });
    assert.equal(tooLongRes.range, null);
});

test('multi-segment span maps back cleanly to startRef/startOffset and endRef/endOffset', () => {
    const segs = [
        { ref: 't0', text: 'Company spokesperson said ' },
        { ref: 't1', text: 'all records were preserved' },
        { ref: 't2', text: ' in full compliance.' }
    ];
    const idx = buildTextIndex(segs);
    const res = resolve(idx, { quote: 'said all records were preserved in full', allowFuzzy: false });
    assert.ok(res.range);
    const loc = locate(idx, res.range.start, res.range.end);
    assert.equal(loc.startRef, 't0');
    assert.equal(loc.endRef, 't2');
    assert.equal(segs[0].text.slice(loc.startOffset).trim(), 'said');
    assert.equal(segs[2].text.slice(0, loc.endOffset).trim(), 'in full');
});

test('buildTextIndex flags oversize pages above MAX_PAGE_CHARS and resolve returns reason=oversize', () => {
    const huge = 'a'.repeat(MAX_PAGE_CHARS + 50);
    const idx = buildTextIndex([{ ref: 'big', text: huge }]);
    assert.equal(idx.oversize, true);
    const res = resolve(idx, { quote: 'aaaa' });
    assert.equal(res.range, null);
    assert.equal(res.reason, 'oversize');
});

test('extractYouTubeVideoId and canonicalYouTubeUrl normalize watch, youtu.be, shorts, embed, live, and m.youtube.com', () => {
    const id = 'dQw4w9WgXcQ';
    const variants = [
        `https://www.youtube.com/watch?v=${id}&t=42s&si=trackme`,
        `https://m.youtube.com/watch?v=${id}`,
        `https://youtu.be/${id}?t=12`,
        `https://www.youtube.com/shorts/${id}`,
        `https://www.youtube.com/embed/${id}`,
        `https://www.youtube-nocookie.com/embed/${id}`,
        `https://www.youtube.com/live/${id}`
    ];
    for (const v of variants) {
        assert.equal(extractYouTubeVideoId(v), id, `failed for ${v}`);
        assert.equal(canonicalYouTubeUrl(v), `https://www.youtube.com/watch?v=${id}`);
    }
    assert.equal(extractYouTubeVideoId('https://example.com/watch?v=dQw4w9WgXcQ'), null);
    assert.equal(extractYouTubeVideoId('https://www.youtube.com/results?search_query=test'), null);
});

test('canonicalUrlCandidates yields canonical YouTube watch URL first and unwraps archive mirrors', () => {
    const shorts = canonicalUrlCandidates('https://www.youtube.com/shorts/dQw4w9WgXcQ?feature=share');
    assert.equal(shorts[0], 'https://www.youtube.com/watch?v=dQw4w9WgXcQ');

    const wayback = canonicalUrlCandidates('https://web.archive.org/web/20250101000000/https://example.com/press-release?utm_source=x');
    assert.ok(wayback.includes('https://example.com/press-release'), 'Wayback mirror must yield original canonical URL');
});
