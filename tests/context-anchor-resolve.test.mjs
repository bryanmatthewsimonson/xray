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
    exactWebDiscoveryKey,
    discoveryUrlKey,
    discoveryUrlCandidates,
    resolveEventWebIdentity,
    eventMatchesPageUrls,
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

test('PR #2a (B5 + D6): exactWebDiscoveryKey, discoveryUrlKey, and discoveryUrlCandidates preserve publisher YouTube URLs and apex-only www toggle without altering canonicalUrlCandidates', () => {
    assert.equal(discoveryUrlKey('https://example.com/story#section-2'), 'https://example.com/story');
    assert.equal(discoveryUrlKey('https://example.com/story#:~:text=excerpt'), 'https://example.com/story');
    assert.equal(discoveryUrlKey('https://example.com/story#p:~:text=excerpt'), 'https://example.com/story');
    assert.equal(discoveryUrlKey('https://EXAMPLE.COM/story/?utm_source=x#top'), 'https://example.com/story');
    assert.equal(discoveryUrlKey('https://bad host/story'), '');
    assert.equal(discoveryUrlKey('https://user:pass@example.com/story'), '');
    assert.equal(discoveryUrlKey('javascript:alert(1)'), '');
    assert.equal(discoveryUrlKey('https://example.com/story\n'), '');

    // B5: exactWebDiscoveryKey preserves exact publisher URL while discoveryUrlKey canonicalizes YouTube
    assert.equal(exactWebDiscoveryKey('https://youtu.be/abcdef12345?t=95#frag'), 'https://youtu.be/abcdef12345?t=95');
    assert.equal(discoveryUrlKey('https://youtu.be/abcdef12345?t=95#frag'), 'https://www.youtube.com/watch?v=abcdef12345');
    const ytCands = discoveryUrlCandidates('https://youtu.be/abcdef12345?t=95');
    assert.ok(ytCands.includes('https://www.youtube.com/watch?v=abcdef12345'), 'canonical YouTube watch URL present');
    assert.ok(ytCands.includes('https://youtu.be/abcdef12345?t=95'), 'exact publisher YouTube URL preserved alongside canonical watch URL');

    // canonicalUrlCandidates stays unchanged (sender auth invariant)
    assert.deepEqual(canonicalUrlCandidates('https://example.com/story'), ['https://example.com/story']);

    // Safe apex/2-part-ccSLD www toggle (D6); non-apex subdomains skip www addition
    assert.deepEqual(discoveryUrlCandidates('https://example.com/story?utm_source=ad#:~:text=foo'), ['https://example.com/story', 'https://www.example.com/story']);
    assert.deepEqual(discoveryUrlCandidates('https://blog.example.com/post'), ['https://blog.example.com/post']);
    assert.deepEqual(discoveryUrlCandidates('https://en.wikipedia.org/wiki/Nostr'), ['https://en.wikipedia.org/wiki/Nostr']);
    assert.deepEqual(discoveryUrlCandidates('https://bbc.co.uk/news/1'), ['https://bbc.co.uk/news/1', 'https://www.bbc.co.uk/news/1']);
    assert.deepEqual(discoveryUrlCandidates('https://www.blog.example.com/post'), ['https://www.blog.example.com/post', 'https://blog.example.com/post']);
    assert.deepEqual(discoveryUrlCandidates('https://127.0.0.1/a'), ['https://127.0.0.1/a']);

    // Same-host non-homepage canonicalHref allowed; cross-host and root-only rejected
    const withSafeCanon = discoveryUrlCandidates('https://example.com/2026/story-amp', { canonicalHref: 'https://www.example.com/2026/story' });
    assert.ok(withSafeCanon.includes('https://www.example.com/2026/story'));
    assert.equal(discoveryUrlCandidates('https://example.com/story', { canonicalHref: 'https://evil.example.org/story' }).some((u) => u.includes('evil.example.org')), false);
    const withRoot = discoveryUrlCandidates('https://example.com/deep/story', { canonicalHref: 'https://example.com/' });
    assert.equal(withRoot.includes('https://example.com') || withRoot.includes('https://example.com/'), false);
});

test('PR #2a P0 (B2 + B3 + D3): resolveEventWebIdentity, eventMatchesPageUrls, and read parsers reject conflicting r/i and handle non-web i + i-only events', async () => {
    if (!globalThis.chrome) {
        globalThis.chrome = {
            storage: {
                local: {
                    get(_k, cb) { cb && cb({}); },
                    set(_o, cb) { cb && cb(); },
                    remove(_k, cb) { cb && cb(); }
                }
            },
            runtime: {}
        };
    }
    const { parseClaimEvent } = await import('../src/shared/claim-model.js');
    const { parseBehavioralFindingEvent } = await import('../src/shared/forensic-model.js');
    const { parseQuestionEvent, parseQuoteEvent } = await import('../src/shared/atom-builders.js');

    const urlA = 'https://example.com/article-a';
    const urlB = 'https://example.org/article-b';
    const setA = new Set([urlA]);
    const setB = new Set([urlB]);

    // 1. Conflicting primary r=A and web i=B MUST resolve to A only, rejecting B
    const conflicting30023 = {
        kind: 30023,
        tags: [['d', 'art_a'], ['r', urlA], ['i', urlB], ['k', 'web']]
    };
    assert.equal(resolveEventWebIdentity(conflicting30023).primaryUrl, urlA);
    assert.equal(eventMatchesPageUrls(conflicting30023, setA), true);
    assert.equal(eventMatchesPageUrls(conflicting30023, setB), false, 'conflicting web i must NEVER hijack article identity onto page B');

    // 2. Two conflicting web i tags with NO primary r resolves strictly to first web i (A), rejecting B
    const twoWebI = {
        kind: 30023,
        tags: [['d', 'art_i2'], ['i', urlA], ['i', urlB]]
    };
    assert.equal(resolveEventWebIdentity(twoWebI).primaryUrl, urlA);
    assert.equal(eventMatchesPageUrls(twoWebI, setA), true);
    assert.equal(eventMatchesPageUrls(twoWebI, setB), false, 'secondary conflicting web i must NEVER hijack identity');

    // 3. Legitimate 30023 capture-url mirror matches both original and capture-url; outbound secondary r does NOT
    const mirror30023 = {
        kind: 30023,
        tags: [['d', 'art_m'], ['r', urlA], ['r', urlB], ['capture-url', 'https://archive.ph/AbC12']]
    };
    assert.equal(eventMatchesPageUrls(mirror30023, setA), true);
    assert.equal(eventMatchesPageUrls(mirror30023, new Set(['https://archive.ph/AbC12'])), true);
    assert.equal(eventMatchesPageUrls(mirror30023, setB), false, 'outbound secondary r on 30023 must NEVER match');

    // 4. Non-web i (doi:) before web i with NO r resolves cleanly across all 4 single-source read parsers
    const pk = 'a'.repeat(64);
    const iOnlyClaim = parseClaimEvent({
        id: 'c_i', kind: 30040, pubkey: pk, created_at: 100,
        tags: [['d', 'c1'], ['i', 'doi:10.1234/abc'], ['i', urlB]],
        content: 'Web-i-only claim'
    });
    assert.equal(iOnlyClaim.url, urlB, 'parseClaimEvent must populate url from first web i when r is absent');

    const iOnlyFinding = parseBehavioralFindingEvent({
        id: 'f_i', kind: 30062, pubkey: pk, created_at: 100,
        tags: [['d', 'f1'], ['l', 'goalpost-shift', 'xray/forensic'], ['i', 'doi:10.1234/abc'], ['i', urlB]],
        content: 'Finding note\n\n### Counter-read\nAlternative explanation'
    });
    assert.equal(iOnlyFinding.url, urlB, 'parseBehavioralFindingEvent must populate url from web i so page B finding never leaks onto page A');

    const iOnlyQuestion = parseQuestionEvent({
        id: 'q_i', kind: 30072, pubkey: pk, created_at: 100,
        tags: [['d', 'q1'], ['i', 'doi:10.1234/abc'], ['i', urlB]],
        content: JSON.stringify({ verbatim: 'How was the baseline measured?' })
    });
    assert.equal(iOnlyQuestion.source_url, urlB, 'parseQuestionEvent must ignore preceding doi: i tag');

    const iOnlyQuote = parseQuoteEvent({
        id: 'qt_i', kind: 30073, pubkey: pk, created_at: 100,
        tags: [['d', 'qt1'], ['i', 'doi:10.1234/abc'], ['i', urlB]],
        content: JSON.stringify({ verbatim: 'We archived every version.' })
    });
    assert.equal(iOnlyQuote.source_url, urlB, 'parseQuoteEvent must ignore preceding doi: i tag');

    // 5. Conflicting r=A and web i=B in all 4 read parsers MUST honor primary r=A
    assert.equal(parseClaimEvent({
        id: 'c_cf', kind: 30040, pubkey: pk, created_at: 100,
        tags: [['d', 'c2'], ['r', urlA], ['i', urlB]], content: 'Conflicting claim'
    }).url, urlA);
    assert.equal(parseBehavioralFindingEvent({
        id: 'f_cf', kind: 30062, pubkey: pk, created_at: 100,
        tags: [['d', 'f2'], ['l', 'goalpost-shift', 'xray/forensic'], ['r', urlA], ['i', urlB]],
        content: 'Note\n\n### Counter-read\nAlt'
    }).url, urlA);
    assert.equal(parseQuestionEvent({
        id: 'q_cf', kind: 30072, pubkey: pk, created_at: 100,
        tags: [['d', 'q2'], ['r', urlA], ['i', urlB]], content: JSON.stringify({ verbatim: 'Q?' })
    }).source_url, urlA);
    assert.equal(parseQuoteEvent({
        id: 'qt_cf', kind: 30073, pubkey: pk, created_at: 100,
        tags: [['d', 'qt2'], ['r', urlA], ['i', urlB]], content: JSON.stringify({ verbatim: 'Quote' })
    }).source_url, urlA);

    // 6. i-only 30023 with capture-url preserves web i as primary alongside capture-url, rejecting secondary web i
    const iPlusMirror = {
        kind: 30023,
        tags: [['d', 'art_im'], ['capture-url', 'https://archive.ph/AbC12'], ['i', urlA], ['i', urlB]]
    };
    const idIM = resolveEventWebIdentity(iPlusMirror);
    assert.equal(idIM.primaryUrl, urlA);
    assert.equal(idIM.fromFallbackI, true);
    assert.equal(eventMatchesPageUrls(iPlusMirror, setA), true);
    assert.equal(eventMatchesPageUrls(iPlusMirror, new Set(['https://archive.ph/AbC12'])), true);
    assert.equal(eventMatchesPageUrls(iPlusMirror, setB), false);

    // 7. Non-web r (urn:) is NOT restored into web url field by claim or forensic parsers
    assert.equal(parseClaimEvent({
        id: 'c_urn', kind: 30040, pubkey: pk, created_at: 100,
        tags: [['d', 'c3'], ['r', 'urn:example:fixture']], content: 'URN claim'
    }).url, '');
    assert.equal(parseBehavioralFindingEvent({
        id: 'f_urn', kind: 30062, pubkey: pk, created_at: 100,
        tags: [['d', 'f3'], ['l', 'goalpost-shift', 'xray/forensic'], ['r', 'urn:example:fixture']],
        content: 'Note\n\n### Counter-read\nAlt'
    }).url, null);
});
