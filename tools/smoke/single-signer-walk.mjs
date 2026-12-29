// Unpacked extension in a throwaway Chromium profile. All writes go to
// an in-memory socket, and the launcher blocks external traffic.
import assert from 'node:assert/strict';
import { launchExtension, loadPlaywright, resolveChrome } from './lib/browser.mjs';
import { TV1, TV2, TV3 } from '../../tests/tools/fixture-keys.mjs';
import { Crypto } from '../../src/shared/crypto.js';

const pw = await loadPlaywright();
const { ctx, close, extId } = await launchExtension({ pw, chrome: resolveChrome(pw) });
try {
    const [worker] = ctx.serviceWorkers();
    // Let extension initialization finish before setting the test profile.
    const page = await ctx.newPage();
    page.setDefaultTimeout(10000);
    page.on('pageerror', error => console.error(error.message));
    const base = 'chrome-extension://' + extId + '/src/';
    await page.goto(base + 'options/options.html');
    await page.locator('html[data-xr-ready="options"]').waitFor({ state: 'attached' });
    await worker.evaluate(async ([author, legacy, subject]) => {
        self.sent = [];
        self.WebSocket = class {
            static OPEN = 1;
            constructor(url) {
                if (!url.startsWith('wss://relay.invalid')) throw new Error('Unexpected relay');
                this.readyState = 0;
                setTimeout(() => { this.readyState = 1; this.onopen?.(); }, 0);
            }
            send(data) {
                const [action, item] = JSON.parse(data);
                if (action === 'EVENT') self.sent.push(item);
                const reply = action === 'EVENT' ? ['OK', item.id, true, ''] : ['EOSE', item];
                if (action !== 'CLOSE') setTimeout(() => this.onmessage?.({ data: JSON.stringify(reply) }), 1);
            }
            close() { this.readyState = 3; }
        };
        const a = 'entity_1111111111111111', b = 'entity_2222222222222222';
        const keyName = 'entity:' + a;
        const entities = {
            [a]: { id: a, name: 'Legacy person', type: 'person', keyName },
            [b]: { id: b, name: 'New name', type: 'person', subject_pubkey: subject.pubkey,
                origin: 'local', keyName: null, canonical_id: a }
        };
        const prefs = JSON.parse((await chrome.storage.local.get('preferences')).preferences || '{}');
        await chrome.storage.local.set({
            preferences: JSON.stringify({ ...prefs, signing_method: 'local', signing_method_configured: true,
                relays: [{ url: 'wss://relay.invalid' }], publish_entity_kind0: true }),
            local_primary_identity: JSON.stringify(author),
            local_keys: JSON.stringify({ [keyName]: { name: keyName, ...legacy } }),
            entities: JSON.stringify(entities),
            'xray:sharing-profile': JSON.stringify('public'),
            'xray:flags': JSON.stringify({ entityCorpusPublishing: true, blossomArchiving: false })
        });
        await chrome.storage.session.set({ 'xray:article:test': {
            createdAt: Date.now(), article: { title: 'Signer test', url: 'https://example.org/test',
                content: '<p>New name</p>', entities: [{ entity_id: b, name: 'New name', type: 'person', context: 'New name' }] }
        } });
    }, [TV1, TV2, TV3]);
    await page.goto(base + 'reader/index.html?id=test');
    const publish = page.locator('#xr-publish');
    const dialog = page.getByRole('dialog', { name: 'Review public release' });
    const review = async count => {
        await publish.click();
        await dialog.waitFor();
        const text = await dialog.innerText();
        assert.ok(text.includes(count + ' entity records'), text);
        assert.ok(text.includes('Signing identity (public key)') && text.includes(TV1.pubkey));
        assert.ok(!text.includes(TV1.nsec) && !text.includes(TV1.privateKey));
        assert.ok(!text.includes(TV2.pubkey) && !text.includes(TV3.pubkey));
        assert.equal(await dialog.locator('details').evaluate(d => d.open), false);
        assert.equal(await dialog.getByRole('checkbox').isChecked(), false);
    };
    const approve = async () => {
        await dialog.getByRole('button', { name: 'Publish', exact: true }).click();
        await page.locator('#xr-publish:enabled').waitFor();
        return worker.evaluate(() => self.sent);
    };
    await review(2);
    const events = await approve();
    assert.deepEqual(events.map(e => e.kind), [30023, 30071, 30071]);
    assert.deepEqual(events.slice(1).map(e => JSON.parse(e.content).entity_pubkey), [TV2.pubkey, TV3.pubkey]);
    await review(0);
    await dialog.getByRole('checkbox').check();
    const after = await approve();
    assert.deepEqual(after.slice(events.length).map(e => e.kind), [30023, 1]);
    for (const event of after) {
        assert.equal(event.pubkey, TV1.pubkey);
        assert.ok(await Crypto.verifySignature(event));
    }
    await review(0);
    await worker.evaluate(async identity => chrome.storage.local.set({ local_primary_identity: JSON.stringify(identity) }), TV3);
    assert.deepEqual(await approve(), after, 'switching identity after review stops the release');
    console.log('PASS · One signer, stable alias references, explicit feed note, unchanged records skipped and identity change refused.');
} finally {
    await close();
}
