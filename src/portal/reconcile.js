// Portal reconciliation (Phase 12.6, docs/PORTAL_DESIGN.md).
//
// The local ledger records INTENT ("I published this"); the relays
// record TRUTH. This module diffs them — strictly read-only, per the
// signed-off design (Q5): the portal never writes markPublished and
// never imports remote-only events into local models.
//
// Matching is two-tier per ledger entry:
//   1. exact     — the recorded publishedEventId is on the relays
//   2. by address — some version of the same replaceable address is
//                   (a republish from any device replaces in place,
//                   so the original event id legitimately disappears)
// Neither ⇒ MISSING — the "ledger says 40, relays confirm 37" gap.
//
// The signing pubkey is not recorded on assessment/link/article
// records (only claims grew publishedPubkey in 11.1), so their
// candidate addresses fan out across the portal's resolved identity
// set — exactly the set the corpus was queried with.
//
// Kinds with no publish ledger (comments 30041, accounts 32126,
// 32125, 1985, 10002, 30078, dormant) are 'no-ledger': present on
// relays by design, never an anomaly.

import { ClaimModel } from '../shared/claim-model.js';
import { AssessmentModel } from '../shared/assessment-model.js';
import { EvidenceLinker } from '../shared/evidence-linker.js';
import { EntityModel } from '../shared/entity-model.js';
import { ForensicModel } from '../shared/forensic-model.js';
import { VerdictModel } from '../shared/truth-adjudication-model.js';
import { IntegrityModel } from '../shared/integrity-model.js';
import { listArticleSummaries } from '../shared/archive-cache.js';
import { listRuns, listPredictions, listResolutions } from '../shared/audit/audit-cache.js';
import {
    deriveModuleResultDTag, deriveAggregateAuditDTag
} from '../shared/audit/builders.js';
import { Crypto } from '../shared/crypto.js';
import { isSymmetricRelationship } from '../shared/assessment-taxonomy.js';
import { replaceableKey } from '../shared/nostr-events.js';
import { Utils } from '../shared/utils.js';

// Snapshots remain reserved. Disputes use the signed event journal
// rather than a model ledger. Neither is a missing-ledger anomaly.
const LEDGERED_KINDS = new Set([30023, 30040, 30054, 30055, 0, 30056, 30057, 30058, 30059, 30062, 30063, 30064, 30071]);

async function sha16(s) {
    return (await Crypto.sha256(String(s))).slice(0, 16);
}

const isCoord = (ref) => typeof ref === 'string' && ref.startsWith('30040:');

/**
 * Collect every local "I published this" record, with the candidate
 * relay addresses it should be discoverable under.
 *
 * @param {{pubkeys?: string[]}} opts  the resolved identity set — used
 *        where the signer's pubkey wasn't recorded locally
 * @returns {Promise<Array<{source, localId, label, publishedAt, publishedEventId, addrs}>>}
 */
export async function loadLocalLedger({ pubkeys = [], articles: preloadedArticles = null } = {}) {
    const entries = [];

    try {
        const claims = await ClaimModel.getAll();
        for (const c of Object.values(claims || {})) {
            if (!c || !c.publishedAt || !c.publishedEventId) continue;
            const keys = Array.isArray(c.publishedPubkeys) && c.publishedPubkeys.length
                ? c.publishedPubkeys
                : (c.publishedPubkey ? [c.publishedPubkey] : []);
            // Union recorded pubkey history with the portal's resolved identity
            // set so claims migrated to the active primary key via Relay Sync
            // reconcile cleanly alongside their original publish key.
            const allKeys = [...new Set([...keys, ...pubkeys])];
            entries.push({
                source: 'claim',
                localId: c.id,
                label: c.text || c.id,
                publishedAt: c.publishedAt,
                publishedEventId: c.publishedEventId,
                addrs: allKeys.map((pk) => `30040:${pk}:${c.id}`)
            });
        }
    } catch (err) { Utils.error('Reconcile: claim ledger scan failed', err); }

    try {
        const assessments = await AssessmentModel.getAll();
        for (const a of Object.values(assessments || {})) {
            if (!a || !a.publishedAt || !a.publishedEventId) continue;
            const coord = a.claim_ref && a.claim_ref.coord;
            const addrs = [];
            if (isCoord(coord)) {
                const d = 'assess:' + (await sha16(coord));
                for (const pk of pubkeys) addrs.push(`30054:${pk}:${d}`);
            }
            entries.push({
                source: 'assessment',
                localId: a.id,
                label: (a.claim_ref && a.claim_ref.text) || a.rationale || a.id,
                publishedAt: a.publishedAt,
                publishedEventId: a.publishedEventId,
                addrs
            });
        }
    } catch (err) { Utils.error('Reconcile: assessment ledger scan failed', err); }

    try {
        const links = await EvidenceLinker.getAll();
        for (const l of Object.values(links || {})) {
            if (!l || !l.publishedAt || !l.publishedEventId) continue;
            const addrs = [];
            // Records store endpoints as source_claim_id/target_claim_id
            // (canonical refs — local id for ours, coordinate for
            // foreign). The wire d is recomputable only when both are
            // coordinates (own claims backfill coords at publish, 11.7).
            if (isCoord(l.source_claim_id) && isCoord(l.target_claim_id)) {
                let a = l.source_claim_id;
                let b = l.target_claim_id;
                if (isSymmetricRelationship(l.relationship) && b < a) [a, b] = [b, a];
                const d = 'rel:' + (await sha16(`${a}|${b}|${l.relationship}`));
                for (const pk of pubkeys) addrs.push(`30055:${pk}:${d}`);
            }
            entries.push({
                source: 'link',
                localId: l.id,
                label: `${l.relationship || 'link'} (${l.id})`,
                publishedAt: l.publishedAt,
                publishedEventId: l.publishedEventId,
                addrs
            });
        }
    } catch (err) { Utils.error('Reconcile: link ledger scan failed', err); }

    try {
        const all = await EntityModel.getAll();
        for (const e of Object.values(all || {})) {
            if (!e || !e.publishedAt || !e.publishedEventId) continue;
            const pk = e.keypair && e.keypair.pubkey;
            const addrs = [];
            for (const upk of pubkeys) addrs.push(`30071:${upk}:${e.id}`);
            if (pk) addrs.push(`0:${pk}`);
            entries.push({
                source: 'entity',
                localId: e.id,
                label: e.name || e.id,
                publishedAt: e.publishedAt,
                publishedEventId: e.publishedEventId,
                addrs
            });
        }
    } catch (err) { Utils.error('Reconcile: entity ledger scan failed', err); }

    try {
        const articles = Array.isArray(preloadedArticles) ? preloadedArticles : await listArticleSummaries();
        for (const rec of (articles || [])) {
            if (!rec || !rec.publishedToRelay || !rec.publishedEventId) continue;
            // The archive's urlHash hashes the NORMALIZED url, but the
            // published kind-30023 d-tag hashes the RAW capture url
            // (event-builder) — recompute from rec.url or the address
            // tier never fires (12.7 review fix).
            const wireD = rec.url ? (await Crypto.sha256(rec.url)).slice(0, 16) : null;
            entries.push({
                source: 'article',
                localId: rec.urlHash,
                url: rec.url || null,
                captureUrl: rec.captureUrl || (rec.article && rec.article.url) || null,
                label: (rec.article && rec.article.title) || rec.url || rec.urlHash,
                publishedAt: rec.cachedAt || null,
                publishedEventId: rec.publishedEventId,
                addrs: wireD ? pubkeys.map((pk) => `30023:${pk}:${wireD}`) : []
            });
        }
    } catch (err) { Utils.error('Reconcile: article ledger scan failed', err); }

    // Audit kinds (13.8). The run's per-event ledger marks which of
    // its 30056s/30057 went out; predictions and resolutions carry
    // plain publishedEventId. Wire d-tags are recomputable from the
    // records (the local-id discipline shares the sha16 inputs), and
    // — like assessments — the signer's pubkey isn't recorded, so
    // addresses fan out across the resolved identity set.
    try {
        for (const run of (await listRuns()) || []) {
            if (!run || !run.events) continue;
            for (const [eventKey, mark] of Object.entries(run.events)) {
                if (!mark || !mark.publishedEventId) continue;
                const addrs = [];
                if (eventKey === 'agg') {
                    const d = await deriveAggregateAuditDTag(
                        run.articleHash, run.auditor && run.auditor.id, run.runAt);
                    for (const pk of pubkeys) addrs.push(`30057:${pk}:${d}`);
                } else if (eventKey.startsWith('mod:')) {
                    const r = (run.moduleResults || [])
                        .find((m) => m && m.module === eventKey.slice('mod:'.length));
                    if (r) {
                        // The wire d derives from findings.version
                        // (the builder's source) — the wrapper field
                        // is only the fallback for failed results.
                        const d = await deriveModuleResultDTag(
                            run.articleHash, r.module,
                            (r.findings && r.findings.version) || r.module_version, r.run_at);
                        for (const pk of pubkeys) addrs.push(`30056:${pk}:${d}`);
                    }
                }
                entries.push({
                    source: 'audit',
                    localId: `${run.id}/${eventKey}`,
                    label: eventKey === 'agg'
                        ? `aggregate audit (${run.runAt})`
                        : `module ${eventKey.slice('mod:'.length)} (${run.runAt})`,
                    publishedAt: mark.publishedAt || null,
                    publishedEventId: mark.publishedEventId,
                    addrs
                });
            }
        }
    } catch (err) { Utils.error('Reconcile: audit-run ledger scan failed', err); }

    try {
        for (const p of (await listPredictions()) || []) {
            if (!p || !p.publishedEventId) continue;
            const d = 'pred:' + String(p.id || '').slice('pred_'.length);
            entries.push({
                source: 'prediction',
                localId: p.id,
                label: (p.text || p.id).slice(0, 60),
                publishedAt: p.publishedAt || null,
                publishedEventId: p.publishedEventId,
                addrs: pubkeys.map((pk) => `30058:${pk}:${d}`)
            });
        }
    } catch (err) { Utils.error('Reconcile: prediction ledger scan failed', err); }

    try {
        for (const r of (await listResolutions()) || []) {
            if (!r || !r.publishedEventId) continue;
            const d = 'res:' + String(r.id || '').slice('res_'.length);
            entries.push({
                source: 'resolution',
                localId: r.id,
                label: `${r.outcome || 'resolution'} (${r.prediction_coord || r.id})`.slice(0, 60),
                publishedAt: r.publishedAt || null,
                publishedEventId: r.publishedEventId,
                addrs: pubkeys.map((pk) => `30059:${pk}:${d}`)
            });
        }
    } catch (err) { Utils.error('Reconcile: resolution ledger scan failed', err); }

    try {
        const findings = await ForensicModel.getAll();
        for (const f of Object.values(findings || {})) {
            if (!f || !f.publishedAt || !f.publishedEventId) continue;
            // Union recorded pubkey with resolved identity pubkeys so findings
            // migrated onto the active key via Relay Sync reconcile cleanly.
            const keys = [...new Set([f.publishedPubkey, ...pubkeys].filter(Boolean))];
            const addrs = f.publishedDTag ? keys.map((pk) => `30062:${pk}:${f.publishedDTag}`) : [];
            entries.push({
                source: 'finding',
                localId: f.id,
                label: `${f.maneuver} (${(f.subject_ref && f.subject_ref.label) || ''})`.slice(0, 60),
                publishedAt: f.publishedAt,
                publishedEventId: f.publishedEventId,
                addrs
            });
        }
    } catch (err) { Utils.error('Reconcile: finding ledger scan failed', err); }

    try {
        // Phase 15: adjudicated verdicts (30063). Union recorded pubkey with
        // resolved identities so key-migrated verdicts reconcile cleanly.
        for (const v of await VerdictModel.list() || []) {
            if (!v || !v.publishedAt || !v.publishedEventId) continue;
            const keys = [...new Set([v.publishedPubkey, ...pubkeys].filter(Boolean))];
            const addrs = v.publishedDTag ? keys.map((pk) => `30063:${pk}:${v.publishedDTag}`) : [];
            entries.push({
                source: 'verdict',
                localId: v.id,
                label: `${v.verdict} (${v.proposition_id})`.slice(0, 60),
                publishedAt: v.publishedAt,
                publishedEventId: v.publishedEventId,
                addrs
            });
        }
    } catch (err) { Utils.error('Reconcile: verdict ledger scan failed', err); }

    try {
        // Phase 15: integrity findings (30064).
        for (const f of await IntegrityModel.list() || []) {
            if (!f || !f.publishedAt || !f.publishedEventId) continue;
            const keys = [...new Set([f.publishedPubkey, ...pubkeys].filter(Boolean))];
            const addrs = f.publishedDTag ? keys.map((pk) => `30064:${pk}:${f.publishedDTag}`) : [];
            entries.push({
                source: 'integrity',
                localId: f.id,
                label: `${f.match} (${f.word_proposition_id})`.slice(0, 60),
                publishedAt: f.publishedAt,
                publishedEventId: f.publishedEventId,
                addrs
            });
        }
    } catch (err) { Utils.error('Reconcile: integrity ledger scan failed', err); }

    return entries;
}

function eventTagValue(ev, name) {
    if (!ev || !Array.isArray(ev.tags)) return null;
    for (const t of ev.tags) {
        if (Array.isArray(t) && t[0] === name && typeof t[1] === 'string' && t[1]) return t[1];
    }
    return null;
}

function normalizedArticleUrlOfItem(it) {
    if (!it || it.kind !== 30023) return null;
    const ev = it.event;
    if (ev && Array.isArray(ev.tags)) {
        // Synthetic case briefs / entity pages are kind 30023 with L labels; skip.
        for (const t of ev.tags) {
            if (Array.isArray(t) && t[0] === 'L' && (t[1] === 'xray/case-brief' || t[1] === 'xray/entity-page')) {
                return null;
            }
        }
    }
    const raw = it.url || eventTagValue(ev, 'r') || eventTagValue(ev, 'url') || eventTagValue(ev, 'i');
    if (!raw) return null;
    try { return Utils.normalizeUrl(raw); } catch (_) { return raw; }
}

function buildRelayPresenceIndex(relayItems) {
    const idx = {
        articleUrls: new Set(),
        claimIds: new Set(),
        entityIds: new Set(),
        entityPubkeys: new Set(),
        assessDTags: new Set(),
        linkDTags: new Set(),
        predDTags: new Set(),
        resDTags: new Set(),
        verdictDTags: new Set(),
        integrityDTags: new Set()
    };
    for (const it of (Array.isArray(relayItems) ? relayItems : [])) {
        if (!it || !it.event) continue;
        const ev = it.event;
        const k = ev.kind;
        const d = eventTagValue(ev, 'd');
        if (k === 30023) {
            const norm = normalizedArticleUrlOfItem(it);
            if (norm) idx.articleUrls.add(norm);
        } else if (k === 30040 && d) {
            idx.claimIds.add(d);
        } else if (k === 30071 && d) {
            idx.entityIds.add(d);
        } else if (k === 0 && ev.pubkey) {
            idx.entityPubkeys.add(ev.pubkey);
        } else if (k === 30078 && d && eventTagValue(ev, 'L') === 'xray/entity-sync') {
            idx.entityIds.add(d);
        } else if (k === 30054 && d) {
            idx.assessDTags.add(d);
        } else if (k === 30055 && d) {
            idx.linkDTags.add(d);
        } else if (k === 30058 && d) {
            idx.predDTags.add(d);
        } else if (k === 30059 && d) {
            idx.resDTags.add(d);
        } else if (k === 30063 && d) {
            idx.verdictDTags.add(d);
        } else if (k === 30064 && d) {
            idx.integrityDTags.add(d);
        }
    }
    return idx;
}

const isForeignIncorporated = (r) => Boolean(r && typeof r.suggested_by === 'string' && r.suggested_by.startsWith('nostr:'));

/**
 * Every local record that was never published — ITEMIZED. Each entry:
 * `{ type, id, label, url, created, record }` — enough for the portal
 * to render a browsable "unpublished" row and route an action (open
 * the source article in the reader; the reader's Publish re-runs the
 * selectors, which IS the re-sign path for never-published artifacts).
 * Display-only, like everything else here.
 *
 * Excludes foreign entities, foreign incorporated artifacts, legacy NAC
 * inline article claims, and (when `items` from relays are provided)
 * local records already confirmed present on the relays despite missing
 * a local publish stamp.
 */
export async function listLocalArtifacts({ items: relayItems = [], articles: preloadedArticles = null } = {}) {
    const items = [];
    const push = (type, id, label, url, created, record) =>
        items.push({ type, id, label: label || '', url: url || null, created: created || 0, record });
    const unpublished = (r) => r && (!r.publishedAt || !r.publishedEventId);
    const presence = buildRelayPresenceIndex(relayItems);
    try {
        for (const c of Object.values(await ClaimModel.getAll() || {})) {
            if (!unpublished(c)) continue;
            if (isForeignIncorporated(c)) continue;
            if (c.legacy_article_event_id) continue;
            if (presence.claimIds.has(c.id)) continue;
            push('claim', c.id, (c.text || '').slice(0, 120), c.source_url, c.created, c);
        }
    } catch (_) { /* listed as none */ }
    try {
        for (const a of Object.values(await AssessmentModel.getAll() || {})) {
            if (!unpublished(a)) continue;
            if (isForeignIncorporated(a)) continue;
            const coord = a.claim_ref && a.claim_ref.coord;
            if (isCoord(coord) && presence.assessDTags.size > 0) {
                const d = 'assess:' + (await sha16(coord));
                if (presence.assessDTags.has(d)) continue;
            }
            push('assessment', a.id, (a.rationale || a.labels && a.labels.join(', ') || '').slice(0, 120), null, a.created, a);
        }
    } catch (_) { /* listed as none */ }
    try {
        for (const l of Object.values(await EvidenceLinker.getAll() || {})) {
            if (!unpublished(l)) continue;
            if (isForeignIncorporated(l)) continue;
            if (isCoord(l.source_claim_id) && isCoord(l.target_claim_id) && presence.linkDTags.size > 0) {
                let a = l.source_claim_id;
                let b = l.target_claim_id;
                if (isSymmetricRelationship(l.relationship) && b < a) [a, b] = [b, a];
                const d = 'rel:' + (await sha16(`${a}|${b}|${l.relationship}`));
                if (presence.linkDTags.has(d)) continue;
            }
            push('link', l.id, l.relationship || '', null, l.created, l);
        }
    } catch (_) { /* listed as none */ }
    try {
        for (const e of Object.values(await EntityModel.getAll() || {})) {
            if (!unpublished(e)) continue;
            if (EntityModel.isForeign(e)) continue;
            if (presence.entityIds.has(e.id)) continue;
            const epk = e.keypair && e.keypair.pubkey;
            if (epk && presence.entityPubkeys.has(epk)) continue;
            push('entity', e.id, e.name || '', null, e.created, e);
        }
    } catch (_) { /* listed as none */ }
    try {
        const archiveRows = Array.isArray(preloadedArticles) ? preloadedArticles : await listArticleSummaries();
        for (const r of (archiveRows || [])) {
            if (r && (!r.publishedToRelay || !r.publishedEventId)) {
                const normUrl = r.url ? Utils.normalizeUrl(r.url) : null;
                const normCap = r.captureUrl ? Utils.normalizeUrl(r.captureUrl) : null;
                if ((normUrl && presence.articleUrls.has(normUrl))
                    || (normCap && presence.articleUrls.has(normCap))) continue;
                push('article', r.urlHash, (r.article && r.article.title) || r.url, r.url, r.cachedAt, r);
            }
        }
    } catch (_) { /* listed as none */ }
    try {
        // Verdicts/findings: only CHAIN HEADS list — a superseded
        // ruling never publishes by design, so it is not "local only".
        for (const v of await VerdictModel.list() || []) {
            if (v && !v.superseded_by && unpublished(v)) {
                if (v.publishedDTag && presence.verdictDTags.has(v.publishedDTag)) continue;
                push('verdict', v.id, v.verdict || '', null, v.created, v);
            }
        }
    } catch (_) { /* listed as none */ }
    try {
        for (const f of await IntegrityModel.list() || []) {
            if (f && !f.superseded_by && unpublished(f)) {
                if (f.publishedDTag && presence.integrityDTags.has(f.publishedDTag)) continue;
                push('integrity', f.id, f.match || '', null, f.created, f);
            }
        }
    } catch (_) { /* listed as none */ }
    try {
        // A run is "local only" when NONE of its events went out — a
        // partially-published run is a `missing` problem, not this one.
        for (const run of (await listRuns()) || []) {
            const marks = Object.values((run && run.events) || {});
            if (!marks.some((m) => m && m.publishedEventId)) {
                push('auditRun', run.id, `audit run ${run.runAt || ''}`, null, run.created, run);
            }
        }
    } catch (_) { /* listed as none */ }
    try {
        for (const p of (await listPredictions()) || []) {
            if (unpublished(p)) {
                const d = 'pred:' + String(p.id || '').slice('pred_'.length);
                if (presence.predDTags.has(d)) continue;
                push('prediction', p.id, (p.text || '').slice(0, 120), null, p.created, p);
            }
        }
    } catch (_) { /* listed as none */ }
    try {
        for (const r of (await listResolutions()) || []) {
            if (unpublished(r)) {
                const d = 'res:' + String(r.id || '').slice('res_'.length);
                if (presence.resDTags.has(d)) continue;
                push('resolution', r.id, r.outcome || '', null, r.created, r);
            }
        }
    } catch (_) { /* listed as none */ }
    items.sort((a, b) => (b.created || 0) - (a.created || 0));
    return items;
}

/**
 * Count local records that were never published — the aggregate view
 * over `listLocalArtifacts()` (same iteration, kept for the summary
 * line and existing callers/tests).
 */
export async function countLocalOnly({ items: relayItems = [] } = {}) {
    const counts = {
        claim: 0, assessment: 0, link: 0, entity: 0, article: 0,
        auditRun: 0, prediction: 0, resolution: 0,
        verdict: 0, integrity: 0, total: 0
    };
    const items = await listLocalArtifacts({ items: relayItems });
    for (const it of items) {
        if (Object.prototype.hasOwnProperty.call(counts, it.type)) counts[it.type]++;
    }
    counts.total = items.length;
    return counts;
}

/**
 * Pure diff of ledger entries against the fetched corpus items.
 *
 * @param {Array} ledger  loadLocalLedger() output
 * @param {Array} items   library items (each carries .event)
 * @returns {{
 *   summary: {ledgerPublished, confirmed, missing, remoteOnly},
 *   missing: Array,                       // ledger entries no relay returned
 *   statusByEventId: Object<string,string> // 'confirmed' | 'remote-only' | 'no-ledger'
 * }}
 */
export function reconcile(ledger, items) {
    const list = Array.isArray(items) ? items : [];
    const entries = Array.isArray(ledger) ? ledger : [];

    const itemIds = new Set(list.map((i) => i.id));
    const itemAddrs = new Set();
    const itemArticleUrls = new Set();
    for (const item of list) {
        const addr = replaceableKey(item.event);
        if (addr) itemAddrs.add(addr);
        if (item && item.kind === 30023) {
            const norm = normalizedArticleUrlOfItem(item);
            if (norm) itemArticleUrls.add(norm);
        }
    }

    const missing = [];
    let confirmed = 0;
    const ledgerIds = new Set();
    const ledgerAddrs = new Set();
    const ledgerArticleUrls = new Set();
    for (const entry of entries) {
        ledgerIds.add(entry.publishedEventId);
        for (const addr of entry.addrs) ledgerAddrs.add(addr);
        const normUrl = entry.source === 'article' && entry.url ? Utils.normalizeUrl(entry.url) : null;
        const normCap = entry.source === 'article' && entry.captureUrl ? Utils.normalizeUrl(entry.captureUrl) : null;
        if (normUrl) ledgerArticleUrls.add(normUrl);
        if (normCap) ledgerArticleUrls.add(normCap);

        if (itemIds.has(entry.publishedEventId)) {
            confirmed++;
            entry.status = 'confirmed';
        } else if (entry.addrs.some((a) => itemAddrs.has(a))) {
            confirmed++;
            entry.status = 'confirmed-version';
        } else if ((normUrl && itemArticleUrls.has(normUrl)) || (normCap && itemArticleUrls.has(normCap))) {
            // Raw vs normalized URL d-tag fallback: archive-cache normalizes
            // rec.url while the published 30023 d-tag hashed the raw URL.
            confirmed++;
            entry.status = 'confirmed-version';
        } else {
            entry.status = 'missing';
            missing.push(entry);
        }
    }

    const statusByEventId = {};
    let remoteOnly = 0;
    for (const item of list) {
        if (!LEDGERED_KINDS.has(item.kind)) {
            statusByEventId[item.id] = 'no-ledger';
            continue;
        }
        const addr = replaceableKey(item.event);
        const normArtUrl = item.kind === 30023 ? normalizedArticleUrlOfItem(item) : null;
        if (ledgerIds.has(item.id)
            || (addr && ledgerAddrs.has(addr))
            || (normArtUrl && ledgerArticleUrls.has(normArtUrl))) {
            statusByEventId[item.id] = 'confirmed';
        } else {
            statusByEventId[item.id] = 'remote-only';
            remoteOnly++;
        }
    }

    return {
        summary: {
            ledgerPublished: entries.length,
            confirmed,
            missing: missing.length,
            remoteOnly
        },
        missing,
        statusByEventId
    };
}
