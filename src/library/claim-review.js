import { action, dialog, el } from './dom.js';
import { ClaimModel, generateClaimId, parseClaimEvent } from '../shared/claim-model.js';
import { buildClaimCoord, parseClaimCoord, makeClaimRefCanonicalizer } from '../shared/claim-ref.js';
import { openAssessModal, assessmentsByCanonicalRef } from '../shared/assess-modal.js';
import { openAdjudicateModal, adjudicationsByClaimId, adjudicationBadgeData } from '../shared/adjudicate-modal.js';
import { STANCE_LABELS } from '../shared/assessment-taxonomy.js';
import { Storage } from '../shared/storage.js';

const stale = () => new Error('This claim has changed. Reopen the article before reviewing it.');

// The case view includes only judgments on the quoted member claims.
// Keep these out of synthesis requests and the model cache fingerprint.
export async function caseJudgments(claims) {
    const [assessments, rulings, canon] = await Promise.all([
        assessmentsByCanonicalRef(), adjudicationsByClaimId(), makeClaimRefCanonicalizer()
    ]);
    const index = new Map();
    for (const { id } of claims) {
        const key = canon(id);
        const assessment = assessments.get(key), entry = rulings.get(key);
        const updates = [];
        if (assessment) updates.push({ label: STANCE_LABELS[assessment.stance] || 'Assessed', at: assessment.updated * 1000 });
        if (entry) {
            const { propositions, activeVerdictByPropId } = entry;
            const badges = adjudicationBadgeData(propositions, activeVerdictByPropId);
            badges.forEach((badge, i) => {
                const verdict = activeVerdictByPropId.get(badge.propositionId);
                updates.push({ label: badge.stateLabel || badge.classLabel, at: (verdict || propositions[i]).updated * 1000 });
            });
        }
        if (updates.length) index.set(id, updates);
    }
    return index;
}

// A published-only assessment keeps the precise address and snapshots
// from the signed claim, including its original (unnormalized) URL.
export function publishedReference(item, events) {
    const event = events.find(e => e.kind === 30040 && e.id === item.eventId);
    if (!event || item.otherEdition) throw stale();
    const parsed = parseClaimEvent(event);
    const coord = buildClaimCoord(event.pubkey, parsed.id);
    if (coord !== item.claimId || parsed.text !== item.text || !parsed.url ||
        (item.hash && parsed.articleHash && item.hash !== parsed.articleHash)) throw stale();
    const about = event.tags.filter(t => t[0] === 'p' && ['about', 'subject', 'object'].includes(t[3])).map(t => t[1]);
    return { parsed, ref: { coord, url: parsed.url, text: parsed.text, event_id: event.id, about_pubkeys: about } };
}

async function checkClaim(id, item) {
    const claim = await ClaimModel.get(id);
    if (!claim || claim.text !== item.text || (claim.article_hash && item.hash && claim.article_hash !== item.hash)
        || (claim.quote && claim.quote !== item.quote)) throw stale();
    return claim;
}

function confirmCopy(item) {
    const host = dialog('Use this published claim locally?');
    return new Promise(resolve => {
        let copy = false;
        host.addEventListener('close', () => resolve(copy), { once: true });
        host.append(el('blockquote', '', item.text),
            el('p', '', 'Adjudication needs a local claim. X-Ray will retain this signed claim’s text, source and citation even if you cancel the ruling. Nothing will be published.'),
            action('Add claim and continue', () => { copy = true; host.close(); }, 'primary'));
    });
}

export async function localizePublishedClaim(item, events, confirm = confirmCopy) {
    const { parsed, ref } = publishedReference(item, events);
    const id = await generateClaimId(parsed.url, parsed.text);
    // Never silently remap a legacy d-tag or stamp a colliding draft.
    if (parsed.id !== id || await ClaimModel.get(id)) {
        throw new Error('Cannot bind this publication to a unique local claim. Check its original edition and sync status.');
    }
    if (!await confirm(item)) return null;
    const copy = async () => {
        if (await ClaimModel.get(id)) throw stale();
        const claim = await ClaimModel.create({ text: parsed.text, source_url: parsed.url, source: parsed.source,
            is_key: parsed.isKey, article_hash: parsed.articleHash || null, quote: parsed.quote, anchor: parsed.anchor });
        if (claim.id !== id) throw stale();
        const saved = await ClaimModel.markPublished(id, ref.event_id, parsed.pubkey);
        if (!saved || saved.publishedEventId !== ref.event_id) throw stale();
        return checkClaim(id, item);
    };
    return navigator.locks ? navigator.locks.request('xray.library.claim.' + id, copy) : copy();
}

export async function reviewClaim(mode, item, events, body) {
    if (!body.isConnected || item.kind !== 'Claim' || item.otherEdition) throw stale();
    const remote = parseClaimCoord(item.claimId);
    let claim = remote ? null : await checkClaim(item.claimId, item);
    if (mode === 'assess') {
        const claimRef = claim ? { claim_id: claim.id } : publishedReference(item, events).ref;
        return openAssessModal({ doc: body.ownerDocument, claimRef, claimText: item.text, anchorContext: { container: body } });
    }
    if (!claim) claim = await localizePublishedClaim(item, events);
    if (!claim || !body.isConnected) return null;
    const relays = await Storage.relays.getReadUrls();
    return openAdjudicateModal({ doc: body.ownerDocument, claimId: claim.id, claimText: claim.text, claimPubkey: claim.publishedPubkey || null, relays });
}
