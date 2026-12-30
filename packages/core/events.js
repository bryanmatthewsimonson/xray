import { createEventBuilder } from '../../src/shared/event-builder.js';
import { makeAccountRecord, normalizeAuthor } from '../../src/shared/identity/platform-account.js';
import { buildEntityRecordEvent, buildSameAsLabelEvent, parseEntityRecordEvent, parseSameAsLabelEvent } from '../../src/shared/identity-builders.js';
import { buildCaseBriefArticle, buildCaseBriefEvent, parseCaseBriefEvent } from '../../src/shared/corpus-publish.js';
import { buildEntityPageArticle } from '../../src/shared/entity-page-publish.js';
import { buildMentionNoteEvent } from '../../src/shared/mention-notes.js';
import { buildQuestionEvent, buildQuoteEvent, parseQuestionEvent, parseQuoteEvent } from '../../src/shared/atom-builders.js';
import { buildExtractionAnalysisEvent, parseExtractionAnalysisEvent } from '../../src/shared/extraction-publish.js';
import { parseClaimEvent } from '../../src/shared/claim-model.js';
import { parseAssessmentEvent } from '../../src/shared/assessment-model.js';
import { parseRelationshipEvent } from '../../src/shared/evidence-linker.js';
import { parseBehavioralFindingEvent } from '../../src/shared/forensic-model.js';
import {
    buildAssessmentEvent, buildClaimRelationshipEvent, buildBehavioralFindingEvent,
    buildAssessmentMirrorEvent, buildForensicFindingMirrorEvent, buildReviewRequestLabelEvent, parseReviewLabelEvent
} from '../../src/shared/metadata/builders.js';
import {
    buildModuleResultEvent, buildAggregateAuditEvent, buildPredictionEntryEvent, buildPredictionResolutionEvent,
    parseModuleResultEvent, parseAggregateAuditEvent, parsePredictionEntryEvent, parsePredictionResolutionEvent,
    parseDossierSnapshotEvent, buildAuditDisputeEvent, parseAuditDisputeEvent
} from '../../src/shared/audit/builders.js';
import {
    buildAdjudicatedVerdictEvent, buildVerdictMirrorEvent, buildIntegrityFindingEvent,
    parseAdjudicatedVerdictEvent, parseIntegrityFindingEvent
} from '../../src/shared/truth-builders.js';

// Independent clients supply Markdown and any referenced records themselves.
// In particular, parsed article.content is still untrusted Markdown.
function markdownBuilder(records = {}) {
    return createEventBuilder({
        getEntity: id => records[id],
        htmlToMarkdown: text => text,
        markdownToHtml: text => text
    });
}
const builder = markdownBuilder();
export const articleDTag = builder.generateDTag;

// Use the public research emitter names in wire/kinds.json. Keep reserved
// shapes read-only and exclude account management and encrypted sync.
const writers = {
    'article-note': buildMentionNoteEvent,
    'capture-article': i => markdownBuilder(i.entitiesById).buildArticleEvent(
        { ...i.article, _contentIsMarkdown: true }, i.entities || [], i.userPubkey, i.claims, i.authorAccountPubkey),
    'case-brief-article': buildCaseBriefArticle,
    'entity-page-article': buildEntityPageArticle,
    claim: i => builder.buildClaimEvent(i.claim, i.articleUrl, i.articleTitle, i.userPubkey, i.entities || i.entitiesById || {}, i.predictionRef),
    comment: i => builder.buildCommentEvent(i.comment, i.articleUrl, i.articleTitle, i.userPubkey, i.accountPubkey),
    'entity-article': i => builder.buildEntityRelationshipEvent(i.entity, i.articleUrl, i.relationshipType, i.userPubkey, i.claimId),
    'platform-account': async i => {
        const record = await makeAccountRecord(normalizeAuthor(i.platform, i.raw), { now: i.now });
        if (i.profileUrl) record.profileUrl = i.profileUrl;
        return builder.buildPlatformAccountEvent(record, i.userPubkey, i.linkedEntityPubkey);
    },
    'entity-record': buildEntityRecordEvent,
    'case-brief': buildCaseBriefEvent,
    question: i => buildQuestionEvent(i.question, i),
    quote: i => buildQuoteEvent(i.quote, i),
    'extraction-analysis': buildExtractionAnalysisEvent,
    assessment: buildAssessmentEvent,
    relationship: buildClaimRelationshipEvent,
    dependency: buildClaimRelationshipEvent,
    'module-result': buildModuleResultEvent,
    'aggregate-audit': buildAggregateAuditEvent,
    'prediction-entry': buildPredictionEntryEvent,
    'prediction-resolution': buildPredictionResolutionEvent,
    'audit-dispute': buildAuditDisputeEvent,
    'forensic-finding': buildBehavioralFindingEvent,
    verdict: buildAdjudicatedVerdictEvent,
    'integrity-finding': buildIntegrityFindingEvent,
    'assessment-mirror': buildAssessmentMirrorEvent,
    'forensic-mirror': buildForensicFindingMirrorEvent,
    'verdict-mirror': buildVerdictMirrorEvent,
    'same-as': buildSameAsLabelEvent,
    'review-label': buildReviewRequestLabelEvent
};

export async function buildEvent(shape, input) {
    if (!Object.hasOwn(writers, shape)) throw new TypeError('Unknown research shape: ' + shape);
    if (input.createdAt !== undefined && (!Number.isSafeInteger(input.createdAt) || input.createdAt < 0)) {
        throw new TypeError('createdAt must be Unix seconds');
    }
    const result = await writers[shape](input);
    const event = result?.event || result;
    if (!Number.isInteger(event?.kind)) throw new TypeError('Invalid inputs for ' + shape);
    const pubkey = event.pubkey || input.userPubkey;
    return {
        kind: event.kind, created_at: input.createdAt ?? event.created_at,
        tags: event.tags, content: event.content, ...(pubkey && { pubkey })
    };
}

const first = (event, name) => event.tags.find(tag => tag[0] === name)?.[1];
function parseLabel(event) {
    const namespace = first(event, 'L');
    if (namespace === 'xray/review') return parseReviewLabelEvent(event);
    if (namespace === 'xray/same-as') return parseSameAsLabelEvent(event);
    if (!['xray/assessment', 'xray/forensic', 'xray/adjudication'].includes(namespace)) return null;
    const labels = event.tags.filter(t => t[0] === 'l' && t[2] === namespace && t[1]).map(t => t[1]);
    return labels.length ? { namespace, labels, coordinate: first(event, 'a'), subject: first(event, 'p'), url: first(event, 'r') } : null;
}

const readers = {
    1: e => ({ text: e.content, articleUrl: first(e, 'r'), articleCoord: first(e, 'a'), quote: first(e, 'quote') }),
    1985: parseLabel,
    30023: builder.reconstructArticleFromEvent,
    30040: parseClaimEvent,
    30041: builder.parseCommentEvent,
    30054: parseAssessmentEvent,
    30055: parseRelationshipEvent,
    30056: parseModuleResultEvent,
    30057: parseAggregateAuditEvent,
    30058: parsePredictionEntryEvent,
    30059: parsePredictionResolutionEvent,
    30060: parseDossierSnapshotEvent,
    30061: parseAuditDisputeEvent,
    30062: parseBehavioralFindingEvent,
    30063: parseAdjudicatedVerdictEvent,
    30064: parseIntegrityFindingEvent,
    30068: parseCaseBriefEvent,
    30070: parseExtractionAnalysisEvent,
    30071: parseEntityRecordEvent,
    30072: parseQuestionEvent,
    30073: parseQuoteEvent,
    32125: e => ({
        entityPubkey: first(e, 'p'), articleUrl: first(e, 'r'), entityName: first(e, 'entity-name'),
        entityType: first(e, 'entity-type'), relationship: first(e, 'relationship'), claimId: first(e, 'claim-ref')
    }),
    32126: builder.reconstructPlatformAccount
};

// Parsing also works on unsigned drafts. Verification is a separate step.
export function parseEvent(event) {
    if (!Number.isInteger(event?.kind) || !Object.hasOwn(readers, event.kind)
        || typeof event.content !== 'string' || !Array.isArray(event.tags) || !event.tags.every(Array.isArray)) return null;
    try {
        return readers[event.kind](event) ?? null;
    } catch {
        return null;
    }
}
