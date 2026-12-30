import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { TV1, TV2, TV3, FIXED_TIME_S, signWith } from './tools/fixture-keys.mjs';
import { findingPaths, findTarget, prepareDispute, verifiedTarget, verifiedReplies } from '../src/shared/audit/disputes.js';
import { buildPageContext } from '../src/shared/context/projection.js';
import { naddr } from '../src/shared/context/lens-links.js';
import { renderCorpusSection } from '../src/overlay/render.js';
import { buildAuditIndex } from '../src/portal/audit-data.js';
import { buildItems } from '../src/portal/library.js';

const fixture = name => JSON.parse(readFileSync(new URL('./fixtures/wire/' + name + '.json', import.meta.url))).event;
const claim = fixture('30040-claim');
const target = await verifiedTarget(claim);
const url = 'https://example.com/story';
const draft = {
    target: claim, summary: 'The company announced a change. <img src=x>', contested: ['Jane Roe'],
    evidence: [{ kind: 'url', value: 'https://example.org/announcement', description: 'Statement' },
        { kind: 'quote', value: 'New management' }, { kind: 'document_hash', value: 'a'.repeat(64) },
        { kind: 'nostr_event', value: '30040:' + TV1.pubkey + ':claim_1234567890abcdef' }]
};
const sign = async (extra, time = 1, key = TV2) =>
    signWith(await prepareDispute({ ...draft, ...extra }, key.pubkey, FIXED_TIME_S + time), key);
const opened = await sign({});
const withdrawn = await sign({ previous: opened, status: 'withdrawn', summary: 'Changed', evidence: [] }, 2);
const project = (...events) => buildPageContext(url, {
    selfPubkeys: [], foreign: { circleEvents: events, followSet: [TV1.pubkey, TV2.pubkey] }
}).pageContext;

test('right of reply: six supported signed target types, including a tag-only integrity finding', async () => {
    const kinds = {
        '30040-claim': 'claim', '30056-module-result': 'module_result', '30057-aggregate-audit': 'aggregate_audit',
        '30059-prediction-resolution': 'prediction_resolution', '30063-verdict': 'verdict', '30064-integrity-finding': 'integrity_finding'
    };
    for (const [name, kind] of Object.entries(kinds)) {
        const event = fixture(name);
        const t = await verifiedTarget(event);
        assert.equal(t.kind, kind);
        const contested = [[...findingPaths(event).keys()][0]];
        const reply = await sign({ target: event, contested });
        const [{ parsed }] = await verifiedReplies([reply], t);
        assert.equal(parsed.targetEventId, event.id);
        assert.equal(parsed.targetCoord, t.coord);
        assert.equal(parsed.targetKind, kind);
        assert.equal(parsed.articleHash, t.hash);
        assert.equal(parsed.auditor.id, TV2.pubkey);
        assert.equal(parsed.status, 'open');
        assert.deepEqual(parsed.contested, contested);
    }
});

test('right of reply: JSON stays local, lookups bind all coordinate fields and verify before replacement', async () => {
    const raw = JSON.stringify({ ...claim, relay: 'wss://untrusted.example' });
    assert.deepEqual(await findTarget(raw, assert.fail), target);
    const query = filter => {
        assert.deepEqual(filter, { kinds: [30040], authors: [claim.pubkey], '#d': [claim.tags[0][1]], limit: 8 });
        return { events: [
            { ...claim, created_at: claim.created_at + 1 }, fixture('30057-aggregate-audit'), claim
        ] };
    };
    assert.deepEqual(await findTarget('nostr:' + naddr(target.coord), query), target);
    assert.deepEqual(await findTarget(target.coord, query), target);
    await assert.rejects(findTarget('https://private.example', assert.fail), /address/);
    await assert.rejects(findTarget(target.coord, () => ({ events: [{ ...claim, content: 'changed' }] })), /No verified/);
});

test('right of reply: unsupported, forged and mixed-kind targets fail closed', async () => {
    await assert.rejects(verifiedTarget(opened));
    await assert.rejects(verifiedTarget({ ...claim, content: 'changed' }));
    for (const tag of [['d', 'duplicate'], ['x', '1'.repeat(64)], ['t', 'bridge:science-integrity'],
        ['a', '30041:' + TV1.pubkey + ':chapter']]) {
        await assert.rejects(verifiedTarget(await signWith({ ...claim, tags: [...claim.tags, tag] }, TV1)));
    }
});

test('right of reply: reject empty challenges, invented passages, unsafe references and asserted outcomes', async () => {
    for (const change of [{ contested: [] }, { contested: ['fiction'] }, { contested: ['$.constructor'] },
        { summary: ' ' }, { summary: TV2.nsec }, { evidence: [] }, { status: 'upheld' }, { status: 'withdrawn' }]) {
        await assert.rejects(sign(change));
    }
    for (const [kind, value] of [['url', 'https://127.0.0.1'], ['url', 'javascript:void(0)'],
        ['url', 'https://example.com/?token=access'], ['quote', ' '], ['document_hash', 'abc'],
        ['nostr_event', 'npub1bad'], ['unknown', 'value']]) {
        await assert.rejects(sign({ evidence: [{ kind, value }] }));
    }
});

test('right of reply: amendments and withdrawals replace only the filer’s own record', async () => {
    const other = await sign({}, 1, TV3);
    const amended = await sign({ previous: opened, summary: 'Updated' }, 2);
    const closed = await sign({ previous: amended, status: 'withdrawn' }, 3);
    const result = await verifiedReplies([opened, closed, other, amended, { ...closed, content: 'tampered' }], target);
    assert.equal(result.length, 2);
    const own = result.find(e => e.event.pubkey === TV2.pubkey);
    assert.equal(own.parsed.status, 'withdrawn');
    assert.equal(own.parsed.disputeSummary, 'Updated');
    assert.equal(own.parsed.supersedesEventId, amended.id);
    assert.equal(own.parsed.targetEventId, claim.id);
    assert.equal(own.parsed.evidence.length, 4);
    assert.equal(own.parsed.id, opened.tags[0][1]);
    for (const status of ['open', 'withdrawn']) await assert.rejects(sign({ previous: opened, status }, 3, TV3), /original signer/);
    await assert.rejects(sign({ previous: opened }, 1), /previous filing/);
    assert.equal((await verifiedReplies([withdrawn, amended], target))[0].event.id, [withdrawn.id, amended.id].sort()[0]);
});

test('right of reply: a signature alone cannot authorize false targets, hash, filer or outcomes', async () => {
    for (const [name, value] of [['e', '0'.repeat(64)], ['x', '0'.repeat(64)], ['target-kind', 'verdict'],
        ['d', 'dispute:' + 'a'.repeat(16)], ['status', 'rejected'], ['p', TV1.pubkey], ['auditor', 'model'],
        ['contested', 'These words do not appear on the target.']]) {
        const e = structuredClone(opened);
        e.tags.find(t => t[0] === name)[1] = value;
        assert.deepEqual(await verifiedReplies([await signWith(e, TV2)], target), []);
    }
    const next = await signWith({ ...claim, content: 'Changed version', created_at: claim.created_at + 1 }, TV1);
    assert.deepEqual(await verifiedReplies([opened], await verifiedTarget(next)), []);
    const ambiguous = await signWith({ ...opened, tags: [...opened.tags, ['a', target.coord, '', 'target']] }, TV2);
    assert.deepEqual(await verifiedReplies([ambiguous], target), []);
});

test('right of reply: Portal joins only a valid challenge and latest withdrawal to the exact audit', async () => {
    const audit = fixture('30057-aggregate-audit');
    const link = await verifiedTarget(audit);
    const challenge = await sign({ target: audit, contested: ['$.content'] });
    const closed = await sign({ target: audit, previous: challenge, status: 'withdrawn' }, 2);
    const replies = (...events) => buildAuditIndex(buildItems(events.map(event => ({ event })))).disputesByTarget;
    assert.equal(replies(challenge, audit).get(link.coord)[0].status, 'open');
    assert.deepEqual(replies(closed, audit, challenge).get(link.coord).map(d => d.status), ['withdrawn']);
    assert.equal(replies(challenge, await signWith({ ...audit, created_at: audit.created_at + 1 }, TV1)).size, 0);
    const malformed = structuredClone(challenge);
    malformed.tags.find(t => t[0] === 'status')[1] = 'upheld';
    assert.equal(replies(audit, await signWith(malformed, TV2)).size, 0);
});

test('right of reply: scope by visible target and author, keep evidence text inert, never change the score', async () => {
    const page = project(claim, opened);
    assert.equal(page.disputes.length, 1);
    const html = renderCorpusSection(page);
    assert.ok(html.includes('&lt;img') && !html.includes('<img'));
    assert.deepEqual(page.audits, project(claim).audits);
    assert.equal(project(claim, opened, withdrawn).disputes[0].status, 'withdrawn');
    assert.deepEqual(project(opened).disputes, []);
    assert.deepEqual(project(claim, await sign({}, 1, TV3)).disputes, []);
    const other = await sign({ target: fixture('30057-aggregate-audit'), contested: ['$.content'],
        evidence: [{ kind: 'nostr_event', value: target.coord }] });
    assert.deepEqual(project(claim, other).disputes, []);
});
