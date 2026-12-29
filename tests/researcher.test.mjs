import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import 'fake-indexeddb/auto';
import { TV1, TV2, TV3 } from './tools/fixture-keys.mjs';
import { researcher, shortNpub, authorChip } from '../src/shared/researcher.js';
import { authorDirectory } from '../src/network/author-directory.js';
import { FollowModel } from '../src/shared/follow-model.js';
import { setProfile } from '../src/network/network-cache.js';
import { clearCircleIndex, syncCircleIndex, upsertCircleEvents } from '../src/shared/context/circle-index.js';
import { buildPageContext } from '../src/shared/context/projection.js';
import { toLookupItems, toLookupSummary } from '../src/shared/context/lookup-strip.js';
import { renderCard, renderUnfollowedCollapsed } from '../src/overlay/render.js';

const read = file => readFile(new URL('../' + file, import.meta.url), 'utf8');
const pk = TV1.pubkey;
const abbreviated = TV1.npub.slice(0, 12) + '…' + TV1.npub.slice(-6);
const claim = JSON.parse(await read('tests/fixtures/wire/30040-claim.json')).event;
const url = claim.tags.find(t => t[0] === 'r')[1];

test('Nostr bylines keep the signing key visible beside local and self-reported names', () => {
    assert.equal(shortNpub(pk.toUpperCase()), abbreviated);
    const profile = { display_name: 'R. One', name: 'account' };
    const named = researcher(pk, '', profile);
    assert.equal(named.claimed, true);
    assert.equal(named.text, 'Profile: R. One · ' + abbreviated);
    assert.ok(named.title.includes(pk) && named.title.includes(TV1.npub));
    assert.equal(researcher(pk, 'My colleague', profile).text, 'My colleague · ' + abbreviated);
    assert.equal(researcher(pk, '', { display_name: ' ', name: 'other' }).name, 'other');
    assert.equal(researcher(pk, '', { name: {} }).text, abbreviated);
    for (const bad of [null, 'q'.repeat(64), pk.slice(1), TV1.npub, '<img>']) {
        assert.equal(researcher(bad, 'Trusted').text, 'Unknown');
    }
});

test('an untrusted profile cannot inject markup, hide the npub with bidi controls or load an avatar', () => {
    const identity = researcher(pk, '', { name: '<b>"You"</b>\u202e' + 'x'.repeat(200), picture: 'https://image.example' });
    const html = authorChip(identity);
    assert.equal(identity.name.length, 80);
    assert.match(html, /&lt;b&gt;&quot;You&quot;&lt;\/b&gt;/);
    assert.doesNotMatch(html, /<b>|\u202e|image\.example|<img/);
    assert.ok(html.includes(abbreviated));
});

test('the local directory batches reads, prefers the latest cached profile and never changes follows', async t => {
    const entries = [{ pubkey: pk, label: 'Local label' }];
    const readFollows = t.mock.method(FollowModel, 'getSet', async () => entries);
    await upsertCircleEvents([pk, TV2.pubkey].map(pubkey => ({
        kind: 0, pubkey, created_at: 10, content: JSON.stringify({ display_name: 'From Circle' })
    })));
    await setProfile(pk, { updatedAt: 12, name: 'From Network' });
    await setProfile(TV2.pubkey, { updatedAt: 5, name: 'Stale' });
    await setProfile(TV3.pubkey, { updatedAt: 14, name: 'Network only' });
    const directory = await authorDirectory([pk, pk, TV2.pubkey, TV3.pubkey, null]);
    assert.equal(readFollows.mock.callCount(), 1);
    assert.equal(directory(pk).name, 'Local label');
    assert.equal(directory(TV2.pubkey).name, 'From Circle');
    assert.equal(directory(TV3.pubkey).name, 'Network only');
    assert.deepEqual(entries, [{ pubkey: pk, label: 'Local label' }]);
    readFollows.mock.mockImplementation(async () => { throw new Error('storage unavailable'); });
    assert.equal((await authorDirectory([pk]))(pk).name, 'From Network');
});

test('Circle ignores unsolicited authors and a profile smuggled into another filter', async () => {
    await clearCircleIndex();
    const profile = { kind: 0, pubkey: pk, created_at: 5, tags: [], content: '{"name":"Followed"}' };
    const result = await syncCircleIndex({
        configuredRelays: ['wss://relay.example'], followEntries: [{ pubkey: pk }],
        queryRelays: async filter => ({
            events: filter.kinds.includes(0)
                ? [profile, { ...profile, pubkey: TV2.pubkey }]
                : [{ ...profile, created_at: 10, content: '{"name":"Wrong filter"}' }],
            relaysAnswered: 1
        })
    });
    assert.equal(result.profiles, 1);
});

test('only the extension card sees labels, profiles or signing keys, including collapsed and local authors', () => {
    const profiles = { [pk]: { name: 'Public profile' } };
    const foreign = { circleEvents: [claim], followSet: [{ pubkey: pk, label: 'Private colleague' }], profiles };
    const projection = buildPageContext(url, { foreign });
    const html = renderCard(projection.items[0]);
    assert.ok(html.includes(abbreviated) && html.includes('Private colleague'));
    assert.doesNotMatch(html, /Public profile/);
    const lookup = JSON.stringify([toLookupItems(projection.items), toLookupSummary(projection)]);
    for (const value of [pk, TV1.npub, abbreviated, 'Private colleague', 'Public profile']) assert.ok(!lookup.includes(value));
    const open = buildPageContext(url, { foreign: { everyoneEvents: [claim], profiles } });
    assert.equal(open.items.length, 0);
    const collapsed = renderUnfollowedCollapsed(open.unfollowedCollapsed);
    assert.ok(collapsed.includes('Public profile') && collapsed.includes(abbreviated));
    assert.doesNotMatch(collapsed, /data-label=/);
    const own = buildPageContext(url, { foreign, selfPubkeys: [pk] });
    assert.match(renderCard(own.items[0]), />You</);
});

test('group bylines do not truncate hexadecimal author keys', async () => {
    for (const file of ['src/reader/claim-extractor.js', 'src/reader/index.js', 'src/sidepanel/index.js',
        'src/sidepanel/wikidata.js', 'src/network/index.js', 'src/overlay/render.js',
        'src/shared/context/projection.js', 'web-lens/index.js']) {
        assert.doesNotMatch(await read(file), /\b(?:pubkey|author|signer|pk)(?:\s*\|\|\s*''\))?\.slice\(\s*0\s*,\s*\d+/i, file);
    }
});
