// Fresh unpacked install. No keys, live relays, or external pages.
import assert from 'node:assert/strict';
import { launchExtension, loadPlaywright, resolveChrome } from './lib/browser.mjs';

const pw = await loadPlaywright();
const { ctx, close, extId } = await launchExtension({ pw, chrome: resolveChrome(pw), viewport: { width: 1050, height: 850 } });
try {
    const url = 'chrome-extension://' + extId + '/src/options/options.html#setup';
    const page = ctx.pages().find(p => p.url() === url)
        || await ctx.waitForEvent('page', { predicate: p => p.url() === url, timeout: 10000 });
    page.setDefaultTimeout(7000);
    const ready = () => page.locator('html[data-xr-ready="options"]').waitFor({ state: 'attached' });
    const get = key => page.evaluate(async k => JSON.parse((await chrome.storage.local.get(k))[k] ?? 'null'), key);
    const flags = () => get('xray:flags');
    const profile = () => get('xray:sharing-profile');
    const set = async choice => {
        await page.locator('#setup-research').check();
        await page.locator('#setup-sharing').selectOption(choice);
        await page.locator('#setup-apply').click();
        await page.locator('#setup-status').filter({ hasText: 'Saved' }).waitFor();
        assert.equal(await profile(), choice);
    };
    const [worker] = ctx.serviceWorkers();
    await ready();
    assert.equal(await page.locator('[data-tab="setup"]').evaluate(e => e.classList.contains('xr-opt__tab--active')), true);
    assert.equal(await page.locator('#setup-reader').isChecked(), true);
    assert.equal(await profile(), null);
    assert.equal(await flags(), null);
    assert.deepEqual(await page.evaluate(() => chrome.declarativeNetRequest.getEnabledRulesets()), []);
    if (process.env.XR_SETUP_SCREENSHOT) await page.screenshot({ path: process.env.XR_SETUP_SCREENSHOT });
    await worker.evaluate(() => {
        self.attemptedSockets = [];
        self.WebSocket = class {
            constructor(address) {
                self.attemptedSockets.push(address);
                throw new Error('Unexpected relay attempt');
            }
        };
    });
    const blocked = async () => {
        const result = await page.evaluate(() => chrome.runtime.sendMessage({
            type: 'xray:relay:publish', relays: ['wss://relay.invalid'],
            event: { kind: 30023, id: 'fixture', pubkey: 'fixture', sig: 'fixture' }
        }));
        assert.equal(result.ok, false);
        assert.match(result.error, /Public sharing is off/);
    };
    await page.locator('#setup-apply').click();
    await page.locator('#setup-pack').waitFor();
    assert.equal(await profile(), 'reader');
    assert.equal(await get('local_primary_identity'), null);
    const f = await flags();
    assert.equal(f.inlineOverlay && f.networkOverlay, true);
    assert.equal(f.liveUrlDiscovery, false);
    await page.reload();
    await ready();
    await page.locator('#setup-pack').waitFor();
    await blocked();
    const lookup = await page.evaluate(() => chrome.runtime.sendMessage({
        type: 'xray:overlay:lookup', url: 'https://news.example/private-page'
    }));
    assert.equal(lookup.ok && !lookup.disabled, true);
    await page.locator('#setup-pack-input').fill('not a key');
    await page.locator('#setup-pack-import').click();
    await page.locator('#setup-pack-status').filter({ hasText: /No valid/ }).waitFor();
    assert.deepEqual(await worker.evaluate(() => self.attemptedSockets), []);
    console.log('PASS · Install opened Setup. Reader persisted without a key, relay connection or public write.');

    await set('private');
    await blocked();
    await set('public');
    assert.equal((await flags()).assessmentPublishing, true);
    assert.equal((await flags()).followListPublishing, false);
    await page.locator('[data-tab="advanced"]').click();
    assert.equal(await page.locator('#pref-assessment-publishing').isVisible(), false);
    await page.locator('[data-tab="setup"]').click();
    await set('custom');
    await page.locator('[data-setup-tab="advanced"]').click();
    await page.locator('#pref-assessment-publishing').uncheck();
    await page.locator('#advanced-save').click();
    await page.locator('#advanced-status').filter({ hasText: /saved/i }).waitFor();
    assert.ok(!(await flags()).assessmentPublishing);
    assert.equal((await flags()).forensicPublishing, true);
    assert.equal(await profile(), 'custom');
    assert.deepEqual(await worker.evaluate(() => self.attemptedSockets), []);
    console.log('PASS · Private blocked relay writes. Public and Custom changed only requested controls.');
} finally {
    await close();
}
