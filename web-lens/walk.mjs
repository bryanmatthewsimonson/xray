// Offline, extension-free Chromium walk. Every document and socket is fulfilled
// from local artifacts. No signed fixtures ever leave this process.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { loadPlaywright, resolveChrome } from '../tools/smoke/lib/browser.mjs';
import { signWith, TV1, TV2 } from '../tests/tools/fixture-keys.mjs';
import { eventCoord } from '../src/shared/context/lens-links.js';
import { lensPath } from '../src/shared/context/lens-source.js';

const base = 'https://lens.example/';
const fixture = async name => JSON.parse(await readFile(new URL('../tests/fixtures/wire/' + name + '.json', import.meta.url))).event;
const claim = await fixture('30040-claim');
const quote = await fixture('30073-quote');
const brief = await fixture('30068-case-brief');
const article = await fixture('30023-capture-article');
const hostile = await signWith({ kind: 30023, created_at: 1700000000, tags: [['d', 'untrusted']],
    content: ['# Example', '<img src="https://untrusted.example/pixel">', '![Diagram](https://untrusted.example/image)',
        '[private](https://localhost/) [relative](/bad) [script](javascript:alert)',
        '14. **Paragraph**\n15. Next', '| Word | Data |\n|---|---|\n| One | ' + 'x'.repeat(300) + ' |']
        .join('\n\n') }, TV1);
const verdict = await fixture('30063-verdict');
const relationship = await fixture('30055-relationship');
const entity = await fixture('30071-entity-record');
const pack = await signWith({ kind: 30000, created_at: 1700000000, content: '',
    tags: [['d', 'research'], ['p', TV2.pubkey, 'wss://untrusted.example', '<b>Colleague</b>']] }, TV1);
const signed = [claim, quote, brief, article, hostile, verdict, relationship, entity, pack];
const invalid = { ...claim, sig: '0'.repeat(128) };
const pw = await loadPlaywright();
const browser = await pw.chromium.launch({ executablePath: resolveChrome(pw), proxy: { server: 'http://127.0.0.1:1' } });
try {
    const page = await browser.newPage({ viewport: { width: 375, height: 820 } });
    page.setDefaultTimeout(6000);
    const errors = [], calls = [];
    page.on('pageerror', err => { errors.push(err.message); console.error(err.message); });
    await page.route('**/*', route => {
        const url = new URL(route.request().url());
        if (url.origin + '/' !== base) {
            errors.push('Unexpected remote request to ' + url.origin);
            return route.abort();
        }
        const path = ['lens.css', 'lens.js'].includes(url.pathname.slice(1)) ? url.pathname.slice(1)
            : url.pathname === '/' ? 'index.html' : '404.html';
        return route.fulfill({ path: fileURLToPath(new URL('dist/' + path, import.meta.url)),
            status: path === '404.html' ? 404 : 200 });
    });
    await page.routeWebSocket(/.*/, socket => {
        assert.doesNotMatch(socket.url(), /untrusted/);
        socket.onMessage(data => {
            const [type, id, filter] = JSON.parse(data);
            assert.equal(type, 'REQ');
            calls.push(filter);
            for (const event of [invalid, ...signed]) socket.send(JSON.stringify(['EVENT', id, event]));
            socket.send(JSON.stringify(['EOSE', id]));
        });
    });
    async function check(path, text) {
        await page.goto(base + path);
        await page.locator('#results').getByText(text, { exact: false }).first().waitFor();
        assert.match(await page.locator('#status').innerText(), /Signature checked/);
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
        assert.deepEqual(errors, []);
    }
    await page.goto(base);
    assert.equal(calls.length, 0);
    await check(lensPath({ url: 'https://example.com/story' }), 'Jane Roe runs Acme Corp.');
    assert.match(await page.locator('#status').innerText(), /Invalid signatures rejected/);
    await page.getByText('Article · The Story', { exact: true }).click();
    await page.locator('.prose p').getByText('link', { exact: true }).waitFor();
    await check(lensPath({ coord: eventCoord(article) }), 'The agency moved slowly');
    assert.equal(await page.locator('.record h1').innerText(), 'The Story');
    assert.equal(await page.locator('.record h2').count(), 0);
    assert.match(await page.locator('.capture-info').innerText(), /Author: Jane Reporter/);
    assert.equal(await page.locator('.prose a').getAttribute('href'), 'https://example.org/ref');
    const raw = page.locator('details').filter({ has: page.getByText('View raw Markdown', { exact: true }) });
    assert.equal(await raw.locator('pre').isVisible(), false);
    await raw.locator('summary').click();
    assert.equal(await raw.locator('pre').textContent(), article.content);
    await check(lensPath({ coord: eventCoord(brief) }), 'COVID origins');
    assert.equal(await page.locator('.prose h2').getByText('Positions', { exact: true }).count(), 1);
    assert.equal(await page.locator('.prose blockquote').count(), 2);
    assert.equal(await page.locator('.prose ol li a').count(), 2);
    assert.equal(await page.locator('.prose').getByRole('link', { name: '1', exact: true }).getAttribute('href'),
        lensPath({ coord: brief.tags.find(t => t[3] === 'member')[1] }));
    await check(lensPath({ coord: eventCoord(hostile) }), 'Diagram');
    assert.equal(await page.locator('.prose img, .prose script, .prose a[href]').count(), 0);
    assert.equal(await page.locator('.prose ol').getAttribute('start'), '14');
    assert.equal(await page.locator('.prose strong').innerText(), 'Paragraph');
    for (const [event, text] of [[claim, 'Jane Roe runs'], [quote, 'emergency facility'],
        [relationship, 'Cites the same court filing'], [verdict, 'certified journal'], [pack, '<b>Colleague</b>']]) {
        await check(lensPath({ coord: eventCoord(event) }), text);
    }
    assert.equal(await page.locator('#results b').count(), 0);
    await check('e/Q9999999999999', 'Jane Roe runs');
    await check('e/' + entity.tags.find(t => t[0] === 'p')[1], 'Jane Roe runs');
    const before = calls.length;
    await page.goto(base + '?url=http://localhost/');
    await page.getByText(/No relay query/).waitFor();
    assert.equal(calls.length, before);
    console.log('Web Lens passed in Chromium with signed fixtures and simulated relays.');
} finally { await browser.close(); }
