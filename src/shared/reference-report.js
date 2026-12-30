// The live archive and an isolated backup use the same read-only plan.
// No target probes, signing or publishing. Only return public counts.
import { Storage } from './storage.js';
import { EntityModel, canonicalIdOf } from './entity-model.js';
import { claimEntityId, entityForSource } from './entity-id.js';
import { dedupeReplaceable } from './nostr-events.js';
import { planRelayPush } from './relay-sync-push.js';

function graphSummary(entities, claims, articles, journal, url) {
    const missing = new Set(), affected = new Set(), urls = new Set(), references = new Set();
    const byUrl = new Map();
    for (const e of Object.values(entities)) if (e.keypair?.pubkey) references.add(e.keypair.pubkey);
    for (const c of Object.values(claims)) {
        function check(id, role) {
            const root = claimEntityId(id, entities, c.id, c.source_url, role);
            if (entityForSource(entities[root], c.source_url)?.keypair?.pubkey) return;
            const edge = JSON.stringify([root, c.source_url, role]);
            missing.add(edge);
            affected.add(c.id);
            urls.add(c.source_url);
            if (!byUrl.has(c.source_url)) byUrl.set(c.source_url, new Set());
            byUrl.get(c.source_url).add(edge);
        }
        for (const id of c.about || []) check(id, 'about');
        if (/^entity_/.test(c.source)) check(c.source, 'source');
    }
    const tag = (e, key) => e.tags.find(t => t[0] === key)?.[1];
    const relations = dedupeReplaceable(journal.filter(r => r.kind === 32125).map(r => r.event));
    const unmatched = relations.filter(e => !references.has(tag(e, 'p')));
    const subjects = Object.values(entities);
    const aliasesHeld = subjects.filter(e => e.canonical_id && e.keypair && !e.foreign_pubkey &&
        !entities[canonicalIdOf(e.id, entities)]?.keypair).map(e => e.name);
    const article = url && articles.find(a => a.url === url);
    return {
        aliasesHeld,
        missingEdges: missing.size, affectedClaims: affected.size, affectedUrls: urls.size,
        signedRelationships: relations.length, unmatchedRelationships: unmatched.length,
        unmatchedSubjects: new Set(unmatched.map(e => tag(e, 'p'))).size,
        ...(article && { article: {
            claims: Object.values(claims).filter(c => c.source_url === url).length,
            repaired: (article.article?.entities || []).filter(r => entities[r.entity_id]?.referenceRecovery).length,
            missingEdges: byUrl.get(url)?.size || 0,
            signedRelationships: relations.filter(e => tag(e, 'r') === url).length,
            unmatchedRelationships: unmatched.filter(e => tag(e, 'r') === url).length
        } })
    };
}

export async function referenceReport({ active, articles, rows, article, entityCount }) {
    const plan = await planRelayPush({ targetRelays: await Storage.relays.getWriteUrls(),
        activePubkey: active, includeHistorical: false, targetProbeComplete: false, skipConfirmedOnTarget: true });
    const { preJournal, unpublished, verbatim } = plan.itemsByBucket;
    const candidates = [...preJournal, ...unpublished].filter(x => x.model === 'entity');
    const modeled = await EntityModel.getAll();
    const byId = new Map(rows.map(r => [r.eventId, r.event]));
    const due = { otherAuthor: 0, changed: 0, legacyProfiles: 0, new: 0 };
    for (const item of candidates) {
        if (item.prepared.event.pubkey !== active || EntityModel.isForeign(item.record)) throw new Error('Unexpected entity signer');
        const prev = byId.get(item.record.publishedEventId);
        if (prev?.kind === 30071) due[prev.pubkey === active ? 'changed' : 'otherAuthor']++;
        else if (item.record.publishedProfileEventId || prev?.kind === 0) due.legacyProfiles++;
        else due.new++;
    }
    if (Object.keys(modeled).length !== entityCount || candidates.length !== plan.subjectCounts.due) {
        throw new Error('Incomplete entity plan');
    }
    return {
        sharing: await Storage.getStrict('xray:sharing-profile'), subjects: plan.subjectCounts, due,
        previouslyPublished: plan.counts.preJournalByModel, unpublished: plan.counts.unpublishedByModel,
        replay: verbatim.length, graph: graphSummary(modeled, await Storage.getStrict('article_claims', {}), articles, rows, article)
    };
}
