import test from 'node:test';
import assert from 'node:assert/strict';

globalThis.chrome = { storage: { local: { get(_k, cb) { cb({}); } } } };
const { publishingKeys, publications, deviceRows, filterRows, webUrl } =
    await import('../src/library/browse-model.js');
const { articleText } = await import('../src/library/browse-article.js');

const me = '1'.repeat(64);
const previous = '2'.repeat(64);
const viewer = '3'.repeat(64);
const backup = '4'.repeat(64);
const url = 'https://example.org/story';
const event = (id, pubkey = me, address = id, created_at = 1700000000) => ({
    id, pubkey, kind: 30023, created_at, content: 'Text of edition ' + id,
    tags: [['d', address], ['title', 'A new finding'], ['r', url], ['client', 'other'],
        ['author', 'A. Journalist'], ['site_name', 'Field Notes'], ['t', 'science']]
});
const confirmed = e => ({ event: e, relays: [{ url: 'wss://relay.test', success: true }] });
const cache = (...events) => events;

test('browse excludes viewer, backup-only and unrelated keys, retains actual bylines across publishing clients', () => {
    const keys = publishingKeys(me, [{ publishedPubkeys: [previous] }], []);
    assert.deepEqual(keys, [me, previous]);
    const items = cache(event('mine'), event('past', previous), event('their', viewer), event('key', backup));
    const rows = publications(items, [], keys);
    assert.equal(rows.length, 2);
    assert.deepEqual(filterRows(rows, { owner: me, query: 'JOURNALIST science field' }).map(r => r.id), ['mine']);
    assert.equal(rows[0].byline, 'A. Journalist');
    assert.equal(publications(items, [], []).length, 0);
});

test('confirmed journal articles recover NIP-07 publication history, but pulls and pending attempts cannot confer ownership', () => {
    const ledger = { model: 'article' };
    const journal = [
        { ...confirmed(event('local')), ledger }, confirmed(event('pulled', viewer)),
        { ...confirmed(event('pending', backup)), ledger, relays: [{ success: false }] },
        { ...confirmed(event('assumed', previous)), ledger, relays: [{ success: true, assumed: true }] }
    ];
    const keys = publishingKeys('', [], journal);
    assert.deepEqual(keys, [me]);
    assert.deepEqual(publications([], journal, keys).map(r => r.id), ['local']);
    assert.equal(publications([], journal, [backup, previous]).length, 0);
});

test('merge by event ID and address, never URL, using newer editions and stable publication addresses', async () => {
    const older = event('old', me, 'address', 10);
    const newer = event('new', me, 'address', 20);
    const separate = event('other', me, 'another-address', 30);
    const rows = publications(cache(older, separate), [confirmed(older), confirmed(newer), confirmed(separate)], [me]);
    assert.deepEqual(filterRows(rows, {}).map(r => r.id), ['other', 'new']);
    const latest = filterRows(rows, { oldest: true })[0];
    assert.equal(latest.key, publications(cache(older), [], [me])[0].key);
    assert.equal(await articleText(latest), newer.content);
    const draft = { article: { content: 'Edited draft' }, articleHash: 'current', urlHash: 'hash', url, publishedToRelay: true };
    const [local] = deviceRows([draft]);
    assert.equal(await articleText(local, async () => draft), 'Edited draft');
    await assert.rejects(articleText(local, async () => ({ ...draft, articleHash: 'later' })), /refresh/);
    assert.notEqual(local.key, latest.key);
});

test('URL-less publications open in full, while readable case briefs and entity pages stay under All publications', async () => {
    const regular = event('regular');
    regular.tags = [['title', 'Without a URL']];
    regular.content = '## Description\n\nEssay body\n\n## Transcript\n\nComplete transcript.';
    const brief = event('brief'), profile = event('profile');
    brief.tags.push(['t', 'xray-case-brief']);
    profile.tags.push(['t', 'xray-entity-page']);
    const rows = publications(cache(regular, brief, profile), [], [me]);
    assert.deepEqual(rows.filter(r => r.article).map(r => r.id), ['regular']);
    assert.equal(rows.filter(r => r.readable).length, 3);
    assert.equal(await articleText(rows.find(r => r.article)), regular.content);
    assert.equal(filterRows(rows, { type: 'Case brief' })[0].id, 'brief');
});

test('recognized capture headers move to the byline without dropping opening sections of other Markdown articles', async () => {
    const captured = event('capture');
    captured.tags = [['d', 'capture']];
    captured.content = '---\n**Source**: [Story](https://example.org/story)\n**Author**: Kim\n---\n\nText';
    const standalone = event('essay');
    standalone.content = '---\nA short introduction\n---\n\nText';
    const rows = publications(cache(captured, standalone), [], [me]);
    const capture = rows.find(r => r.id === 'capture');
    assert.equal(capture.byline, 'Kim');
    assert.equal(capture.title, 'Story');
    assert.equal(await articleText(capture), 'Text');
    assert.equal(await articleText(rows.find(r => r.id === 'essay')), standalone.content);
});

test('quotes and questions display readable text and match the speaker or original phrasing', () => {
    const question = { ...event('q'), kind: 30072, content: JSON.stringify({
        verbatim: 'Why did this happen?', canonical_question: 'What was the cause?'
    }) };
    const quote = { ...event('a'), kind: 30073, content: JSON.stringify({ verbatim: 'We are looking into it.' }) };
    quote.tags.push(['speaker', 'Kim']);
    const rows = publications(cache(question, quote), [], [me]);
    assert.equal(filterRows(rows, { type: 'Question', query: 'happen' })[0].title, 'What was the cause?');
    assert.equal(filterRows(rows, { type: 'Quote', query: 'kim' })[0].title, 'We are looking into it.');
});

test('local search, year and outlet match original metadata', () => {
    const rows = deviceRows([{ urlHash: 'doc', url, cachedAt: 1700000000,
        article: { title: 'One', byline: 'Editor', excerpt: 'Winter exhibit' } }]);
    assert.equal(filterRows(rows, { year: '2023', query: 'editor exhibit', outlet: 'example.org' }).length, 1);
    assert.equal(filterRows(rows, { year: '2022' }).length, 0);
});

test('only ordinary web links can leave the reading view', () => {
    assert.equal(webUrl(url), url);
    for (const raw of ['javascript:alert(1)', 'data:text/html,hi', 'https://user:pw@site.com', 'file:///etc/a', null]) {
        assert.equal(webUrl(raw), '');
    }
});
