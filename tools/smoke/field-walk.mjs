import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { DEAD_PROXY, loadPlaywright, resolveChrome } from './lib/browser.mjs';
import { listen } from '../field/serve.mjs';
import { citation } from '../../packages/workflows/sync.mjs';
import { groups } from '../field/report.mjs';

const pw = await loadPlaywright();
const browser = await pw.chromium.launch({ executablePath: resolveChrome(pw), args: ['--proxy-server=' + DEAD_PROXY] });
const app = await listen();
try {
    const ctx = await browser.newContext({ permissions: ['clipboard-read', 'clipboard-write'] });
    const page = await ctx.newPage();
    page.setDefaultTimeout(7000);
    const errors = [], requests = [], sockets = [];
    page.on('pageerror', error => errors.push(error.message));
    page.on('console', msg => { if (msg.type() === 'error') errors.push(msg.text()); });
    page.on('request', req => requests.push([req.method(), req.url()]));
    page.on('websocket', ws => sockets.push(ws.url()));
    await page.goto(app.origin);
    const ready = () => page.getByText(/Local relay ready/).waitFor();
    await ready();
    const kit = await (await fetch(app.origin + '/fixtures.json')).json();
    assert.equal(await page.locator('#matrix tbody tr').count(), 8);
    assert.equal(await page.locator('#matrix button').count(), 0);
    const copy = async name => {
        await page.getByRole('button', { name, exact: true }).click();
        return page.evaluate(() => navigator.clipboard.readText());
    };
    const choose = (field, value) => page.selectOption('#' + field, value);
    const relay = await copy('Copy relay');
    assert.equal(relay, app.origin.replace('http:', 'ws:'));
    for (const { apps, tasks } of groups) {
        for (const name of apps) {
            await choose('app', name);
            for (const task of Object.keys(tasks)) {
                await choose('task', task);
                assert.ok((await page.innerText('#instructions')).length > 60);
            }
        }
    }
    await choose('app', 'Obsidian');
    await choose('task', 'selection');
    assert.ok((await copy('Copy sample')).includes(kit.content));
    const input = page.locator('#instructions textarea');
    await input.fill(JSON.stringify({ ...JSON.parse(kit.selection), sibling: 'private' }));
    await page.click('#instructions button:last-child');
    await page.getByText(/Mismatch/).waitFor();
    assert.equal(await input.inputValue(), '');
    await input.fill(kit.selection);
    await page.getByText('Compare and clear').click();
    await page.getByText(/Exact selection/).waitFor();
    await choose('task', 'citation');
    assert.equal(await citation(await copy('Copy signed receipt'), kit.url), kit.citation);
    await choose('task', 'tamper');
    const bad = await copy('Copy altered receipt');
    await assert.rejects(citation(bad, kit.url));
    await choose('app', 'Damus');
    await choose('task', 'link');
    assert.match(await copy('Copy lookup value'), /^nostr:naddr1/);
    assert.equal(await page.locator('#matrix button').count(), 0);
    await page.fill('#version', 'test-build');
    await page.fill('#platform', 'simulation');
    await choose('outcome', 'blocked');
    await page.fill('#evidence', 'Example <img src=x> for local smoke only');
    await page.getByText('Record result').click();
    const [download] = await Promise.all([page.waitForEvent('download'), page.click('#download')]);
    const path = await download.path();
    const data = JSON.parse(await readFile(path, 'utf8'));
    assert.equal(data.results.length, 1);
    assert.equal(data.results[0].app, 'Damus');
    assert.equal(JSON.stringify(data).includes('private'), false);
    await page.reload();
    await ready();
    assert.equal(await page.locator('#matrix button').count(), 0);
    await page.setInputFiles('#file', path);
    await page.getByText('Blocked', { exact: true }).filter({ visible: true }).first().waitFor();
    await page.locator('#matrix button').click();
    assert.equal(await page.inputValue('#evidence'), data.results[0].evidence);
    assert.equal(await page.locator('img').count(), 0);
    await page.setInputFiles('#file', { name: 'bad.json', mimeType: 'application/json',
        buffer: Buffer.from(JSON.stringify({ ...data, eventIds: [] })) });
    await page.getByText(/another revision/).waitFor();
    assert.equal(await page.locator('#matrix button').count(), 1);
    await page.setViewportSize({ width: 375, height: 812 });
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    assert.ok(requests.every(([method, url]) => method === 'GET' && new URL(url).origin === app.origin));
    assert.deepEqual(sockets, [relay + '/', relay + '/']);
    assert.deepEqual(errors, []);
    console.log('PASS · five read-only queries, eight client checklists, clipboard verification, isolated results and safe report reload');
} finally {
    await browser.close();
    await app.close();
}
