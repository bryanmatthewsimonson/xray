import { seedSyncKey } from './seed-primary.mjs';
// Relay-to-local pull & hydration tests (`src/shared/relay-sync-pull.js`).
// Uses fake-indexeddb and an in-memory chrome.storage.local stub to verify:
//   - multi-relay / multi-key fetching + kind-0 entity discovery
//   - dry-run preview counts (planRelayPull writes nothing)
//   - accrual-only hydration across articles, claims, entities, entity-sync
//     (30078 decryption), accounts, assessments, links, predictions
//   - local-wins guarantee (richer local capture is never overwritten)
//   - verbatim signed event journaling in xray-events for multi-key rebroadcast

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
const { EventBuilder } = await import('../src/shared/event-builder.js');
const { EntityModel } = await import('../src/shared/entity-model.js');
const { LocalKeyManager } = await import('../src/shared/local-key-manager.js');
const { ClaimModel } = await import('../src/shared/claim-model.js');
const { AssessmentModel } = await import('../src/shared/assessment-model.js');
const { EvidenceLinker } = await import('../src/shared/evidence-linker.js');
const { buildAssessmentEvent, buildClaimRelationshipEvent } = await import('../src/shared/metadata/builders.js');
const { getArticle, saveArticle, _resetForTests: resetArchive } = await import('../src/shared/archive-cache.js');
const { listAll: journalListAll, hasConfirmedRelay, clear: clearJournal } = await import('../src/shared/event-journal.js');
const {
    parsePubkeyInput, parseRelayUrlsInput,
    fetchFromSourceRelays, planRelayPull, applyRelayPull
} = await import('../src/shared/relay-sync-pull.js');

async function resetAll() {
    for (const k of Object.keys(memStore)) delete memStore[k];
    await clearJournal();
    resetArchive();
    LocalKeyManager.keys.clear();
}

test('parsePubkeyInput and parseRelayUrlsInput parse npub/hex and ws/wss cleanly', () => {
    const priv = Crypto.generatePrivateKey();
    const hex = Crypto.getPublicKey(priv);
    const npub = Crypto.hexToNpub(hex);
    const pks = parsePubkeyInput(`${npub}, ${hex.toUpperCase()} not-a-key`);
    assert.deepEqual(pks.pubkeys, [hex]);
    assert.deepEqual(pks.invalid, ['not-a-key']);

    const rls = parseRelayUrlsInput('wss://Relay.Primal.Net/\nwss://relay.primal.net, https://bad.url');
    assert.deepEqual(rls.urls, ['wss://relay.primal.net']);
    assert.deepEqual(rls.invalid, ['https://bad.url']);
});

test('pull + dry-run + hydrate across multiple keys, relays, and entity-sync 30078', async () => {
    await resetAll();
    const keyOld = Crypto.generatePrivateKey();
    const pubOld = Crypto.getPublicKey(keyOld);
    const keyNew = Crypto.generatePrivateKey();
    const pubNew = Crypto.getPublicKey(keyNew);
    const entityPriv = Crypto.generatePrivateKey();
    const entityPub = Crypto.getPublicKey(entityPriv);
    const syncPriv = Crypto.generatePrivateKey();
    const syncPub = Crypto.getPublicKey(syncPriv);
    const syncedEntPriv = Crypto.generatePrivateKey();
    const syncedEntPub = Crypto.getPublicKey(syncedEntPriv);

    // Install sync key locally so 30078 decryption succeeds.
    await seedSyncKey(syncPriv);

    // 1. Article signed by keyOld.
    const articleObj = {
        url: 'https://example.com/pulled-story',
        title: 'Pulled Story',
        byline: 'Reporter',
        content: '<p>Full body text from remote relay.</p>',
        publishedAt: 1700000000
    };
    const unsignedArticle = await EventBuilder.buildArticleEvent(articleObj, [], pubOld);
    const evArticle = await Crypto.signEvent(unsignedArticle, keyOld);

    // 2. Kind-0 entity profile referenced by a claim.
    const evEntity0 = await Crypto.signEvent({
        kind: 0,
        pubkey: entityPub,
        created_at: 1700000050,
        tags: [],
        content: JSON.stringify({ name: 'Alice Researcher', about: 'person entity created by X-Ray' })
    }, entityPriv);

    // 3. Claim signed by keyOld referencing entityPub.
    const claimId = 'claim_' + (await Crypto.sha256('https://example.com/pulled-story|earth orbits the sun')).slice(0, 16);
    const evClaim = await Crypto.signEvent({
        kind: 30040,
        pubkey: pubOld,
        created_at: 1700000100,
        tags: [
            ['d', claimId],
            ['r', 'https://example.com/pulled-story'],
            ['p', entityPub, '', 'about'],
            ['entity', 'Alice Researcher', 'about'],
            ['key', 'true'],
            ['client', 'xray']
        ],
        content: 'Earth orbits the sun'
    }, keyOld);

    // 4. Second claim signed by keyNew + link + assessment.
    const claim2Id = 'claim_' + (await Crypto.sha256('https://example.com/pulled-story|planetary orbits are elliptical')).slice(0, 16);
    const evClaim2 = await Crypto.signEvent({
        kind: 30040,
        pubkey: pubNew,
        created_at: 1700000120,
        tags: [['d', claim2Id], ['r', 'https://example.com/pulled-story'], ['client', 'xray']],
        content: 'Planetary orbits are elliptical'
    }, keyNew);

    const claimCoord1 = `30040:${pubOld}:${claimId}`;
    const claimCoord2 = `30040:${pubNew}:${claim2Id}`;
    const { event: unsignedAssess } = await buildAssessmentEvent({
        claimCoord: claimCoord1, claimEventId: evClaim.id,
        stance: 2, labels: [], rationale: 'Confirmed by observations.',
        claimUrl: 'https://example.com/pulled-story'
    });
    const evAssess = await Crypto.signEvent({ ...unsignedAssess, pubkey: pubNew }, keyNew);

    const { event: unsignedLink } = await buildClaimRelationshipEvent({
        sourceCoord: claimCoord2, targetCoord: claimCoord1,
        relationship: 'supports', note: 'Kepler refinement',
        sourceUrl: 'https://example.com/pulled-story', targetUrl: 'https://example.com/pulled-story'
    });
    const evLink = await Crypto.signEvent({ ...unsignedLink, pubkey: pubNew }, keyNew);

    // 5. Encrypted 30078 entity-sync blob carrying syncedEntPriv.
    const convKey = await Crypto.nip44GetConversationKey(syncPriv, syncPub);
    const syncPayload = JSON.stringify({
        schemaVersion: 1,
        id: 'entity_1122334455667788',
        name: 'Synced Org',
        type: 'organization',
        description: 'Restored via 30078',
        created: 1700000000,
        updated: 1700000200,
        keypair: { privateKey: syncedEntPriv, pubkey: syncedEntPub }
    });
    const ct = await Crypto.nip44Encrypt(syncPayload, convKey);
    const evSync = await Crypto.signEvent(
        EventBuilder.buildEntitySyncEvent('entity_1122334455667788', ct, 'organization', syncPub),
        syncPriv
    );

    // Scripted relay responses across two source relays.
    const relayEvents = {
        'wss://relay.primal.net': [evArticle, evClaim, evEntity0],
        'wss://nos.lol': [evClaim2, evAssess, evLink, evSync]
    };
    const fakeQuery = async (filter, relays) => {
        const url = relays[0];
        const all = relayEvents[url] || [];
        const matched = all.filter((ev) => {
            if (filter.kinds && !filter.kinds.includes(ev.kind)) return false;
            if (filter.authors && !filter.authors.includes(ev.pubkey)) return false;
            if (filter.until !== undefined && ev.created_at > filter.until) return false;
            return true;
        });
        return { ok: true, events: matched, byRelay: { [url]: { received: matched.length, eose: true } }, invalid: 0 };
    };

    const fetched = await fetchFromSourceRelays({
        sourceRelays: ['wss://relay.primal.net', 'wss://nos.lol'],
        pubkeys: [pubOld, pubNew, syncPub],
        includeEntityProfiles: true,
        query: fakeQuery
    });
    assert.equal(fetched.records.length, 7, 'fetched all 6 content events + 1 referenced kind-0 entity profile');

    // Dry-run preview must NOT write anything.
    const preview = await planRelayPull(fetched.records);
    assert.equal(preview.articles.newLocal, 1);
    assert.equal(preview.claims.newLocal, 2);
    assert.equal(preview.entities.newLocal, 1);
    assert.equal(preview.entities.syncBlobs, 1);
    assert.equal(preview.assessments.newLocal, 1);
    assert.equal(preview.links.newLocal, 1);
    assert.equal(preview.journal.newInJournal, 7);
    assert.equal((await journalListAll()).length, 0, 'dry-run writes nothing');

    // Apply pull.
    const result = await applyRelayPull(fetched.records, {
        hydrateModels: true, journalEvents: true, decryptEntitySync: true
    });
    assert.equal(result.journal.added, 7);
    assert.equal(result.models.entitySync.added, 1);
    assert.equal(result.models.entities.added, 1);
    assert.equal(result.models.articles.added, 1);
    assert.equal(result.models.claims.added, 2);
    assert.equal(result.models.assessments.added, 1);
    assert.equal(result.models.links.added, 1);

    // Verify local models hydrated properly.
    const art = await getArticle('https://example.com/pulled-story');
    assert.ok(art && art.publishedToRelay && art.publishedEventId === evArticle.id);
    const claims = await ClaimModel.getAll();
    assert.equal(Object.keys(claims).length, 2);
    assert.equal(claims[claimId].publishedPubkey, pubOld);
    assert.equal(claims[claimId].about.length, 1, 'claim about resolved to hydrated entity id');
    const syncedEnt = await EntityModel.get('entity_1122334455667788');
    assert.equal(syncedEnt.subject_pubkey, syncedEntPub);
    assert.equal(syncedEnt.keypair.privateKey, null);
    assert.equal(Object.keys(await AssessmentModel.getAll()).length, 1);
    assert.equal(Object.keys(await EvidenceLinker.getAll()).length, 1);

    // Verify verbatim journal retains BOTH old and new keys' events + provenance.
    const jRows = await journalListAll();
    assert.equal(jRows.length, 7);
    const artRow = jRows.find((r) => r.eventId === evArticle.id);
    assert.equal(artRow.pubkey, pubOld);
    assert.equal(hasConfirmedRelay(artRow, 'wss://relay.primal.net'), true);
    assert.equal(hasConfirmedRelay(artRow, 'wss://my-target.example'), false);

    // Re-running applyRelayPull is idempotent (accrual-only, local wins).
    const second = await applyRelayPull(fetched.records, {
        hydrateModels: true, journalEvents: true, decryptEntitySync: true
    });
    assert.equal(second.models.articles.added, 0);
    assert.equal(second.models.articles.existing, 1);
    assert.equal(second.models.claims.added, 0);
    assert.equal(second.models.claims.existing, 2);
});

test('local-wins: richer local capture body is never overwritten by relay pull', async () => {
    await resetAll();
    const priv = Crypto.generatePrivateKey();
    const pub = Crypto.getPublicKey(priv);

    // Save a richer local capture first.
    await saveArticle({
        article: {
            url: 'https://example.com/local-wins',
            title: 'Local Rich Title',
            content: '<p>Full original local HTML with extra detail.</p>'
        },
        source: 'capture',
        publishedToRelay: false
    });

    const remoteEv = await Crypto.signEvent(
        await EventBuilder.buildArticleEvent({
            url: 'https://example.com/local-wins',
            title: 'Shorter Remote Title',
            content: '<p>Shorter remote body.</p>'
        }, [], pub),
        priv
    );

    const res = await applyRelayPull([{ event: remoteEv, relays: ['wss://relay.primal.net'] }]);
    assert.equal(res.models.articles.added, 0);
    assert.equal(res.models.articles.existing, 1);
    const stored = await getArticle('https://example.com/local-wins');
    assert.equal(stored.article.title, 'Local Rich Title');
    assert.equal(stored.source, 'capture');
});

test('collectKnownPubkeys includes identities, object-map identity_profiles, viewers, and portal_identities', async () => {
    await resetAll();
    const { collectKnownPubkeys } = await import('../src/portal/relay-sync-view.js');
    const pkSigner = Crypto.getPublicKey(Crypto.generatePrivateKey());
    const pkProfile = Crypto.getPublicKey(Crypto.generatePrivateKey());
    const pkViewerArg = Crypto.getPublicKey(Crypto.generatePrivateKey());
    const pkViewerStored = Crypto.getPublicKey(Crypto.generatePrivateKey());

    memStore.identity_profiles = {
        [pkProfile]: { pubkey: pkProfile, label: 'Old Laptop' }
    };
    memStore.portal_identities = [pkViewerArg, pkViewerStored];

    const list = await collectKnownPubkeys(
        [{ pubkey: pkSigner, sources: ['signer', 'publish-history'] }],
        [{ pubkey: pkViewerArg, sources: ['manual'] }]
    );
    const byPk = Object.fromEntries(list.map((r) => [r.pubkey, r]));

    assert.equal(list.length, 4);
    assert.equal(byPk[pkSigner].checked, true);
    assert.equal(byPk[pkSigner].mine, true);
    assert.equal(byPk[pkProfile].checked, true);
    assert.equal(byPk[pkProfile].mine, true);
    assert.ok(byPk[pkProfile].labels.some((l) => l.includes('Old Laptop')));
    assert.equal(byPk[pkViewerArg].checked, false);
    assert.equal(byPk[pkViewerArg].mine, false);
    assert.equal(byPk[pkViewerStored].checked, false);
    assert.equal(byPk[pkViewerStored].mine, false);
});

test('kind 30071 recovers public references for both the active identity and other authors without installing a child key', async () => {
    await resetAll();
    const { Storage } = await import('../src/shared/storage.js');
    const { buildEntityRecordEvent } = await import('../src/shared/identity-builders.js');
    const { ENTITY_KEY_DOMAIN } = await import('../src/shared/entity-model.js');

    const myPriv = Crypto.generatePrivateKey();
    const myPub = Crypto.getPublicKey(myPriv);
    const otherPriv = Crypto.generatePrivateKey();
    const otherPub = Crypto.getPublicKey(otherPriv);
    const otherEntPub = Crypto.getPublicKey(Crypto.generatePrivateKey());

    await Storage.primaryIdentity.set(myPriv);

    // Derive deterministic entity key for `myEntId` (the original derivation recipe).
    const myEntId = 'entity_0123456789abcdef';
    const derivedPriv = await Crypto.deriveChildKey(myPriv, ENTITY_KEY_DOMAIN, myEntId);
    const derivedPub = Crypto.getPublicKey(derivedPriv);

    const ownEv = await Crypto.signEvent(buildEntityRecordEvent({
        entity: {
            id: myEntId,
            name: 'Alan Turing',
            type: 'person',
            description: 'Mathematician',
            keypair: { pubkey: derivedPub }
        },
        userPubkey: myPub,
        externalIds: ['wikidata:Q7251']
    }), myPriv);

    const foreignEv = await Crypto.signEvent(buildEntityRecordEvent({
        entity: {
            id: 'entity_fedcba9876543210',
            name: 'Bletchley Park',
            type: 'organization',
            description: 'Codebreaking estate',
            keypair: { pubkey: otherEntPub }
        },
        userPubkey: otherPub
    }), otherPriv);

    const preview = await planRelayPull([
        { event: ownEv, relays: ['wss://relay.example'] },
        { event: foreignEv, relays: ['wss://relay.example'] }
    ]);
    assert.equal(preview.entities.total, 2);
    assert.equal(preview.entities.newLocal, 2);

    const res = await applyRelayPull([
        { event: ownEv, relays: ['wss://relay.example'] },
        { event: foreignEv, relays: ['wss://relay.example'] }
    ]);
    assert.equal(res.models.entities.added, 2);

    const all = await EntityModel.getAll();
    const restoredOwn = all[myEntId];
    assert.ok(restoredOwn, 'own kind-30071 entity restored by id');
    assert.equal(restoredOwn.name, 'Alan Turing');
    assert.equal(EntityModel.isForeign(restoredOwn), false, 'recovered full owned custody from derived key');
    assert.equal(restoredOwn.keypair.pubkey, derivedPub);
    assert.equal(restoredOwn.keypair.privateKey, null);
    assert.equal(restoredOwn.subject_pubkey, derivedPub);
    assert.equal(LocalKeyManager.getKey('entity:' + myEntId), null);

    const foreignRec = Object.values(all).find((e) => e.name === 'Bletchley Park');
    assert.ok(foreignRec, 'foreign kind-30071 entity imported as reference');
    assert.equal(EntityModel.isForeign(foreignRec), true);
    assert.equal(foreignRec.foreign_pubkey, otherEntPub);
});

test('parsePubkeyInput imports author/publication keys from nostr-article-capture keypair registry JSON', () => {
    const pubA = Crypto.getPublicKey(Crypto.generatePrivateKey());
    const pubB = Crypto.getPublicKey(Crypto.generatePrivateKey());
    const personPub = Crypto.getPublicKey(Crypto.generatePrivateKey());
    const registryJson = JSON.stringify({
        exported_at: '2026-02-05T12:00:00.000Z',
        version: '1.17.0',
        keypairs: {
            pub_nyt_1: { type: 'publication', name: 'NYT', pubkey: pubA },
            user_1: { type: 'user', name: 'Me', npub: Crypto.hexToNpub(pubB) },
            person_1: { type: 'person', name: 'Tagged Person', pubkey: personPub }
        }
    });
    const parsed = parsePubkeyInput(registryJson);
    assert.deepEqual(parsed.invalid, []);
    assert.deepEqual(new Set(parsed.pubkeys), new Set([pubA, pubB]), 'extracts publication/user keys and skips entity/person entries');
});

test('predecessor nostr-article-capture v1–v4 pull: capturer #p articles, inline claims, legacy kind-0/30040/30043/30078/32126', async () => {
    await resetAll();
    const { Storage } = await import('../src/shared/storage.js');

    const userPriv = Crypto.generatePrivateKey();
    const userPub = Crypto.getPublicKey(userPriv);
    const pubPriv = Crypto.generatePrivateKey();
    const pubPub = Crypto.getPublicKey(pubPriv);
    const strangerPriv = Crypto.generatePrivateKey();
    const strangerPub = Crypto.getPublicKey(strangerPriv);
    const authorEntPriv = Crypto.generatePrivateKey();
    const authorEntPub = Crypto.getPublicKey(authorEntPriv);
    const orgEntPriv = Crypto.generatePrivateKey();
    const orgEntPub = Crypto.getPublicKey(orgEntPriv);
    const syncedEntPriv = Crypto.generatePrivateKey();
    const syncedEntPub = Crypto.getPublicKey(syncedEntPriv);
    const acctPub = Crypto.getPublicKey(Crypto.generatePrivateKey());

    await seedSyncKey(userPriv);

    // 1. NAC v1.x multi-pubkey article signed by a publication keypair,
    //    tagging the user as `capturer` in a `p` tag.
    const nacV1Url = 'https://legacy-news.example/v1-piece';
    const evV1Capturer = await Crypto.signEvent({
        kind: 30023,
        pubkey: pubPub,
        created_at: 1738500000,
        tags: [
            ['d', (await Crypto.sha256(nacV1Url)).slice(0, 16)],
            ['title', 'NAC v1 Publication-Signed Article'],
            ['published_at', '1738400000'],
            ['client', 'nostr-article-capture'],
            ['r', nacV1Url],
            ['p', userPub, '', 'capturer'],
            ['author', 'Legacy Writer']
        ],
        content: 'Full markdown captured in NAC v1.17.'
    }, pubPriv);

    // Unrelated stranger article mentioning userPub (NOT role=capturer) — must NOT be pulled.
    const evUnrelatedMention = await Crypto.signEvent({
        kind: 30023,
        pubkey: strangerPub,
        created_at: 1738500100,
        tags: [
            ['d', 'stranger12345678'],
            ['title', 'Someone Else Mentioning Me'],
            ['r', 'https://other.example/unrelated'],
            ['p', userPub, '', 'mentioned']
        ],
        content: 'Should not be imported.'
    }, strangerPriv);

    // 2. NAC v2.10 article signed by userPub with inline claim tags and author entity p-tag.
    const nacV2Url = 'https://substack-era.example/v2-essay';
    const evV2Article = await Crypto.signEvent({
        kind: 30023,
        pubkey: userPub,
        created_at: 1742000000,
        tags: [
            ['d', (await Crypto.sha256(nacV2Url)).slice(0, 16)],
            ['title', 'NAC v2.10 Essay'],
            ['published_at', '1741900000'],
            ['r', nacV2Url],
            ['client', 'nostr-article-capture'],
            ['author', 'Helen Author'],
            ['site_name', 'Substack Era'],
            ['p', authorEntPub, '', 'author'],
            ['person', 'Helen Author', 'author'],
            ['p', orgEntPub, '', 'mentioned'],
            ['org', 'Acme Institute', 'mentioned'],
            ['claim', 'Inline claim only on the article', 'factual', 'crux']
        ],
        content: `---\n**Source**: [NAC v2.10 Essay](${nacV2Url})\n**Publisher**: Substack Era | **Author**: Helen Author\n---\n\nEssay body text.`
    }, userPriv);

    // 3. NAC kind-0 entity profiles (must preserve 'organization' type!).
    const evAuthor0 = await Crypto.signEvent({
        kind: 0,
        pubkey: authorEntPub,
        created_at: 1742000010,
        tags: [],
        content: JSON.stringify({ name: 'Helen Author', about: 'person entity created by nostr-article-capture' })
    }, authorEntPriv);
    const evOrg0 = await Crypto.signEvent({
        kind: 0,
        pubkey: orgEntPub,
        created_at: 1742000011,
        tags: [],
        content: JSON.stringify({ name: 'Acme Institute', about: 'organization entity created by nostr-article-capture' })
    }, orgEntPriv);

    // 4. NAC kind-30040 claims using legacy `claimant` / `subject` / `object` p-tags.
    const claimAId = 'claim_' + (await Crypto.sha256(`${nacV2Url}|acme funded the study`)).slice(0, 16);
    const claimBId = 'claim_' + (await Crypto.sha256(`${nacV2Url}|the study failed replication`)).slice(0, 16);
    const evClaimA = await Crypto.signEvent({
        kind: 30040,
        pubkey: userPub,
        created_at: 1742000020,
        tags: [
            ['d', claimAId],
            ['r', nacV2Url],
            ['claim-text', 'Acme funded the study'],
            ['claim-type', 'factual'],
            ['crux', 'true'],
            ['p', authorEntPub, '', 'claimant'],
            ['claimant', 'Helen Author'],
            ['p', orgEntPub, '', 'subject'],
            ['subject', 'Acme Institute']
        ],
        content: 'Surrounding context'
    }, userPriv);
    const evClaimB = await Crypto.signEvent({
        kind: 30040,
        pubkey: userPub,
        created_at: 1742000021,
        tags: [
            ['d', claimBId],
            ['r', nacV2Url],
            ['claim-text', 'The study failed replication'],
            ['claim-type', 'factual']
        ],
        content: ''
    }, userPriv);

    // 5. NAC kind-30043 evidence links (supports + retired contextualizes).
    const evLinkSupports = await Crypto.signEvent({
        kind: 30043,
        pubkey: userPub,
        created_at: 1742000030,
        tags: [
            ['d', 'evidence_sup1'],
            ['source-claim', claimAId],
            ['target-claim', claimBId],
            ['relationship', 'supports'],
            ['r', nacV2Url],
            ['client', 'nostr-article-capture']
        ],
        content: 'Funding context supports replication skepticism'
    }, userPriv);
    const evLinkContext = await Crypto.signEvent({
        kind: 30043,
        pubkey: userPub,
        created_at: 1742000031,
        tags: [
            ['d', 'evidence_ctx1'],
            ['source-claim', claimBId],
            ['target-claim', claimAId],
            ['relationship', 'contextualizes'],
            ['r', nacV2Url],
            ['client', 'nostr-article-capture']
        ],
        content: 'Background note'
    }, userPriv);

    // 6. NAC kind-30078 entity sync with `nac/entity-sync`, 64-hex entity id, `privkey`, and `created_at` (no `created`).
    const legacyEntId = 'entity_' + 'ab'.repeat(32);
    const convKey = await Crypto.nip44GetConversationKey(userPriv, userPub);
    const nacSyncCipher = await Crypto.nip44Encrypt(JSON.stringify({
        id: legacyEntId,
        name: 'Legacy Synced Thing',
        type: 'thing',
        keypair: { pubkey: syncedEntPub, privkey: syncedEntPriv },
        created_at: 1741000000,
        updated: 1741500000
    }), convKey);
    const evNacSync = await Crypto.signEvent({
        kind: 30078,
        pubkey: userPub,
        created_at: 1742000040,
        tags: [
            ['d', legacyEntId],
            ['client', 'nostr-article-capture'],
            ['entity-type', 'thing'],
            ['L', 'nac/entity-sync'],
            ['l', 'v1', 'nac/entity-sync']
        ],
        content: nacSyncCipher
    }, userPriv);

    // 7. NAC kind-32126 platform account (no `account-id`).
    const evNacAccount = await Crypto.signEvent({
        kind: 32126,
        pubkey: userPub,
        created_at: 1742000050,
        tags: [
            ['d', 'pacct_legacy001'],
            ['p', acctPub, '', 'account'],
            ['account-username', '@helenwriter'],
            ['account-platform', 'substack'],
            ['r', 'https://helenwriter.substack.com'],
            ['client', 'nostr-article-capture']
        ],
        content: ''
    }, userPriv);

    const allEvents = [
        evV1Capturer, evUnrelatedMention, evV2Article, evAuthor0, evOrg0,
        evClaimA, evClaimB, evLinkSupports, evLinkContext, evNacSync, evNacAccount
    ];

    const stubQuery = async (filter, relays) => {
        const relayUrl = relays[0];
        const matched = allEvents.filter((ev) => {
            if (filter.kinds && !filter.kinds.includes(ev.kind)) return false;
            if (filter.authors && !filter.authors.includes(ev.pubkey)) return false;
            if (filter['#p']) {
                const pVals = (ev.tags || []).filter((t) => t[0] === 'p').map((t) => t[1]);
                if (!filter['#p'].some((pk) => pVals.includes(pk))) return false;
            }
            if (filter.until !== undefined && ev.created_at > filter.until) return false;
            return true;
        });
        return { ok: true, events: matched, byRelay: { [relayUrl]: { ok: true } }, invalid: 0 };
    };

    const fetched = await fetchFromSourceRelays({
        sourceRelays: ['wss://nos.lol'],
        pubkeys: [userPub],
        includeEntityProfiles: true,
        includeLegacyCapturer: true,
        query: stubQuery
    });

    const fetchedIds = new Set(fetched.records.map((r) => r.event.id));
    assert.ok(fetchedIds.has(evV1Capturer.id), 'NAC v1.x publication-signed article discovered via #p capturer');
    assert.ok(!fetchedIds.has(evUnrelatedMention.id), 'unrelated mention of userPub NOT pulled');
    assert.ok(fetchedIds.has(evAuthor0.id), 'author entity kind-0 discovered from NAC 30023 author p-tag');
    assert.ok(fetchedIds.has(evOrg0.id), 'org entity kind-0 discovered from NAC 30023 mentioned p-tag');

    const preview = await planRelayPull(fetched.records);
    assert.equal(preview.articles.total, 2);
    assert.equal(preview.articles.newLocal, 2);
    assert.equal(preview.articles.legacyNac, 2);
    assert.equal(preview.claims.newLocal, 3, '2 kind-30040 claims + 1 inline 30023 claim');
    assert.equal(preview.links.newLocal, 2, '2 legacy kind-30043 links');
    assert.equal(preview.accounts.newLocal, 1, '1 legacy kind-32126 account without account-id');
    assert.equal(preview.articleSummaries.length, 2);

    const res = await applyRelayPull(fetched.records);
    assert.equal(res.models.articles.added, 2);
    assert.equal(res.models.articles.legacyNac, 2);
    assert.equal(res.models.claims.added, 3);
    assert.equal(res.models.links.added, 2);
    assert.equal(res.models.accounts.added, 1);
    assert.equal(res.models.entitySync.added, 1);
    assert.equal(res.pulledArticles.length, 2);

    // Verify both articles hydrated locally into archive-cache.
    const a1 = await getArticle(nacV1Url);
    assert.ok(a1 && a1.article.title === 'NAC v1 Publication-Signed Article');
    const a2 = await getArticle(nacV2Url);
    assert.ok(a2 && a2.article.title === 'NAC v2.10 Essay');

    // Verify NAC entity types & synced key custody.
    const entities = await EntityModel.getAll();
    const org = Object.values(entities).find((e) => e.name === 'Acme Institute');
    assert.ok(org, 'NAC organization entity imported');
    assert.equal(org.type, 'organization', 'preserves organization type from "created by nostr-article-capture"');
    const authorEnt = Object.values(entities).find((e) => e.name === 'Helen Author');
    assert.ok(authorEnt, 'NAC author entity imported');
    const syncedEnt = entities[legacyEntId];
    assert.ok(syncedEnt && syncedEnt.created === 1741000000, 'NAC 30078 entity restored with created_at fallback');
    assert.equal(syncedEnt.subject_pubkey, syncedEntPub);
    assert.equal(syncedEnt.keypair.privateKey, null);

    // Verify NAC kind-30040 claim resolved legacy `subject` and `claimant` p-tags,
    // and inline `claim` tag from 30023 hydrated as a key claim.
    const claims = await ClaimModel.getAll();
    const hydratedA = claims[claimAId];
    assert.ok(hydratedA, 'NAC 30040 claim hydrated');
    assert.ok(hydratedA.about.includes(org.id), 'legacy subject p-tag resolved to local org entity id');
    assert.equal(hydratedA.source, authorEnt.id, 'legacy claimant p-tag resolved to local author entity id');
    const inlineClaim = Object.values(claims).find((c) => c.text === 'Inline claim only on the article');
    assert.ok(inlineClaim && inlineClaim.is_key === true, 'inline 30023 crux claim hydrated');

    // Verify NAC kind-30043 evidence links hydrated (both supports and contextualizes).
    const links = Object.values(await EvidenceLinker.getAll());
    assert.ok(links.some((l) => l.relationship === 'supports'), '30043 supports link hydrated');
    assert.ok(links.some((l) => l.relationship === 'contextualizes'), '30043 legacy contextualizes link hydrated');

    // Verify NAC kind-32126 account hydrated.
    const accts = await Storage.platformAccounts.getAll();
    assert.ok(accts['pacct_legacy001'], 'legacy NAC platform account saved');
    assert.equal(accts['pacct_legacy001'].platform, 'substack');
});

test('multi-key same-URL pull prefers newest capture in archive-cache regardless of arrival order', async (t) => {
    await resetAll();
    const nacPriv = Crypto.generatePrivateKey();
    const nacPub = Crypto.getPublicKey(nacPriv);
    const xrayPriv = Crypto.generatePrivateKey();
    const xrayPub = Crypto.getPublicKey(xrayPriv);
    const url = 'https://same-article.example/post';

    const olderNac = await Crypto.signEvent({
        kind: 30023,
        pubkey: nacPub,
        created_at: 1740000000,
        tags: [
            ['d', (await Crypto.sha256(url)).slice(0, 16)],
            ['title', 'Older NAC Title'],
            ['r', url],
            ['client', 'nostr-article-capture']
        ],
        content: 'Older NAC body.'
    }, nacPriv);

    const newerXray = await Crypto.signEvent({
        kind: 30023,
        pubkey: xrayPub,
        created_at: 1750000000,
        tags: [
            ['d', (await Crypto.sha256(url)).slice(0, 16)],
            ['title', 'Newer X-Ray Title'],
            ['r', url],
            ['client', 'xray']
        ],
        content: 'Newer X-Ray body.'
    }, xrayPriv);

    // Feed older NAC BEFORE newer X-Ray — newest must still win locally.
    const records = [
        { event: olderNac, relays: ['wss://nos.lol'] },
        { event: newerXray, relays: ['wss://relay.primal.net'] }
    ];
    const preview = await planRelayPull(records);
    assert.equal(preview.articles.newLocal, 1, 'deduplicated URL counted once in preview');

    const res = await applyRelayPull(records);
    assert.equal(res.models.articles.added, 1);
    const saved = await getArticle(url);
    assert.equal(saved.article.title, 'Newer X-Ray Title', 'newest capture won in local archive-cache');
    const journal = await journalListAll();
    assert.equal(journal.length, 2, 'both signed events preserved verbatim in journal');

    // A repeat preview needs only primary keys, even for multiple editions.
    const readRows = t.mock.method(globalThis.IDBObjectStore.prototype, 'getAll');
    const readKeys = t.mock.method(globalThis.IDBObjectStore.prototype, 'getAllKeys');
    const repeat = await planRelayPull(records);
    assert.equal(repeat.articles.alreadyLocal, 2);
    assert.equal(repeat.articles.newLocal, 0);
    assert.equal(repeat.journal.alreadyInJournal, 2);
    const stores = spy => spy.mock.calls.map(call => call.this.name)
        .filter(name => name === 'articles' || name === 'published_events').sort();
    assert.deepEqual(stores(readRows), []);
    assert.deepEqual(stores(readKeys), ['articles', 'published_events']);
});

test('recover public-only subjects and aliases from author records without installing entity keys', async () => {
    await resetAll();
    const { Storage } = await import('../src/shared/storage.js');
    const { planEntityRecords } = await import('../src/shared/entity-publication.js');
    const id = await Storage.primaryIdentity.generate();
    const root = await EntityModel.create({ name: 'Stable root', type: 'person', wikidata: 'Q42' });
    const alias = await EntityModel.create({ name: 'Stable alias', type: 'person', canonical_id: root.id });
    const { records } = await planEntityRecords({ ids: [alias.id], entities: await EntityModel.getAll(),
        pubkey: id.pubkey, relays: ['wss://relay.example'] });
    const rows = [];
    for (const { event } of records) rows.push({
        event: await Crypto.signEvent(event, id.privateKey), relays: ['wss://relay.example']
    });
    const other = Crypto.generatePrivateKey();
    const foreign = await Crypto.signEvent({ ...records[0].event, pubkey: Crypto.getPublicKey(other) }, other);
    rows.unshift({ event: foreign, relays: ['wss://relay.example'] });
    await resetAll();
    await Storage.primaryIdentity.set(id.privateKey);
    const result = await applyRelayPull(rows);
    assert.equal(result.models.entities.added, 2);
    const all = await EntityModel.getAll();
    assert.equal(all[alias.id].canonical_id, root.id);
    assert.deepEqual(all[root.id].external_ids, ['wikidata:Q42']);
    for (const row of [root, alias]) {
        assert.equal(all[row.id].subject_pubkey, row.keypair.pubkey);
        assert.equal(all[row.id].keypair.privateKey, null);
        assert.equal(EntityModel.isForeign(all[row.id]), false);
    }
});
