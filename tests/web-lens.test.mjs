import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { Crypto, encodeBech32 } from '../src/shared/crypto.js';
import { addressPath, coordinate, eventCoord, lensBase, naddr, readAddress } from '../src/shared/context/lens-links.js';
import { publicSource, lensPath } from '../src/shared/context/lens-source.js';
import { buildCaseBriefEvent } from '../src/shared/corpus-publish.js';
import { renderCard, renderCorpusSection } from '../src/overlay/render.js';
import { lookup, route } from '../web-lens/lookup.js';
import { briefDocument, renderDocument } from '../web-lens/markdown.js';
import { matches, reader } from '../web-lens/query.js';
import { signWith, TV1, TV2, TV3 } from './tools/fixture-keys.mjs';

const fixture = async name => JSON.parse(await readFile(new URL('./fixtures/wire/' + name + '.json', import.meta.url))).event;
const base = 'https://lens.example/research/';
const claim = await fixture('30040-claim');
const story = 'https://example.com/story';
const claimRef = eventCoord(claim);
const pack = await signWith({ kind: 30000, tags: [['d', 'people'], ['p', TV2.pubkey, 'wss://not-a-relay.example']],
    created_at: 1700000000, content: 'private data is not an import list' }, TV1);
const follow = naddr(eventCoord(pack));

test('capture metadata is separate from the article and cannot become a Setext heading', async () => {
    const article = await fixture('30023-capture-article');
    const { metadata, html } = renderDocument({ markdown: article.content });
    assert.match(metadata, /<strong>Author<\/strong>: Jane Reporter/);
    assert.doesNotMatch(metadata, /<h[1-6]>/);
    assert.match(html, /^<h1>The Story<\/h1>/);
    assert.match(html, /<a href="https:\/\/example.org\/ref" rel="noreferrer noopener">link<\/a>/);
    assert.doesNotMatch(html, /Jane Reporter/);
    const other = renderDocument({ markdown: '---\nAn ordinary heading\n---\n\nParagraph' });
    assert.equal(other.metadata, '');
    assert.match(other.html, /<h2>An ordinary heading<\/h2>/);
});

test('briefs link numbered citations only to paired member articles, never to the sibling or a missing member', async () => {
    const brief = await fixture('30068-case-brief');
    const refs = brief.tags.filter(t => t[0] === 'a' && t[3] === 'member');
    const { html } = renderDocument(briefDocument(brief));
    assert.match(html, /<h2>Positions<\/h2>/);
    assert.match(html, /<li><strong>Lab leak:<\/strong>/);
    assert.match(html, /<blockquote>\s*<p>No signatures/);
    assert.ok(html.includes(`[<a href="${addressPath(refs[0][1])}" rel="noreferrer noopener">1</a>]`));
    assert.ok(html.includes(`[<a href="${addressPath(refs[1][1])}" rel="noreferrer noopener">2</a>]`));
    const partial = briefDocument({ ...brief, tags: brief.tags.filter(t => t !== refs[0]) });
    assert.deepEqual([...partial.members], [addressPath(refs[1][1])]);
    assert.doesNotMatch(partial.markdown, /Lab leak\n\nA research-related incident\.\n\n\*Held by/);
    const wrongKind = briefDocument({ ...brief, tags: brief.tags.map(t => t[3] === 'member' ? ['a', claimRef, '', 'member'] : t) });
    assert.equal(wrongKind.members.size, 0);
    assert.doesNotMatch(renderDocument(wrongKind).html, /href="a\//);
});

test('signed Markdown articles preserve nested formatting, escaped citation brackets and ordered lists', async () => {
    const article = await fixture('30023-case-brief-article');
    const { html } = renderDocument({ markdown: article.content });
    assert.match(html, /<em>A synthesis.*<strong>Where did it start\?<\/strong>.*<\/em>/);
    assert.match(html, /\[<a href="https:\/\/example.com\/leak" [^>]+>1<\/a>\]/);
    assert.match(html, /<ol>\s*<li><a [^>]+>The Lab-Leak Case<\/a>/);
});

test('Markdown cannot embed media, activate raw HTML or link to private or relative destinations', () => {
    const markdown = [
        '<script>bad()</script> <img src=x onerror=bad()>',
        '![&lt;diagram&gt;](https://example.org/tracking.gif)',
        '[private](https://127.0.0.1/) [token](https://example.org/?token=x)',
        '[relative](a/naddr1foo) [script](javascript:bad) <http://example.org/>',
        '[safe](https://example.org/?a=1&b=2#fragment)',
        '`<script>`', '|a|b|\n|:-|--:|\n|1|2|'
    ].join('\n\n');
    const { html } = renderDocument({ markdown });
    assert.doesNotMatch(html, /<(?:script|img|iframe|svg)\b|tracking\.gif| style=/);
    assert.match(html, /<code>&lt;script&gt;<\/code>/);
    assert.match(html, /<table>/);
    assert.deepEqual([...html.matchAll(/ href="([^"]+)"/g)].map(m => m[1]), ['https://example.org/?a=1&amp;b=2']);
});

test('NIP-19 encodes raw UTF-8 d, 32-byte author, unsigned big-endian kind and no relay hints', () => {
    const ref = '30040:' + TV1.pubkey + ':claim:π';
    const tlv = [0,8,99,108,97,105,109,58,207,128,2,32,...Crypto.hexToBytes(TV1.pubkey),3,4,0,0,117,88];
    assert.deepEqual([...Crypto.decodeBech32('naddr', naddr(ref))], tlv);
    const withHints = encodeBech32('naddr', [1,3,119,115,115,...tlv,77,0]);
    assert.deepEqual(readAddress(withHints), { kind: 30040, pubkey: TV1.pubkey, d: 'claim:π' });
    assert.equal(addressPath(ref), 'a/' + naddr(ref));
    assert.equal(lensPath({ coord: eventCoord(pack) }), 'pack/' + follow);
});

test('reject malformed TLV, duplicate identity, wrong checksum, non-addressable and unsupported kinds', () => {
    const value = naddr(claimRef);
    const data = [...Crypto.decodeBech32('naddr', value)];
    assert.equal(readAddress(value.slice(0, -1) + (value.endsWith('z') ? 'y' : 'z')), null);
    for (const bytes of [[...data,1], [...data,1,2,0], [...data,0,1,97], data.slice(0,-6),
        [...data,2,1,1], [0,1,255,...data.slice(data[1]+2)], [...data.slice(0,-4),1,0,117,88]]) {
        assert.equal(readAddress(encodeBech32('naddr', bytes)), null);
    }
    for (const ref of ['0:' + TV1.pubkey + ':a', '30060:' + TV1.pubkey + ':draft',
        '30040:short:test', claimRef + '\n', claimRef + 'é'.repeat(128)]) assert.equal(coordinate(ref), null);
    assert.equal(eventCoord({ ...claim, tags: [...claim.tags, ['d','wrong']] }), null);
    assert.equal(route(base + 'a/' + follow, base), null);
    assert.equal(route(base + 'pack/' + value, base), null);
    assert.equal(route(base + 'e/Q042', base), null);
    assert.equal(route(base + 'a/' + value + '/more', base), null);
});

test('share URLs preserve public query parameters and discard private fragments, unsafe targets and ambiguous filters', () => {
    const source = story + '?a=42&b=title%20text';
    assert.equal(lensBase('https://lens.example/research'), base);
    for (const v of ['http://example.com', 'https://me@example.com', base + '?value=x', base + '#foo', 'javascript:alert(1)']) {
        assert.throws(() => lensBase(v));
    }
    const path = lensPath({ url: source + '#private-note' });
    assert.equal(route(base + path, base).url, source);
    assert.equal(route(base + path + '&url=' + source, base), null);
    assert.equal(route(base + path + '&npub=invalid', base), null);
    assert.equal(route(base + path + '&npub=' + TV1.npub + '&pack=' + follow, base), null);
    for (const url of ['file:///etc/passwd', 'https://127.0.0.1/story', 'https://192.168.0.1/', 'https://docs.google.com/x',
        'https://example.com/?access_token=secret','https://u:p@example.com/', 'https://example.com/?%73ession=abc']) {
        assert.equal(publicSource(url), null);
        assert.throws(() => lensPath({ url }));
    }
});

test('published articles, quotes, questions, claims, relationships, verdicts and briefs all open by full coordinate', async () => {
    for (const name of ['30023-capture-article','30040-claim','30055-relationship','30063-verdict',
        '30068-case-brief','30072-question','30073-quote']) {
        const e = await fixture(name);
        const ref = eventCoord(e);
        const target = route(base + addressPath(ref), base);
        assert.equal(target.kind, e.kind);
        let calls = 0;
        const result = await lookup(target, async filter => {
            if (++calls === 1) {
                assert.deepEqual(filter, { kinds: [e.kind], authors: [e.pubkey], '#d': [coordinate(ref).d], limit: 5 });
                return { events: [{ ...e, pubkey: TV2.pubkey }, e] };
            }
            return { events: [] };
        }, []);
        assert.equal(result.events[0], e);
        if (e.kind === 30055) assert.equal(result.claims.length, 2);
    }
    const brief = buildCaseBriefEvent({ record: { caseId: 'entity_12345678', brief: {} }, userPubkey: TV1.pubkey });
    assert.equal(eventCoord(brief), null);
    assert.ok(eventCoord({ ...brief, pubkey: TV1.pubkey }));
});

test('relay boundary rechecks every filter and rejects malformed tags and mismatched authors', () => {
    const filter = { authors: [claim.pubkey], kinds: [30040], '#r': [story], '#p': [TV3.pubkey] };
    assert.equal(matches(claim, filter), true);
    for (const change of [{ authors: [TV2.pubkey] }, { kinds: [30023] }, { '#r': [story + '/extra'] }, { '#p': [TV1.pubkey] }]) {
        assert.equal(matches(claim, { ...filter, ...change }), false);
    }
    for (const event of [null, { ...claim, tags: [...claim.tags, ['d','other']] },
        { ...claim, tags: [...claim.tags, null] }, { ...claim, created_at: 'bad' }]) assert.equal(matches(event, filter), false);
});

test('transport verifies before reuse, honors subscription IDs and EOSE, handles stale copies and never sends writes', async t => {
    const sent = [], url = 'wss://relay.example';
    const newer = await signWith({ kind: claim.kind, created_at: claim.created_at + 1,
        tags: claim.tags, content: 'Updated version' }, TV1);
    const original = globalThis.WebSocket;
    t.after(() => { globalThis.WebSocket = original; });
    globalThis.WebSocket = class {
        constructor(address) { assert.equal(address, url); queueMicrotask(() => this.onopen()); }
        close() {}
        send(msg) {
            const [type, id, filter] = JSON.parse(msg);
            sent.push(type);
            assert.ok(filter.limit <= 40);
            const emit = (...v) => this.onmessage({ data: JSON.stringify(v) });
            emit('EVENT', 'wrong', claim);
            emit('EVENT', id, { ...claim, sig: '0'.repeat(128) });
            emit('EVENT', id, { ...claim, content: 'tampered' });
            emit('EVENT', id, claim);
            emit('EVENT', id, { ...newer, unsigned: 'not part of the event' });
            emit('EOSE', id);
        }
    };
    const controller = new AbortController();
    const { query, stats } = reader([url], controller.signal);
    assert.deepEqual((await query({ kinds: [30040], limit: 99 })).events, [newer]);
    assert.equal(stats.invalid, 2);
    assert.equal(stats.answered.size, 1);
    controller.abort();
    await assert.rejects(query({ kinds: [30040] }), { name: 'AbortError' });
    assert.deepEqual(sent, ['REQ']);
});

test('Wikidata requests only the matching subject keys, keeping the signer separate', async () => {
    const entity = await fixture('30071-entity-record');
    const queries = [];
    const data = await lookup(route(base + 'e/Q9999999999999', base), async f => {
        queries.push(f);
        return { events: f['#i'] ? [entity] : [claim, { ...claim, tags: [['p', TV3.pubkey, '', 'author']] }] };
    });
    assert.deepEqual(queries, [
        { kinds: [30071], '#i': ['wikidata:Q9999999999999'], limit: 40 },
        { kinds: [30040], '#p': [TV3.pubkey], limit: 40 }
    ]);
    assert.deepEqual(data.events, [claim]);
    assert.equal(data.records[0].pubkey, TV1.pubkey);
});

test('pack preview imports only public members and a missing pack never widens a scoped article query', async () => {
    const preview = await lookup(route(base + 'pack/' + follow, base), async () => ({ events: [pack] }));
    assert.deepEqual(preview.pack.entries.map(e => e.pubkey), [TV2.pubkey]);
    const target = route(base + lensPath({ url: story }) + '&pack=' + follow, base);
    const queries = [];
    const empty = await lookup(target, async f => { queries.push(f); return { events: [] }; });
    assert.equal(empty.missingPack, true);
    assert.equal(queries.length, 1);
    for (const scoped of [target, route(base + lensPath({ url: story }) + '&npub=' + TV2.npub, base)]) {
        const filters = [];
        const page = await lookup(scoped, async f => {
            if (f.kinds[0] === 30000) return { events: [pack] };
            filters.push(f);
            return { events: [] };
        }, ['wss://relay.example']);
        assert.deepEqual(page.authors, [TV2.pubkey]);
        assert.ok(filters.length >= 2);
        for (const f of filters) assert.deepEqual(f.authors, [TV2.pubkey]);
    }
});

test('overlay shares interactive cards only, with no note or private content in links', () => {
    const item = { coord: claimRef, kind: 'claim', detail: { text: 'claim', verdicts: [{ coord: 'verdict' }] } };
    assert.match(renderCard(item), /Copy share link/);
    assert.match(renderCard(item), /Copy verdict link/);
    assert.doesNotMatch(renderCard(item, { actions: false }), /data-xr-ov-action="share"/);
    assert.doesNotMatch(renderCard({ ...item, kind: 'note' }), /Copy share link/);
    const context = { contradictions: [{ coord: '30055:xx:"test', pageClaim: { text: 'one' } }] };
    assert.match(renderCorpusSection(context, true), /data-ref="30055:xx:&quot;test"/);
    assert.doesNotMatch(renderCorpusSection(context), /data-xr-ov-action="share"/);
});
