// Plan in memory. Only the exact unsigned Nostr fields cross the worker
// boundary. Never stage private reasoning in the Reader's publish queues.
import { Crypto } from '../shared/crypto.js';
import { EventBuilder } from '../shared/event-builder.js';
import { getArticle } from '../shared/archive-cache.js';
import { ClaimModel, generateClaimId, parseClaimEvent, exactFromAnchor, timeRangeFromAnchor, pageFromAnchor } from '../shared/claim-model.js';
import { buildClaimCoord, parseClaimCoord } from '../shared/claim-ref.js';
import { EntityModel } from '../shared/entity-model.js';
import { EvidenceLinker, EVIDENCE_RELATIONSHIPS } from '../shared/evidence-linker.js';
import { buildClaimRelationshipEvent } from '../shared/metadata/builders.js';
import { loadFlags } from '../shared/metadata/feature-flags.js';
import { normalize } from '../shared/metadata/url-normalizer.js';
import { dedupeReplaceable, replaceableKey } from '../shared/nostr-events.js';
import { listAll } from '../shared/event-journal.js';
import { Storage } from '../shared/storage.js';
import { currentSigningIdentity, ask } from './publications.js';
import { workKey } from './claim-picker.js';

const tag = (event, name) => event.tags.find(t => t[0] === name)?.[1] || '';
const stale = () => new Error('The source or claim has changed. Choose the claim again from the current edition.');
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const clock = () => Math.floor(Date.now() / 1000);

async function capture(pin) {
    if (!pin.local) return null;
    const record = await getArticle(pin.url);
    if (!record?.article || !pin.hash || record.articleHash !== pin.hash) throw stale();
    return record;
}

async function endpoint(pin, assertion, { pubkey, claims, entities, latest, now }) {
    const manual = ['Passage', 'Quote'].includes(pin.kind);
    const text = (manual ? assertion : pin.text)?.trim();
    if (!text || text.length > 2000 || (!manual && (pin.kind !== 'Claim' || !pin.claimId))) {
        throw new Error('Choose two claims or write a claim for each passage.');
    }
    const ref = manual ? null : parseClaimCoord(pin.claimId);
    const id = manual ? await generateClaimId(pin.url, text) : ref?.d || pin.claimId;
    const local = !ref && claims[id];
    const owner = ref?.pubkey || (local?.publishedEventId && local.publishedPubkey) || pubkey;
    // Local links use the same canonical refs as the Reader and require
    // neither a signer nor a relay. An assessed claim can be a snapshot.
    if (!pubkey && ref) return { ref: pin.claimId };
    const coord = pubkey && buildClaimCoord(owner, id);
    const existing = coord && latest.get(coord);
    if (existing) {
        const parsed = parseClaimEvent(existing);
        if (pin.eventId && existing.id !== pin.eventId) throw stale();
        if (pin.assessed) {
            if (normalize(parsed.url) !== normalize(pin.url) || text !== parsed.text) throw stale();
        } else checkClaim(pin, parsed, text);
        return { coord, event: existing, id: existing.id, reuse: true };
    }
    if (ref || (pubkey && local?.publishedEventId)) {
        throw new Error('This claim was published before. Refresh the Library to retrieve the original signed claim.');
    }
    if (!local && !manual) throw stale();
    if (pin.quote?.length > 4000) throw new Error('Select a shorter passage of up to 4,000 characters.');
    // A fresh passage publishes the chosen words and locators only. The
    // surrounding text used for local disambiguation stays in the draft.
    const anchor = (pin.anchor || []).flatMap(s => s?.type === 'TextQuoteSelector'
        ? [{ type: s.type, exact: pin.quote }] : s?.type === 'FragmentSelector' ? [s] : []);
    const claim = local || {
        id, text, source_url: pin.url, source: pin.speaker || null, quote: pin.quote,
        anchor: anchor.length ? anchor : null, article_hash: pin.hash, created: now
    };
    const event = EventBuilder.buildClaimEvent(claim, claim.source_url, pin.title, pubkey, entities);
    event.created_at = now;
    checkClaim(pin, parseClaimEvent(event), text);
    if (!pubkey) return { ref: id, create: !local && claim };
    return { coord, event, claim, id: await Crypto.getEventHash(event) };
}

function checkClaim(pin, parsed, text) {
    const quote = parsed.quote || exactFromAnchor(parsed.anchor) || '';
    if (text !== parsed.text || normalize(parsed.url) !== normalize(pin.url) ||
        (pin.hash && parsed.articleHash && pin.hash !== parsed.articleHash) ||
        pageFromAnchor(pin.anchor) !== pageFromAnchor(parsed.anchor) ||
        ((pin.quote || '') !== quote && !(pin.kind === 'Claim' && !quote && pin.quote === text)) ||
        !same(timeRangeFromAnchor(pin.anchor), timeRangeFromAnchor(parsed.anchor))) throw stale();
}

function validatePair(a, b, relationship) {
    if (!EVIDENCE_RELATIONSHIPS.includes(relationship) || ![a, b].every(p =>
        p?.url && (p.kind === 'Claim' ? p.claimId && p.text : ['Passage', 'Quote'].includes(p.kind) && p.quote))) {
        throw new Error('Choose a relationship between two claims.');
    }
    if (workKey(a.url) === workKey(b.url)) throw new Error('Choose claims from different sources.');
}

const snapshot = (pin, assertions) => ({
    text: pin.kind === 'Claim' ? pin.text : assertions[pin.id].trim(), url: pin.url
});

export async function linkLocally({ a, b, assertions, relationship }) {
    validatePair(a, b, relationship);
    await Promise.all([capture(a), capture(b)]);
    const claims = await ClaimModel.getAll();
    const parts = await Promise.all([a, b].map(pin =>
        endpoint(pin, assertions?.[pin.id], { claims, now: clock() })));
    // Validate both sides before promoting anything into X-Ray's ordinary
    // claim stores. ClaimModel.create performs a whole-map update, in order.
    for (const part of parts) {
        if (part.create) await ClaimModel.create(part.create);
    }
    return EvidenceLinker.create({
        source_claim_id: parts[0].ref, target_claim_id: parts[1].ref, relationship,
        source_snapshot: snapshot(a, assertions), target_snapshot: snapshot(b, assertions)
    });
}

export async function prepareConnection({ a, b, assertions, relationship }, events, now = clock()) {
    validatePair(a, b, relationship);
    const [{ pubkey, method }, relays, reads, flags, journal] = await Promise.all([
        currentSigningIdentity(), Storage.relays.getWriteUrls(), Storage.relays.getReadUrls(), loadFlags(), listAll()
    ]);
    await Promise.all([capture(a), capture(b)]);
    const confirmed = journal.filter(row => row.relays?.some(r => r.success && !r.assumed)).map(row => row.event);
    const latest = new Map(dedupeReplaceable([...events, ...confirmed]).map(e => [replaceableKey(e), e]));
    // The Reader can cite a previously assessed foreign claim offline.
    // At public review, retrieve the exact signed claim (never by article
    // URL) so the researcher sees the original attribution and evidence.
    for (const pin of [a, b]) {
        if (!pin.assessed || latest.has(pin.claimId) || !flags.assessmentPublishing) continue;
        const ref = parseClaimCoord(pin.claimId);
        if (!ref) throw stale();
        const result = await lookup(reads, { kinds: [ref.kind], authors: [ref.pubkey], '#d': [ref.d] }, ask);
        const event = dedupeReplaceable(result.events).find(e => replaceableKey(e) === pin.claimId);
        if (event) latest.set(pin.claimId, event);
    }
    const byId = new Map([...latest.values()].map(e => [e.id, e]));
    for (const pin of [a, b]) {
        if (pin.local || pin.claimOnly) continue;
        const e = byId.get(pin.sourceId);
        if (!e || tag(e, 'x') !== pin.hash || tag(e, 'r') !== pin.url) throw stale();
    }
    if (!pubkey) throw new Error('Choose a Local or NSecBunker identity in Settings → Signing. NIP-07 requires a captured browser tab.');
    if (!relays.length || !reads.length) throw new Error('Enable reading and writing in Settings → Relays so X-Ray can check these publications.');
    const plan = { pubkey, method, relays, reads, now, storeFirst: flags.storeFirstPublish, steps: [] };
    const context = { pubkey, latest, now };
    if (!flags.assessmentPublishing) plan.blocked = 'Enable “Publish assessments & claim links to relays” in Settings → Advanced. This also enables the Reader’s batch publication of judgments.';
    const [claims, entities] = await Promise.all([ClaimModel.getAll(), EntityModel.getAll()]);
    const [left, right] = await Promise.all([a, b].map(pin =>
        endpoint(pin, assertions?.[pin.id], { ...context, claims, entities })));
    const { event, dTag } = await buildClaimRelationshipEvent({
        sourceCoord: left.coord, targetCoord: right.coord, relationship, createdAt: now,
        sourceUrl: tag(left.event, 'r'), targetUrl: tag(right.event, 'r'),
        sourceEventId: left.id, targetEventId: right.id
    });
    if (latest.has('30055:' + pubkey + ':' + dTag)) throw new Error('This connection is already published.');
    plan.steps.push(left, right, { event: { ...event, pubkey } });
    if (plan.storeFirst && plan.steps.some(step => !step.reuse && journal.some(row =>
        row.flush?.state === 'pending' && row.address === replaceableKey(step.event)))) {
        throw new Error('An earlier version is awaiting relay confirmation in the outbox. Refresh after it is confirmed.');
    }
    return plan;
}

async function remember(step, plan, id) {
    const { event, claim } = step;
    if (claim) {
        const local = await ClaimModel.create(claim);
        if (local.id !== claim.id || local.text !== claim.text || (local.quote || '') !== (claim.quote || '') ||
            !same(local.anchor, claim.anchor) || (local.source || '') !== (claim.source || '')) throw stale();
        return ClaimModel.markPublished(local.id, id, plan.pubkey);
    }
    const [a, b] = plan.steps;
    const link = await EvidenceLinker.create({
        source_claim_id: a.coord, target_claim_id: b.coord,
        source_snapshot: parseClaimEvent(a.event), target_snapshot: parseClaimEvent(b.event),
        relationship: tag(event, 'relationship'), note: event.content
    });
    if (!link.note && event.content && !link.publishedEventId) {
        await EvidenceLinker.update(link.id, { note: event.content });
    } else if ((link.note || '') !== event.content) {
        throw new Error('A local connection has a different explanation.');
    }
    return EvidenceLinker.markPublished(link.id, id);
}

async function lookup(reads, filter, query) {
    const results = await Promise.allSettled(reads.map(relay => query(relay, filter)));
    const pages = results.filter(r => r.status === 'fulfilled').map(r => r.value);
    return { events: pages.flatMap(p => p.events), complete: pages.some(p => p.complete) };
}

export async function publishConnection(plan, publicText, {
    progress, query = ask, send = message => chrome.runtime.sendMessage(message)
}) {
    if (plan.blocked) throw new Error(plan.blocked);
    if (plan.steps.map(s => s.event.kind).join() !== '30040,30040,30055') throw new Error('Expected a claim pair.');
    const { steps, method, relays, reads, storeFirst } = plan;
    const before = await lookup(reads, {
        authors: [...new Set(steps.map(s => s.event.pubkey))],
        kinds: [...new Set(steps.map(s => s.event.kind))], '#d': steps.map(s => tag(s.event, 'd'))
    }, query);
    if (!before.complete) throw new Error('Could not check for newer publications. Check your read relays and retry.');
    const recent = dedupeReplaceable(before.events);
    for (const step of steps) {
        const current = recent.find(e => replaceableKey(e) === replaceableKey(step.event));
        if (step.reuse && current?.id !== step.id) {
            throw new Error('A published claim is unavailable or has changed. Refresh the Library and check your read relays.');
        }
        if (!step.reuse && current) throw new Error('An event already exists at this address. Refresh the Library before publishing.');
    }

    const confirmed = [], warnings = [];
    for (const [index, step] of steps.entries()) {
        if (step.reuse) {
            confirmed.push(step.id);
            progress(index, 'Already published');
            continue;
        }
        if (step.event.kind === 30055) {
            progress(index, 'Checking both claims…');
            const found = await lookup(reads, { ids: confirmed }, query);
            if (!confirmed.every(id => found.events.some(e => e.id === id))) {
                throw new Error('Could not retrieve both signed claims. The link was held back. Check read relays and retry.');
            }
        }
        const event = step.event.kind === 30055 ? { ...step.event, content: publicText } : step.event;
        const id = await Crypto.getEventHash(event);
        if (step.id && step.id !== id) throw stale();
        progress(index, 'Signing and sending…');
        const result = await send({ type: 'xray:library:publish', id, event, method, relays, storeFirst });
        if (!result?.ok) throw new Error(result?.error || 'Signing or publication failed.');
        if (!result.confirmedOk) {
            progress(index, storeFirst && result.journaled ? 'Queued · awaiting confirmation' : 'No confirmation');
            throw new Error('No relay confirmed this event. Later steps were held back.');
        }
        confirmed.push(id);
        progress(index, 'Confirmed · ' + result.results.results.filter(r => r.success && !r.assumed).length + '/' + relays.length + ' relays');
        if (!result.journaled) warnings.push('Could not save the local publish receipt.');
        try { await remember({ ...step, event }, plan, id); }
        catch (err) { warnings.push('Local copy needs attention. ' + err.message); }
    }
    const after = await lookup(reads, { ids: confirmed }, query);
    const verified = confirmed.every(id => after.events.some(e => e.id === id));
    return { verified, warnings };
}
