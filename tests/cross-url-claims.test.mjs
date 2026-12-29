import 'fake-indexeddb/auto';
import test from 'node:test';
import assert from 'node:assert/strict';

const storage = {};
globalThis.chrome = {
    runtime: { id: 'test', getURL: path => 'chrome-extension://test/' + path },
    storage: { local: {
        get(_keys, cb) { cb({ ...storage }); },
        set(rows, cb) { Object.assign(storage, rows); cb?.(); },
        remove(keys, cb) { for (const k of [keys].flat()) delete storage[k]; cb?.(); }
    } }
};

const { upsertCircleEvents, queryCircleForUrl, circleMatches, clearCircleIndex } = await import('../src/shared/context/circle-index.js');
const { pullPageFromRelays, linkedRefs } = await import('../src/shared/context/relay-pull.js');
const { buildPageContext } = await import('../src/shared/context/projection.js');
const { renderCard, scopeClaim } = await import('../src/overlay/render.js');
const { createReviewedClaim, findRelatedClaims } = await import('../src/reader/claim-lookup.js');
const { ClaimModel } = await import('../src/shared/claim-model.js');
const { EntityModel } = await import('../src/shared/entity-model.js');
const { EvidenceLinker } = await import('../src/shared/evidence-linker.js');
const { declineProposal, acceptProposal } = await import('../src/shared/incorporation.js');
const { FollowModel } = await import('../src/shared/follow-model.js');
const { buildSameAsLabelEvent, parseSameAsLabelEvent } = await import('../src/shared/identity-builders.js');
const { feedKeys } = await import('../src/sidepanel/same-as.js');
const { publishReviewed, respondCompare } = await import('../src/background/compare-handlers.js');
const { Crypto } = await import('../src/shared/crypto.js');
const { Storage } = await import('../src/shared/storage.js');

const [researcher, linker, judge, other, left, right] = [...'abcdef'].map(x => x.repeat(64));
const followSet = [researcher, linker, judge];
const global = { scope: 'global' };
const relay = 'wss://relay.example.test';
const url = name => 'https://news.example.test/' + name;
const coord = (name, pk = researcher) => '30040:' + pk + ':' + name;
const event = (kind, id, pubkey, tags, content) => ({
    kind, id, pubkey, created_at: 1780000000, tags: [['d', id], ...tags], content
});
const statement = 'Methane emissions fell by twelve percent.';
const claim = (name, pk) => event(30040, name, pk || researcher, [
    ['r', url(name)], ['quote', 'Verbatim ' + name], ['p', left, '', 'about']
], statement);
const edge = (a, b, rel = 'duplicates') => event(30055, a + b, linker, [
    ['a', coord(a), '', 'source'], ['a', coord(b), '', 'target'], ['relationship', rel]
], 'A <script> note');
const verdict = name => event(30063, 'verdict-' + name, judge, [
    ['a', coord(name), '', 'proposition-claim'], ['l', 'established-false', 'xray/adjudication'],
    ['proposition-class', 'event-fact'], ['standard', 'clear-and-convincing'],
    ['caveat', 'Limited to the reporting year.'], ['evidence-against', 'Exhibit 4', 'tier-1', url('filing')]
], 'Ruling on ' + name);
const records = [
    claim('report'), claim('previous'), claim('filing'), claim('next'),
    edge('previous', 'report'), edge('previous', 'filing', 'contradicts'), edge('previous', 'next'),
    verdict('previous'), verdict('next'),
    event(30054, 'stance', judge, [['a', coord('previous')], ['stance', '-1']], 'Recheck the denominator')
];
const project = (circleEvents, opts = {}) => buildPageContext(url('report'), {
    foreign: { followSet, circleEvents, ...opts }
}).items.find(i => i.kind === 'claim');

test.beforeEach(async () => {
    for (const key of Object.keys(storage)) delete storage[key];
    await clearCircleIndex();
});

function checkEvidence(events) {
    const item = project(events);
    assert.equal(item.quote, 'Verbatim report');
    assert.deepEqual(item.detail.verdicts, []);
    assert.deepEqual(item.detail.assessments, []);
    assert.equal(item.hasContradiction, false);
    assert.equal(item.detail.links.length, 1);
    const link = item.detail.links[0];
    assert.equal(link.author.pubkey, linker);
    assert.equal(link.counterpart.quote, 'Verbatim previous');
    assert.equal(link.evidence.verdicts.length, 1);
    assert.equal(link.evidence.verdicts[0].author.pubkey, judge);
    assert.equal(link.evidence.assessments.length, 1);
    assert.equal(link.evidence.conflicts[0].counterpart.url, url('filing'));
    const html = renderCard(item);
    assert.match(html, /From linked claim/);
    assert.ok(html.includes(url('previous')) && html.includes(url('filing')));
    assert.match(html, /Exhibit 4/);
    assert.doesNotMatch(html, /<script>|Ruling on next/);
}

test('Circle resolves a reverse duplicate and its cited contradiction, without transferring a judgment or following another duplicate', async () => {
    await upsertCircleEvents(records);
    checkEvidence((await queryCircleForUrl(url('report'))).events);
    checkEvidence(records);
    const hidden = project(records, { followSet: [researcher, linker] });
    assert.deepEqual(hidden.detail.links[0].evidence.verdicts, []);
    const privateView = project(records.filter(e => e.pubkey !== judge), { networkEvents: records.filter(e => e.pubkey === judge) });
    assert.equal(privateView.detail.links[0].evidence.verdicts.length, 1);
    assert.doesNotMatch(renderCard(scopeClaim(privateView, r => r === 'circle')), /Exhibit 4/);
    assert.deepEqual(project(records, { followSet: [researcher] }).detail.links, []);
    assert.deepEqual(project(records, { dismissals: { ['30055:' + linker + ':previousreport']: true } }).detail.links, []);
});

async function pull(events) {
    const filters = [];
    const queryRelays = async f => {
        filters.push(f);
        return { events: events.filter(e => f.kinds.includes(e.kind) && (!f.authors || f.authors.includes(e.pubkey))
            && Object.keys(f).filter(k => k.startsWith('#')).every(k =>
                e.tags.some(t => t[0] === k.slice(1) && f[k].includes(t[1])))) };
    };
    const result = await pullPageFromRelays({ url: url('report'), ring: 'network', followEntries: followSet,
        configuredRelays: [relay], queryRelays });
    return { filters, events: result.events };
}

test('relay expansion stays on the exact first hop, scopes authors and runs in either direction', async () => {
    for (const direct of [edge('report', 'previous'), edge('previous', 'report')]) {
        const { filters, events } = await pull([...records.filter(e => e.id !== 'previousreport'), direct]);
        checkEvidence(events);
        const joins = filters.filter(f => f['#a']);
        assert.deepEqual(joins.map(f => f['#a']), [[coord('report')], [coord('previous')]]);
        assert.deepEqual(joins[1].authors, followSet);
        assert.equal(events.some(e => e.id === 'verdict-next'), false);
    }
});

test('no expansion for self-links, ambiguous endpoints, unrelated URLs or unfollowed authors', async () => {
    const extra = edge('report', 'previous');
    extra.tags.push(['a', coord('next')]);
    const stranger = edge('report', 'previous');
    stranger.tags[2][1] = coord('previous', other);
    const offPage = edge('next', 'elsewhere');
    offPage.tags.push(['r', url('report')]);
    const bad = [edge('report', 'report'), extra, stranger, offPage, { ...edge('report', 'next'), pubkey: other }];
    assert.equal(linkedRefs(bad, new Set([coord('report')]), 'duplicates', followSet).size, 0);
    const { filters } = await pull([claim('report'), ...bad]);
    assert.equal(filters.some(f => f['#a']?.includes(coord('previous')) || f.authors?.includes(other)), false);
    assert.equal(filters.filter(f => f['#a']).length, 1);
});

const draft = {
    text: statement, source_url: url('fresh'), quote: 'A decrease of 12%', article_hash: '4'.repeat(64),
    anchor: [{ type: 'TextQuoteSelector', exact: 'A decrease of 12%' }]
};

test('review precedes creation, retaining two independently anchored captures and only the selected link', async () => {
    const prior = await ClaimModel.create({ text: statement, source_url: url('prior'), quote: '12% less' });
    const fresh = await createReviewedClaim(draft, async (_, hits) => {
        assert.equal(Object.keys(await ClaimModel.getAll()).length, 1);
        assert.deepEqual(hits.map(h => h.item.claimId), [prior.id]);
        return { relationship: 'duplicates', target_claim_id: prior.id };
    });
    assert.notEqual(fresh.id, prior.id);
    for (const k of ['source_url', 'article_hash', 'quote', 'anchor']) assert.deepEqual(fresh[k], draft[k]);
    const all = await ClaimModel.getAll();
    assert.equal(all[prior.id].quote, '12% less');
    const links = Object.values(await EvidenceLinker.getAll());
    assert.equal(links.length, 1);
    const item = buildPageContext(draft.source_url, { local: {
        claims: [fresh], allClaimsById: all, links, assessments: [{ claim_id: prior.id, stance: -1 }]
    } }).items.find(i => i.kind === 'claim');
    assert.equal(item.detail.links[0].evidence.assessments.length, 1);
    assert.equal(item.detail.links[0].counterpart.quote, prior.quote);
    assert.deepEqual(await findRelatedClaims(draft), []);
    await createReviewedClaim({ ...draft, source_url: url('independent') }, () => null);
    assert.equal(Object.keys(await ClaimModel.getAll()).length, 3);
    assert.equal(Object.keys(await EvidenceLinker.getAll()).length, 1);
});

test('entity-only suggestions use current follows, keep full coordinates and support a private link into the Circle cache', async () => {
    const entity = await EntityModel.importForeign({ name: 'Acme', type: 'person', pubkey: left });
    const fields = { ...draft, about: [entity.id], text: 'Costs tripled.' };
    await upsertCircleEvents([claim('previous'), claim('previous', other), verdict('previous')]);
    assert.deepEqual(await findRelatedClaims(fields), []);
    await FollowModel.addFollow(global, { pubkey: researcher });
    const fresh = await createReviewedClaim(fields, (_, hits) => {
        assert.deepEqual(hits.map(h => h.item.claimId), [coord('previous')]);
        return { relationship: 'duplicates', target_claim_id: hits[0].item.claimId, target_snapshot: hits[0].item };
    });
    const links = Object.values(await EvidenceLinker.getAll());
    assert.equal(links.length, 1);
    const { events } = await queryCircleForUrl(fields.source_url, [], [coord('previous')]);
    const item = buildPageContext(fields.source_url, {
        local: { claims: [fresh], links }, foreign: { followSet, circleEvents: events }
    }).items.find(i => i.kind === 'claim');
    assert.equal(item.detail.links[0].evidence.verdicts[0].author.pubkey, judge);
    await FollowModel.removeFollow(global, researcher);
    assert.deepEqual(await findRelatedClaims({ ...fields, source_url: url('other'), about: [], text: statement }), []);
});

test('review uses foreign about keys without adopting them and never suggests a dismissed claim', async () => {
    await upsertCircleEvents(records);
    for (const pubkey of followSet) await FollowModel.addFollow(global, { pubkey });
    const claimEvent = claim('another');
    const proposal = { class: 'claim', ref: coord('another'), author: researcher, event: claimEvent,
        parsed: { url: url('another'), text: 'Costs tripled.' } };
    let reviewed = false;
    const result = await acceptProposal(proposal, fields => createReviewedClaim(fields, (_, hits) => {
        reviewed = true;
        const previous = hits.find(h => h.item.claimId === coord('previous'));
        assert.ok(previous.reason.includes('1 verdict') && previous.reason.includes('1 contradiction'));
        return null;
    }));
    assert.equal(result.status, 'incorporated', result.error?.message);
    assert.equal(reviewed, true);
    assert.deepEqual((await ClaimModel.get(result.localId)).about, []);
    await declineProposal({ class: 'claim', ref: coord('previous') });
    const hits = await findRelatedClaims(draft);
    assert.ok(hits.length && hits.every(h => h.item.claimId !== coord('previous')));
});

test('sameAs is a strict attributed two-key label, rechecked at selection, without a local merge', async () => {
    const event = { ...buildSameAsLabelEvent({ left: right, right: left, reason: '  Filing #3  ' }), id: 'assertion', pubkey: researcher };
    assert.deepEqual(parseSameAsLabelEvent(event), { keys: [left, right], signer: researcher, reason: 'Filing #3' });
    assert.throws(() => buildSameAsLabelEvent({ left, right: left, reason: 'Same' }));
    assert.throws(() => buildSameAsLabelEvent({ left, right, reason: ' ' }));
    assert.equal(parseSameAsLabelEvent({ ...event, tags: [...event.tags, ['p', other, '', 'entity']] }), null);
    assert.equal(parseSameAsLabelEvent({ ...event, tags: event.tags.map(t => t[0] === 'L' ? ['L', 'other'] : t) }), null);
    await upsertCircleEvents([event]);
    const entity = await EntityModel.importForeign({ name: 'Acme', type: 'person', pubkey: left });
    assert.equal((await circleMatches(left, [{ pubkey: other }])).length, 0);
    assert.deepEqual((await feedKeys(entity, event)).pubkeys, [left]);
    await FollowModel.addFollow(global, { pubkey: researcher });
    assert.equal((await circleMatches(right, [{ pubkey: researcher }]))[0].key, left);
    assert.deepEqual((await feedKeys(entity, event)).pubkeys, [left, right]);
    assert.deepEqual((await feedKeys(entity)).pubkeys, [left]);
    await FollowModel.removeFollow(global, researcher);
    assert.deepEqual((await feedKeys(entity, event)).pubkeys, [left]);
    assert.equal(Object.keys(await EntityModel.getAll()).length, 1);
});

test('only the side panel can publish the exact reviewed label with public sharing enabled', async () => {
    const { pubkey } = await Storage.primaryIdentity.generate();
    await Storage.preferences.set({ signing_method: 'local', default_relays: [relay] });
    const subject = await EntityModel.create({ name: 'Acme', type: 'person' });
    const alias = await EntityModel.create({ name: 'Acme Alias', type: 'person', canonical_id: subject.id });
    assert.equal(subject.keypair.privateKey, null);
    assert.equal(alias.keypair.privateKey, null);
    const event = { ...buildSameAsLabelEvent({
        left: subject.subject_pubkey, right: alias.subject_pubkey, reason: 'Filing #3'
    }), pubkey };
    const msg = { event, id: await Crypto.getEventHash(event), method: 'local', relays: [relay], storeFirst: false };
    const sent = [];
    const send = async (urls, signed) => {
        assert.deepEqual(urls, [relay]);
        assert.equal(await Crypto.verifySignature(signed), true);
        sent.push(signed);
        return { successful: 1, results: [{ url: relay, success: true }] };
    };
    await Storage.set('xray:sharing-profile', 'private');
    await assert.rejects(publishReviewed(msg, send), /Public sharing is off/);
    await Storage.set('xray:sharing-profile', 'public');
    const run = path => new Promise(resolve => respondCompare(msg, { id: 'test', url: globalThis.chrome.runtime.getURL(path) }, resolve, send));
    assert.equal((await run('src/library/index.html')).ok, false);
    await assert.rejects(publishReviewed({ ...msg, event: { ...event, content: 'tampered' } }, send), /Invalid/);
    await assert.rejects(publishReviewed({ ...msg, method: 'nip07' }, send), /settings changed/);
    assert.equal(sent.length, 0);
    const result = await run('src/sidepanel/index.html');
    assert.ok(result.confirmedOk, result.error);
    assert.equal(sent[0].id, msg.id);
    assert.equal(sent[0].pubkey, pubkey);
    assert.deepEqual(parseSameAsLabelEvent(sent[0]).keys, [subject.subject_pubkey, alias.subject_pubkey].sort());
});
