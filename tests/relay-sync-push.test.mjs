import { createLegacyEntity, seedSyncKey } from './seed-primary.mjs';
// Local-to-relay push & consolidation tests (`src/shared/relay-sync-push.js`).
// Covers:
//   - Bucket 1: verbatim rebroadcast of signed/pulled events (preserving old keys)
//   - Bucket 2: pre-journal published items rebuilt & signed with active signer
//   - Bucket 3: unpublished local items signed & published in dependency order
//   - Bucket 4: encrypted entity-sync (kind 30078) + NIP-65 relay list (10002)
//   - Idempotent skip of events already confirmed on target relay
//   - Rate-limit backoff/retry vs permanent rejection classification
//   - Cooperative cancellation

import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import assert from 'node:assert/strict';

await import('fake-indexeddb/auto');

const memStore = {};
globalThis.chrome = {
    storage: {
        local: {
            get(keys, cb) {
                const out = {};
                const list = keys === null || keys === undefined
                    ? Object.keys(memStore)
                    : (Array.isArray(keys) ? keys : [keys]);
                for (const k of list) if (k in memStore) out[k] = memStore[k];
                cb(out);
            },
            set(obj, cb) { Object.assign(memStore, obj); if (cb) cb(); },
            remove(keys, cb) {
                for (const k of (Array.isArray(keys) ? keys : [keys])) delete memStore[k];
                if (cb) cb();
            }
        }
    }
};

const { Crypto } = await import('../src/shared/crypto.js');
const { Storage } = await import('../src/shared/storage.js');
const { LocalKeyManager } = await import('../src/shared/local-key-manager.js');
const { EntityModel } = await import('../src/shared/entity-model.js');
const { ClaimModel } = await import('../src/shared/claim-model.js');
const { AssessmentModel } = await import('../src/shared/assessment-model.js');
const { PredictionModel, ResolutionModel } = await import('../src/shared/audit/audit-model.js');
const { clear: clearAudits } = await import('../src/shared/audit/audit-cache.js');
const { saveArticle, getArticle, listArticles, deleteArticle, _resetForTests: resetArchive } = await import('../src/shared/archive-cache.js');
const {
    recordPulledEvent, getByEventId, hasConfirmedRelay, clear: clearJournal
} = await import('../src/shared/event-journal.js');
const {
    planRelayPush, executeRelayPush, classifyRelayError
} = await import('../src/shared/relay-sync-push.js');

const TARGET = 'wss://my-relay.example';

async function resetAll() {
    for (const k of Object.keys(memStore)) delete memStore[k];
    await clearJournal();
    for (const a of (await listArticles().catch(() => []))) {
        if (a && a.url) await deleteArticle(a.url).catch(() => {});
    }
    await clearAudits().catch(() => {});
    resetArchive();
    LocalKeyManager.keys.clear();
}

function makeFakeSigner(priv) {
    const pub = Crypto.getPublicKey(priv);
    return {
        getPublicKey: async () => pub,
        signEvent: async (unsigned) => await Crypto.signEvent({ ...unsigned, pubkey: pub }, priv)
    };
}

test('classifyRelayError separates duplicates, permanent rejections, and retryables', () => {
    assert.equal(classifyRelayError('duplicate: already have').duplicate, true);
    assert.equal(classifyRelayError('blocked: banned pubkey').retryable, false);
    assert.equal(classifyRelayError('invalid: bad sig').retryable, false);
    assert.equal(classifyRelayError('rate-limited: slow down').retryable, true);
    assert.equal(classifyRelayError('rate-limited: slow down').rateLimited, true);
});

test('signed historical filings stay in the journal and out of relay sync', async () => {
    await resetAll();
    await Storage.primaryIdentity.set(Crypto.generatePrivateKey());
    const { event } = JSON.parse(readFileSync(new URL('./fixtures/wire/30061-audit-dispute.json', import.meta.url)));
    await recordPulledEvent(event, ['wss://relay.example']);
    const plan = await planRelayPush({ targetRelays: [TARGET], includeHistorical: true });
    assert.equal(plan.counts.verbatim, 0);
    assert.deepEqual((await getByEventId(event.id)).event, event);
});

test('planRelayPush + executeRelayPush handles all four buckets and updates journal/ledgers', async () => {
    await resetAll();
    const activePriv = Crypto.generatePrivateKey();
    const activePub = Crypto.getPublicKey(activePriv);
    const oldPriv = Crypto.generatePrivateKey();
    const oldPub = Crypto.getPublicKey(oldPriv);
    const syncPriv = Crypto.generatePrivateKey();
    const syncPub = Crypto.getPublicKey(syncPriv);

    await Storage.primaryIdentity.set(activePriv);
    await seedSyncKey(syncPriv);

    // Bucket 1: Verbatim pulled event signed by OLD key (confirmed on primal, NOT on TARGET).
    const pulledOldEv = await Crypto.signEvent({
        kind: 30040,
        pubkey: oldPub,
        created_at: 1700000000,
        tags: [['d', 'claim_old0000000000001'], ['r', 'https://example.com/old'], ['client', 'xray']],
        content: 'Old key claim pulled from Primal'
    }, oldPriv);
    await recordPulledEvent(pulledOldEv, ['wss://relay.primal.net']);

    // Bucket 1 (already confirmed on TARGET → should be skipped!).
    const alreadyOnTarget = await Crypto.signEvent({
        kind: 30040,
        pubkey: activePub,
        created_at: 1700000010,
        tags: [['d', 'claim_done000000000001'], ['r', 'https://example.com/done'], ['client', 'xray']],
        content: 'Already on target'
    }, activePriv);
    await recordPulledEvent(alreadyOnTarget, [TARGET]);

    // Bucket 2: Pre-journal published article (marked published, NOT in xray-events).
    await saveArticle({
        article: {
            url: 'https://example.com/prejournal',
            title: 'Pre-Journal Article',
            content: '<p>Captured before the journal existed.</p>'
        },
        source: 'capture',
        publishedToRelay: true,
        publishedEventId: '9'.repeat(64)
    });

    // Bucket 3: Unpublished local entity + unpublished claim + unpublished assessment on that claim.
    const ent = await EntityModel.create({ name: 'Ada Lovelace', type: 'person', description: 'Mathematician' });
    const claim = await ClaimModel.create({
        text: 'The Analytical Engine can weave algebraic patterns.',
        source_url: 'https://example.com/prejournal',
        about: [ent.id]
    });
    const assess = await AssessmentModel.create({
        claim_ref: { claim_id: claim.id, url: claim.source_url, text: claim.text },
        stance: 2,
        labels: [],
        rationale: 'Primary-source documented.'
    });

    const plan = await planRelayPush({ targetRelays: [TARGET], includeHistorical: true });
    assert.equal(plan.skippedConfirmed, 1, 'already-on-target journal row skipped');
    assert.equal(plan.counts.verbatim, 1, 'old-key pulled event queued for verbatim rebroadcast');
    assert.equal(plan.counts.preJournal, 1, 'pre-journal article queued');
    assert.equal(plan.counts.unpublished, 3, 'unpublished entity + claim + assessment queued');
    assert.equal(plan.counts.entitySync, 2, '1 entity backup (30078) + 1 relay list (10002)');

    const sentEvents = [];
    const okTransport = async (relays, ev) => {
        sentEvents.push({ relays, ev });
        return {
            successful: 1, confirmed: 1, failed: 0, total: relays.length,
            results: relays.map((url) => ({ url, success: true, assumed: false, error: null }))
        };
    };

    const res = await executeRelayPush(plan, {
        targetRelays: [TARGET],
        includeBuckets: { verbatim: true, preJournal: true, unpublished: true, entitySync: true },
        concurrency: 2,
        delayMs: 0,
        transport: okTransport,
        rebroadcast: okTransport,
        signer: makeFakeSigner(activePriv)
    });

    assert.equal(res.failed, 0, `unexpected failures: ${JSON.stringify(res.failedItems)}`);
    assert.equal(res.skipped, 0);
    assert.equal(res.confirmed, 7, '1 verbatim + 1 preJournal + 3 unpublished + 2 entitySync');

    // Verbatim event kept its original OLD pubkey & id!
    const verbatimSent = sentEvents.find((s) => s.ev.id === pulledOldEv.id);
    assert.ok(verbatimSent && verbatimSent.ev.pubkey === oldPub, 'verbatim rebroadcast preserved old key');
    const updatedOldRow = await getByEventId(pulledOldEv.id);
    assert.equal(hasConfirmedRelay(updatedOldRow, TARGET), true, 'journal now records TARGET confirmed');

    // Dependency order: claim (30040) published BEFORE assessment (30054), and both marked published locally!
    const claimIdx = sentEvents.findIndex((s) => s.ev.kind === 30040 && s.ev.pubkey === activePub);
    const assessIdx = sentEvents.findIndex((s) => s.ev.kind === 30054);
    assert.ok(claimIdx >= 0 && assessIdx > claimIdx, 'claim landed before assessment referencing it');
    assert.ok((await ClaimModel.get(claim.id)).publishedEventId);
    assert.ok((await AssessmentModel.get(assess.id)).publishedEventId);
    assert.ok((await getArticle('https://example.com/prejournal')).publishedEventId !== '9'.repeat(64));

    // 1A: Entity sync + NIP-65 relay list prefer primary identity (`activePub`) over legacy `xray:user`.
    assert.ok(sentEvents.some((s) => s.ev.kind === 30078 && s.ev.pubkey === activePub), '30078 signed by primary identity');
    assert.ok(sentEvents.some((s) => s.ev.kind === 10002 && s.ev.pubkey === activePub), '10002 signed by primary identity');
    assert.equal(sentEvents.some((s) => s.ev.pubkey === syncPub), false, 'legacy xray:user not used when primary exists');

    // 1C: Local entity published as primary-signed kind-30071 (no legacy kind-0 by default).
    assert.ok(sentEvents.some((s) => s.ev.kind === 30071 && s.ev.pubkey === activePub), 'entity published as primary-signed 30071');
    assert.equal(sentEvents.some((s) => s.ev.kind === 0), false, 'legacy kind-0 suppressed by default');

    // Re-planning now shows 0 verbatim / 0 preJournal / 0 unpublished left!
    const planAfter = await planRelayPush({ targetRelays: [TARGET], includeHistorical: true });
    assert.equal(planAfter.counts.verbatim, 0);
    assert.equal(planAfter.counts.preJournal, 0);
    assert.equal(planAfter.counts.unpublished, 0);
});

test('1A + 1B + 1C: single-pubkey consolidation passes a strict single-pubkey private relay end-to-end', async () => {
    await resetAll();
    const activePriv = Crypto.generatePrivateKey();
    const activePub = Crypto.getPublicKey(activePriv);
    const oldPriv = Crypto.generatePrivateKey();
    const oldPub = Crypto.getPublicKey(oldPriv);
    const foreignPub = Crypto.getPublicKey(Crypto.generatePrivateKey());
    const legacySyncPriv = Crypto.generatePrivateKey();
    const legacySyncPub = Crypto.getPublicKey(legacySyncPriv);

    await Storage.primaryIdentity.set(activePriv);
    await seedSyncKey(legacySyncPriv);

    // Seed old-key claim + old-key assessment referencing BOTH the old-key claim and a foreign claim.
    const oldClaim = await Crypto.signEvent({
        kind: 30040,
        pubkey: oldPub,
        created_at: 1700001000,
        tags: [['d', 'claim_mig_1'], ['r', 'https://example.com/m'], ['client', 'xray']],
        content: 'Claim originally signed by old device key'
    }, oldPriv);
    const oldAssess = await Crypto.signEvent({
        kind: 30054,
        pubkey: oldPub,
        created_at: 1700001050,
        tags: [
            ['d', 'assess:mig1'],
            ['a', `30040:${oldPub}:claim_mig_1`],
            ['a', `30040:${foreignPub}:claim_foreign`],
            ['client', 'xray']
        ],
        content: 'Assessment from old key'
    }, oldPriv);
    // Legacy entity kind-0 profile signed by an entity key + legacy 30078 signed by old xray:user.
    const entPubd = await createLegacyEntity({ name: 'Grace Hopper', type: 'person', description: 'Computer scientist' });
    const legacyKind0 = await Crypto.signEvent({
        kind: 0,
        pubkey: entPubd.keypair.pubkey,
        created_at: 1700000500,
        tags: [],
        content: JSON.stringify({ name: 'Grace Hopper', about: 'person entity created by X-Ray' })
    }, (await Storage.getStrict('local_keys'))[entPubd.keyName].privateKey);
    await EntityModel.markPublished(entPubd.id, legacyKind0.id);
    const legacy30078 = await Crypto.signEvent({
        kind: 30078,
        pubkey: legacySyncPub,
        created_at: 1700000600,
        tags: [['d', entPubd.id], ['L', 'xray/entity-sync']],
        content: 'old-ciphertext'
    }, legacySyncPriv);

    await recordPulledEvent(oldClaim, ['wss://relay.primal.net']);
    await recordPulledEvent(oldAssess, ['wss://relay.primal.net']);
    await recordPulledEvent(legacyKind0, ['wss://relay.primal.net']);
    await recordPulledEvent(legacy30078, ['wss://relay.primal.net']);

    // Plan with single-pubkey consolidation enabled (1B + 1C).
    const plan = await planRelayPush({
        targetRelays: [TARGET],
        migrateOtherKeys: true,
        publishEntityKind0: false
    });
    assert.equal(plan.skippedEntityKind0, 1, 'legacy kind-0 entity profile skipped');
    const historical = await planRelayPush({ targetRelays: [TARGET], includeHistorical: true });
    assert.equal(historical.skippedKeyBackups, 1);
    assert.ok(!historical.itemsByBucket.verbatim.some(item => item.event.id === legacy30078.id));
    assert.equal(plan.counts.verbatim, 0, 'obsolete options cannot re-sign old or foreign claims');
    assert.equal(plan.counts.verbatimMigrated, 0);
    assert.equal(plan.counts.preJournal, 1, 'legacy-kind-0-published entity queued for primary-signed 30071');
    assert.equal(plan.counts.entitySync, 2, '1 fresh primary-signed 30078 + 1 NIP-65 10002');

    // Strict single-pubkey relay: rejects ANY event whose pubkey !== activePub!
    const accepted = [];
    const strictRelay = async (relays, ev) => {
        if (ev.pubkey !== activePub) {
            return {
                successful: 0, confirmed: 0, failed: 1, total: 1,
                results: [{ url: TARGET, success: false, assumed: false, error: 'restricted: pubkey not allowed' }]
            };
        }
        accepted.push(ev);
        return {
            successful: 1, confirmed: 1, failed: 0, total: 1,
            results: [{ url: TARGET, success: true, assumed: false, error: null }]
        };
    };

    const res = await executeRelayPush(plan, {
        targetRelays: [TARGET],
        includeBuckets: { verbatim: true, preJournal: true, unpublished: false, entitySync: true },
        concurrency: 2,
        delayMs: 0,
        transport: strictRelay,
        rebroadcast: strictRelay,
        signer: makeFakeSigner(activePriv)
    });

    assert.equal(res.failed, 0, `strict single-pubkey relay rejected: ${JSON.stringify(res.failedItems)}`);
    assert.equal(res.confirmed, 3);
    for (const event of accepted) {
        assert.equal(event.pubkey, activePub);
        assert.ok([30071, 30078, 10002].includes(event.kind));
        assert.ok(await Crypto.verifySignature(event));
    }
    for (const original of [oldClaim, oldAssess, legacyKind0, legacy30078]) {
        assert.deepEqual((await getByEventId(original.id)).event, original);
    }
    assert.equal((await EntityModel.get(entPubd.id)).keypair.pubkey, legacyKind0.pubkey);

    const encrypted = accepted.find(e => e.kind === 30078);
    assert.equal(encrypted.tags.find(t => t[0] === 'd')[1], 'xray-subject-v2:' + entPubd.id);
    const secret = await Crypto.nip44GetConversationKey(activePriv, activePub);
    const record = JSON.parse(await Crypto.nip44Decrypt(encrypted.content, secret));
    assert.equal(record.schemaVersion, 2);
    assert.equal(record.subject_pubkey, legacyKind0.pubkey);
    assert.equal(record.keypair, undefined);

    // Verify Grace Hopper landed as primary-signed kind 30071!
    const entRec = accepted.find((ev) => ev.kind === 30071);
    assert.ok(entRec && entRec.tags.some((t) => t[0] === 'd' && t[1] === entPubd.id));

    // Re-planning is idempotent (0 verbatim, 0 preJournal left)!
    const planAfter = await planRelayPush({
        targetRelays: [TARGET],
        migrateOtherKeys: true,
        publishEntityKind0: false
    });
    assert.equal(planAfter.counts.verbatim, 0);
    assert.equal(planAfter.counts.preJournal, 0);
});

test('executeRelayPush publishes and stamps local predictions (30058) and resolutions (30059) without IDB key error', async () => {
    await resetAll();
    const activePriv = Crypto.generatePrivateKey();
    const activePub = Crypto.getPublicKey(activePriv);
    await Storage.primaryIdentity.set(activePriv);

    const artHash = 'a'.repeat(64);
    const pred = await PredictionModel.create({
        articleHash: artHash,
        text: 'Global solar installations will exceed 500 GW in 2026.',
        type: 'explicit',
        hedge_level: 'confident',
        attributed_to: 'article_voice',
        horizon: '2026-12-31',
        criteria: 'IEA annual report >= 500 GW',
        tractability: 'publicly_resolvable',
        evidence_quote: 'We project over 500 GW of solar additions.'
    });
    const predD = 'pred:' + pred.id.slice('pred_'.length);
    const resRec = await ResolutionModel.create({
        predictionCoord: `30058:${activePub}:${predD}`,
        articleHash: artHash,
        outcome: 'true',
        confidence: 0.95,
        resolved_at: 1790000000,
        evidence: [{ kind: 'url', value: 'https://example.com/iea-2026', description: 'IEA report' }],
        notes: 'Confirmed by IEA.'
    });

    const plan = await planRelayPush({ targetRelays: [TARGET], migrateOtherKeys: true, publishEntityKind0: false });
    assert.equal(plan.counts.unpublished, 2, 'prediction + resolution queued');

    const okTransport = async (relays) => ({
        successful: 1, confirmed: 1, failed: 0, total: relays.length,
        results: relays.map((url) => ({ url, success: true, assumed: false, error: null }))
    });
    const out = await executeRelayPush(plan, {
        targetRelays: [TARGET],
        includeBuckets: { verbatim: false, preJournal: false, unpublished: true, entitySync: false },
        concurrency: 1,
        delayMs: 0,
        transport: okTransport,
        rebroadcast: okTransport,
        signer: makeFakeSigner(activePriv)
    });
    assert.equal(out.failed, 0, `unexpected failures: ${JSON.stringify(out.failedItems)}`);
    assert.equal(out.confirmed, 2);

    const predAfter = await PredictionModel.get(pred.id);
    const resAfter = await ResolutionModel.get(resRec.id);
    assert.ok(predAfter && predAfter.publishedEventId, 'prediction stamped with publishedEventId');
    assert.ok(resAfter && resAfter.publishedEventId, 'resolution stamped with publishedEventId');
});

test('planRelayPush trusts a clean live target probe over stale local journal confirmation flags', async () => {
    await resetAll();
    const priv = Crypto.generatePrivateKey();
    const pub = Crypto.getPublicKey(priv);
    await Storage.primaryIdentity.set(priv);

    const staleEv = await Crypto.signEvent({
        kind: 30040,
        pubkey: pub,
        created_at: 1700000000,
        tags: [['d', 'claim_stale000000001'], ['r', 'https://example.com/s'], ['client', 'xray']],
        content: 'Locally marked confirmed on TARGET, but actually absent after relay reset'
    }, priv);
    await recordPulledEvent(staleEv, [TARGET]);

    // Without live probe (fallback): journal stamp skips it.
    const planStale = await planRelayPush({ targetRelays: [TARGET], targetProbeComplete: false });
    assert.equal(planStale.counts.verbatim, 0);
    assert.equal(planStale.skippedConfirmed, 1);

    // With clean live probe returning empty target sets: NOT skipped — queued for push!
    const planLive = await planRelayPush({
        targetRelays: [TARGET],
        knownTargetEventIds: new Set(),
        knownTargetAddresses: new Set(),
        targetProbeComplete: true
    });
    assert.equal(planLive.counts.verbatim, 1, 'absent from live target probe → queued despite stale local journal stamp');
    assert.equal(planLive.skippedConfirmed, 0);
});

test('executeRelayPush isolates oversized events to end without retrying code-1006 drops and times out stalled calls', async () => {
    await resetAll();
    const priv = Crypto.generatePrivateKey();
    const pub = Crypto.getPublicKey(priv);
    await Storage.primaryIdentity.set(priv);

    const hugeEv = await Crypto.signEvent({
        kind: 30023, pubkey: pub, created_at: 1700000001,
        tags: [['d', 'art_huge_pdf']],
        content: 'X'.repeat(600 * 1024)
    }, priv);
    const smallEv = await Crypto.signEvent({
        kind: 30040, pubkey: pub, created_at: 1700000002,
        tags: [['d', 'claim_small_1']],
        content: 'Tiny claim'
    }, priv);
    const stallEv = await Crypto.signEvent({
        kind: 30040, pubkey: pub, created_at: 1700000003,
        tags: [['d', 'claim_stall_1']],
        content: 'Stalled transport test'
    }, priv);
    await recordPulledEvent(hugeEv, ['wss://relay.primal.net']);
    await recordPulledEvent(smallEv, ['wss://relay.primal.net']);
    await recordPulledEvent(stallEv, ['wss://relay.primal.net']);

    const plan = await planRelayPush({ targetRelays: [TARGET] });
    const order = [];
    const attempts = new Map();
    const mockRebroadcast = async (_relays, ev) => {
        order.push(ev.id);
        attempts.set(ev.id, (attempts.get(ev.id) || 0) + 1);
        if (ev.id === stallEv.id) {
            return await new Promise(() => {}); // never resolves — must hit callTimeoutMs
        }
        if (ev.id === hugeEv.id) {
            return {
                successful: 0, confirmed: 0, failed: 1, total: 1,
                results: [{ url: TARGET, success: false, assumed: false, error: 'Relay connection closed (code 1006)' }]
            };
        }
        return {
            successful: 1, confirmed: 1, failed: 0, total: 1,
            results: [{ url: TARGET, success: true, assumed: false, error: null }]
        };
    };

    const res = await executeRelayPush(plan, {
        targetRelays: [TARGET],
        includeBuckets: { verbatim: true, preJournal: false, unpublished: false, entitySync: false },
        concurrency: 3,
        delayMs: 0,
        maxRetries: 1,
        callTimeoutMs: 40,
        rebroadcast: mockRebroadcast
    });

    assert.equal(res.confirmed, 1, 'normal event confirmed cleanly');
    assert.equal(res.failed, 2, 'stalled call timed out + oversized event failed');
    assert.equal(order[order.length - 1], hugeEv.id, 'oversized event ran LAST in isolated phase');
    assert.equal(attempts.get(hugeEv.id), 1, 'oversized code-1006 drop was NOT retried');
    const hugeFail = res.failedItems.find((f) => f.id === hugeEv.id);
    assert.ok(hugeFail && hugeFail.retryable === false && /KiB event/.test(hugeFail.error));
});

test('executeRelayPush retries rate-limited events and surfaces permanent rejections without retrying', async () => {
    await resetAll();
    const priv = Crypto.generatePrivateKey();
    const pub = Crypto.getPublicKey(priv);
    await Storage.primaryIdentity.set(priv);
    const evRetry = await Crypto.signEvent({
        kind: 30040, pubkey: pub, created_at: 1700000001,
        tags: [['d', 'claim_retry1']], content: 'rate limited once'
    }, priv);
    const evBlocked = await Crypto.signEvent({
        kind: 30040, pubkey: pub, created_at: 1700000002,
        tags: [['d', 'claim_blocked1']], content: 'blocked permanently'
    }, priv);
    await recordPulledEvent(evRetry, ['wss://relay.primal.net']);
    await recordPulledEvent(evBlocked, ['wss://relay.primal.net']);

    const plan = await planRelayPush({ targetRelays: [TARGET] });
    const attempts = new Map();
    const flaky = async (relays, ev) => {
        const n = (attempts.get(ev.id) || 0) + 1;
        attempts.set(ev.id, n);
        if (ev.id === evBlocked.id) {
            return {
                successful: 0, confirmed: 0, failed: 1, total: 1,
                results: [{ url: TARGET, success: false, assumed: false, error: 'blocked: policy' }]
            };
        }
        if (n === 1) {
            return {
                successful: 0, confirmed: 0, failed: 1, total: 1,
                results: [{ url: TARGET, success: false, assumed: false, error: 'rate-limited: slow down' }]
            };
        }
        return {
            successful: 1, confirmed: 1, failed: 0, total: 1,
            results: [{ url: TARGET, success: true, assumed: false, error: null }]
        };
    };

    const res = await executeRelayPush(plan, {
        targetRelays: [TARGET],
        includeBuckets: { verbatim: true, preJournal: false, unpublished: false, entitySync: false },
        concurrency: 1,
        delayMs: 0,
        maxRetries: 2,
        rebroadcast: flaky
    });
    assert.equal(res.confirmed, 1);
    assert.equal(res.failed, 1);
    assert.equal(attempts.get(evRetry.id), 2, 'rate-limited event retried and succeeded');
    assert.equal(attempts.get(evBlocked.id), 1, 'permanent rejection did not retry');
    assert.equal(res.failedItems[0].retryable, false);
});

test('distinct authors of the same URL survive intact and require explicit historical replay', async () => {
    await resetAll();
    const activePriv = Crypto.generatePrivateKey();
    const activePub = Crypto.getPublicKey(activePriv);
    const nacV1PubPriv = Crypto.generatePrivateKey();
    const nacV1Pub = Crypto.getPublicKey(nacV1PubPriv);
    const nacV2Priv = Crypto.generatePrivateKey();
    const nacV2Pub = Crypto.getPublicKey(nacV2Priv);

    await Storage.primaryIdentity.set(activePriv);
    const dTag = (await Crypto.sha256('https://example.org/shared-article')).slice(0, 16);

    const olderV1 = await Crypto.signEvent({
        kind: 30023,
        pubkey: nacV1Pub,
        created_at: 1738500000,
        tags: [['d', dTag], ['title', 'Old v1'], ['r', 'https://example.org/shared-article'], ['client', 'nostr-article-capture']],
        content: 'v1 text'
    }, nacV1PubPriv);

    const newerV2 = await Crypto.signEvent({
        kind: 30023,
        pubkey: nacV2Pub,
        created_at: 1742000000,
        tags: [['d', dTag], ['title', 'Newer v2'], ['r', 'https://example.org/shared-article'], ['client', 'nostr-article-capture']],
        content: 'v2 text'
    }, nacV2Priv);

    await recordPulledEvent(olderV1, ['wss://nos.lol']);
    await recordPulledEvent(newerV2, ['wss://relay.primal.net']);

    const plan = await planRelayPush({
        targetRelays: [TARGET],
        activePubkey: activePub,
        migrateOtherKeys: true,
        latestOnly: true
    });

    assert.deepEqual(plan.itemsByBucket.verbatim, []);
    const replay = await planRelayPush({ targetRelays: [TARGET], includeHistorical: true });
    const events = replay.itemsByBucket.verbatim.map(v => v.event);
    assert.equal(events.length, 2);
    for (const original of [olderV1, newerV2]) {
        assert.deepEqual(events.find(e => e.id === original.id), original);
    }
});

test('mixed archive under an external signer preserves references and limits writes to that signer', async () => {
    await resetAll();
    const { Signer } = await import('../src/shared/signer.js');
    const secret = Crypto.generatePrivateKey();
    const author = Crypto.getPublicKey(secret);
    await Storage.primaryIdentity.generate();
    const legacy = await createLegacyEntity({ name: 'Legacy', type: 'person' });
    const alias = await EntityModel.create({ name: 'Alias', type: 'person', canonical_id: legacy.id });
    const foreign = await EntityModel.importForeign({ name: 'Foreign', type: 'person', pubkey: Crypto.getPublicKey(Crypto.generatePrivateKey()) });
    const before = memStore.local_keys;
    await Storage.set('preferences', { signing_method: 'nsecbunker', publish_entity_kind0: true });
    Signer.configure({ nsecBunkerClient: { connected: true, ...makeFakeSigner(secret) } });
    const plan = await planRelayPush({ targetRelays: [TARGET], publishEntityKind0: true });
    assert.equal(plan.activePubkey, author);
    assert.equal(plan.counts.entitySync, 0);
    assert.equal(plan.counts.unpublished, 2);
    const sent = [];
    const transport = async (relays, event) => {
        sent.push(event);
        return { successful: 1, confirmed: 1, total: 1, results: [{ url: TARGET, success: true }] };
    };
    const res = await executeRelayPush(plan, { targetRelays: [TARGET], includeBuckets: { unpublished: true }, transport, delayMs: 0 });
    assert.equal(res.confirmed, 2);
    assert.equal(sent.length, 2);
    for (const event of sent) {
        assert.equal(event.kind, 30071);
        assert.ok(await Crypto.verifySignature(event));
        assert.equal(event.pubkey, author);
        assert.notEqual(JSON.parse(event.content).entity_pubkey, foreign.keypair.pubkey);
    }
    const aliasEvent = sent.find(e => JSON.parse(e.content).entity_pubkey === alias.keypair.pubkey);
    assert.ok(aliasEvent.tags.some(t => t[0] === 'refers_to' && t[1] === legacy.keypair.npub));
    assert.equal(memStore.local_keys, before);
    assert.equal((await EntityModel.get(alias.id)).canonical_id, legacy.id);
    assert.equal((await planRelayPush({ targetRelays: [TARGET] })).counts.preJournal, 0);
});

test('legacy entity journal receipts suppress only identical, already confirmed public records', async () => {
    await resetAll();
    const { planEntityRecords } = await import('../src/shared/entity-publication.js');
    const { listEventsByKinds } = await import('../src/shared/event-journal.js');
    const identity = await Storage.primaryIdentity.generate();
    const entity = await EntityModel.create({ name: 'Published before the confirmation ledger', type: 'place' });
    const { records } = await planEntityRecords({ ids: [entity.id], entities: await EntityModel.getAll(),
        pubkey: identity.pubkey, relays: [TARGET] });
    const signed = await Crypto.signEvent(records[0].event, identity.privateKey);
    await recordPulledEvent(signed, [TARGET]);
    await EntityModel.markPublished(entity.id, signed.id);
    assert.deepEqual(await listEventsByKinds([0, 30071], { idsOnly: true }), [signed.id]);
    assert.equal((await listEventsByKinds([30071]))[0].eventId, signed.id);
    const plan = (extra = {}) => planRelayPush({ targetRelays: [TARGET], ...extra });
    assert.equal((await plan()).subjectCounts.due, 0);
    assert.equal((await plan({ targetProbeComplete: true })).counts.verbatim, 1);
    assert.equal((await plan({ activePubkey: '5'.repeat(64) })).subjectCounts.due, 1);
    await EntityModel.update(entity.id, { description: 'New description' });
    assert.equal((await plan()).subjectCounts.due, 1);
});

test('entity confirmation is scoped to the payload, author and confirmed destinations', async () => {
    await resetAll();
    const { planEntityRecords, confirmEntityRecord } = await import('../src/shared/entity-publication.js');
    const id = await Storage.primaryIdentity.generate();
    const other = Crypto.getPublicKey(Crypto.generatePrivateKey());
    const root = await EntityModel.create({ name: 'Root', type: 'person' });
    const alias = await EntityModel.create({ name: 'Alias', type: 'person', canonical_id: root.id });
    const foreign = await EntityModel.importForeign({ name: 'Other', type: 'person', pubkey: other });
    const backup = 'wss://backup.example';
    const plan = async (pubkey = id.pubkey) => planEntityRecords({
        ids: [alias.id, alias.id, foreign.id, 'missing'], entities: await EntityModel.getAll(),
        pubkey, relays: [TARGET, backup], enriched: true
    });
    const first = await plan();
    assert.deepEqual(first.records.map(r => r.entity.id), [root.id, alias.id]);
    assert.deepEqual(first.unresolved, ['missing']);
    assert.ok(first.subjects.some(s => s.foreign));
    for (const item of first.records) {
        const event = await Crypto.signEvent(item.event, id.privateKey);
        await confirmEntityRecord(item, event, { results: [
            { url: TARGET, success: true }, { url: backup, success: true, assumed: true }
        ] });
    }
    assert.deepEqual((await plan()).records.map(r => r.targets), [[backup], [backup]]);
    assert.deepEqual((await plan(other)).records.map(r => r.targets), [[TARGET, backup], [TARGET, backup]]);
    await EntityModel.update(root.id, { wikidata: 'Q42' });
    assert.deepEqual((await plan()).records.map(r => r.targets), [[TARGET, backup], [backup]]);
    await EntityModel.unlinkAlias(alias.id);
    const detached = (await plan()).records;
    assert.deepEqual(detached.map(r => r.entity.id), [alias.id]);
    assert.deepEqual(detached[0].targets, [TARGET, backup]);
});

test('public references and aliases recover from encrypted sync without creating private keys', async () => {
    await resetAll();
    const { syncAddress, serializeEntityForSync, deserializeEntityFromSync, mergeSyncRecords } = await import('../src/shared/entity-sync-record.js');
    const root = await EntityModel.create({ name: 'Subject', type: 'person' });
    const alias = await EntityModel.create({ name: 'Also known as', type: 'person', canonical_id: root.id });
    const identity = await Storage.primaryIdentity.generate();
    const conversation = await Crypto.nip44GetConversationKey(identity.privateKey, identity.pubkey);
    const records = [];
    for (const row of [root, alias]) {
        const text = serializeEntityForSync(row);
        assert.equal(syncAddress(row), 'xray-subject-v2:' + row.id);
        assert.ok(!text.includes('privateKey'));
        const encrypted = await Crypto.nip44Encrypt(text, conversation);
        records.push(deserializeEntityFromSync(await Crypto.nip44Decrypt(encrypted, conversation)));
    }
    await resetAll();
    const out = await mergeSyncRecords(records, { added: 0, updated: 0, failed: 0, unchanged: 0 });
    assert.equal(out.added, 2);
    assert.equal((await EntityModel.get(alias.id)).canonical_id, root.id);
    assert.equal((await EntityModel.get(root.id)).keypair.pubkey, root.keypair.pubkey);
    assert.equal(LocalKeyManager.listKeys().length, 0);
});
