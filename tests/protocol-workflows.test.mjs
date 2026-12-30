/* global TextEncoder, TextDecoder */
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';
import Zip from 'adm-zip';
import { TV1, TV2, signWith } from './tools/fixture-keys.mjs';
import { playback, readReceipt, tag } from '../packages/workflows/evidence.mjs';
import { review, signReviewed, clientLink, send } from '../packages/workflows/release.mjs';
import { citation, draft, selection, logseqCommands, note } from '../packages/workflows/sync.mjs';
import '../packages/workflows/build.mjs';

const dist = new URL('../packages/workflows/dist/', import.meta.url);
const url = 'https://example.com/episode';
const content = 'Opening. The tide is high. Closing.';
const exact = 'The tide is high.';
const input = {
    title: 'Beach <img src=x>', content, url, exact, claim: 'High tide', role: 'eyewitness',
    start: '0', end: '37', guid: 'Mixed-Case', relay: 'wss://relay.example'
};
const plan = data => review({ ...input, ...data }, TV1.pubkey, 1700000000);
const signer = { getPublicKey: () => TV1.pubkey, signEvent: e => signWith(e, TV1) };
const release = await plan({ label: 'ambiguous', mention: TV2.npub });
const { cards, signed } = await signReviewed(release, signer);
const receipt = cards[0].receipt;

test('workflows: explicit subject, assessment and mirror join the approved public records', () => {
    assert.deepEqual(signed.map(e => e.kind), [30023, 30040, 30073, 1, 30054, 1985]);
    const [source, claim, quote, note, assessment, mirror] = signed;
    for (const item of [source, claim, quote]) {
        assert.equal(tag(item, 'x'), tag(source, 'x'));
        assert.ok(item.tags.some(t => t[0] === 'i' && t[1] === url));
        assert.match(clientLink(item), /^nostr:naddr1/);
    }
    assert.equal(tag(note, 'p'), TV2.pubkey);
    assert.equal(tag(note, 'quote'), exact);
    assert.equal(tag(quote, 'verified-primary'), 'unverified_secondary');
    assert.equal(tag(mirror, 'a'), '30040:' + TV1.pubkey + ':' + tag(claim, 'd'));
    assert.equal(tag(mirror, 'l'), tag(assessment, 'l'));
    assert.match(clientLink(note), /^nostr:note1/);
    assert.match(clientLink(mirror), /^nostr:note1/);
});

test('workflows: no inferred judgment, quote or feed note', async () => {
    assert.deepEqual((await plan({ role: '' })).events.map(e => e.kind), [30023, 30040]);
    assert.deepEqual((await plan({ claim: '' })).events.map(e => e.kind), [30023, 30073]);
    for (const change of [{ role: '', claim: '' }, { claim: '', label: 'false' }, { mention: TV1.npub },
        { mention: TV1.nsec }, { label: 'bad token' }, { role: 'unknown' }]) await assert.rejects(plan(change));
});

test('workflows: captures require a public source and a unique literal passage', async () => {
    for (const bad of ['http://example.com', 'https://127.0.0.1/', 'https://private.local/', 'file:///file',
        'https://user:pass@example.org/', url + '?token=private']) await assert.rejects(plan({ url: bad }));
    for (const change of [{ content: content.repeat(2) }, { exact: 'not present' }, { title: TV1.nsec },
        { start: '60' }, { start: '-5' }, { start: '' }, { relay: 'ws://outside.example' },
        { relay: 'wss://example.com/?key=test' }]) await assert.rejects(plan(change));
});

test('workflows: signed podcast time covers zero and ranges, YouTube links use exact hosts', async () => {
    for (const card of cards) {
        assert.equal(playback(card), url + '#t=0,37');
        assert.equal(card.guid, 'Mixed-Case');
        assert.equal(card.npub, TV1.npub);
        assert.equal(card.exact, exact);
    }
    const video = 'https://www.youtube.com/watch?v=Abcd_123456';
    const p = await plan({ url: 'https://youtu.be/Abcd_123456?si=tracker', guid: '', start: '70', end: '' });
    const result = await signReviewed(p, signer);
    assert.equal(playback(result.cards[1]), video + '&t=70s');
    assert.equal(playback({ ...result.cards[0], url: video.replace('.com', '.com.example') }), null);
    assert.equal(playback({ ...cards[0], time: null }), null);
});

test('workflows: tampering, mixed signers and unsigned display fields cannot enter a citation', async () => {
    const [source, item] = JSON.parse(receipt);
    const check = (s, i) => readReceipt(JSON.stringify([s, i]));
    await assert.rejects(check(source, { ...item, content: 'forged' }));
    await assert.rejects(check(source, await signWith({ ...item, pubkey: TV2.pubkey }, TV2)));
    await assert.rejects(readReceipt(' '.repeat(64001)));
    const clean = await check({ ...source, link: 'https://other.example' }, { ...item, claim: 'hidden' });
    assert.equal(clean.receipt, receipt);
    await assert.rejects(citation(receipt, url + '/elsewhere'));
});

test('workflows: valid signatures cannot rescue a false join, unrelated kind 30040 or ambiguous anchor', async () => {
    for (const [index, key, value] of [[0, 'podcast_episode_guid', 'other'], [0, 'x', '1'.repeat(64)],
        [1, 'r', url + '/forged'], [1, 'd', 'publication-index'], [1, 'quote', 'Other'], [1, 'anchor', '[]']]) {
        const events = JSON.parse(receipt);
        events[index].tags.find(t => t[0] === key)[1] = value;
        events[index] = await signer.signEvent(events[index]);
        await assert.rejects(readReceipt(JSON.stringify(events)));
    }
    const events = JSON.parse(receipt);
    events[1].tags.push(['x', tag(events[0], 'x')]);
    events[1] = await signer.signEvent(events[1]);
    await assert.rejects(readReceipt(JSON.stringify(events)), /Ambiguous/);
});

test('workflows: reject mixed publication indexes, briefs and bridge notices even with valid claim fields', async () => {
    for (const [index, tag] of [[1, ['a', '30041:' + TV1.pubkey + ':chapter']],
        [1, ['t', 'bridge:science-integrity']], [0, ['t', 'xray-case-brief']], [0, ['t', 'xray-entity-page']]]) {
        const events = JSON.parse(receipt);
        events[index].tags.push(tag);
        events[index] = await signer.signEvent(events[index]);
        await assert.rejects(readReceipt(JSON.stringify(events)), /Conflicting/);
    }
});

test('workflows: signer drift and even a correctly signed mutation fail before sending', async () => {
    let calls = 0;
    await assert.rejects(signReviewed(release, { ...signer, getPublicKey: () => calls++ ? TV2.pubkey : TV1.pubkey }), /changed/);
    await assert.rejects(signReviewed(release, { ...signer, signEvent(e) {
        e.tags.push(['p', TV2.pubkey]);
        return signer.signEvent(e);
    } }), /changed/);
    assert.equal(tag(release.events[0], 'p'), undefined);
    await assert.rejects(signReviewed(release, { ...signer, signEvent: () => null }));
});

test('workflows: acknowledgements must match the pending ID, stop at rejection and time out', async () => {
    const sent = [];
    class Socket {
        constructor() { this.readyState = 1; queueMicrotask(() => this.onopen()); }
        close() {}
        send(frame) {
            const [type, event] = JSON.parse(frame);
            assert.equal(type, 'EVENT');
            sent.push(event.id);
            queueMicrotask(() => {
                this.onmessage({ data: '[]' });
                this.onmessage({ data: JSON.stringify(['OK', signed[3].id, true]) });
                this.onmessage({ data: JSON.stringify(['OK', event.id, sent.length === 1]) });
            });
        }
    }
    assert.deepEqual(await send(input.relay, signed, Socket), { count: 1, reason: 'Rejected by relay' });
    assert.deepEqual(sent, signed.slice(0, 2).map(e => e.id));
    assert.equal((await send(input.relay, signed, class { close() {} }, 5)).reason, 'Timeout');
});

test('workflows: note transfer never selects a relay, hidden fields, identity or assessment', () => {
    const json = selection(exact, { source: url, title: 'Test', path: 'secret.md', secret: TV1.nsec });
    assert.deepEqual(JSON.parse(json), { content: exact, title: 'Test', url });
    assert.deepEqual(draft(JSON.stringify({ ...JSON.parse(json), relay: input.relay, label: 'false', claim: 'fake' })),
        { content: exact, title: 'Test', url, exact });
    assert.throws(() => selection(TV1.nsec));
});

test('workflows: untrusted Markdown cannot close a citation fence or change a verbatim passage', async () => {
    const text = 'The heading\n```\n![image](https://example.com/one)\n```';
    const p = await plan({ content: text, exact: text, role: '' });
    const result = await signReviewed(p, signer);
    const literal = await note(result.cards[0].receipt);
    assert.ok(literal.startsWith('\n````text\n') && literal.endsWith('\n````\n'));
    assert.ok(literal.includes(text));
});

test('workflows: Logseq exports one block without properties and imports a verified child', async () => {
    const commands = {};
    const block = { uuid: 'private', properties: { source: url }, content: 'password:: hidden\n' + exact };
    let out, insert, child;
    logseqCommands({
        App: { registerCommandPalette({ key }, run) { commands[key] = run; } },
        Editor: { getSelectedBlocks: () => [block], insertBlock: (...args) => child = args }
    }, (text, run) => { out = text; insert = run; });
    await commands['xray-export']();
    assert.equal(out, selection(exact, { source: url }));
    await commands['xray-import']();
    await assert.rejects(insert('[]'));
    assert.equal(child, undefined);
    await insert(receipt);
    assert.equal(child[0], block.uuid);
    assert.ok(child[1].includes(cards[0].item));
    assert.deepEqual(child[2], { sibling: false });
});

const environment = { TextEncoder, TextDecoder, URL, URLSearchParams, crypto: globalThis.crypto, console };
test('workflows: load built Obsidian plugin, export a selection, reject tampering and insert citation', async () => {
    let clip, inserted;
    const commands = {};
    const host = { ...environment, module: {}, navigator: { clipboard: {
        writeText: value => { clip = value; }, readText: () => clip
    } }, require(name) {
        assert.equal(name, 'obsidian');
        return { Plugin: class { addCommand({ id, editorCallback }) { commands[id] = editorCallback; } }, Notice: class {} };
    } };
    vm.runInNewContext(await readFile(new URL('obsidian/xray-workflows/main.js', dist), 'utf8'), host);
    const plugin = new host.module.exports.default();
    plugin.app = { metadataCache: { getFileCache: () => ({ frontmatter: { source: url, private: 'hidden' } }) } };
    plugin.onload();
    const editor = { getSelection: () => exact, getCursor: () => ({}), replaceRange: text => { inserted = text; } };
    const view = { file: {} };
    await commands.export(editor, view);
    assert.equal(clip, selection(exact, { source: url }));
    await commands.import(editor, view);
    assert.equal(inserted, undefined);
    clip = receipt;
    await commands.import(editor, view);
    assert.ok(inserted.includes(cards[0].item));
});

test('workflows: load built Zotero XPI, copy a child note and insert only on matching parent', async () => {
    let clip, menus, saved;
    const parent = { id: 15, libraryID: 42, isRegularItem: () => true, getField: name => name === 'url' ? url : 'Paper' };
    let selected = { isNote: () => true, parentItem: parent, getNote: () => '<p>' + exact + '</p>' };
    const win = { ZoteroPane: { getSelectedItems: () => [selected] }, alert() {} };
    const host = { ...environment, Zotero: {
        getMainWindows: () => [], getMainWindow: () => win,
        MenuManager: { registerMenu: opts => { menus = opts.menus; } },
        Utilities: { unescapeHTML: s => s, Internal: {
            copyTextToClipboard: s => { clip = s; }, getClipboard: () => clip
        } },
        Item: class { setNote(s) { this.html = s; } saveTx() { saved = this; } }
    } };
    const xpi = new Zip(await readFile(new URL('zotero.xpi', dist)));
    vm.runInNewContext(xpi.readAsText('bootstrap.js'), host);
    host.startup({ id: JSON.parse(xpi.readAsText('manifest.json')).applications.zotero.id });
    await menus[0].onCommand();
    assert.equal(clip, selection(exact, { title: 'Paper', source: url }));
    clip = receipt;
    selected = { ...parent, getField: () => url + '/other' };
    await menus[1].onCommand();
    assert.equal(saved, undefined);
    selected = parent;
    await menus[1].onCommand();
    assert.equal(saved.parentID, parent.id);
    assert.ok(saved.html.includes('&lt;img') && !saved.html.includes('<img'));
});
