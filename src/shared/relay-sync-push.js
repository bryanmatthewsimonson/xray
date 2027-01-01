// Local-to-relay sync & consolidation engine (Push).
//
// Plans and executes pushing local content to one or more target relays
// across four selectable buckets:
//   1. verbatim    — already-signed events in `xray-events` (including
//                    events pulled from other relays under old keys),
//                    rebroadcast verbatim without re-signing;
//   2. preJournal  — items marked published in local models whose signed
//                    event predates `xray-events`, rebuilt and signed
//                    with the active signing identity;
//   3. unpublished — never-published local records, built and signed
//                    with the active signing identity;
//   4. entitySync  — encrypted kind-30078 subject references + kind-10002 NIP-65 relay list.
//
// All relay publishing routes through `publish-gate.js` (`rebroadcastEvent`
// for verbatim signed events, `gatePublish` for newly signed events).
// Pure + storage only: ZERO DOM references, ZERO nostr-client.js imports.

import { Storage } from './storage.js';
import { Crypto } from './crypto.js';
import { Signer, verifySignedPayload } from './signer.js';
import { LocalKeyManager } from './local-key-manager.js';
import { EventBuilder } from './event-builder.js';
import { planEntityRecords, confirmEntityRecord } from './entity-publication.js';
import { serializeEntityForSync, syncAddress } from './entity-sync-record.js';
import { loadFlags } from './metadata/feature-flags.js';
import { dedupeReplaceable, isRetiredKind, replaceableKey } from './nostr-events.js';
import { EntityModel } from './entity-model.js';
import { entityForSource } from './entity-id.js';
import { ClaimModel } from './claim-model.js';
import { QuoteModel } from './quote-model.js';
import { QuestionModel } from './question-model.js';
import { buildQuoteEvent, buildQuestionEvent } from './atom-builders.js';
import { AssessmentModel } from './assessment-model.js';
import { EvidenceLinker } from './evidence-linker.js';
import { ForensicModel } from './forensic-model.js';
import { TruthAdjudicationModel, VerdictModel } from './truth-adjudication-model.js';
import { IntegrityModel } from './integrity-model.js';
import { listArticles, saveArticle } from './archive-cache.js';
import { archivedDraftIsCanonical, archivedDraftSource } from './archive-draft.js';
import { makeClaimRefCanonicalizer } from './claim-ref.js';
import { claimWireInfo } from './assessment-publish.js';
import { resolveSubjectPubkey } from './forensic-publish.js';
import { resolveEntitySubjectPubkey, wireEvidence } from './truth-publish.js';
import {
    buildAssessmentEvent, buildClaimRelationshipEvent, buildBehavioralFindingEvent
} from './metadata/builders.js';
import { buildAdjudicatedVerdictEvent, buildIntegrityFindingEvent } from './truth-builders.js';
import { listRuns, listPredictions, listResolutions } from './audit/audit-cache.js';
import { AuditRunModel, PredictionModel, ResolutionModel } from './audit/audit-model.js';
import { assembleAuditBatch } from './audit/publish-batch.js';
import { listAll as journalListAll, recordFlushAttempt, hasConfirmedRelay } from './event-journal.js';
import { gatePublish, relayPublishTransport, rebroadcastEvent, confirmedCount } from './publish-gate.js';
import { isEntitySyncEvent, normalizeSyncRelayUrl, waitIfPaused } from './relay-sync-pull.js';

// A legacy sync address may carry a private entity key. Preserve the
// ciphertext in the journal, including when a user selects old authors.
const legacyKeyBackup = event => isEntitySyncEvent(event) &&
    !event.tags.some(t => t[0] === 'd' && t[1]?.startsWith('xray-subject-v2:'));

const RETRY_BACKOFF_MS = [1000, 2500, 5000];
// Large events (>= 256 KiB) are isolated into a final sequential phase so an
// oversized frame that triggers a relay socket drop (code 1006) can never take
// down innocent concurrent events, and >= 512 KiB socket drops are not retried.
const LARGE_EVENT_ISOLATE_BYTES = 256 * 1024;
const OVERSIZED_NO_RETRY_BYTES = 512 * 1024;
const DEFAULT_CALL_TIMEOUT_MS = 25000;
// Display/reporting kind numbers for local-model plan items (actual wire
// events are always built by the canonical builder modules, never here).
const PLAN_MODEL_KIND = Object.freeze({
    entity: 30071,
    article: 30023,
    claim: 30040,
    quote: 30073,
    question: 30072,
    assessment: 30054,
    link: 30055,
    finding: 30062,
    verdict: 30063,
    integrity: 30064,
    auditRun: 30057,
    prediction: 30058,
    resolution: 30059,
    entitySync: 30078,
    relayList: 10002
});
const JUDGMENT_KINDS = new Set([30054, 30055, 30056, 30057, 30058, 30059, 30060, 30062, 30063, 30064, 1985, 30068, 30069, 30070]);

const PERMANENT_REJECTION_RE = /(?:^|:\s*)(invalid|blocked|restricted|mute|pow):/i;
const DUPLICATE_RE = /(?:^|:\s*)duplicate:/i;
const RATE_LIMIT_RE = /rate[- ]?limit|slow down|too fast|too many|timeout|connection|socket|closed|auth-required/i;

/**
 * Classify a relay rejection or transport error for retry policy.
 * `duplicate:` is treated as confirmed elsewhere; permanent rejections
 * never retry; rate-limits and transient socket failures retry with backoff.
 */
export function classifyRelayError(message) {
    const msg = String(message || '').trim();
    if (!msg) return { retryable: true, reason: 'no relay confirmed' };
    if (DUPLICATE_RE.test(msg)) return { retryable: false, duplicate: true, reason: msg };
    if (PERMANENT_REJECTION_RE.test(msg)) return { retryable: false, reason: msg };
    if (RATE_LIMIT_RE.test(msg)) return { retryable: true, rateLimited: /rate[- ]?limit|slow down|too fast|too many/i.test(msg), reason: msg };
    return { retryable: true, reason: msg };
}

function summarizeResultsError(results) {
    const rows = (results && Array.isArray(results.results)) ? results.results : [];
    const errors = rows.filter((r) => r && !r.success && r.error).map((r) => `${r.url}: ${r.error}`);
    if (errors.length) return errors.join('; ');
    if (rows.some((r) => r && r.assumed)) return 'relay timed out without OK confirmation (assumed only)';
    return 'no relay confirmed the event';
}

async function resolveSyncSigningKey() {
    if (await Signer.getMethod() !== 'local') return null;
    return Storage.primaryIdentity.get();
}

function isForeignIncorporated(record) {
    return String((record && record.suggested_by) || '').startsWith('nostr:');
}

function journalRowLabel(row) {
    const ev = row && row.event;
    if (!ev) return row ? row.eventId : '';
    const titleTag = (ev.tags || []).find((t) => Array.isArray(t) && t[0] === 'title');
    if (titleTag && titleTag[1]) return titleTag[1].slice(0, 120);
    if (ev.kind === 30040 && ev.content) return ev.content.slice(0, 120);
    if (ev.kind === 0) {
        try { const p = JSON.parse(ev.content || '{}'); if (p.name) return p.name; } catch (_) {}
    }
    const dTag = (ev.tags || []).find((t) => Array.isArray(t) && t[0] === 'd');
    return `kind ${ev.kind}${dTag && dTag[1] ? ` (${dTag[1].slice(0, 40)})` : ''}`;
}

/**
 * Pure-read dry-run plan over local storage + `xray-events`: computes
 * exact item lists and counts for all four push buckets without sending
 * a single event or mutating storage.
 */
export async function planRelayPush({
    targetRelays = [],
    latestOnly = true,
    skipConfirmedOnTarget = true,
    knownTargetEventIds = null,
    knownTargetAddresses = null,
    targetProbeComplete = false,
    activePubkey = null,
    includeHistorical = false
} = {}) {
    const relays = [...new Set(targetRelays.map(normalizeSyncRelayUrl).filter(Boolean))];
    if (relays.length === 0) throw new Error('Select at least one target relay.');

    const targetIds = knownTargetEventIds instanceof Set ? knownTargetEventIds : new Set();
    const targetAddrs = knownTargetAddresses instanceof Set ? knownTargetAddresses : new Set();

    await LocalKeyManager.init().catch(() => {});

    const [
        journalRows, articles, claimsMap, quotesMap, questionsMap, entitiesMap, assessmentsMap,
        linksMap, findingsMap, verdicts, integrityFindings,
        predictions, resolutions, runs, syncKey, flags
    ] = await Promise.all([
        journalListAll().catch(() => []),
        listArticles().catch(() => []),
        ClaimModel.getAll().catch(() => ({})),
        QuoteModel.getAll().catch(() => ({})),
        QuestionModel.getAll().catch(() => ({})),
        EntityModel.getAll().catch(() => ({})),
        AssessmentModel.getAll().catch(() => ({})),
        EvidenceLinker.getAll().catch(() => ({})),
        ForensicModel.getAll().catch(() => ({})),
        VerdictModel.list().catch(() => []),
        IntegrityModel.list().catch(() => []),
        listPredictions().catch(() => []),
        listResolutions().catch(() => []),
        listRuns().catch(() => []),
        resolveSyncSigningKey(),
        loadFlags()
    ]);

    const method = await Signer.getMethod();
    const resolvedActivePubkey = activePubkey || (method === 'local' ? syncKey?.pubkey : await Signer.getPublicKey());
    if (!resolvedActivePubkey && !includeHistorical) throw new Error('Set a signing identity in Settings → Signing.');

    // When a live probe of the target relay completed cleanly (no errors, not
    // truncated), trust the live relay's actual event set over stale local
    // journal confirmation stamps (e.g. if the target relay was reset/pruned).
    const trustJournalConfirms = !targetProbeComplete;
    const journalById = new Map();
    for (const row of journalRows) if (row?.eventId) journalById.set(row.eventId, row);

    const confirmedOnAllTargets = (row) => {
        if (!skipConfirmedOnTarget) return false;
        if (row && targetIds.has(row.eventId)) return true;
        if (row && row.address && targetAddrs.has(row.address)) return true;
        return trustJournalConfirms && relays.every((url) => hasConfirmedRelay(row, url));
    };

    // Journal entries retain their original signature. Other authors require
    // explicit historical replay, and never enter a signing path.
    const nonHeld = (journalRows || []).filter((r) => r && r.event && r.event.id && r.event.sig
        && (!r.flush || r.flush.state !== 'held'));
    let verbatimRows = nonHeld;
    if (latestOnly) {
        const winningIds = new Set(dedupeReplaceable(nonHeld.map((r) => r.event)).map((e) => e.id));
        verbatimRows = nonHeld.filter((r) => winningIds.has(r.eventId));
    }

    const verbatim = [];
    let skippedConfirmed = 0, skippedEntityKind0 = 0, skippedOtherAuthors = 0, skippedKeyBackups = 0;
    for (const row of verbatimRows) {
        if (row.kind === 0) { skippedEntityKind0++; continue; }
        if (legacyKeyBackup(row.event)) { skippedKeyBackups++; continue; }
        if (row.event.kind === 30061) continue;
        if (row.kind === 30069 || (row.event.pubkey !== resolvedActivePubkey && !includeHistorical)) {
            skippedOtherAuthors++;
            continue;
        }
        if (confirmedOnAllTargets(row)) { skippedConfirmed++; continue; }
        verbatim.push({
            bucket: 'verbatim', id: row.eventId, kind: row.kind,
            label: journalRowLabel(row), event: row.event, articleUrl: row.articleUrl || null,
            sourcePubkey: row.event.pubkey
        });
    }

    // --- Buckets 2 & 3: Pre-journal published vs Unpublished local -----
    const preJournal = [];
    const unpublished = [];

    const classifyLocalRecord = (item, publishedEventId, isPublished) => {
        const author = item.record?.publishedPubkey || item.record?.article?._nostrPubkey;
        if (isForeignIncorporated(item.record) || (author && author !== resolvedActivePubkey)) return;
        if (isPublished) {
            if (publishedEventId && journalById.has(publishedEventId)) return; // covered by Bucket 1
            if (skipConfirmedOnTarget && publishedEventId && targetIds.has(publishedEventId)) {
                skippedConfirmed++;
                return;
            }
            preJournal.push({ ...item, bucket: 'preJournal' });
        } else {
            unpublished.push({ ...item, bucket: 'unpublished' });
        }
    };

    // Order within each bucket: entities → articles → claims → assessments →
    // links → findings → verdicts → integrity → audits/predictions/resolutions
    // so referent coordinates exist before referencing judgments build.
    const entityPlan = await planEntityRecords({
        ids: Object.keys(entitiesMap), entities: entitiesMap, pubkey: resolvedActivePubkey,
        relays, enriched: flags.entityCorpusPublishing, force: !skipConfirmedOnTarget || targetProbeComplete
    });
    const replayed = new Map(verbatim.filter(v => v.kind === 30071 && v.sourcePubkey === resolvedActivePubkey)
        .map(v => [replaceableKey(v.event), v.event]));
    for (const item of entityPlan.records) {
        const ent = item.entity;
        const addr = replaceableKey(item.event);
        const priorRow = journalById.get(ent.publishedEventId);
        const prev = replayed.get(addr) || priorRow?.event;
        // An address alone says nothing about changes to names, aliases or external IDs.
        if (prev && replaceableKey(prev) === addr && prev.content === item.event.content &&
            JSON.stringify(prev.tags) === JSON.stringify(item.event.tags) &&
            (replayed.has(addr) || (skipConfirmedOnTarget && (targetIds.has(prev.id) ||
                (trustJournalConfirms && relays.every(url => hasConfirmedRelay(priorRow, url))))))) continue;
        const bucket = ent.publishedAt ? 'preJournal' : 'unpublished';
        (ent.publishedAt ? preJournal : unpublished).push({
            bucket, id: ent.id, model: 'entity', kind: PLAN_MODEL_KIND.entity,
            label: ent.name || ent.id, record: ent, prepared: item
        });
    }

    for (const rec of articles || []) {
        if (!rec || !rec.article || !rec.url) continue;
        classifyLocalRecord({
            id: rec.urlHash,
            model: 'article',
            kind: PLAN_MODEL_KIND.article,
            label: (rec.article && rec.article.title) || rec.url,
            articleUrl: rec.url,
            record: rec
        }, rec.publishedEventId, !!(rec.publishedToRelay && rec.publishedEventId));
    }

    for (const c of Object.values(claimsMap || {})) {
        if (!c || !c.text || !c.source_url || isForeignIncorporated(c)) continue;
        classifyLocalRecord({
            id: c.id,
            model: 'claim',
            kind: PLAN_MODEL_KIND.claim,
            label: c.text.slice(0, 120),
            articleUrl: c.source_url,
            record: c
        }, c.publishedEventId, !!(c.publishedAt && c.publishedEventId));
    }

    for (const q of Object.values(quotesMap || {})) {
        if (!q || !q.verbatim || !q.source_url) continue;
        classifyLocalRecord({
            id: q.id,
            model: 'quote',
            kind: PLAN_MODEL_KIND.quote,
            label: `"${q.verbatim.slice(0, 100)}"`,
            articleUrl: q.source_url,
            record: q
        }, q.publishedEventId, !!(q.publishedAt && q.publishedEventId));
    }

    for (const qn of Object.values(questionsMap || {})) {
        if (!qn || !qn.verbatim || !qn.source_url) continue;
        classifyLocalRecord({
            id: qn.id,
            model: 'question',
            kind: PLAN_MODEL_KIND.question,
            label: (qn.canonical_question || qn.verbatim).slice(0, 110),
            articleUrl: qn.source_url,
            record: qn
        }, qn.publishedEventId, !!(qn.publishedAt && qn.publishedEventId));
    }

    for (const a of Object.values(assessmentsMap || {})) {
        if (!a || isForeignIncorporated(a)) continue;
        classifyLocalRecord({
            id: a.id,
            model: 'assessment',
            kind: PLAN_MODEL_KIND.assessment,
            label: (a.claim_ref && a.claim_ref.text) || a.rationale || a.id,
            record: a
        }, a.publishedEventId, !!(a.publishedAt && a.publishedEventId));
    }

    for (const l of Object.values(linksMap || {})) {
        if (!l || isForeignIncorporated(l) || l.relationship === 'contextualizes') continue;
        classifyLocalRecord({
            id: l.id,
            model: 'link',
            kind: PLAN_MODEL_KIND.link,
            label: `${l.relationship || 'link'} (${l.id})`,
            record: l
        }, l.publishedEventId, !!(l.publishedAt && l.publishedEventId));
    }

    for (const f of Object.values(findingsMap || {})) {
        if (!f) continue;
        classifyLocalRecord({
            id: f.id,
            model: 'finding',
            kind: PLAN_MODEL_KIND.finding,
            label: `${f.maneuver} (${(f.subject_ref && f.subject_ref.label) || ''})`,
            record: f
        }, f.publishedEventId, !!(f.publishedAt && f.publishedEventId));
    }

    for (const v of verdicts || []) {
        if (!v || v.superseded_by) continue;
        classifyLocalRecord({
            id: v.id,
            model: 'verdict',
            kind: PLAN_MODEL_KIND.verdict,
            label: `${v.verdict} (${v.proposition_id})`,
            record: v
        }, v.publishedEventId, !!(v.publishedAt && v.publishedEventId));
    }

    for (const f of integrityFindings || []) {
        if (!f || f.superseded_by) continue;
        classifyLocalRecord({
            id: f.id,
            model: 'integrity',
            kind: PLAN_MODEL_KIND.integrity,
            label: `${f.match} (${f.word_proposition_id})`,
            record: f
        }, f.publishedEventId, !!(f.publishedAt && f.publishedEventId));
    }

    for (const run of runs || []) {
        if (!run || !run.articleHash) continue;
        const marks = Object.values(run.events || {});
        const hasAny = marks.some((m) => m && m.publishedEventId);
        const aggEvId = run.events && run.events.agg && run.events.agg.publishedEventId;
        classifyLocalRecord({
            id: run.id,
            model: 'auditRun',
            kind: PLAN_MODEL_KIND.auditRun,
            label: `audit run (${run.runAt || run.id})`,
            record: run
        }, aggEvId || null, hasAny);
    }

    for (const p of predictions || []) {
        if (!p || !p.articleHash || !p.text) continue;
        classifyLocalRecord({
            id: p.id,
            model: 'prediction',
            kind: PLAN_MODEL_KIND.prediction,
            label: p.text.slice(0, 100),
            record: p
        }, p.publishedEventId, !!(p.publishedAt && p.publishedEventId));
    }

    for (const r of resolutions || []) {
        if (!r || !r.prediction_coord) continue;
        classifyLocalRecord({
            id: r.id,
            model: 'resolution',
            kind: PLAN_MODEL_KIND.resolution,
            label: `${r.outcome} (${r.prediction_coord})`.slice(0, 100),
            record: r
        }, r.publishedEventId, !!(r.publishedAt && r.publishedEventId));
    }

    // --- Bucket 4: Encrypted entity sync (30078) + NIP-65 relay list ---
    const entitySync = [];
    const warnings = [];
    if (entityPlan.unresolved.length) warnings.push('Unresolved subjects skipped · ' + entityPlan.unresolved.join(', '));
    if (syncKey?.privateKey && syncKey.pubkey === resolvedActivePubkey) {
        for (const ent of Object.values(entitiesMap || {})) {
            if (!ent || EntityModel.isForeign(ent) || !ent.keypair?.pubkey) continue;
            entitySync.push({
                bucket: 'entitySync',
                model: 'entitySync',
                id: `sync:${ent.id}`,
                kind: PLAN_MODEL_KIND.entitySync,
                label: `Entity backup: ${ent.name || ent.id}`,
                record: ent
            });
        }
        entitySync.push({
            bucket: 'entitySync',
            model: 'relayList',
            id: 'nip65:relay-list',
            kind: PLAN_MODEL_KIND.relayList,
            label: `NIP-65 relay list (${relays.length} relay${relays.length === 1 ? '' : 's'})`,
            relays
        });
    } else {
        warnings.push('Encrypted entity backup needs Local signing. Your selected signer can still publish public records.');
    }

    const breakdownByModel = (items) => {
        const out = {};
        for (const it of items) {
            const k = it.model || `kind_${it.kind}`;
            out[k] = (out[k] || 0) + 1;
        }
        return out;
    };

    return {
        targetRelays: relays,
        activePubkey: resolvedActivePubkey,
        method, includeHistorical, skippedOtherAuthors,
        subjectCounts: {
            foreign: entityPlan.subjects.filter(s => s.foreign).length,
            unresolved: entityPlan.unresolved.length,
            local: entityPlan.subjects.filter(s => !s.foreign).length,
            due: [...preJournal, ...unpublished].filter(item => item.model === 'entity').length
        },
        skippedConfirmed,
        skippedEntityKind0, skippedKeyBackups,
        warnings,
        counts: {
            verbatim: verbatim.length,
            verbatimDirect: verbatim.length,
            verbatimMigrated: 0,
            preJournal: preJournal.length,
            unpublished: unpublished.length,
            entitySync: entitySync.length,
            preJournalByModel: breakdownByModel(preJournal),
            unpublishedByModel: breakdownByModel(unpublished)
        },
        itemsByBucket: { verbatim, preJournal, unpublished, entitySync }
    };
}

// ------------------------------------------------------------------
// Build + sign helpers for local records (Buckets 2 & 3)
// ------------------------------------------------------------------

async function buildSignedEventForLocalItem(item, ctx) {
    const {
        userPubkey, signUserEvent, entities, claims, propositions,
        verdictsById, integrityById, canon
    } = ctx;

    if (item.model === 'entity') {
        const prepared = item.prepared;
        if (!prepared || prepared.event.pubkey !== userPubkey || EntityModel.isForeign(item.record)) {
            throw new Error('Entity plan changed. Scan again.');
        }
        const signed = await signUserEvent(prepared.event);
        return {
            events: [{ signed, articleUrl: null, ledger: prepared.ledger, targets: prepared.targets }],
            mark: (ev, entry, results) => confirmEntityRecord(prepared, ev, results)
        };
    }

    if (item.model === 'article') {
        const rec = item.record;
        let art = rec.article;
        if (await archivedDraftIsCanonical(art)) {
            art = { ...art, content: archivedDraftSource(art), _contentIsMarkdown: true };
        }
        const refs = (art.entities || []).filter(ref => ref?.entity_id && entities[ref.entity_id]);
        const unsigned = await EventBuilder.buildArticleEvent(art, refs, userPubkey, [], null, entities);
        const signed = await signUserEvent({ ...unsigned, pubkey: userPubkey });
        return {
            events: [{ signed, articleUrl: rec.url, ledger: { model: 'article', localId: rec.urlHash } }],
            mark: async (ev) => {
                await saveArticle({
                    article: rec.article,
                    source: rec.source || 'capture',
                    publishedToRelay: true,
                    publishedEventId: ev.id
                });
            }
        };
    }

    if (item.model === 'claim') {
        const c = item.record;
        const unsigned = EventBuilder.buildClaimEvent(c, c.source_url, '', userPubkey, entities);
        const signed = await signUserEvent({ ...unsigned, pubkey: userPubkey });
        return {
            events: [{ signed, articleUrl: c.source_url, ledger: { model: 'claim', localId: c.id } }],
            mark: async (ev) => {
                await ClaimModel.markPublished(c.id, ev.id, userPubkey);
                // Keep in-memory claims dict fresh so downstream assessments/links
                // in the same push run can reference this newly-published claim!
                if (claims[c.id]) {
                    claims[c.id] = {
                        ...claims[c.id],
                        publishedAt: Math.floor(Date.now() / 1000),
                        publishedEventId: ev.id,
                        publishedPubkey: userPubkey
                    };
                }
            }
        };
    }

    if (item.model === 'quote') {
        const q = item.record;
        const unsigned = buildQuoteEvent(q, { userPubkey, entitiesById: entities });
        const signed = await signUserEvent({ ...unsigned, pubkey: userPubkey });
        return {
            events: [{ signed, articleUrl: q.source_url, ledger: { model: 'quote', localId: q.id } }],
            mark: async (ev) => {
                await QuoteModel.markPublished(q.id, ev.id, userPubkey);
            }
        };
    }

    if (item.model === 'question') {
        const qn = item.record;
        const unsigned = buildQuestionEvent(qn, { userPubkey, entitiesById: entities });
        const signed = await signUserEvent({ ...unsigned, pubkey: userPubkey });
        return {
            events: [{ signed, articleUrl: qn.source_url, ledger: { model: 'question', localId: qn.id } }],
            mark: async (ev) => {
                await QuestionModel.markPublished(qn.id, ev.id, userPubkey);
            }
        };
    }

    if (item.model === 'assessment') {
        const a = item.record;
        const rawRef = a.claim_ref && (a.claim_ref.claim_id || a.claim_ref.coord);
        const info = rawRef ? claimWireInfo(claims, canon(rawRef), a.claim_ref || {}) : null;
        if (!info) return { skipReason: 'target claim is not published yet' };
        const aboutPubkeys = [...info.aboutPubkeys];
        for (const eid of info.aboutIds || []) {
            const pk = entityForSource(entities[eid], info.url)?.keypair?.pubkey;
            if (pk && !aboutPubkeys.includes(pk)) aboutPubkeys.push(pk);
        }
        const { event: unsigned } = await buildAssessmentEvent({
            claimCoord: info.coord,
            claimEventId: info.eventId,
            stance: a.stance,
            labels: a.labels || [],
            rationale: a.rationale || '',
            aboutPubkeys,
            claimUrl: info.url,
            suggestedBy: a.suggested_by || 'user'
        });
        const signed = await signUserEvent({ ...unsigned, pubkey: userPubkey });
        return {
            events: [{ signed, articleUrl: info.url || null, ledger: { model: 'assessment', localId: a.id } }],
            mark: async (ev) => {
                if (a.claim_ref && a.claim_ref.claim_id && a.claim_ref.coord !== info.coord) {
                    await AssessmentModel.backfillCoord(a.id, info.coord).catch(() => {});
                }
                await AssessmentModel.markPublished(a.id, ev.id);
            }
        };
    }

    if (item.model === 'link') {
        const l = item.record;
        const src = claimWireInfo(claims, canon(l.source_claim_id), l.source_snapshot || {});
        const tgt = claimWireInfo(claims, canon(l.target_claim_id), l.target_snapshot || {});
        if (!src || !tgt) return { skipReason: 'one or both linked claims are not published yet' };
        const { event: unsigned } = await buildClaimRelationshipEvent({
            sourceCoord: src.coord,
            sourceEventId: src.eventId,
            targetCoord: tgt.coord,
            targetEventId: tgt.eventId,
            relationship: l.relationship,
            note: l.note || '',
            sourceUrl: src.url,
            targetUrl: tgt.url,
            suggestedBy: l.suggested_by || 'user'
        });
        const signed = await signUserEvent({ ...unsigned, pubkey: userPubkey });
        return {
            events: [{ signed, articleUrl: src.url || null, ledger: { model: 'link', localId: l.id } }],
            mark: async (ev) => { await EvidenceLinker.markPublished(l.id, ev.id); }
        };
    }

    if (item.model === 'finding') {
        const f = item.record;
        const subjectPubkey = resolveSubjectPubkey(f.subject_ref, entities);
        if (!subjectPubkey) return { skipReason: 'finding subject has no entity pubkey' };
        const anchors = (f.anchors || []).map((a) => ({
            quote: a.quote, selector: a.selector || null, timestamp: a.timestamp == null ? null : a.timestamp
        }));
        const sourceUrl = ((f.anchors || []).find((a) => a && a.source_ref && (a.source_ref.url_raw || a.source_ref.url))?.source_ref?.url_raw)
            || ((f.anchors || []).find((a) => a && a.source_ref && a.source_ref.url)?.source_ref?.url) || '';
        const { event: unsigned, dTag } = await buildBehavioralFindingEvent({
            subjectPubkey,
            maneuver: f.maneuver,
            role: f.role,
            anchors,
            counterNote: f.counter_note,
            note: f.note || '',
            basis: f.basis,
            sourceUrl,
            suggestedBy: f.suggested_by || 'user'
        });
        const signed = await signUserEvent({ ...unsigned, pubkey: userPubkey });
        return {
            events: [{ signed, articleUrl: sourceUrl || null, ledger: { model: 'finding', localId: f.id, extra: { dTag } } }],
            mark: async (ev) => { await ForensicModel.markPublished(f.id, ev.id, userPubkey, dTag); }
        };
    }

    if (item.model === 'verdict') {
        const v = item.record;
        const prop = propositions[v.proposition_id];
        if (!prop || !prop.claim_ref) return { skipReason: 'verdict proposition missing' };
        const rawRef = prop.claim_ref.claim_id || prop.claim_ref.coord;
        const info = rawRef ? claimWireInfo(claims, canon(rawRef), prop.claim_ref) : null;
        if (!info) return { skipReason: 'verdict claim is not published yet' };
        const resolveCoord = (ref) => {
            const wi = claimWireInfo(claims, canon(ref), {});
            return wi ? wi.coord : '';
        };
        const prev = v.supersedes ? verdictsById[v.supersedes] : null;
        const { event: unsigned, dTag } = await buildAdjudicatedVerdictEvent({
            claimCoord: info.coord,
            propositionClass: prop.proposition_class,
            verdict: v.verdict,
            caveats: v.caveats,
            evidenceFor: wireEvidence(v.evidence_for, resolveCoord),
            evidenceAgainst: wireEvidence(v.evidence_against, resolveCoord),
            standardOfProof: v.standard_of_proof,
            resolutionCriteria: { criteria: prop.resolution_criteria || '', horizon: prop.horizon || null },
            occurredAt: prop.occurred_at,
            occurredPrecision: prop.occurred_precision,
            method: v.method || '',
            exposure: v.exposure || '',
            rationale: v.rationale || '',
            supersedesEventId: (prev && prev.publishedEventId) || null,
            sourceUrl: info.url,
            suggestedBy: v.suggested_by || 'user'
        });
        const signed = await signUserEvent({ ...unsigned, pubkey: userPubkey });
        return {
            events: [{ signed, articleUrl: info.url || null, ledger: { model: 'verdict', localId: v.id, extra: { dTag } } }],
            mark: async (ev) => { await VerdictModel.markPublished(v.id, ev.id, userPubkey, dTag); }
        };
    }

    if (item.model === 'integrity') {
        const f = item.record;
        const subjectPubkey = resolveEntitySubjectPubkey(f.entity_ids, entities);
        if (!subjectPubkey) return { skipReason: 'integrity finding subject has no entity pubkey' };
        const wordProp = propositions[f.word_proposition_id];
        if (!wordProp || !wordProp.claim_ref) return { skipReason: 'word proposition missing' };
        const wordInfo = claimWireInfo(claims, canon(wordProp.claim_ref.claim_id || wordProp.claim_ref.coord), wordProp.claim_ref);
        if (!wordInfo) return { skipReason: 'word claim is not published yet' };
        const deeds = [];
        for (const did of f.deed_proposition_ids || []) {
            const dp = propositions[did];
            if (!dp || !dp.claim_ref) return { skipReason: 'deed proposition missing' };
            const di = claimWireInfo(claims, canon(dp.claim_ref.claim_id || dp.claim_ref.coord), dp.claim_ref);
            if (!di) return { skipReason: 'deed claim is not published yet' };
            deeds.push({ coord: di.coord, class: dp.proposition_class, occurredAt: dp.occurred_at, occurredPrecision: dp.occurred_precision });
        }
        const resolveCoord = (ref) => {
            const wi = claimWireInfo(claims, canon(ref), {});
            return wi ? wi.coord : '';
        };
        const prev = f.supersedes ? integrityById[f.supersedes] : null;
        const { event: unsigned, dTag } = await buildIntegrityFindingEvent({
            subjectPubkey,
            word: { coord: wordInfo.coord, class: wordProp.proposition_class, occurredAt: wordProp.occurred_at, occurredPrecision: wordProp.occurred_precision },
            deeds,
            match: f.match,
            caveats: f.caveats,
            evidenceFor: wireEvidence(f.evidence_for, resolveCoord),
            evidenceAgainst: wireEvidence(f.evidence_against, resolveCoord),
            standardOfProof: f.standard_of_proof,
            gap: f.gap || null,
            method: f.method || '',
            rationale: f.rationale || '',
            exposure: f.exposure || '',
            supersedesEventId: (prev && prev.publishedEventId) || null,
            sourceUrl: wordInfo.url,
            suggestedBy: f.suggested_by || 'user'
        });
        const signed = await signUserEvent({ ...unsigned, pubkey: userPubkey });
        return {
            events: [{ signed, articleUrl: wordInfo.url || null, ledger: { model: 'integrity', localId: f.id, extra: { dTag } } }],
            mark: async (ev) => { await IntegrityModel.markPublished(f.id, ev.id, userPubkey, dTag); }
        };
    }

    if (item.model === 'auditRun' || item.model === 'prediction' || item.model === 'resolution') {
        const rec = item.record;
        const claimPubkeys = {};
        for (const c of Object.values(claims || {})) {
            if (c && c.id && c.publishedPubkey) claimPubkeys[c.id] = c.publishedPubkey;
        }
        // For preJournal re-sends we temporarily clear existing marks on a
        // shallow clone so assembleAuditBatch builds the events cleanly.
        const runsInput = item.model === 'auditRun' ? [{ ...rec, events: {} }] : [];
        const predsInput = item.model === 'prediction' ? [{ ...rec, publishedEventId: null }] : [];
        const resInput = item.model === 'resolution' ? [{ ...rec, publishedEventId: null }] : [];
        const { entries, skipped } = await assembleAuditBatch({
            articleHash: rec.articleHash || rec.article_hash || '',
            userPubkey,
            runs: runsInput,
            predictions: predsInput,
            resolutions: resInput,
            claimPubkeys
        });
        if (!entries.length) {
            return { skipReason: (skipped[0] && skipped[0].reason) || 'audit item not wire-ready' };
        }
        const built = [];
        for (const entry of entries) {
            const signed = await signUserEvent({ ...entry.event, pubkey: userPubkey });
            built.push({ signed, articleUrl: null, ledger: null, auditMark: entry.mark });
        }
        return {
            events: built,
            mark: async (ev, entry) => {
                const m = entry && entry.auditMark;
                if (!m) return;
                if (m.type === 'run-event') await AuditRunModel.markEventPublished(m.runId, m.eventKey, ev.id, userPubkey);
                else if (m.type === 'prediction') await PredictionModel.markPublished(m.id || m.predictionId, ev.id, userPubkey);
                else if (m.type === 'resolution') await ResolutionModel.markPublished(m.id || m.resolutionId, ev.id, userPubkey, m.rekeyedCoord);
            }
        };
    }

    return { skipReason: `unsupported model ${item.model}` };
}

async function buildSignedEntitySyncItem(item, syncKey, convKey, signUserEvent) {
    if (item.model === 'entitySync') {
        const ent = item.record;
        const payload = serializeEntityForSync(ent);
        const ct = await Crypto.nip44Encrypt(payload, convKey);
        const unsigned = EventBuilder.buildEntitySyncEvent(syncAddress(ent), ct, ent.type, syncKey.pubkey);
        return signUserEvent(unsigned);
    }
    if (item.model === 'relayList') {
        const unsigned = EventBuilder.buildRelayListEvent(item.relays, syncKey.pubkey);
        return signUserEvent(unsigned);
    }
    return null;
}

async function sleep(ms) {
    if (ms > 0) await new Promise((r) => setTimeout(r, ms));
}

function estimateEventBytes(ev) {
    if (!ev || typeof ev !== 'object') return 0;
    try { return JSON.stringify(ev).length; } catch (_) { return 0; }
}

function withCallTimeout(promise, ms, label) {
    if (!Number.isFinite(ms) || ms <= 0) return promise;
    let timer;
    return Promise.race([
        promise,
        new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error(label || 'publish timed out')), ms);
        })
    ]).finally(() => clearTimeout(timer));
}

/**
 * Send one signed event with adaptive rate-limit retry & backoff, bounded
 * by a hard per-call timeout so a stalled MV3 service-worker channel or
 * blackholed socket can never hang a worker pool indefinitely.
 */
async function sendWithRetry({
    mode, signedEvent, targetRelays, ledger, articleUrl,
    transport, rebroadcast, maxRetries, callTimeoutMs = DEFAULT_CALL_TIMEOUT_MS,
    controller, onRetry, beforeSend
}) {
    const eventBytes = estimateEventBytes(signedEvent);
    const isOversizedDrop = (errStr) => eventBytes >= OVERSIZED_NO_RETRY_BYTES
        && /code 1006|too large|payload|frame|max_message_length|timed out/i.test(String(errStr || ''));
    let lastError = 'no relay confirmed';
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
        if (!(await waitIfPaused(controller))) return { status: 'cancelled' };
        if (beforeSend) await beforeSend();
        try {
            let results;
            let confirmedOk;
            if (mode === 'verbatim') {
                results = await withCallTimeout(
                    rebroadcast(targetRelays, signedEvent),
                    callTimeoutMs,
                    'publish timed out waiting for service worker / relay'
                );
                confirmedOk = confirmedCount(results) > 0;
                await recordFlushAttempt(signedEvent.id, results).catch(() => {});
            } else {
                const gated = await withCallTimeout(
                    gatePublish({
                        signedEvent,
                        relays: targetRelays,
                        publish: transport,
                        ledger: ledger || null,
                        articleUrl: articleUrl || null,
                        legacyJournalOnSuccess: true
                    }),
                    callTimeoutMs,
                    'publish timed out waiting for service worker / relay'
                );
                results = gated.results;
                confirmedOk = gated.confirmedOk;
            }
            if (confirmedOk) {
                return { status: 'confirmed', results };
            }
            const errMsg = summarizeResultsError(results);
            const cls = classifyRelayError(errMsg);
            if (cls.duplicate) return { status: 'confirmed', results };
            lastError = cls.reason;
            if (isOversizedDrop(lastError)) {
                return { status: 'failed', error: lastError, retryable: false };
            }
            if (!cls.retryable || attempt >= maxRetries) {
                const assumed = results && results.successful > 0;
                return { status: assumed ? 'assumed' : 'failed', error: lastError, retryable: cls.retryable };
            }
            const backoff = RETRY_BACKOFF_MS[Math.min(attempt, RETRY_BACKOFF_MS.length - 1)];
            if (typeof onRetry === 'function') onRetry({ error: lastError, backoffMs: backoff, attempt: attempt + 1 });
            await sleep(backoff);
        } catch (err) {
            const msg = (err && err.message) || String(err);
            const cls = classifyRelayError(msg);
            lastError = cls.reason;
            if (isOversizedDrop(lastError)) {
                return { status: 'failed', error: lastError, retryable: false };
            }
            if (!cls.retryable || attempt >= maxRetries) {
                return { status: 'failed', error: lastError, retryable: cls.retryable };
            }
            const backoff = RETRY_BACKOFF_MS[Math.min(attempt, RETRY_BACKOFF_MS.length - 1)];
            if (typeof onRetry === 'function') onRetry({ error: lastError, backoffMs: backoff, attempt: attempt + 1 });
            await sleep(backoff);
        }
    }
    return { status: 'failed', error: lastError, retryable: true };
}

/**
 * Execute a push plan (or a retry subset of failed items) with bounded
 * concurrency, pacing delay, adaptive rate-limit backoff, and cooperative
 * Pause / Resume / Cancel controls.
 */
export async function executeRelayPush(plan, {
    targetRelays = null,
    includeBuckets = { verbatim: true, preJournal: true, unpublished: false, entitySync: true },
    retryItems = null,
    concurrency = 3,
    delayMs = 50,
    maxRetries = 3,
    callTimeoutMs = DEFAULT_CALL_TIMEOUT_MS,
    controller = null,
    onProgress = null,
    transport = null,
    rebroadcast = null,
    signer = null
} = {}) {
    const relays = [...new Set((targetRelays || (plan && plan.targetRelays) || []).map(normalizeSyncRelayUrl).filter(Boolean))];
    if (relays.length === 0) throw new Error('Select at least one target relay.');

    const publishTransport = transport || relayPublishTransport();
    const rebroadcastFn = rebroadcast || rebroadcastEvent;
    const activeSigner = signer || Signer;

    const selected = [];
    if (Array.isArray(retryItems)) {
        selected.push(...retryItems);
    } else if (plan && plan.itemsByBucket) {
        if (includeBuckets.verbatim) selected.push(...(plan.itemsByBucket.verbatim || []));
        if (includeBuckets.preJournal) selected.push(...(plan.itemsByBucket.preJournal || []));
        if (includeBuckets.unpublished) selected.push(...(plan.itemsByBucket.unpublished || []));
        if (includeBuckets.entitySync) selected.push(...(plan.itemsByBucket.entitySync || []));
    }

    const summary = {
        total: selected.length,
        processed: 0,
        confirmed: 0,
        assumed: 0,
        skipped: 0,
        failed: 0,
        retries: 0,
        failedItems: [],
        errorBreakdown: [],
        cancelled: false
    };
    if (selected.length === 0) return summary;

    const annotateSizeHint = (errMsg, signedEv) => {
        const msg = String(errMsg || 'unknown error');
        if (!signedEv || !/code 1006|too large|payload|frame|size/i.test(msg)) return msg;
        try {
            const bytes = JSON.stringify(signedEv).length;
            if (bytes >= 65536) {
                return `${msg} (~${Math.round(bytes / 1024)} KiB event — likely exceeds relay max_message_length)`;
            }
        } catch (_) { /* ignore */ }
        return msg;
    };

    const errorGroups = new Map();
    const recordFailure = (item, error, retryable, signedEv = null) => {
        const evObj = signedEv || (item && item.event) || null;
        const pubkey = (evObj && evObj.pubkey) || null;
        const decorated = annotateSizeHint(error, evObj);
        summary.failed++;
        summary.failedItems.push({ ...item, pubkey, error: decorated, retryable });
        const key = String(decorated || 'unknown error');
        let g = errorGroups.get(key);
        if (!g) {
            g = { error: key, count: 0, kinds: new Set(), pubkeys: new Set() };
            errorGroups.set(key, g);
        }
        g.count++;
        if (item && item.kind !== undefined && item.kind !== null) g.kinds.add(item.kind);
        if (pubkey) g.pubkeys.add(pubkey);
        summary.errorBreakdown = [...errorGroups.values()]
            .sort((a, b) => b.count - a.count)
            .map((x) => ({
                error: x.error,
                count: x.count,
                kinds: [...x.kinds].sort((a, b) => a - b),
                pubkeys: [...x.pubkeys]
            }));
    };

    const emit = (currentLabel = '') => {
        if (typeof onProgress === 'function') {
            onProgress({ ...summary, currentLabel });
        }
    };
    emit('Preparing…');

    if (plan?.targetRelays && JSON.stringify(plan.targetRelays) !== JSON.stringify(relays)) {
        throw new Error('Push targets changed. Scan again.');
    }
    const needsLocalModels = selected.some(it => it.bucket === 'preJournal' || it.bucket === 'unpublished');
    const needsSyncKey = selected.some(it => it.bucket === 'entitySync');
    const userPubkey = plan?.activePubkey;
    const checkSigner = async () => {
        try {
            if (summary.cancelled || !userPubkey || (plan.method && await Signer.getMethod() !== plan.method) ||
                await activeSigner.getPublicKey() !== userPubkey) throw new Error('Signing identity changed. Scan again.');
        } catch (err) {
            summary.cancelled = true;
            throw err;
        }
    };
    const signUserEvent = async ev => {
        await checkSigner();
        if ((ev.pubkey && ev.pubkey !== userPubkey) || isRetiredKind(ev.kind)) {
            throw new Error('Unexpected signer or retired event kind.');
        }
        const unsigned = { ...ev, pubkey: userPubkey };
        try {
            const signed = await activeSigner.signEvent(structuredClone(unsigned), plan.method);
            await checkSigner();
            return signer ? await verifySignedPayload(unsigned, signed) : signed;
        } catch (err) {
            summary.cancelled = true;
            throw err;
        }
    };
    if (needsLocalModels || needsSyncKey) await checkSigner();
    let syncKey = null;
    let convKey = null;
    if (needsSyncKey) {
        syncKey = await resolveSyncSigningKey();
        if (!syncKey || syncKey.pubkey !== userPubkey) throw new Error('Encrypted sync requires the reviewed Local signer.');
        convKey = await Crypto.nip44GetConversationKey(syncKey.privateKey, syncKey.pubkey);
    }

    // Shared context for rebuilding local models in buckets 2 & 3.
    let buildCtx = null;
    if (needsLocalModels) {
        const [entities, claims, propsList, verdictsList, intList, canon] = await Promise.all([
            EntityModel.getAll().catch(() => ({})),
            ClaimModel.getAll().catch(() => ({})),
            TruthAdjudicationModel.list().catch(() => []),
            VerdictModel.list().catch(() => []),
            IntegrityModel.list().catch(() => []),
            makeClaimRefCanonicalizer()
        ]);
        const propositions = {};
        for (const p of propsList || []) if (p && p.id) propositions[p.id] = p;
        const verdictsById = {};
        for (const v of verdictsList || []) if (v && v.id) verdictsById[v.id] = v;
        const integrityById = {};
        for (const f of intList || []) if (f && f.id) integrityById[f.id] = f;
        buildCtx = {
            userPubkey,
            signUserEvent,
            entities,
            claims,
            propositions,
            verdictsById,
            integrityById,
            canon
        };
    }

    // Group items into dependency phases so entities, articles & claims confirm
    // BEFORE judgments/assessments/links/audits referencing them are sent.
    // Oversized verbatim events (>= 256 KiB, e.g. huge full-text PDFs) are
    // isolated into a final sequential phase (concurrency 1) so a relay frame-
    // size drop (code 1006) can never knock out innocent concurrent items.
    const isLargeItem = (it) => {
        if (!it) return false;
        if (it.event) return estimateEventBytes(it.event) >= LARGE_EVENT_ISOLATE_BYTES;
        if (it.model === 'article' && it.record && it.record.article && typeof it.record.article.content === 'string') {
            return it.record.article.content.length >= LARGE_EVENT_ISOLATE_BYTES;
        }
        return false;
    };
    const normalSelected = selected.filter((it) => !isLargeItem(it));
    const largeSelected = selected.filter((it) => isLargeItem(it));
    const phases = [
        { items: normalSelected.filter((it) => it.bucket === 'verbatim' && !JUDGMENT_KINDS.has(it.kind)), maxWorkers: null },
        { items: normalSelected.filter((it) => it.bucket === 'verbatim' && JUDGMENT_KINDS.has(it.kind)), maxWorkers: null },
        { items: normalSelected.filter((it) => (it.bucket === 'preJournal' || it.bucket === 'unpublished') && it.model === 'entity'), maxWorkers: null },
        { items: normalSelected.filter((it) => (it.bucket === 'preJournal' || it.bucket === 'unpublished') && it.model === 'article'), maxWorkers: null },
        { items: normalSelected.filter((it) => (it.bucket === 'preJournal' || it.bucket === 'unpublished') && it.model === 'claim'), maxWorkers: null },
        { items: normalSelected.filter((it) => (it.bucket === 'preJournal' || it.bucket === 'unpublished')
            && !['entity', 'article', 'claim'].includes(it.model)), maxWorkers: null },
        { items: normalSelected.filter((it) => it.bucket === 'entitySync'), maxWorkers: null },
        { items: largeSelected, maxWorkers: 1 }
    ].filter((p) => p.items.length > 0);

    const workerCount = Math.max(1, Math.min(Number(concurrency) || 1, 10));

    async function processOne(item) {
        if (!(await waitIfPaused(controller))) { summary.cancelled = true; return; }

        try {
            if (item.bucket === 'verbatim') {
                if ([0, 30061, 30069].includes(item.event.kind) || legacyKeyBackup(item.event)) {
                    throw new Error('Legacy event retained locally. Scan again.');
                }
                if (item.migrate || (!plan?.includeHistorical && item.event.pubkey !== userPubkey)) {
                    throw new Error('Cross-author migration disabled. Scan again.');
                }
                const res = await sendWithRetry({
                    mode: 'verbatim', beforeSend: plan.includeHistorical ? null : checkSigner,
                    signedEvent: item.event,
                    targetRelays: relays,
                    rebroadcast: rebroadcastFn,
                    maxRetries,
                    callTimeoutMs,
                    controller,
                    onRetry: () => { summary.retries++; emit(`Rate-limited, retrying ${item.label}…`); }
                });
                if (res.status === 'cancelled') { summary.cancelled = true; return; }
                summary.processed++;
                if (res.status === 'confirmed') summary.confirmed++;
                else if (res.status === 'assumed') summary.assumed++;
                else recordFailure(item, res.error, res.retryable);
                emit(item.label);
                return;
            }

            if (item.bucket === 'entitySync') {
                if (!syncKey || !convKey) {
                    summary.processed++;
                    summary.skipped++;
                    emit(item.label);
                    return;
                }
                const signed = await buildSignedEntitySyncItem(item, syncKey, convKey, signUserEvent);
                if (!signed) { summary.processed++; summary.skipped++; emit(item.label); return; }
                const res = await sendWithRetry({
                    mode: 'gate', beforeSend: checkSigner,
                    signedEvent: signed,
                    targetRelays: relays,
                    ledger: null,
                    articleUrl: null,
                    transport: publishTransport,
                    maxRetries,
                    callTimeoutMs,
                    controller,
                    onRetry: () => { summary.retries++; emit(`Retrying ${item.label}…`); }
                });
                if (res.status === 'cancelled') { summary.cancelled = true; return; }
                summary.processed++;
                if (res.status === 'confirmed') summary.confirmed++;
                else if (res.status === 'assumed') summary.assumed++;
                else recordFailure(item, res.error, res.retryable, signed);
                emit(item.label);
                return;
            }

            // Buckets 2 & 3: rebuild + sign + gatePublish + mark local model on confirm.
            const built = await buildSignedEventForLocalItem(item, buildCtx);
            if (built.skipReason) {
                summary.processed++;
                summary.skipped++;
                emit(item.label);
                return;
            }
            let anyConfirmed = false;
            let anyAssumed = false;
            let lastErr = null;
            let retryable = true;
            let lastSigned = null;
            for (const entry of built.events) {
                lastSigned = entry.signed;
                const res = await sendWithRetry({
                    mode: 'gate', beforeSend: checkSigner,
                    signedEvent: entry.signed,
                    targetRelays: entry.targets || relays,
                    ledger: entry.ledger,
                    articleUrl: entry.articleUrl,
                    transport: publishTransport,
                    maxRetries,
                    callTimeoutMs,
                    controller,
                    onRetry: () => { summary.retries++; emit(`Retrying ${item.label}…`); }
                });
                if (res.status === 'cancelled') { summary.cancelled = true; return; }
                if (res.status === 'confirmed') {
                    anyConfirmed = true;
                    if (typeof built.mark === 'function') await built.mark(entry.signed, entry, res.results);
                } else if (res.status === 'assumed') {
                    anyAssumed = true;
                } else {
                    lastErr = res.error;
                    retryable = res.retryable;
                }
            }
            summary.processed++;
            if (lastErr && !anyConfirmed) {
                recordFailure(item, lastErr, retryable, lastSigned);
            } else if (anyConfirmed) {
                summary.confirmed++;
            } else if (anyAssumed) {
                summary.assumed++;
            } else {
                summary.skipped++;
            }
            emit(item.label);
        } catch (err) {
            summary.processed++;
            recordFailure(item, (err && err.message) || String(err), false);
            emit(item.label);
        }
    }

    for (const phase of phases) {
        if (summary.cancelled) break;
        const phaseItems = phase.items;
        const phaseWorkers = phase.maxWorkers ? Math.min(workerCount, phase.maxWorkers) : workerCount;
        let cursor = 0;
        const runWorker = async () => {
            while (cursor < phaseItems.length && !summary.cancelled) {
                if (!(await waitIfPaused(controller))) { summary.cancelled = true; return; }
                const idx = cursor++;
                if (idx >= phaseItems.length) return;
                await processOne(phaseItems[idx]);
                if (delayMs > 0 && cursor < phaseItems.length && !summary.cancelled) {
                    await sleep(delayMs);
                }
            }
        };
        const pool = [];
        for (let w = 0; w < Math.min(phaseWorkers, phaseItems.length); w++) pool.push(runWorker());
        await Promise.all(pool);
    }

    emit(summary.cancelled ? 'Cancelled' : 'Done');
    return summary;
}

/**
 * Pure helper: extract replaceable keys + event ids from a target relay's
 * fetched corpus records so `planRelayPush` can skip anything the target
 * relay already holds.
 */
export function indexTargetRelayPresence(records) {
    const eventIds = new Set();
    const addresses = new Set();
    for (const r of Array.isArray(records) ? records : []) {
        const ev = r && r.event;
        if (!ev || !ev.id) continue;
        eventIds.add(ev.id);
        const addr = replaceableKey(ev);
        if (addr) addresses.add(addr);
    }
    return { eventIds, addresses };
}
