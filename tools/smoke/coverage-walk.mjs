// Exercise the real service worker, content script, options and toolbar.
// The page is synthetic. Only the loopback indexer is reachable.
import assert from 'node:assert/strict';
import { setTimeout as wait } from 'node:timers/promises';
import { launchExtension, loadPlaywright, resolveChrome } from './lib/browser.mjs';
import { example } from '../../tests/tools/mcp-example.mjs';
import '../../packages/indexer/build.mjs';

const { listen } = await import('../../packages/indexer/server.mjs');
const { Store } = await import('../../packages/indexer/store.mjs');
const db = new Store(':memory:');
for (const event of (await example()).events) await db.ingest(event);
const pw = await loadPlaywright();
const { ctx, close, extId } = await launchExtension({ pw, chrome: resolveChrome(pw) });
const extension = 'chrome-extension://' + extId;
const app = await listen(db, { origins: [extension] });
try {
    const setup = extension + '/src/options/options.html#setup';
    const page = ctx.pages().find(p => p.url() === setup)
        || await ctx.waitForEvent('page', { predicate: p => p.url() === setup, timeout: 10000 });
    page.setDefaultTimeout(10000);
    await page.locator('html[data-xr-ready="options"]').waitFor({ state: 'attached' });
    const [worker] = ctx.serviceWorkers();
    await worker.evaluate(() => {
        self.requests = [];
        const send = self.fetch.bind(self);
        self.fetch = (url, init) => {
            self.requests.push(String(url));
            return send(url, init);
        };
    });
    const requests = () => worker.evaluate(() => self.requests);
    await page.locator('#setup-apply').click();
    await page.locator('#setup-pack').waitFor();
    await page.locator('[data-tab="advanced"]').click();
    const mode = page.locator('#coverage-mode');
    assert.equal(await mode.inputValue(), 'off');
    const origin = 'http://127.0.0.1:' + app.port;
    await mode.selectOption('offline');
    await page.locator('#coverage-origin').fill(origin);
    await page.locator('#coverage-pin').fill(db.coverage.publicKey);
    await page.locator('#advanced-save').click();
    await page.locator('#coverage-status').filter({ hasText: /Verified 3 URLs/ }).waitFor();
    const before = await requests();
    assert.ok(before.length && before.every(u => u === origin + '/v1/filter.gcs'), JSON.stringify(before));

    const article = await ctx.newPage();
    await article.route('https://example.com/**', route => route.fulfill({
        contentType: 'text/html', body: '<title>Fixture</title><article>Jane Roe runs Acme Corp.</article>'
    }));
    async function visit() {
        await article.bringToFront();
        await article.goto('https://example.com/story?utm_source=sample#private');
        for (let i = 0; i < 100; i++) {
            const badge = await worker.evaluate(async () => {
                const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
                if (tab) return chrome.action.getBadgeText({ tabId: tab.id });
            });
            if (badge === '?') return;
            await wait(100);
        }
        throw new Error('No coverage badge. Requests ' + JSON.stringify(await requests()));
    }
    await visit();
    assert.deepEqual(await requests(), before);
    console.log('PASS · Verified the pinned download. The page produced a hint with no request.');

    await article.goto('about:blank');
    await page.bringToFront();
    await mode.selectOption('prefix');
    await page.locator('#advanced-save').click();
    await page.waitForFunction(async () => {
        const data = await chrome.storage.local.get('overlay_coverage_config');
        return JSON.parse(data.overlay_coverage_config).mode === 'prefix';
    });
    const baseline = await requests();
    await visit();
    const probes = (await requests()).slice(baseline.length);
    assert.deepEqual(probes, [origin + '/v1/prefix/ab11']);
    console.log('PASS · Prefix mode sent one four-hex request. No full URL or automatic bundle load.');
} finally {
    await close();
    await app.close();
    db.close();
}
