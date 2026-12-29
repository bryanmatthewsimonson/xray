// Two independent extension profiles, a loopback NIP-01 relay, and a
// third, extension-free reader. Use only public test-vector signatures.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { DEAD_PROXY, launchExtension, loadPlaywright, resolveChrome, seedBundle } from '../tools/smoke/lib/browser.mjs';
import { signWith, TV1, TV2 } from '../tests/tools/fixture-keys.mjs';
import { Crypto } from '../src/shared/crypto.js';
import { eventCoord } from '../src/shared/context/lens-links.js';
import { lensPath } from '../src/shared/context/lens-source.js';
import { shortNpub } from '../src/shared/researcher.js';
import { matches } from './query.js';

const fixture = async name => JSON.parse(await readFile(new URL('../tests/fixtures/wire/' + name + '.json', import.meta.url))).event;
const [claim, verdict, entity, account] = await Promise.all(['30040-claim', '30063-verdict', '30071-entity-record', '32126-platform-account'].map(fixture));
const story = claim.tags.find(t => t[0] === 'r')[1];
const secondStory = 'https://news.example/independent-report';
const second = await signWith({ kind: 30040, created_at: claim.created_at + 10, content: 'Jane Roe manages Acme Corp.',
    tags: [['d', 'claim_0000000000000002'], ['r', secondStory], ['quote', 'Acme Corp. is run by Jane Roe.'],
        ['x', 'b'.repeat(64)], ['anchor', JSON.stringify([{ type: 'TextQuoteSelector', exact: 'Acme Corp. is run by Jane Roe.' }])]] }, TV1);
const duplicate = await signWith({ kind: 30055, created_at: second.created_at + 1, content: 'The same appointment.',
    tags: [['d', 'rel:two-sources'], ['relationship', 'duplicates'], ['a', eventCoord(claim), '', 'source'],
        ['a', eventCoord(second), '', 'target'], ['r', secondStory], ['r', story]] }, TV1);
const base = 'https://lens.example/';
// A relay may already hold profiles from other clients. X-Ray reads them
// for attribution, but no longer creates kind-0 events when publishing.
async function seedProfile(key, name) {
    const event = await signWith({ kind: 0, created_at: 1700000000, tags: [], content: JSON.stringify({ display_name: name }) }, key);
    assert.ok(await Crypto.verifySignature(event));
    records.set(event.id, event);
}
const pack = await signWith({ kind: 30000, created_at: 1700000000, content: '', tags: [['d', 'team'], ['p', TV1.pubkey]] }, TV1);
const contrary = await signWith({ kind: verdict.kind, created_at: verdict.created_at + 1, content: 'An independent contrary assessment.',
    tags: verdict.tags.map(([tag, value, ...rest]) => {
        if (tag === 'l') return [tag, 'established-false', ...rest];
        if (tag === 'evidence-for') return ['evidence-against', 'Contrary test evidence', ...rest];
        return [tag, value, ...rest];
    }) }, TV2);

const records = new Map();
const filters = [];
const path = '/' + randomUUID();
const relay = new WebSocketServer({ host: '127.0.0.1', port: 0, path });
await once(relay, 'listening');
const address = 'ws://127.0.0.1:' + relay.address().port + path;
function reply([op, id, filter], send) {
    if (op !== 'REQ') return;
    filters.push(filter);
    for (const e of records.values()) if (matches(e, filter)) send(JSON.stringify(['EVENT', id, e]));
    send(JSON.stringify(['EOSE', id]));
}
relay.on('connection', socket => socket.on('message', async data => {
    const frame = JSON.parse(data.toString());
    if (frame[0] !== 'EVENT') return reply(frame, msg => socket.send(msg));
    const e = frame[1];
    const ok = [TV1.pubkey, TV2.pubkey].includes(e.pubkey) && await Crypto.verifySignature(e);
    if (ok) records.set(e.id, e);
    socket.send(JSON.stringify(['OK', e.id, ok, '']));
}));

const extensions = [];
async function participant(pw, identity) {
    const extension = await launchExtension({ pw, chrome: resolveChrome(pw) });
    extensions.push(extension);
    const page = await extension.ctx.newPage();
    page.setDefaultTimeout(6500);
    await page.goto('chrome-extension://' + extension.extId + '/src/options/options.html');
    await page.locator('html[data-xr-ready="options"]').waitFor({ state: 'attached' });
    await page.evaluate(async ({ address, base, identity }) => {
        const { preferences } = await chrome.storage.local.get('preferences');
        await chrome.storage.local.set({
            preferences: { ...preferences, signing_method: 'local', default_relays: [address], relays: [{ url: address, enabled: true, read: true, write: true }] },
            'xray:flags': {},
            local_primary_identity: identity, webLensBase: base
        });
    }, { address, base, identity });
    await page.reload();
    await page.locator('html[data-xr-ready="options"]').waitFor({ state: 'attached' });
    assert.deepEqual(await page.evaluate(async () =>
        (await chrome.storage.local.get('preferences')).preferences.relays.map(r => r.url)), [address]);
    await page.addScriptTag({ url: 'chrome-extension://' + extension.extId + '/' + seed.urlPath });
    return page;
}
async function publish(page, events) {
    for (const event of events) {
        const result = await page.evaluate(async ({ address, event }) => {
            const { kind, tags, content, created_at } = event;
            const signed = await window.groupWalk.sign({ kind, tags, content, created_at });
            if (signed.id !== event.id) throw new Error('Unexpected signing key or changed event');
            return chrome.runtime.sendMessage({ type: 'xray:relay:publish', relays: [address], event: signed });
        }, { address, event });
        assert.ok(result.ok && records.has(event.id), 'relay did not receive kind ' + event.kind);
    }
}
async function viewer(browser) {
    const page = await browser.newPage();
    page.setDefaultTimeout(6500);
    await page.addInitScript(() => {
        Object.defineProperty(navigator, 'clipboard', { value: { writeText: async text => { window.copied = text; } } });
    });
    await page.route('**/*', route => {
        const u = new URL(route.request().url());
        if (u.origin + '/' !== base) return route.abort();
        const file = ['/lens.css', '/lens.js'].includes(u.pathname) ? u.pathname.slice(1) : 'index.html';
        return route.fulfill({ path: fileURLToPath(new URL('dist/' + file, import.meta.url)) });
    });
    await page.routeWebSocket(/.*/, ws => ws.onMessage(data => reply(JSON.parse(data), msg => ws.send(msg))));
    return page;
}

let browser, seed;
try {
    seed = seedBundle(fileURLToPath(new URL('group-seed.js', import.meta.url)), '_smoke-group.js');
    const pw = await loadPlaywright();
    browser = await pw.chromium.launch({ executablePath: resolveChrome(pw), proxy: { server: DEAD_PROXY } });
    const a = await participant(pw, TV1);
    const b = await participant(pw, TV2);
    await seedProfile(TV1, 'Researcher A');
    await publish(a, [claim, verdict, entity, account, pack, second, duplicate, await fixture('1985-same-as')]);
    const lens = await viewer(browser);
    await lens.goto(base + lensPath({ coord: eventCoord(pack) }));
    await lens.getByText('Copy for import').click();
    const raw = await lens.evaluate(() => window.copied);
    assert.equal(raw, TV1.npub);
    filters.length = 0;
    await b.locator('[data-tab="setup"]').click();
    await b.locator('#setup-apply').click();
    await b.locator('#setup-pack-input').fill(raw);
    assert.equal(filters.length, 0);
    await b.locator('#setup-pack-import').click();
    await b.locator('#setup-pack-status').filter({ hasText: /Followed 1 researcher.*indexed [1-9]/ }).waitFor();
    assert.ok(filters.length >= 3);
    assert.equal(await a.evaluate(async () => (await chrome.storage.local.get('follow_sets')).follow_sets?.global?.length || 0), 0);
    for (const f of filters) {
        assert.deepEqual(f.authors, [TV1.pubkey]);
        assert.ok(!Object.keys(f).some(k => k.startsWith('#')));
    }
    const before = filters.length;
    const tab = await b.context().newPage();
    const src = new URL('/src/overlay/overlay-card.html#nonce=groupwalk', b.url()).href;
    await tab.route(u => [story, secondStory].includes(u.href), route => route.fulfill({ contentType: 'text/html', body:
        '<iframe src="' + src + '"></iframe><script>onmessage=e=>{if(e.data.xrOv==="ready") e.source.postMessage({xrOv:"show", nonce:"groupwalk",url:location.href,mode:"list"},"*")}</script>' }));
    await tab.goto(story);
    const overlay = tab.frameLocator('iframe').first();
    await overlay.getByText(claim.content, { exact: false }).first().waitFor({ timeout: 6000 });
    const card = await overlay.locator('body').innerText();
    assert.ok(card.includes('Researcher A') && card.includes(shortNpub(TV1.pubkey)), card);
    assert.equal(filters.length, before, 'reading the Circle overlay triggered a relay query');
    console.log('PASS · A published, B imported the pack, Circle rendered attributed research offline.');

    await tab.goto(secondStory);
    await overlay.getByText(/From linked claim/).first().waitFor({ timeout: 6000 });
    const linked = await overlay.locator('body').innerText();
    assert.ok(linked.includes('Roll-call 71') && linked.includes('Researcher A'), linked);
    await overlay.getByRole('button', { name: 'Accept into Library' }).first().click({ timeout: 5000 });
    await overlay.getByRole('button', { name: 'Same assertion' }).first().click({ timeout: 5000 });
    await overlay.getByText(/In your Library/).first().waitFor({ timeout: 6000 });
    const local = await b.evaluate(() => window.groupWalk.checkLink());
    assert.equal(local.claim.source_url, secondStory);
    assert.equal(local.claim.anchor[0].exact, local.claim.quote);
    assert.equal(local.link.relationship, 'duplicates');
    assert.ok([local.link.source_claim_id, local.link.target_claim_id].includes(eventCoord(claim)));
    assert.equal(local.label.signer, TV1.pubkey);
    assert.equal(filters.length, before, 'a claim review or a cached identity lookup contacted the relay');
    console.log('PASS · Linked evidence, claim acceptance and signed Circle identity lookup stayed offline.');

    const result = await b.evaluate(() => window.groupWalk.includeSubject());
    assert.equal(result.name, 'Researcher A');
    assert.equal(result.signer, TV1.pubkey);
    assert.equal(result.subject, entity.tags.find(t => t[3] === 'entity')[1]);
    assert.deepEqual(result.claims, [claim.id]);
    assert.deepEqual(result.accounts, [account.id]);
    assert.equal(result.accountKey, account.tags.find(t => t[3] === 'account')[1]);
    assert.deepEqual(result.linkedKeys, [result.accountKey]);
    assert.equal(result.persisted, false);
    const imported = await b.evaluate(args => window.groupWalk.incorporate(...args), [story, TV1.pubkey]);
    assert.equal(imported.verdictAuthor, TV1.pubkey);
    assert.equal(imported.claimOrigin, 'nostr:' + TV1.pubkey);
    assert.match(imported.claimHtml, /Excluded from your publications/);
    assert.ok(imported.claimHtml.includes(shortNpub(TV1.pubkey)));
    console.log('PASS · B matched the subject via Wikidata and 32126 and accepted a judgment with provenance.');

    await b.locator('#setup-research').check();
    await b.locator('#setup-sharing').selectOption('public');
    await b.locator('#setup-apply').click();
    await b.locator('#setup-next').waitFor();
    await seedProfile(TV2, 'Researcher B');
    await publish(b, [contrary]);
    const link = await b.evaluate(coord => window.groupWalk.prepareLink({ coord }), eventCoord(contrary));
    await lens.goto(link);
    await lens.getByText('An independent contrary assessment.', { exact: true }).waitFor();
    await lens.getByText(/Profile: Researcher B/).waitFor();
    const returned = await viewer(a.context());
    const sourceLink = await b.evaluate(path => window.groupWalk.prepareLink({ path }), lensPath({ url: story }));
    await returned.goto(sourceLink);
    await returned.getByText(/established-false/).first().waitFor();
    const judgments = await returned.locator('.xr-ov-subblock').filter({ hasText: 'Truth Verdict' }).allInnerTexts();
    assert.ok(judgments.some(s => s.includes('established-true') && s.includes(shortNpub(TV1.pubkey))), JSON.stringify(judgments));
    assert.ok(judgments.some(s => s.includes('established-false') && s.includes(shortNpub(TV2.pubkey))), JSON.stringify(judgments));
    console.log('PASS · B published a contrary judgment. Web Lens opened the shared record and attributed both positions.');
} finally {
    await browser?.close();
    for (const ext of extensions) await ext.close();
    for (const socket of relay.clients) socket.terminate();
    relay.close();
    seed?.cleanup();
}
