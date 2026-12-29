import { test } from 'node:test';
import assert from 'node:assert/strict';

const _store = new Map();
globalThis.chrome = {
    storage: {
        local: {
            get(keys, cb) { const o = {}; for (const k of (Array.isArray(keys) ? keys : [keys])) if (_store.has(k)) o[k] = _store.get(k); cb(o); },
            set(obj, cb) { for (const [k, v] of Object.entries(obj)) _store.set(k, v); cb && cb(); },
            remove(keys, cb) { for (const k of (Array.isArray(keys) ? keys : [keys])) _store.delete(k); cb && cb(); }
        }
    }
};

const { equivalencePubkeys, wikidataFilter, wikidataMatches } = await import('../src/shared/entity-equivalence.js');
const { EntityModel } = await import('../src/shared/entity-model.js');
const { LocalKeyManager } = await import('../src/shared/local-key-manager.js');
const { seedPrimary } = await import('./seed-primary.mjs');

function reset() { _store.clear(); LocalKeyManager.keys.clear(); seedPrimary(_store); }

const { wikidataId } = await import('../src/shared/identity/wikidata.js');
const { searchWikidata } = await import('../src/shared/identity/wikidata-picker.js');
const { buildEntityRecordEvent } = await import('../src/shared/identity-builders.js');
const { scopedEvents, buildFeedFilters, buildJudgmentFilter } = await import('../src/shared/entity-feed.js');
const { signWith, TV1, TV2, TV3 } = await import('./tools/fixture-keys.mjs');
const { verifyEvents } = await import('../src/shared/nostr-events.js');

const local = { name: 'Douglas Adams', type: 'person', wikidata: 'Q42' };
const linked = { ...local, external_ids: ['wikidata:Q42'] };

function record(overrides = {}, createdAt = 12345) {
    return buildEntityRecordEvent({
        entity: { id: 'entity_abcd1234deadbeef', type: 'person', name: 'D. Adams',
            external_ids: ['wikidata:Q42'], entity_pubkey: TV2.pubkey, ...overrides },
        userPubkey: TV1.pubkey,
        createdAt
    });
}

test('Wikidata search sends only the chosen name and fixed search options, filters results and caches in memory', async () => {
    const signal = new AbortController().signal;
    let calls = 0;
    const search = async (address, opts) => {
        calls++;
        const url = new URL(address);
        assert.equal(url.origin + url.pathname, 'https://www.wikidata.org/w/api.php');
        assert.deepEqual(Object.fromEntries(url.searchParams), {
            action: 'wbsearchentities', language: 'en', type: 'item', search: 'A & B', limit: '5', format: 'json', origin: '*'
        });
        assert.equal(opts.credentials, 'omit');
        assert.equal(opts.referrerPolicy, 'no-referrer');
        assert.equal(opts.redirect, 'error');
        assert.equal(opts.cache, 'no-store');
        assert.equal(opts.signal.aborted, false);
        return { ok: true, json: async () => ({ search: [
            null, { id: 'Q42', label: 'Adams', description: 'author', url: 'https://example.test' },
            { id: 'Q42', label: 'duplicate' }, { id: 'Q7#bad', label: 'invalid' },
            { id: 'Q5', label: ' ', description: 'empty' }, { id: 'Q6', label: 'outside limit' }
        ] }) };
    };
    const rows = await searchWikidata(' A & B ', signal, search);
    assert.deepEqual(rows, [{ id: 'Q42', label: 'Adams', description: 'author' }]);
    assert.deepEqual(await searchWikidata('A & B', signal, search), rows);
    assert.equal(calls, 1);
});

test('search rejects bad input before fetch, propagates cancellation and retries on failure', async () => {
    let calls = 0;
    const controller = new AbortController();
    const request = async (url, { signal }) => {
        calls++;
        if (calls === 1) return { ok: false };
        if (calls === 2) return { ok: true, json: async () => ({ error: {}, search: [] }) };
        controller.abort();
        signal.throwIfAborted();
    };
    for (const name of ['x', 'a'.repeat(101), 'a\u0000b', 'a\nb']) {
        await assert.rejects(searchWikidata(name, controller.signal, request), /Enter a name/);
    }
    assert.equal(calls, 0);
    for (let n = 0; n < 2; n++) {
        await assert.rejects(searchWikidata('Retry', controller.signal, request), /unavailable/);
    }
    await assert.rejects(searchWikidata('Retry', controller.signal, request), { name: 'AbortError' });
    assert.equal(calls, 3);
});

test('local create, collision, change and removal preserve the original key and unrelated identifiers', async () => {
    reset();
    const e = await EntityModel.create(local);
    assert.deepEqual(e.external_ids, ['wikidata:Q42']);
    assert.equal((await EntityModel.create(local)).id, e.id);
    await assert.rejects(EntityModel.create({ ...local, wikidata: 'Q43' }), /already exists/);
    await EntityModel.update(e.id, { external_ids: ['wikidata:Q42', 'orcid:other'] });
    await EntityModel.update(e.id, { wikidata: 'Q43' });
    assert.deepEqual((await EntityModel.get(e.id)).external_ids, ['orcid:other', 'wikidata:Q43']);
    await EntityModel.update(e.id, { wikidata: null });
    const after = await EntityModel.get(e.id);
    assert.deepEqual(after.external_ids, ['orcid:other']);
    assert.equal(after.keypair.pubkey, e.keypair.pubkey);
    await assert.rejects(EntityModel.create(local), /already exists/);
});

test('invalid, conflicting, foreign and case identifiers never authorize discovery', async () => {
    reset();
    for (const wikidata of ['Q0', 'q42', 'Q042', 'Q42#', 'Q42\n', 'Q-1', 'wikidata:Q42', 42]) {
        await assert.rejects(EntityModel.create({ ...local, wikidata }), /Invalid Wikidata/);
    }
    await assert.rejects(EntityModel.create({ ...local, type: 'case' }), /Invalid Wikidata/);
    assert.deepEqual(await EntityModel.getAll(), {});
    const foreign = await EntityModel.importForeign({ ...local, pubkey: TV2.pubkey });
    await assert.rejects(EntityModel.update(foreign.id, { wikidata: 'Q42' }), /Invalid Wikidata/);
    assert.equal(wikidataFilter({ ...foreign, external_ids: linked.external_ids }), null);
    assert.equal(wikidataFilter({ ...linked, type: 'case' }), null);
    assert.equal(wikidataFilter(local), null);
    assert.equal(wikidataId(['wikidata:Q42', 'wikidata:Q42']), 'Q42');
    for (const other of ['wikidata:Q43', 'Wikidata:Q42', 'wikidata:bad']) {
        assert.equal(wikidataFilter({ ...linked, external_ids: ['wikidata:Q42', other] }), null);
    }
});

test('kind 30071 adds one Wikidata facet, keeping legacy i-only records discoverable and unrelated schemes intact', async () => {
    const unsigned = record({ external_ids: ['orcid:other', 'wikidata:Q42'] });
    assert.deepEqual(unsigned.tags.filter(t => ['i', 'k'].includes(t[0])), [
        ['i', 'orcid:other', ''], ['i', 'wikidata:Q42', ''], ['k', 'wikidata']
    ]);
    for (const external_ids of [[], ['orcid:other'], ['wikidata:Q42', 'wikidata:Q43']]) {
        assert.equal(record({ external_ids }).tags.some(t => t[0] === 'k'), false);
    }
    unsigned.tags = unsigned.tags.filter(t => t[0] !== 'k');
    const event = await signWith(unsigned, TV1);
    const { valid, dropped } = await verifyEvents([event, { ...event, content: 'changed after signing' }]);
    assert.equal(dropped, 1);
    assert.deepEqual(wikidataMatches(linked, valid), [
        { event, key: TV2.pubkey, signer: TV1.pubkey, name: 'D. Adams' }
    ]);
});

test('the selected subject joins one read only, without following aliases, adopting a key or trusting the signer as subject', async () => {
    reset();
    const e = await EntityModel.create(local);
    const event = await signWith(record({ canonical_id: 'entity_9876543210abcdef' }), TV1);
    assert.deepEqual(wikidataFilter(e), { kinds: [30071], '#i': ['wikidata:Q42'], limit: 50 });
    const eq = await equivalencePubkeys(e.id, event);
    assert.deepEqual(eq.pubkeys, [e.keypair.pubkey, TV2.pubkey]);
    assert.equal(eq.breakdown.wikidata.signer, TV1.pubkey);
    assert.deepEqual(wikidataMatches(e, [event], eq.pubkeys), []);
    assert.deepEqual((await equivalencePubkeys(e.id)).pubkeys, [e.keypair.pubkey]);
    assert.deepEqual(Object.keys(await EntityModel.getAll()), [e.id]);
    await EntityModel.update(e.id, { wikidata: 'Q43' });
    assert.deepEqual((await equivalencePubkeys(e.id, event)).pubkeys, [e.keypair.pubkey]);
});

test('reject unrelated kinds, name-only joins, conflicting or missing types and ambiguous subject declarations', () => {
    const e = record();
    const add = tag => ({ ...e, tags: [...e.tags, tag] });
    const omit = tag => ({ ...e, tags: e.tags.filter(t => t[0] !== tag) });
    const bad = [
        null, { ...e, kind: 0 }, { ...e, pubkey: 'bad' }, { ...e, content: '{' },
        record({ external_ids: [], name: local.name }), record({ type: 'organization' }),
        record({ external_ids: ['wikidata:Q420'] }), record({ entity_pubkey: TV1.pubkey }),
        add(['i', 'wikidata:Q43']), add(['entity-type', 'thing']), add(['p', TV3.pubkey, '', 'entity']),
        add(['d', 'entity_11111111']), omit('d'), omit('p'), { ...omit('entity-type'), content: '{}' },
        { ...e, content: JSON.stringify({ entity_pubkey: TV3.pubkey }) }, add(null)
    ];
    for (const event of bad) assert.deepEqual(wikidataMatches(linked, [event]), []);
});

test('collapse by signer and d before checking the current ID, keep independent signers and bound results', () => {
    const e = record();
    const changed = record({ external_ids: [] }, e.created_at + 1);
    const other = { ...e, pubkey: TV3.pubkey };
    assert.deepEqual(wikidataMatches(linked, [other, e, changed, e]).map(row => row.signer), [TV3.pubkey]);
    const many = Array.from({ length: 15 }, (_, n) => record({
        id: 'entity_' + String(n).padStart(8, '0'), entity_pubkey: String(n).padStart(64, '0')
    }));
    assert.equal(wikidataMatches(linked, many).length, 10);
});

test('feed scope rejects off-filter signed events and non-subject roles in both hops', () => {
    const [claims] = buildFeedFilters([TV2.pubkey]);
    const event = { kind: 30040, tags: [['p', TV2.pubkey, '', 'source']] };
    assert.deepEqual(scopedEvents(claims, [
        { ...event, kind: 30023 }, { ...event, tags: [['p', TV2.pubkey, '', 'author']] },
        { ...event, tags: [['p', TV1.pubkey]] }, { ...event, tags: [['p', TV2.pubkey]] }, event
    ], TV2.pubkey), [event]);
    const [afterExclusion] = buildFeedFilters([TV3.pubkey]);
    assert.deepEqual(scopedEvents(afterExclusion, [event]), []);
    const [, accounts] = buildFeedFilters([TV2.pubkey, TV3.pubkey]);
    const linked = { kind: 32126, tags: [['p', TV3.pubkey, '', 'account']] };
    assert.deepEqual(scopedEvents(accounts, [linked], TV2.pubkey), [linked]);
    const coord = '30040:' + TV1.pubkey + ':claim';
    const judgment = { kind: 30063, tags: [['a', coord]] };
    assert.deepEqual(scopedEvents(buildJudgmentFilter([coord]), [
        { ...judgment, tags: [['a', coord + '2']] }, judgment, { ...judgment, kind: 30040 }
    ]), [judgment]);
});
