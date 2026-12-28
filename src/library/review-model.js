// The Library reviews the operator's own captures and confirmed publications.
// Assemble these locally. Opening a source never queries relays for its URL.
import { getArticle } from '../shared/archive-cache.js';
import { getArticleExtraction, runsByArticleHash } from '../shared/audit/audit-cache.js';
import { buildPageContext } from '../shared/context/projection.js';
import { canonicalUrlCandidates } from '../shared/context/anchor-resolve.js';
import { loadAliasMap, resolveWithMap } from '../shared/url-aliases.js';
import { ClaimModel, exactFromAnchor, pageFromAnchor, timeRangeFromAnchor } from '../shared/claim-model.js';
import { QuestionModel } from '../shared/question-model.js';
import { QuoteModel } from '../shared/quote-model.js';
import { parseQuestionEvent, parseQuoteEvent } from '../shared/atom-builders.js';
import { AssessmentModel } from '../shared/assessment-model.js';
import { EvidenceLinker, EVIDENCE_RELATIONSHIP_LABELS } from '../shared/evidence-linker.js';
import { STANCE_LABELS, isSymmetricRelationship } from '../shared/assessment-taxonomy.js';
import { Storage } from '../shared/storage.js';
import { speakerNames } from './speakers.js';
import { claimContext } from '../shared/claim-candidates.js';
import { claimPublishedPubkeys, parseClaimCoord } from '../shared/claim-ref.js';
import { PROPOSITION_CLASS_LABELS, STANDARD_OF_PROOF_LABELS, VERDICT_STATE_LABELS, isTruthAdjudicable } from '../shared/truth-taxonomy.js';

const time = sec => Math.floor(sec / 60) + ':' + String(Math.floor(sec % 60)).padStart(2, '0');
export function location(anchor) {
    const range = timeRangeFromAnchor(anchor);
    const page = pageFromAnchor(anchor);
    return range ? time(range.startSec) + '–' + time(range.endSec) : page ? 'Page ' + page : '';
}
const clean = value => typeof value === 'string' ? value.replaceAll('_', ' ') : '';
const tag = (event, key) => event.tags?.find(t => t[0] === key)?.[1] || '';

export function commentRows(article, events) {
    const group = article?.youtube?.comments || article?.comments;
    const list = group?.tree || group;
    const result = new Map();
    const pending = Array.isArray(list) ? list.map(node => ({ node })).reverse() : [];
    while (pending.length) {
        const { node, parent } = pending.pop();
        if (!node) continue;
        const speaker = node.author?.name || node.author?.handle || node.authorName ||
            (typeof node.author === 'string' ? node.author : '');
        const text = node.body || node.text;
        const id = node.id || node.commentId || 'row-' + result.size;
        if (text && !node.deleted) result.set(String(id), {
            id: 'comment:' + id, kind: 'Comment', text, speaker, location: node.dateText,
            details: parent ? ['Reply to ' + parent] : []
        });
        const children = Array.isArray(node.children) ? node.children : [];
        const replies = Array.isArray(node.replies) ? node.replies : [];
        for (const reply of [...children, ...replies].reverse()) {
            pending.push({ node: reply, parent: speaker || 'another commenter' });
        }
    }
    for (const e of events) {
        const id = tag(e, 'd') || e.id;
        if (!result.has(id)) result.set(id, {
            id: 'comment:' + id, kind: 'Comment', text: tag(e, 'comment-text') || e.content,
            speaker: tag(e, 'comment-author'), details: tag(e, 'reply-to') ? ['Reply'] : []
        });
    }
    return [...result.values()];
}

function judgments(d) {
    const lines = [];
    for (const a of d.assessments || []) {
        const labels = (a.labels || []).map(l => [l.label, l.note].filter(Boolean).join(' · '));
        lines.push(['Assessment', STANCE_LABELS[a.stance], ...labels, a.rationale].filter(Boolean).join(' · '));
    }
    for (const v of d.verdicts || []) {
        const standard = v.standard_of_proof || v.standardOfProof || v.standard;
        lines.push(['Verdict', PROPOSITION_CLASS_LABELS[v.proposition_class], VERDICT_STATE_LABELS[v.verdict] || v.verdict,
            STANDARD_OF_PROOF_LABELS[standard] || standard, v.rationale].filter(Boolean).join(' · '));
        if (Array.isArray(v.caveats) && v.caveats.length) lines.push('Caveats · ' + v.caveats.join(' · '));
    }
    for (const p of d.premiseAlerts || []) lines.push(p.label);
    for (const link of d.links || []) {
        const verb = EVIDENCE_RELATIONSHIP_LABELS[link.relationship] || link.relationship;
        const other = link.counterpart?.text || 'Claim unavailable';
        lines.push([isSymmetricRelationship(link.relationship) ? verb + ' · ' + other
            : link.direction === 'incoming' ? other + ' → ' + verb.toLowerCase() + ' this claim'
            : verb + ' → ' + other, link.counterpart?.url, link.note].filter(Boolean).join(' · '));
    }
    return [...new Set(lines)];
}

export function reviewRows(entry, {
    claims = {}, entities = {}, assessments = {}, links = {}, quotes = [], questions = [],
    events = [], aliases = {}, article, extraction, findings = {}, propositions = {}, verdicts = {}
}) {
    const roots = url => canonicalUrlCandidates(url).map(u => resolveWithMap(aliases, u));
    const urls = new Set([...canonicalUrlCandidates(entry.url), ...roots(entry.url)]);
    const matches = url => roots(url).some(u => urls.has(u));
    const forPage = r => matches(r.source_url) || !!(entry.articleHash && entry.articleHash === r.article_hash);
    const localClaims = Object.values(claims).filter(forPage);
    // An assessment made on a signed event may predate a local copy.
    const localRef = record => {
        const ref = record.claim_ref?.claim_id || record.claim_ref?.coord || record.claim_id;
        const coord = parseClaimCoord(ref);
        return coord && claimPublishedPubkeys(claims[coord.d]).includes(coord.pubkey) ? coord.d : ref;
    };
    const byClaim = new Map();
    for (const prop of Object.values(propositions)) {
        if (!byClaim.has(prop.claim_id)) byClaim.set(prop.claim_id, []);
        byClaim.get(prop.claim_id).push(prop);
    }
    const byProposition = {};
    for (const v of Object.values(verdicts)) (byProposition[v.proposition_id] ||= []).push(v);
    const projection = buildPageContext(entry.url, {
        aliasUrls: [...urls, ...Object.keys(aliases).filter(matches)],
        local: {
            article, articleHash: entry.articleHash, claims: localClaims, allClaimsById: claims, entities,
            assessments: Object.values(assessments).map(a => ({
                ...a, claim_id: localRef(a)
            })),
            links: Object.values(links), findings: Object.values(findings), propositions,
            verdicts: { byProposition }, extraction
        },
        // Input is already fenced by the Library's owned publishing keys.
        foreign: { networkEvents: events.filter(e => [30023, 30040, 30054, 30055, 30062, 30063, 30070].includes(e.kind)) },
        selfPubkeys: [...new Set(events.map(e => e.pubkey))]
    });
    const name = id => entities[id]?.name || id;
    const rows = [];
    const tagged = new Set();
    for (const item of projection.items) {
        const d = item.detail;
        if (!d) continue;
        const claim = item.id.startsWith('claim:') ? claims[item.id.slice(6)] : null;
        const anchor = item.anchor;
        const about = (claim?.about || []).map(name);
        about.forEach(n => tagged.add(n));
        const kind = { claim: 'Claim', finding: 'Finding', extraction: 'Extraction' }[item.kind];
        if (!kind) continue;
        const props = byClaim.get(claim?.id) || [];
        const pending = props.filter(p => !byProposition[p.id]?.some(v => !v.superseded_by));
        rows.push({
            id: item.id, kind, claimId: claim?.id || item.coord, eventId: item.eventId,
            assessedLocally: d.assessments?.some(a => a.claim_ref && a.ring === 'mine'),
            hasRuling: props.length > pending.length,
            ...(claim && claimContext(claim, entities)),
            key: d.is_key, text: d.text || clean(d.maneuver) || item.quote,
            quote: item.quote || exactFromAnchor(anchor), anchor, speaker: name(d.source), location: location(anchor),
            hash: claim?.article_hash || item.articleHash, details: [
                about.length && 'About ' + about.join(', '), item.reviewState, d.basis, d.note,
                d.counter_note && 'Counterpoint · ' + d.counter_note,
                d.model_note && 'Model suggestion · ' + d.model_note, ...judgments(d),
                ...pending.map(p => [PROPOSITION_CLASS_LABELS[p.proposition_class],
                    isTruthAdjudicable(p) ? 'Awaiting ruling' : 'Outside factual adjudication',
                    p.resolution_criteria?.criteria].filter(Boolean).join(' · '))
            ].filter(Boolean)
        });
    }
    rows.sort((a, b) => Number(!!b.key) - Number(!!a.key));
    const atoms = new Map();
    for (const atom of [...quotes, ...questions]) {
        if (forPage(atom)) atoms.set(atom.id, atom);
    }
    for (const e of events) {
        const atom = e.kind === 30072 ? parseQuestionEvent(e) : e.kind === 30073 ? parseQuoteEvent(e) : null;
        if (atom && !atoms.has(atom.id) && forPage(atom)) atoms.set(atom.id, atom);
    }
    for (const a of atoms.values()) {
        const kind = a.canonical_question ? 'Question' : 'Quote';
        rows.push({
            id: kind + ':' + a.id, kind, text: a.canonical_question || a.verbatim,
            quote: a.verbatim, anchor: a.anchor, hash: a.article_hash, speaker: a.speaker || a.asked_by,
            location: location(a.anchor), details: [
                a.cited_by && 'Cited by ' + a.cited_by, a.context_note, a.normalized_summary,
                a.directed_to && 'To ' + a.directed_to, clean(a.answer_status), a.in_source_answer
            ].filter(Boolean)
        });
    }
    for (const e of article?.entities || []) {
        const text = e.name || entities[e.entity_id]?.name;
        if (!text || tagged.has(text)) continue;
        tagged.add(text);
        rows.push({ id: 'entity:' + e.entity_id, kind: 'Entity', text, quote: e.context, details: [e.type].filter(Boolean) });
    }
    for (const r of projection.pageContext.responses) rows.push({
        id: r.coord, kind: 'Response', text: r.title || r.url, details: [r.relationships.join(', '), r.url].filter(Boolean)
    });
    rows.push(...commentRows(article, events.filter(e => e.kind === 30041 && matches(tag(e, 'r')))));
    return rows.map(r => ({
        ...r, otherEdition: !!(r.hash && entry.articleHash && r.hash !== entry.articleHash)
    }));
}

export async function loadReview(entry, events) {
    const [record, aliases, claims, entities, assessments, links, quotes, questions, extraction,
        findings, propositions, verdicts, audits] = await Promise.all([
        entry.url ? getArticle(entry.url) : null, loadAliasMap(), ClaimModel.getAll(), Storage.get('entities', {}),
        AssessmentModel.getAll(), EvidenceLinker.getAll(), QuoteModel.list(), QuestionModel.list(),
        entry.articleHash ? getArticleExtraction(entry.articleHash) : null, Storage.get('behavioral_findings', {}),
        Storage.get('adjudicable_propositions', {}), Storage.get('adjudicated_verdicts', {}),
        entry.articleHash ? runsByArticleHash(entry.articleHash) : []
    ]);
    // Do not borrow inline tags or comments from a different local draft.
    const same = entry.articleHash ? record?.articleHash === entry.articleHash : entry.local && !record?.articleHash;
    const records = reviewRows(entry, { claims, entities, assessments, links, quotes, questions, events, aliases,
        article: same ? record?.article : null, extraction, findings, propositions, verdicts });
    const article = same ? record?.article : null;
    return { records, audits, speakers: speakerNames(article, entry.event, entities), timeMap: article?.timeMap };
}
