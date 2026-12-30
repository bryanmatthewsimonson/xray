import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { once } from 'node:events';
import { setTimeout as wait } from 'node:timers/promises';
import { launchExtension, loadPlaywright, resolveChrome } from './lib/browser.mjs';
import { TV2, TV3, signWith } from '../../tests/tools/fixture-keys.mjs';
import { listen as serve } from '../../packages/workflows/serve.mjs';
import { verifiedTarget, verifiedReplies } from '../../src/shared/audit/disputes.js';
import { naddr } from '../../src/shared/context/lens-links.js';
import '../../packages/indexer/build.mjs';

const { Store } = await import('../../packages/indexer/store.mjs');
const { listen } = await import('../../packages/indexer/server.mjs');
const claim = JSON.parse(readFileSync(new URL('../../tests/fixtures/wire/30040-claim.json', import.meta.url))).event;
const target = await verifiedTarget(claim);
const db = new Store(':memory:');
await db.ingest(claim);
const pw = await loadPlaywright();
const { ctx, close, extId } = await launchExtension({ pw, chrome: resolveChrome(pw) });
const site = serve(0);
await once(site, 'listening');
const origin = 'http://127.0.0.1:' + site.address().port;
const extension = 'chrome-extension://' + extId;
const app = await listen(db, { publish: true, origins: [origin, extension] });
const relay = 'ws://127.0.0.1:' + app.port;
const stored = () => db.select({ kinds: [30061], '#a': [target.coord] });
const errors = [];
let active;

async function open(client) {
    const library = client === 'library';
    const page = await ctx.newPage();
    page.on('pageerror', e => errors.push(e.message));
    page.setDefaultTimeout(8000);
    if (!library) {
        await page.exposeFunction('signFixture', e => signWith(e, TV3));
        await page.addInitScript(key => {
            window.nostr = { getPublicKey: () => key, signEvent: window.signFixture };
        }, TV3.pubkey);
    }
    await page.goto(library ? extension + '/src/library/index.html' : origin);
    await page.click(library ? '#shelf-reply' : '#reply');
    const box = page.locator('.xr-reply');
    active = box;
    if (!library) await box.getByLabel('Relay for this session').fill(relay);
    await box.locator('textarea').fill('nostr:' + naddr(target.coord));
    const click = name => box.getByRole('button', { name, exact: true }).click();
    await click('Verify target');
    await box.getByText('Verified target').waitFor();
    return { box, click, page };
}

async function approve({ box, click }, withdraw = false) {
    const action = withdraw ? 'Sign and withdraw' : 'Sign and publish';
    await box.getByText(action, { exact: true }).waitFor();
    assert.ok(await box.getByText(action, { exact: true }).isDisabled());
    await box.getByRole('checkbox').check();
    await click(action);
    await box.getByText(/Relay confirmed/).waitFor();
}

try {
    const [worker] = ctx.serviceWorkers();
    // A new worker can appear before onInstalled finishes seeding a null
    // identity. Wait for the final preferences migration before setting ours.
    const setupUrl = extension + '/src/options/options.html#setup';
    const setup = ctx.pages().find(p => p.url() === setupUrl)
        || await ctx.waitForEvent('page', { predicate: p => p.url() === setupUrl, timeout: 10000 });
    await setup.waitForFunction(async () => {
        const { preferences } = await chrome.storage.local.get('preferences');
        return JSON.parse(preferences || '{}')._migrations?.signing_method_default;
    }, null, { timeout: 10000 });
    await worker.evaluate(async ({ identity, address }) => {
        const prefs = JSON.parse((await chrome.storage.local.get('preferences')).preferences || '{}');
        await chrome.storage.local.set({
            preferences: JSON.stringify({ ...prefs, signing_method: 'local', signing_method_configured: true,
                default_relays: [address], relays: [{ url: address, enabled: true, read: true, write: true }] }),
            local_primary_identity: JSON.stringify(identity),
            'xray:sharing-profile': JSON.stringify('public'),
            'xray:flags': JSON.stringify({ epistemicAuditing: false })
        });
    }, { identity: TV2, address: relay });
    const library = await open('library');
    const { click, box } = library;
    await click('Write a reply');
    await box.getByLabel(/Exact passage/).fill(claim.content);
    await box.getByLabel(/What should/).fill('The company announced a change. <img src=x>');
    await box.getByLabel('Quote or reference').fill('https://example.org/announcement');
    await click('Review reply');
    await box.getByText(/Enable .*Publish audit events/).waitFor();
    assert.equal(stored().length, 0);
    await worker.evaluate(() => chrome.storage.local.set({ 'xray:flags': JSON.stringify({ epistemicAuditing: true }) }));
    await click('Review reply');
    await box.getByText('Review public reply').waitFor();
    await click('Back');
    assert.equal(stored().length, 0);
    await click('Review reply');
    await approve(library);
    assert.equal(stored()[0].pubkey, TV2.pubkey);
    const web = await open('web');
    await web.click('Check replies');
    await web.box.getByText(/The company announced/).first().waitFor();
    assert.equal(await web.box.locator('img').count(), 0);
    await web.click('Withdraw my reply');
    await web.box.getByText(/Only the original signer/).waitFor();
    assert.equal(stored().length, 1);
    active = box;
    await click('Check replies');
    await box.getByText(/1 verified for this target/).waitFor();
    await wait(1100);
    await click('Amend my reply');
    await box.getByLabel(/What should/).fill('Correction with the dated announcement.');
    await click('Review reply');
    await approve(library);
    await wait(1100);
    await click('Withdraw my reply');
    await approve(library, true);
    active = web.box;
    await web.click('Check replies');
    await web.box.getByText('Withdrawn by filer', { exact: true }).waitFor();
    const [result] = await verifiedReplies(stored(), target);
    assert.equal(result.parsed.status, 'withdrawn');
    assert.equal(result.parsed.disputeSummary, 'Correction with the dated announcement.');
    assert.ok(result.parsed.supersedesEventId);
    assert.equal(stored().length, 1);
    // A second signer can independently challenge the same finding.
    await web.click('Write a reply');
    await web.box.getByLabel('Contested finding').selectOption('$.content');
    await web.box.getByLabel(/What should/).fill('There is another account.');
    await web.box.getByRole('combobox', { name: 'Evidence' }).selectOption('quote');
    await web.box.getByLabel('Quote or reference').fill('Her successor was named on Monday.');
    await web.click('Review reply');
    await approve(web);
    assert.equal(stored().length, 2);
    active = box;
    await click('Check replies');
    await box.getByText(/2 verified for this target/).waitFor();
    await box.getByText('Open challenge', { exact: true }).waitFor();
    await box.getByText('Withdrawn by filer', { exact: true }).waitFor();
    assert.deepEqual(db.select({ kinds: [30040] }), [claim]);
    assert.deepEqual(errors, []);
    console.log('PASS · signed Library and standalone replies, opt-in and review, author-only amendment and withdrawal');
} catch (error) {
    console.error((await active?.textContent())?.slice(-520), errors);
    throw error;
} finally {
    await close();
    await app.close();
    site.close();
    db.close();
}
