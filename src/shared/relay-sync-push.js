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
//   4. entitySync  — encrypted kind-30078 entity backups (carrying
//                    entity private keys) + kind-10002 NIP-65 relay list.
//
// All relay publishing routes through `publish-gate.js` (`rebroadcastEvent`
// for verbatim signed events, `gatePublish` for newly signed events).
// Pure + storage only: ZERO DOM references, ZERO nostr-client.js imports.

import { Storage } from './storage.js';
import { Crypto } from './crypto.js';
import { Signer } from './signer.js';
import { LocalKeyManager } from './local-key-manager.js';
import { EventBuilder } from './event-builder.js';
import { buildEntityRecordEvent } from './identity-builders.js';
import { dedupeReplaceable, replaceableKey } from './nostr-events.js';
import { EntityModel } from './entity-model.js';
import { ClaimModel } from './claim-model.js';
import { QuoteModel } from './quote-model.js';
import { QuestionModel } from './question-model.js';
import { buildQuoteEvent, buildQuestionEvent } from './atom-builders.js';
import { AssessmentModel } from './assessment-model.js';
import { EvidenceLinker } from './evidence-linker.js';
import { ForensicModel } from './forensic-model.js';
import { TruthAdjudicationModel, VerdictModel } from './truth-adjudication-model.js';
import { IntegrityModel } from './integrity-model.js';
import { listArticles, saveArticle, getArticle } from './archive-cache.js';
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
import { normalizeSyncRelayUrl, waitIfPaused } from './relay-sync-pull.js';

const SYNC_KEY_NAME = 'xray:user';
const ENTITY_SYNC_SCHEMA_VERSION = 1;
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
    entityKind0: 0,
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
const COORD_RE = /^(\d+):([0-9a-f]{64}):(.*)$/i;
const JUDGMENT_KINDS = new Set([30054, 30055, 30056, 30057, 30058, 30059, 30060, 30061, 30062, 30063, 30064, 1985, 30068, 30069, 30070]);

/**
 * Rewrite an event authored by one of the user's older keys into an unsigned
 * event ready to be signed by `activePubkey` (1B single-pubkey consolidation).
 *
 * - Refuses `kind 0` (re-signing an entity's profile would overwrite the
 *   user's own NOSTR profile!) and `kind 30078` (NIP-44 ciphertext tied to
 *   the old key — Bucket 4 re-encrypts entities freshly to `activePubkey`).
 * - Preserves `kind`, `content`, and original `created_at`.
 * - Rewrites `a`-tag coordinates referencing `<kind>:<oldPk>:<d>` when
 *   `<oldPk>` is in `migratedPubkeys` so migrated judgments stay linked to
 *   their migrated claims/predictions without touching foreign pubkeys.
 * - Appends a deduped provenance tag `['migrated-from', oldPubkey, oldId]`.
 */
export function buildMigratedEvent(oldEvent, activePubkey, { migratedPubkeys = null } = {}) {
    if (!oldEvent || typeof oldEvent !== 'object') return null;
    if (oldEvent.kind === 0 || oldEvent.kind === 30078) return null;
    const targetPk = String(activePubkey || '').toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(targetPk)) {
        throw new Error('buildMigratedEvent: 64-char hex activePubkey required');
    }
    const oldPk = String(oldEvent.pubkey || '').toLowerCase();
    const rewriteSet = new Set();
    if (oldPk) rewriteSet.add(oldPk);
    if (migratedPubkeys) {
        for (const pk of migratedPubkeys) {
            if (typeof pk === 'string' && /^[0-9a-f]{64}$/i.test(pk)) rewriteSet.add(pk.toLowerCase());
        }
    }
    rewriteSet.delete(targetPk);

    const nextTags = [];
    let hasProvenance = false;
    for (const rawTag of Array.isArray(oldEvent.tags) ? oldEvent.tags : []) {
        if (!Array.isArray(rawTag)) continue;
        const tag = rawTag.map((v) => String(v));
        if (tag[0] === 'migrated-from' && tag[1] === oldPk && tag[2] === String(oldEvent.id || '')) {
            hasProvenance = true;
        }
        if (tag[0] === 'a' && typeof tag[1] === 'string') {
            const m = COORD_RE.exec(tag[1]);
            if (m && rewriteSet.has(m[2].toLowerCase())) {
                tag[1] = `${m[1]}:${targetPk}:${m[3]}`;
            }
        }
        nextTags.push(tag);
    }
    if (!hasProvenance && oldPk && oldEvent.id) {
        nextTags.push(['migrated-from', oldPk, String(oldEvent.id)]);
    }

    return {
        kind: oldEvent.kind,
        pubkey: targetPk,
        created_at: Number.isFinite(oldEvent.created_at) ? oldEvent.created_at : Math.floor(Date.now() / 1000),
        tags: nextTags,
        content: typeof oldEvent.content === 'string' ? oldEvent.content : ''
    };
}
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

function serializeEntitySyncRecord(entity) {
    return JSON.stringify({
        schemaVersion: ENTITY_SYNC_SCHEMA_VERSION,
        id: entity.id,
        name: entity.name,
        type: entity.type,
        description: entity.description || '',
        nip05: entity.nip05 || '',
        canonical_id: entity.canonical_id || null,
        created: entity.created || Math.floor(Date.now() / 1000),
        updated: entity.updated || Math.floor(Date.now() / 1000),
        publishedAt: entity.publishedAt || null,
        publishedEventId: entity.publishedEventId || null,
        keypair: {
            privateKey: entity.keypair.privateKey,
            pubkey: entity.keypair.pubkey,
            npub: entity.keypair.npub,
            nsec: entity.keypair.nsec
        }
    });
}

async function resolveSyncSigningKey() {
    // 1A: Prefer the active primary identity for all new sync writes (30078,
    // 10002) so every archive artifact shares ONE author pubkey on single-key
    // private relays. Fall back to legacy `xray:user` only when no primary
    // identity is configured.
    const primary = await Storage.primaryIdentity.get().catch(() => null);
    if (primary && primary.privateKey) {
        return { privateKey: primary.privateKey, pubkey: primary.pubkey, source: 'primary' };
    }
    await LocalKeyManager.init().catch(() => {});
    const syncKey = LocalKeyManager.getKey(SYNC_KEY_NAME);
    if (syncKey && syncKey.privateKey) {
        return { privateKey: syncKey.privateKey, pubkey: syncKey.pubkey, source: 'sync-key' };
    }
    return null;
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
    migrateOtherKeys = false,
    publishEntityKind0 = null
} = {}) {
    const relays = [...new Set(targetRelays.map(normalizeSyncRelayUrl).filter(Boolean))];
    if (relays.length === 0) throw new Error('Select at least one target relay.');

    const targetIds = knownTargetEventIds instanceof Set ? knownTargetEventIds : new Set();
    const targetAddrs = knownTargetAddresses instanceof Set ? knownTargetAddresses : new Set();

    await LocalKeyManager.init().catch(() => {});

    const [
        journalRows, articles, claimsMap, quotesMap, questionsMap, entitiesMap, assessmentsMap,
        linksMap, findingsMap, verdicts, integrityFindings,
        predictions, resolutions, runs, syncKey, prefs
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
        Storage.preferences.get().catch(() => ({}))
    ]);

    const resolvedActivePubkey = (typeof activePubkey === 'string' && /^[0-9a-f]{64}$/i.test(activePubkey))
        ? activePubkey.toLowerCase()
        : (syncKey && syncKey.pubkey ? syncKey.pubkey.toLowerCase() : null);
    const emitKind0 = publishEntityKind0 === null
        ? !!(prefs && prefs.publish_entity_kind0)
        : !!publishEntityKind0;

    // When a live probe of the target relay completed cleanly (no errors, not
    // truncated), trust the live relay's actual event set over stale local
    // journal confirmation stamps (e.g. if the target relay was reset/pruned).
    const trustJournalConfirms = !targetProbeComplete;
    const journalById = new Map();
    const confirmedJournalAddrs = new Set();
    const confirmedMigratedFromIds = new Set();
    const activeLatestCreatedByAddr = new Map();
    for (const r of journalRows || []) {
        if (!r || !r.eventId) continue;
        journalById.set(r.eventId, r);
        const allTargetsConfirmed = trustJournalConfirms && relays.every((url) => hasConfirmedRelay(r, url));
        if (allTargetsConfirmed) {
            if (r.address) confirmedJournalAddrs.add(r.address);
            const migTag = (r.event && Array.isArray(r.event.tags))
                ? r.event.tags.find((t) => Array.isArray(t) && t[0] === 'migrated-from' && t[2])
                : null;
            if (migTag && migTag[2]) confirmedMigratedFromIds.add(migTag[2]);
        }
        const rPk = String((r.event && r.event.pubkey) || r.pubkey || '').toLowerCase();
        if (resolvedActivePubkey && rPk === resolvedActivePubkey && r.address) {
            const prevTs = activeLatestCreatedByAddr.get(r.address) || 0;
            const curTs = Number(r.createdAt || (r.event && r.event.created_at) || 0);
            if (curTs >= prevTs) activeLatestCreatedByAddr.set(r.address, curTs);
        }
    }

    const confirmedOnAllTargets = (row) => {
        if (!skipConfirmedOnTarget) return false;
        if (row && targetIds.has(row.eventId)) return true;
        if (row && row.address && targetAddrs.has(row.address)) return true;
        return trustJournalConfirms && relays.every((url) => hasConfirmedRelay(row, url));
    };

    const migratedAddressOf = (ev, targetPk) => {
        if (!ev || !targetPk) return null;
        return replaceableKey({ ...ev, pubkey: targetPk });
    };

    // --- Bucket 1: Signed events from xray-events (verbatim or 1B migrated) ---
    const nonHeld = (journalRows || []).filter((r) => r && r.event && r.event.id && r.event.sig
        && (!r.flush || r.flush.state !== 'held'));
    let verbatimRows = nonHeld;
    if (latestOnly) {
        const winningIds = new Set(dedupeReplaceable(nonHeld.map((r) => r.event)).map((e) => e.id));
        verbatimRows = nonHeld.filter((r) => winningIds.has(r.eventId));
    }

    const verbatim = [];
    const migratedSourcePubkeys = new Set();
    let verbatimDirect = 0;
    let verbatimMigrated = 0;
    let skippedConfirmed = 0;
    let skippedEntityKind0 = 0;

    // When consolidating multiple older keys (e.g. legacy NAC keys + older X-Ray
    // keys) onto one active primary pubkey with `latestOnly`, keep only the
    // newest candidate per migrated addressable coordinate so superseded drafts
    // from older keys aren't pushed redundantly.
    const bestMigEventByAddr = new Map();
    if (latestOnly && migrateOtherKeys && resolvedActivePubkey) {
        for (const row of verbatimRows) {
            const rowPk = String((row.event && row.event.pubkey) || row.pubkey || '').toLowerCase();
            if (!rowPk || rowPk === resolvedActivePubkey) continue;
            if (row.kind === 30078 || row.kind === 10002 || row.kind === 0) continue;
            const migAddr = migratedAddressOf(row.event, resolvedActivePubkey);
            if (!migAddr) continue;
            const curTs = Number(row.createdAt || (row.event && row.event.created_at) || 0);
            const prev = bestMigEventByAddr.get(migAddr);
            if (!prev || curTs > prev.ts) bestMigEventByAddr.set(migAddr, { id: row.eventId, ts: curTs });
        }
    }

    for (const row of verbatimRows) {
        const rowPk = String((row.event && row.event.pubkey) || row.pubkey || '').toLowerCase();
        // 1C: Legacy per-entity kind-0 profiles are replaced by primary-signed
        // kind-30071 records unless legacy kind-0 publishing is explicitly enabled.
        if (row.kind === 0 && !emitKind0) {
            skippedEntityKind0++;
            continue;
        }
        const isOtherKey = !!(migrateOtherKeys && resolvedActivePubkey && rowPk && rowPk !== resolvedActivePubkey);
        if (isOtherKey) {
            // Encrypted 30078 blobs and 10002 relay lists from older keys are
            // superseded by Bucket 4 (freshly signed/encrypted with activePubkey);
            // kind 0 entity profiles are superseded by kind 30071.
            if (row.kind === 30078 || row.kind === 10002 || row.kind === 0) continue;
            if (skipConfirmedOnTarget && confirmedMigratedFromIds.has(row.eventId)) {
                skippedConfirmed++;
                continue;
            }
            const migAddr = migratedAddressOf(row.event, resolvedActivePubkey);
            if (migAddr) {
                const winner = bestMigEventByAddr.get(migAddr);
                if (winner && winner.id !== row.eventId) {
                    skippedConfirmed++;
                    continue;
                }
                if (skipConfirmedOnTarget && (targetAddrs.has(migAddr) || confirmedJournalAddrs.has(migAddr))) {
                    skippedConfirmed++;
                    continue;
                }
                const activeTs = activeLatestCreatedByAddr.get(migAddr);
                const oldTs = Number(row.createdAt || (row.event && row.event.created_at) || 0);
                if (activeTs !== undefined && activeTs >= oldTs) {
                    skippedConfirmed++;
                    continue;
                }
            }
            migratedSourcePubkeys.add(rowPk);
            verbatimMigrated++;
            verbatim.push({
                bucket: 'verbatim',
                id: row.eventId,
                kind: row.kind,
                label: journalRowLabel(row),
                event: row.event,
                articleUrl: row.articleUrl || null,
                migrate: true,
                sourcePubkey: rowPk
            });
            continue;
        }

        if (confirmedOnAllTargets(row)) { skippedConfirmed++; continue; }
        verbatimDirect++;
        verbatim.push({
            bucket: 'verbatim',
            id: row.eventId,
            kind: row.kind,
            label: journalRowLabel(row),
            event: row.event,
            articleUrl: row.articleUrl || null,
            migrate: false,
            sourcePubkey: rowPk || null
        });
    }

    // --- Buckets 2 & 3: Pre-journal published vs Unpublished local -----
    const preJournal = [];
    const unpublished = [];

    const classifyLocalRecord = (item, publishedEventId, isPublished) => {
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
    for (const ent of Object.values(entitiesMap || {})) {
        if (!ent || EntityModel.isForeign(ent) || !ent.keypair || !ent.keypair.privateKey) continue;
        const recAddr = resolvedActivePubkey ? `30071:${resolvedActivePubkey}:${ent.id}` : null;
        const has30071OnTarget = !!(skipConfirmedOnTarget && recAddr
            && (targetAddrs.has(recAddr) || confirmedJournalAddrs.has(recAddr)));
        const isPublished = !!(ent.publishedAt && ent.publishedEventId);
        const journalRow = ent.publishedEventId ? journalById.get(ent.publishedEventId) : null;
        // 1C: If this entity was previously published via legacy kind-0 (skipped
        // in Bucket 1 when emitKind0=false), queue it in preJournal so it
        // publishes as a primary-signed kind-30071 record!
        const coveredByBucket1 = !!(journalRow && (journalRow.kind === 30071 || (emitKind0 && journalRow.kind === 0)));
        if (isPublished) {
            if (has30071OnTarget) { skippedConfirmed++; continue; }
            if (coveredByBucket1) continue;
            if (skipConfirmedOnTarget && ent.publishedEventId && targetIds.has(ent.publishedEventId) && emitKind0) {
                skippedConfirmed++;
                continue;
            }
            preJournal.push({
                id: ent.id,
                model: 'entity',
                kind: PLAN_MODEL_KIND.entity,
                label: ent.name || ent.id,
                record: ent,
                bucket: 'preJournal'
            });
        } else {
            if (has30071OnTarget) { skippedConfirmed++; continue; }
            unpublished.push({
                id: ent.id,
                model: 'entity',
                kind: PLAN_MODEL_KIND.entity,
                label: ent.name || ent.id,
                record: ent,
                bucket: 'unpublished'
            });
        }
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
    if (syncKey) {
        for (const ent of Object.values(entitiesMap || {})) {
            if (!ent || EntityModel.isForeign(ent) || !ent.keypair || !ent.keypair.privateKey) continue;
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
        warnings.push('No local sync or primary private key available — encrypted entity backup (30078) cannot be pushed.');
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
        migrateOtherKeys: !!migrateOtherKeys,
        publishEntityKind0: emitKind0,
        migratedSourcePubkeys: [...migratedSourcePubkeys],
        skippedConfirmed,
        skippedEntityKind0,
        warnings,
        counts: {
            verbatim: verbatim.length,
            verbatimDirect,
            verbatimMigrated,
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
        verdictsById, integrityById, canon, publishEntityKind0
    } = ctx;

    if (item.model === 'entity') {
        const ent = item.record;
        let canonicalNpub = null;
        if (ent.canonical_id && entities[ent.canonical_id] && entities[ent.canonical_id].keypair) {
            canonicalNpub = entities[ent.canonical_id].keypair.npub || null;
        }
        // Canonical 1C path: primary-signed addressable EntityRecord (kind 30071)
        // so single-pubkey private relays accept every entity under one pubkey.
        const unsignedRec = buildEntityRecordEvent({
            entity: ent,
            userPubkey,
            canonicalNpub,
            about: null,
            externalIds: ent.external_ids || []
        });
        const signedRec = await signUserEvent({ ...unsignedRec, pubkey: userPubkey });
        const builtEvents = [{ signed: signedRec, articleUrl: null, ledger: { model: 'entity', localId: ent.id } }];

        // Optional legacy per-entity kind-0 profile (off by default).
        if (publishEntityKind0 && ent.keyName && ent.keypair && ent.keypair.privateKey) {
            const unsigned = EventBuilder.buildProfileEvent(ent, canonicalNpub, null, ent.external_ids || []);
            // Custody rule (TEAM_CASE_DESIGN §2.1): entity keys sign ONLY kind-0 profiles here.
            if (unsigned.kind !== 0) throw new Error('custody rule: relay-sync entity signing permits kind 0 only');
            const signedKind0 = await LocalKeyManager.signEvent(unsigned, ent.keyName);
            builtEvents.push({ signed: signedKind0, articleUrl: null, ledger: { model: 'entity', localId: ent.id } });
        }

        return {
            events: builtEvents,
            mark: async (ev) => {
                if (ev && ev.kind === 30071) await EntityModel.markPublished(ent.id, ev.id);
            }
        };
    }

    if (item.model === 'article') {
        const rec = item.record;
        let art = rec.article;
        if (await archivedDraftIsCanonical(art)) {
            art = { ...art, content: archivedDraftSource(art), _contentIsMarkdown: true };
        }
        const taggedEntities = [];
        for (const ref of (art.entities || [])) {
            const ent = ref && ref.entity_id && entities[ref.entity_id];
            if (ent) taggedEntities.push(ent);
        }
        const unsigned = await EventBuilder.buildArticleEvent(art, taggedEntities, userPubkey);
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
            const pk = entities[eid] && entities[eid].keypair && entities[eid].keypair.pubkey;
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

async function buildSignedEntitySyncItem(item, syncKey, convKey) {
    if (item.model === 'entitySync') {
        const ent = item.record;
        const payload = serializeEntitySyncRecord(ent);
        const ct = await Crypto.nip44Encrypt(payload, convKey);
        const unsigned = EventBuilder.buildEntitySyncEvent(ent.id, ct, ent.type, syncKey.pubkey);
        return await Crypto.signEvent(unsigned, syncKey.privateKey);
    }
    if (item.model === 'relayList') {
        const unsigned = EventBuilder.buildRelayListEvent(item.relays, syncKey.pubkey);
        return await Crypto.signEvent(unsigned, syncKey.privateKey);
    }
    return null;
}

/**
 * Keep local publish ledgers in sync when Bucket 1 single-pubkey migration
 * re-signs an older event onto `userPubkey`. Covers every ledgered kind so
 * Portal reconciliation immediately confirms migrated items instead of
 * flagging stale old event IDs or old pubkeys.
 */
async function syncMigratedLocalLedger(signedMig, oldEvent, articleUrl, userPubkey) {
    if (!signedMig || !signedMig.id) return;
    const tagVal = (ev, name) => {
        if (!ev || !Array.isArray(ev.tags)) return null;
        for (const t of ev.tags) {
            if (Array.isArray(t) && t[0] === name && typeof t[1] === 'string' && t[1]) return t[1];
        }
        return null;
    };
    const k = signedMig.kind;
    const dTag = tagVal(signedMig, 'd');
    const oldId = oldEvent && oldEvent.id;

    if (k === 30040) {
        if (dTag) await ClaimModel.markPublished(dTag, signedMig.id, userPubkey);
        return;
    }
    if (k === 30073) {
        if (dTag) await QuoteModel.markPublished(dTag, signedMig.id, userPubkey);
        return;
    }
    if (k === 30072) {
        if (dTag) await QuestionModel.markPublished(dTag, signedMig.id, userPubkey);
        return;
    }
    if (k === 30071) {
        if (dTag) await EntityModel.markPublished(dTag, signedMig.id);
        return;
    }
    if (k === 30023) {
        const urlCandidate = articleUrl || tagVal(signedMig, 'r') || tagVal(signedMig, 'url') || tagVal(oldEvent, 'r');
        let rec = urlCandidate ? await getArticle(urlCandidate).catch(() => null) : null;
        if (!rec && oldId) {
            const all = await listArticles().catch(() => []);
            rec = all.find((r) => r && r.publishedEventId === oldId) || null;
        }
        if (rec && rec.article) {
            await saveArticle({
                article: rec.article,
                source: rec.source || 'capture',
                publishedToRelay: true,
                publishedEventId: signedMig.id
            });
        }
        return;
    }
    if (k === 30054 && oldId) {
        const all = await AssessmentModel.getAll().catch(() => ({}));
        for (const a of Object.values(all || {})) {
            if (a && a.publishedEventId === oldId) await AssessmentModel.markPublished(a.id, signedMig.id);
        }
        return;
    }
    if (k === 30055 && oldId) {
        const all = await EvidenceLinker.getAll().catch(() => ({}));
        for (const l of Object.values(all || {})) {
            if (l && l.publishedEventId === oldId) await EvidenceLinker.markPublished(l.id, signedMig.id);
        }
        return;
    }
    if (k === 30062) {
        const all = await ForensicModel.getAll().catch(() => ({}));
        for (const f of Object.values(all || {})) {
            if (f && ((oldId && f.publishedEventId === oldId) || (dTag && f.publishedDTag === dTag))) {
                await ForensicModel.markPublished(f.id, signedMig.id, userPubkey, dTag || f.publishedDTag);
            }
        }
        return;
    }
    if (k === 30063) {
        const all = await VerdictModel.list().catch(() => []);
        for (const v of (all || [])) {
            if (v && ((oldId && v.publishedEventId === oldId) || (dTag && v.publishedDTag === dTag))) {
                await VerdictModel.markPublished(v.id, signedMig.id, userPubkey, dTag || v.publishedDTag);
            }
        }
        return;
    }
    if (k === 30064) {
        const all = await IntegrityModel.list().catch(() => []);
        for (const f of (all || [])) {
            if (f && ((oldId && f.publishedEventId === oldId) || (dTag && f.publishedDTag === dTag))) {
                await IntegrityModel.markPublished(f.id, signedMig.id, userPubkey, dTag || f.publishedDTag);
            }
        }
        return;
    }
    if (k === 30058) {
        const all = await listPredictions().catch(() => []);
        for (const p of (all || [])) {
            const pd = 'pred:' + String(p && p.id || '').slice('pred_'.length);
            if (p && ((oldId && p.publishedEventId === oldId) || (dTag && pd === dTag))) {
                await PredictionModel.markPublished(p.id, signedMig.id, userPubkey);
            }
        }
        return;
    }
    if (k === 30059) {
        const all = await listResolutions().catch(() => []);
        for (const r of (all || [])) {
            const rd = 'res:' + String(r && r.id || '').slice('res_'.length);
            if (r && ((oldId && r.publishedEventId === oldId) || (dTag && rd === dTag))) {
                await ResolutionModel.markPublished(r.id, signedMig.id, userPubkey);
            }
        }
        return;
    }
    if ((k === 30056 || k === 30057) && oldId) {
        const runs = await listRuns().catch(() => []);
        for (const run of (runs || [])) {
            for (const [eventKey, mark] of Object.entries((run && run.events) || {})) {
                if (mark && mark.publishedEventId === oldId) {
                    await AuditRunModel.markEventPublished(run.id, eventKey, signedMig.id, userPubkey);
                }
            }
        }
    }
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
    controller, onRetry
}) {
    const eventBytes = estimateEventBytes(signedEvent);
    const isOversizedDrop = (errStr) => eventBytes >= OVERSIZED_NO_RETRY_BYTES
        && /code 1006|too large|payload|frame|max_message_length|timed out/i.test(String(errStr || ''));
    let lastError = 'no relay confirmed';
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
        if (!(await waitIfPaused(controller))) return { status: 'cancelled' };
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

    const emitKind0 = !!(plan && plan.publishEntityKind0);
    const migratedPubkeys = new Set((plan && Array.isArray(plan.migratedSourcePubkeys)) ? plan.migratedSourcePubkeys : []);
    for (const it of selected) {
        if (it && it.migrate && it.sourcePubkey) migratedPubkeys.add(it.sourcePubkey);
    }

    // Resolve signing context lazily — needed for local models, migrated old-key
    // events, or entitySync items.
    const needsMigrateSign = selected.some((it) => it.bucket === 'verbatim' && it.migrate);
    const needsLocalModels = selected.some((it) => it.bucket === 'preJournal' || it.bucket === 'unpublished');
    const needsUserSign = needsLocalModels || needsMigrateSign;
    const needsEntitySign = emitKind0 && selected.some((it) => (it.bucket === 'preJournal' || it.bucket === 'unpublished') && it.model === 'entity');
    const needsSyncKey = selected.some((it) => it.bucket === 'entitySync');

    let userPubkey = null;
    if (needsUserSign) {
        userPubkey = await activeSigner.getPublicKey();
    }
    if (needsEntitySign || needsSyncKey) {
        await LocalKeyManager.init().catch(() => {});
    }
    let syncKey = null;
    let convKey = null;
    if (needsSyncKey) {
        syncKey = await resolveSyncSigningKey();
        if (syncKey) {
            convKey = await Crypto.nip44GetConversationKey(syncKey.privateKey, syncKey.pubkey);
        }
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
            signUserEvent: (ev) => activeSigner.signEvent(ev),
            entities,
            claims,
            propositions,
            verdictsById,
            integrityById,
            canon,
            publishEntityKind0: emitKind0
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
                if (item.migrate) {
                    const unsignedMig = buildMigratedEvent(item.event, userPubkey, { migratedPubkeys });
                    if (!unsignedMig) {
                        summary.processed++;
                        summary.skipped++;
                        emit(item.label);
                        return;
                    }
                    const signedMig = await activeSigner.signEvent(unsignedMig);
                    const res = await sendWithRetry({
                        mode: 'gate',
                        signedEvent: signedMig,
                        targetRelays: relays,
                        ledger: null,
                        articleUrl: item.articleUrl || null,
                        transport: publishTransport,
                        maxRetries,
                        callTimeoutMs,
                        controller,
                        onRetry: () => { summary.retries++; emit(`Rate-limited, retrying ${item.label}…`); }
                    });
                    if (res.status === 'cancelled') { summary.cancelled = true; return; }
                    summary.processed++;
                    if (res.status === 'confirmed') {
                        summary.confirmed++;
                        await syncMigratedLocalLedger(signedMig, item.event, item.articleUrl, userPubkey).catch(() => {});
                    } else if (res.status === 'assumed') summary.assumed++;
                    else recordFailure(item, res.error, res.retryable, signedMig);
                    emit(item.label);
                    return;
                }
                const res = await sendWithRetry({
                    mode: 'verbatim',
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
                const signed = await buildSignedEntitySyncItem(item, syncKey, convKey);
                if (!signed) { summary.processed++; summary.skipped++; emit(item.label); return; }
                const res = await sendWithRetry({
                    mode: 'gate',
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
                    mode: 'gate',
                    signedEvent: entry.signed,
                    targetRelays: relays,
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
                    if (typeof built.mark === 'function') await built.mark(entry.signed, entry);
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
