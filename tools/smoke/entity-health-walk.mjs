// Run after npm run build. Only Jev is stubbed. The side panel, registry
// writes, dismissals and Health refreshes run in a disposable extension.
import assert from 'node:assert/strict';
import { launchExtension, loadPlaywright, resolveChrome } from './lib/browser.mjs';

const pw = await loadPlaywright();
const { ctx, extId, close } = await launchExtension({ pw, chrome: resolveChrome(pw), viewport: { width: 400, height: 800 } });
try {
    const pageErrors = [];
    let scans = 0;
    let response = 'matches';
    const openBrowser = async () => {
        const page = await ctx.newPage();
        page.setDefaultTimeout(5000);
        page.on('pageerror', error => pageErrors.push(error.message));
        await page.goto(`chrome-extension://${extId}/src/sidepanel/index.html`);
        await page.waitForSelector('html[data-xr-ready="sidepanel"]');
        await page.exposeFunction('recordScan', () => {
            scans++;
            return response;
        });
        await page.evaluate(() => {
            const send = chrome.runtime.sendMessage.bind(chrome.runtime);
            chrome.runtime.sendMessage = (msg, ...args) => {
                if (msg.type === 'xray:jev:config') return Promise.resolve({ ready: true });
                if (msg.type === 'xray:jev:hygiene-scan') {
                    return window.recordScan().then(mode => {
                        if (mode === 'fail') return { ok: false, error: 'Test scan failed' };
                        const flagged = mode === 'empty' ? [] : msg.pairs.map(p => ({ ...p, prob: 0.93 }));
                        return { ok: true, flagged };
                    });
                }
                return send(msg, ...args);
            };
        });
        return page;
    };
    let page = await openBrowser();
    await page.evaluate(async () => {
        const names = ['Mayor Elena Vargas', 'Elena Vargas', 'Dr. Elena Vargas',
            'WHO', 'World Health Organization', 'National Park Service', 'NPS'];
        const entities = Object.fromEntries(names.map((name, i) => {
            const id = 'entity_' + i;
            return [id, { id, name, type: i < 3 ? 'person' : 'organization' }];
        }));
        await chrome.storage.local.set({ entities: JSON.stringify(entities) });
    });

    const suggestions = () => page.locator('[data-jev-pair]');
    const pair = name => suggestions().filter({ hasText: name });
    const scan = () => page.locator('#xr-jev-hygiene-scan');
    const unlink = i => page.locator(`[data-act="unlink"][data-id="entity_${i}"]`);
    await page.click('#xr-health');
    await scan().click();
    await suggestions().first().waitFor();
    assert.equal(await suggestions().count(), 5);

    await pair('WHO').locator('[data-jev-act="link-ab"]').click();
    await unlink(3).waitFor();
    assert.equal(await suggestions().count(), 4, 'other suggestions survive the Health refresh');
    assert.equal(await pair('WHO').count(), 0);
    await page.getByText('Jev duplicate suggestions (4)').waitFor();

    await page.close();
    page = await openBrowser();
    await page.click('#xr-health');
    await scan().waitFor();
    assert.equal(await suggestions().count(), 4, 'resume the pending scan in a fresh Entity Browser');
    await page.getByText('Saved Jev duplicate suggestions (4)').waitFor();
    assert.equal(await pair('WHO').count(), 0);
    assert.equal(scans, 1);

    await pair('NPS').locator('[data-jev-act="link-ba"]').click();
    await unlink(6).waitFor();
    assert.equal(await suggestions().count(), 3);

    await unlink(3).click();
    await pair('WHO').locator('[data-jev-act="dismiss"]').click();
    await pair('WHO').waitFor({ state: 'detached' });
    assert.equal(await suggestions().count(), 3);

    await page.click('#xr-health-back');
    await page.click('#xr-health');
    await scan().waitFor();
    assert.equal(await suggestions().count(), 3, 'a dismissal and a merge both survive re-entry');
    assert.equal(await pair('WHO').count(), 0);
    assert.equal(await pair('NPS').count(), 0);

    // Merge in the regular report. The remaining two Vargas suggestions
    // now refer to a single pair and must act on the name just kept.
    await page.locator('[data-a="entity_0"][data-b="entity_1"] [data-act="merge"]').click();
    await page.click('[data-keep="entity_0"]');
    await unlink(1).waitFor();
    assert.equal(await suggestions().count(), 1);
    await suggestions().getByRole('button', { name: 'Alias → Mayor Elena Vargas' }).click();
    await unlink(2).waitFor();
    assert.equal(await suggestions().count(), 0);
    await page.getByText('No more Jev suggestions to review.').waitFor();
    assert.deepEqual(await page.evaluate(async () => {
        const entities = JSON.parse((await chrome.storage.local.get('entities')).entities);
        return [entities.entity_1.canonical_id, entities.entity_2.canonical_id];
    }), ['entity_0', 'entity_0']);

    await page.click('#xr-health-back');
    await page.click('#xr-health');
    await scan().waitFor();
    assert.equal(await suggestions().count(), 0);
    assert.equal(scans, 1);

    // A failed manual rescan preserves the previous results. A successful
    // empty scan replaces them, even if older candidate pairs still exist.
    await unlink(6).click();
    await pair('NPS').waitFor();
    response = 'fail';
    await scan().click();
    await page.getByText('Test scan failed').waitFor();
    assert.equal(await suggestions().count(), 1);
    await page.close();
    page = await openBrowser();
    await page.click('#xr-health');
    await pair('NPS').waitFor();
    assert.equal(scans, 2);
    response = 'empty';
    await scan().click();
    await page.getByText('no likely duplicates flagged.').waitFor();
    await page.click('#xr-health-back');
    await page.click('#xr-health');
    await scan().waitFor();
    assert.equal(await suggestions().count(), 0);
    assert.equal(scans, 3);
    await page.close();
    assert.deepEqual(pageErrors, []);
} finally {
    await close();
}
