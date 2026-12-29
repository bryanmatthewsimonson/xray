import { chooseLink } from './claim-choice.js';
import { ClaimModel, generateClaimId, parseClaimEvent } from '../shared/claim-model.js';
import { EntityModel } from '../shared/entity-model.js';
import { EvidenceLinker } from '../shared/evidence-linker.js';
import { FollowModel } from '../shared/follow-model.js';
import { loadDismissals } from '../shared/incorporation.js';
import { parseFeedEvent } from '../shared/entity-feed.js';
import { TruthAdjudicationModel, VerdictModel } from '../shared/truth-adjudication-model.js';
import { circleClaims, circleJudgments } from '../shared/context/circle-index.js';
import { shortNpub } from '../shared/researcher.js';
import { suggestClaims } from '../library/claim-suggestions.js';
import { Utils } from '../shared/utils.js';

// Counts describe records about this candidate. Never grade the draft.
async function addContext(hits, authors, dismissed) {
    const [props, verdicts, links] = await Promise.all([
        TruthAdjudicationModel.list(), VerdictModel.list(), EvidenceLinker.getAll()
    ]);
    await Promise.all(hits.map(async hit => {
        const id = hit.item.claimId;
        const propIds = new Set(props.filter(p => p.claim_id === id).map(p => p.id));
        let rulings = verdicts.filter(v => propIds.has(v.proposition_id) && !v.superseded_by).length;
        let conflicts = Object.values(links).filter(l => l.relationship === 'contradicts'
            && [l.source_claim_id, l.target_claim_id].includes(id)).length;
        if (hit.signer) for (const event of await circleJudgments(id, authors, dismissed)) {
            const row = parseFeedEvent(event)?.parsed;
            if (row?.claimCoord === id) rulings++;
            if (row?.relationship === 'contradicts' && [row.source.coord, row.target.coord].includes(id)) conflicts++;
        }
        if (rulings) hit.reason.push(rulings + (rulings === 1 ? ' verdict' : ' verdicts'));
        if (conflicts) hit.reason.push(conflicts + (conflicts === 1 ? ' contradiction' : ' contradictions'));
    }));
}

// Search only local stores. Keep the full foreign coordinate as the link
// target, even when two researchers used the same d tag.
export async function findRelatedClaims(fields) {
    const [claims, entities, follows, dismissed] = await Promise.all([
        ClaimModel.getAll(), EntityModel.getAll(), FollowModel.getSet({ scope: 'global' }), loadDismissals()
    ]);
    const authors = new Set(follows.map(f => f.pubkey));
    const url = Utils.normalizeUrl(fields.source_url);
    const claimId = await generateClaimId(fields.source_url, fields.text);
    if (claims[claimId]) return [];
    const subjects = claim => (claim.about || []).flatMap(id => {
        const entity = entities[id];
        if (!entity || entity.type === 'case') return [];
        return [entity.keypair?.pubkey || id, ...(entity.external_ids || [])];
    });
    const draft = { ...fields, draft: true, url, claimId, subjects: [...subjects(fields), ...(fields.aboutKeys || [])], hash: fields.article_hash };
    const rows = Object.values(claims).map(c => ({
        item: { ...c, claimId: c.id, subjects: subjects(c) }, entry: { url: c.source_url, articleHash: c.article_hash }
    }));
    for (const ev of await circleClaims([...authors]).catch(() => [])) {
        if (!ev.tags?.every(t => Array.isArray(t) && t.every(v => typeof v === 'string'))
            || ev.tags.filter(t => t[0] === 'd' && t[1]).length !== 1) continue;
        const c = parseClaimEvent(ev);
        const ref = '30040:' + ev.pubkey + ':' + c.id;
        if (dismissed[ref]) continue;
        const keys = ev.tags.filter(t => t[0] === 'p' && t[3] === 'about').map(t => t[1]);
        rows.push({ item: { ...c, claimId: ref, subjects: keys }, entry: { url: c.url }, signer: ev.pubkey });
    }
    const candidates = rows.filter(r => r.entry.url && Utils.normalizeUrl(r.entry.url) !== url && r.item.text);
    const hits = await suggestClaims(draft, candidates, []);
    const choices = hits.filter(h => h.topical && !h.linked).slice(0, 3).map(({ item, entry, reason, signer }) => ({
        item: { claimId: item.claimId, text: item.text }, entry: { url: entry.url }, reason, signer,
        byline: signer && shortNpub(signer)
    }));
    if (choices.length) await addContext(choices, authors, dismissed).catch(() => {});
    return choices;
}

// An unavailable optional index must never stop a capture or review.
export async function createReviewedClaim(fields, choose = chooseLink, warn = msg => alert(msg)) {
    const hits = await findRelatedClaims(fields).catch(() => []);
    const link = hits.length ? await choose(fields, hits) : null;
    const claim = await ClaimModel.create(fields);
    const target = hits.find(h => h.item.claimId === link?.target_claim_id);
    if (link && !target) warn('Claim saved. The related claim is no longer available.');
    if (target && ['duplicates', 'contradicts'].includes(link.relationship)) {
        try {
            await EvidenceLinker.create({ relationship: link.relationship, source_claim_id: claim.id,
                target_claim_id: target.item.claimId, target_snapshot: target.signer
                    ? { url: target.entry.url, text: target.item.text, author_pubkey: target.signer } : null });
        } catch (error) {
            const message = 'Claim saved. Could not save the relationship. ' + error.message;
            warn(message);
        }
    }
    return claim;
}
