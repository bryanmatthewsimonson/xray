import assert from 'node:assert/strict';
import { setTimeout as wait } from 'node:timers/promises';
import { launchExtension, loadPlaywright, resolveChrome } from './lib/browser.mjs';
import { directory, research, primary, science, filings } from '../../tests/tools/bridges.mjs';
import '../../packages/indexer/build.mjs';

const { listen } = await import('../../packages/indexer/server.mjs');
const { Store } = await import('../../packages/indexer/store.mjs');
const db = new Store(':memory:');
for (const event of [...research.events, ...primary.events]) await db.ingest(event);
const pw = await loadPlaywright();
const { ctx, close, extId } = await launchExtension({ pw, chrome: resolveChrome(pw) });
const extension = 'chrome-extension://' + extId;
const app = await listen(db, { origins: [extension] });
try {
    const setup = extension + '/src/options/options.html#setup';
    const page = ctx.pages().find(p => p.url() === setup)
        || await ctx.waitForEvent('page', { predicate: p => p.url() === setup, timeout: 10000 });
    page.setDefaultTimeout(12000);
    await page.locator('html[data-xr-ready="options"]').waitFor({ state: 'attached' });
    await page.locator('#setup-apply').click();
    await page.locator('#setup-pack').waitFor();
    await page.locator('[data-tab="advanced"]').click();
    const [worker] = ctx.serviceWorkers();
    await worker.evaluate(async url => {
        const { preferences } = await chrome.storage.local.get('preferences');
        const prefs = JSON.parse(preferences || '{}');
        await chrome.storage.local.set({ preferences: JSON.stringify({ ...prefs, relays: [{ url }] }) });
    }, 'ws://127.0.0.1:' + app.port);
    const load = data => page.locator('#bridge-directory').setInputFiles({
        name: 'packs.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(data))
    });
    const status = page.locator('#bridge-status');
    const buttons = page.locator('#bridge-packs button');
    await load({ ...directory, packs: [{ ...directory.packs[0], content: 'edited' }] });
    await status.filter({ hasText: 'Invalid directory' }).waitFor();
    assert.equal(await buttons.count(), 0);
    await load(directory);
    await status.filter({ hasText: 'signatures verified' }).waitFor();
    await buttons.nth(1).waitFor();
    assert.deepEqual(await buttons.allTextContents(), ['Follow & sync', 'Follow & sync']);
    console.log('PASS · rejected edited pack and previewed two signed packs without following');

    const article = await ctx.newPage();
    await article.route('https://example.com/**', route => route.fulfill({
        contentType: 'text/html', body: '<title>Fixture</title><article>Sample story</article>'
    }));
    async function visit(url, expected) {
        await article.bringToFront();
        await article.goto(url);
        let badge;
        for (let i = 0; i < 80; i++) {
            badge = await worker.evaluate(async () => {
                const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
                if (tab) return chrome.action.getBadgeText({ tabId: tab.id });
            });
            if (badge === expected) return;
            await wait(100);
        }
        assert.equal(badge, expected);
    }
    for (const [i, url, badge] of [[0, science.records[0].paperUrl, '1'], [1, filings.records[0].commentaryUrl, '4']]) {
        await page.bringToFront();
        await buttons.nth(i).click();
        await buttons.nth(i).filter({ hasText: 'Unfollow' }).waitFor();
        assert.match(await status.textContent(), /Sync complete/);
        await visit(url, badge);
        console.log('PASS · Circle retrieved', badge, 'automated notice(s) for', url);
    }
    await page.bringToFront();
    await page.reload();
    await page.locator('html[data-xr-ready="options"]').waitFor({ state: 'attached' });
    await page.locator('[data-tab="advanced"]').click();
    await buttons.nth(1).waitFor();
    await buttons.first().click();
    await status.filter({ hasText: 'Unfollowed' }).waitFor();
    assert.equal(await buttons.count(), 1);
    console.log('PASS · subscriptions survived reload and can be removed without the directory');
} finally {
    await close();
    await app.close();
    db.close();
}
