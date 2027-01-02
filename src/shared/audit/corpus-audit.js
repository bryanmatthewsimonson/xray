// Corpus-scale audit plan + shared draft store — CA.1
// (docs/CORPUS_AUDIT_KICKOFF.md). The pure half of "Audit corpus…":
// for each archive-backed case member, compute the EXACT auditable
// text + hash the reader's audit buttons would (same assembleArticleBody
// → auditableSlice → canonical hash pipeline), then join against the
// runs ledger so already-audited members are free (P9: old runs stay
// valid under their recorded versions. A change in the attached sources
// can warrant a new run, with a fresh cost confirmation).
//
// The draft store here is the SAME storage keys the reader's thorough
// path uses (xray:audit:draft:<hash>) — a reader-started draft resumes
// in the portal and vice versa; a crash mid-corpus costs nothing
// already paid for. The one-request-builder rule (the corpus-v4
// lesson) applies: the portal runner sends byte-identical
// xray:audit:module requests, so runs, drafts, and staleness semantics
// never fork.

import { Crypto } from '../crypto.js';
import { CURRENT_MODULE_VERSIONS, MODULE_NAMES, OPINION_RUN_MODULES } from './findings-schemas.js';
import { EventBuilder } from '../event-builder.js';
import { auditableSlice, auditFamilyFor } from './assemble.js';
import { articleHash } from './article-hash.js';
import { suggestSourceType } from '../truth-taxonomy.js';

export const AUDIT_DRAFT_PREFIX = 'xray:audit:draft:';

function storageArea() {
    return globalThis.chrome?.storage?.local || globalThis.browser?.storage?.local;
}

export const comparisonModule = family => family === 'opinion' ? 'premise_accuracy' : 'source_quality';

// The article hash identifies what was audited, not the evidence available
// at the time. Keep this digest local, outside the findings and wire body.
export function sourceContextKey(family, entries) {
    const module = comparisonModule(family);
    return Crypto.sha256(JSON.stringify([module, CURRENT_MODULE_VERSIONS[module], entries]));
}

export function reusableAuditModules(draft, family, sourceKey) {
    const names = family === 'opinion' ? OPINION_RUN_MODULES : MODULE_NAMES;
    return Object.fromEntries(names.filter(name => draft?.modules?.[name]
        && (name !== comparisonModule(family) || draft.sourceKey === sourceKey))
        .map(name => [name, draft.modules[name]]));
}

/**
 * The corpus audit plan. `records` are archive records (case members);
 * `runs` is the audit ledger (listRuns()). Members join as audited via
 * the run's articleHash OR its captureArticleHash alias (truncated
 * captures key their runs to the slice hash — the alias is how
 * capture-keyed surfaces still find them).
 *
 * @returns {Promise<{pending: Array, audited: Array, skipped: Array}>}
 *   entries: { url, title, markdown, truncated, chars, localHash,
 *              captureHash }
 */
export async function planCorpusAudit({ records = [], runs = [], sourcesFor } = {}) {
    const byHash = new Map();
    for (const run of runs) {
        for (const hash of [run?.articleHash, run?.captureArticleHash]) {
            if (!hash) continue;
            const prior = byHash.get(hash);
            if (!prior || run.runAt > prior.runAt) byHash.set(hash, run);
        }
    }
    const pending = [];
    const audited = [];
    const skipped = [];
    for (const rec of records) {
        if (!rec || !rec.article) continue;
        const fullBody = EventBuilder.assembleArticleBody(rec.article) || '';
        if (!fullBody.trim()) {
            skipped.push({ url: rec.url || '', why: 'no auditable text' });
            continue;
        }
        const slice = auditableSlice(fullBody);
        const localHash = await articleHash(slice.text);
        const entry = {
            url: rec.url || '',
            title: (rec.article && rec.article.title) || rec.url || '',
            markdown: slice.text,
            truncated: !!slice.truncated,
            chars: slice.text.length,
            localHash,
            // The join alias for truncated captures (import.js stores it
            // only when it differs from the slice hash).
            captureHash: (rec.articleHash && rec.articleHash !== localHash) ? rec.articleHash : null,
            metadata: memberAuditMetadata(rec),
            // Declared source_type wins; else the capture-time suggestion.
            sourceType: rec.article.source_type || suggestSourceType(rec.article) || '',
            // R5/OP.4 — each member audits under its OWN family; the
            // OQ.4 forced case (declared reporting over an opinion
            // signal) keeps the standing caveat, exactly as the reader.
            family: auditFamilyFor(rec.article),
            forcedOpinion: auditFamilyFor(rec.article) === 'news'
                && suggestSourceType(rec.article) === 'analysis'
        };
        const run = byHash.get(localHash) || byHash.get(rec.articleHash);
        if (sourcesFor) {
            entry.corpusSources = await sourcesFor(rec);
            entry.sourceKey = await sourceContextKey(entry.family, entry.corpusSources);
            if (run) {
                const prior = Array.isArray(run.moduleResults)
                    && run.moduleResults.find(m => m?.module === comparisonModule(entry.family) && !m.failed);
                // Legacy, Quick and imported runs lack an input digest.
                // Preserve their free reuse unless a manual link needs checking.
                entry.referencesChanged = prior?.sourceKey ? prior.sourceKey !== entry.sourceKey
                    : entry.corpusSources.some(e => e.match === 'manual');
            }
        }
        (run && !entry.referencesChanged ? audited : pending).push(entry);
    }
    return { pending, audited, skipped };
}

/** The metadata block assembleAudit expects, from an archive record. */
export function memberAuditMetadata(rec) {
    const a = (rec && rec.article) || {};
    return {
        url: rec.url || a.url || null,
        headline: a.title || null,
        byline: a.author || a.byline || null,
        publication_date: a.date || a.publishedTime || null
    };
}

// ------------------------------------------------------------------
// The shared draft store (the reader's exact keys + RMW chaining)
// ------------------------------------------------------------------

export async function loadAuditDraft(hash) {
    const area = storageArea();
    if (!area) return null;
    try {
        const res = await new Promise((resolve) => area.get(AUDIT_DRAFT_PREFIX + hash, (r) => resolve(r || {})));
        const draft = res[AUDIT_DRAFT_PREFIX + hash];
        return (draft && typeof draft === 'object' && draft.modules) ? draft : null;
    } catch (_) { return null; }
}

// Draft writes are a read-modify-write of ONE key from concurrent
// orchestrator workers — chain them so no completed module is dropped
// (the reader's documented race, same fix).
let _draftChain = Promise.resolve();
export function appendAuditDraft(hash, moduleName, findings, model, sourceKey) {
    _draftChain = _draftChain.then(async () => {
        const area = storageArea();
        if (!area) return;
        const key = AUDIT_DRAFT_PREFIX + hash;
        const res = await new Promise((resolve) => area.get(key, (r) => resolve(r || {})));
        const draft = (res[key] && res[key].modules) ? res[key] : { modules: {} };
        draft.modules[moduleName] = findings;
        if (moduleName === 'source_quality' || moduleName === 'premise_accuracy') draft.sourceKey = sourceKey;
        if (model) draft.model = model;
        await new Promise((resolve) => area.set({ [key]: draft }, () => resolve()));
    }).catch(() => { /* draft durability is best-effort */ });
    return _draftChain;
}

export async function clearAuditDraft(hash) {
    const area = storageArea();
    if (!area) return;
    try { await new Promise((resolve) => area.remove(AUDIT_DRAFT_PREFIX + hash, () => resolve())); }
    catch (_) { /* stale drafts are re-offered, never fatal */ }
}
