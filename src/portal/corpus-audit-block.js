// Corpus audit block — CA.1 (docs/CORPUS_AUDIT_KICKOFF.md). "Audit
// corpus…" on the case dashboard: every archive-backed member through
// all eight audit dimensions, cache-first (already-audited members are
// free), draft-resumable (the reader's own draft keys), every run
// imported through the SAME importAuditJson firewall the reader uses.
//
// Local ledger only — publishing stays the reader's human-gated
// per-article batch. Gated by `epistemicAuditing` (block absent when
// off) + `llmAssist` + key (button disabled with a pointer). No fused
// corpus score exists here or anywhere (§10.1/.9) — this block RUNS
// audits; the distributions render in the dossier/epistemics surfaces.

import { el } from './dom.js';
import { Utils } from '../shared/utils.js';
import { loadFlags, isEnabled } from '../shared/metadata/feature-flags.js';
import { MODULE_NAMES, OPINION_RUN_MODULES } from '../shared/audit/findings-schemas.js';
import { orchestrateModuleRuns } from '../shared/audit/run-orchestrator.js';
import { assembleAudit, STANDING_OPINION_CAVEAT } from '../shared/audit/assemble.js';

// The member's family roster (R5/OP.4) — what runs, resumes, and counts.
const familyModulesOf = (m) => (m.family === 'opinion' ? OPINION_RUN_MODULES : MODULE_NAMES);
import { importAuditJson } from '../shared/audit/import.js';
import { listRuns, getArticleExtraction } from '../shared/audit/audit-cache.js';
import {
    planCorpusAudit, comparisonModule, reusableAuditModules,
    loadAuditDraft, appendAuditDraft, clearAuditDraft
} from '../shared/audit/corpus-audit.js';
import {
    memberIndexFromRecords, corpusSourcesForRecord, corpusSourcesChars
} from '../shared/audit/corpus-sources.js';
import { loadAliasMap, resolveWithMap } from '../shared/url-aliases.js';
import { caseSourceRecords } from './case-source-records.js';
import { createReferenceResolver } from '../shared/reference-resolver.js';
import { listSourceReferences } from '../shared/source-references.js';
import { EventBuilder } from '../shared/event-builder.js';

function sendMessage(msg) {
    return new Promise((resolve) => {
        try {
            chrome.runtime.sendMessage(msg, (resp) => {
                const err = chrome.runtime.lastError;
                if (err) { resolve({ ok: false, error: err.message, swLost: true }); return; }
                resolve(resp);
            });
        } catch (_) { resolve(null); }
    });
}

// Keep the MV3 SW awake across the long run (the synthesis block's
// idiom — module calls message frequently, but a slow tail call is
// covered too).
function startSwKeepalive() {
    const timer = setInterval(() => {
        try {
            const p = chrome.runtime.sendMessage({ type: 'xray:llm:config' });
            if (p && typeof p.catch === 'function') p.catch(() => {});
        } catch (_) { /* SW restarting */ }
    }, 20000);
    return { stop: () => clearInterval(timer) };
}

/**
 * @param {HTMLElement} host
 * @param {object} params
 * @param {object} params.data       collectCaseDossierData output
 * @param {object} params.callbacks  {onReloadCase(), onAnalysisState(v, token), isCurrentRun(token)}
 */
export function renderCorpusAuditBlock(host, { data, callbacks = {} }) {
    (async () => {
        await loadFlags();
        if (!isEnabled('epistemicAuditing')) return;   // flag off ⇒ block absent
        const cfg = await sendMessage({ type: 'xray:llm:config' }) || {};

        const block = el('div', 'xr-caudit');
        host.appendChild(block);
        block.appendChild(el('h3', 'xr-case__heading', 'Corpus audit — all case members'));
        block.appendChild(el('div', 'xr-case__explainer',
            'Runs the reader\'s per-module epistemic audit over every archive-backed member of this '
            + 'case. Prior runs are reused unless the comparison sources change. A stopped run resumes from its '
            + 'saved modules. Results land in the local audit ledger (publishing stays per-article, '
            + 'from the reader). Distributions render in the dossier — there is no corpus score.'));

        const controls = el('div', 'xr-synth__controls');
        const runBtn = el('button', 'xr-portal__btn', 'Audit corpus…');
        runBtn.type = 'button';
        if (!cfg.enabled || !cfg.hasKey) {
            runBtn.disabled = true;
            runBtn.title = !cfg.enabled
                ? 'LLM assist is off — enable it in Options → Advanced → LLM assist'
                : 'Set an Anthropic API key in Options → Advanced → LLM assist';
        }
        const status = el('span', 'xr-synth__status');
        controls.appendChild(runBtn);
        controls.appendChild(status);
        block.appendChild(controls);

        runBtn.addEventListener('click', async () => {
            runBtn.disabled = true;
            const runToken = {};
            const setAnalysis = (v) => {
                if (typeof callbacks.onAnalysisState === 'function') callbacks.onAnalysisState(v, runToken);
            };
            const stillCurrent = () => typeof callbacks.isCurrentRun !== 'function' || callbacks.isCurrentRun(runToken);
            setAnalysis(true);
            const keepalive = startSwKeepalive();
            try {
                status.textContent = 'Planning (checking the runs ledger)…';
                const [runs, records, references, aliasMap] = await Promise.all([
                    listRuns(), caseSourceRecords(data), listSourceReferences(), loadAliasMap().catch(() => ({}))
                ]);
                const index = memberIndexFromRecords(records, Utils.normalizeUrl);
                const resolveCandidate = createReferenceResolver(index.members, { resolve: url => resolveWithMap(aliasMap, url) });
                const plan = await planCorpusAudit({
                    records, runs,
                    sourcesFor: async rec => corpusSourcesForRecord(rec, {
                        ...index, references, resolveCandidate,
                        extraction: rec.articleHash ? await getArticleExtraction(rec.articleHash).catch(() => null) : null,
                        assembleBody: EventBuilder.assembleArticleBody, normalizeUrl: Utils.normalizeUrl
                    })
                });
                if (plan.pending.length === 0) {
                    status.textContent = plan.audited.length
                        ? `All ${plan.audited.length} member${plan.audited.length === 1 ? '' : 's'} already audited — nothing to spend.`
                        : 'No archive-backed members to audit.';
                    return;
                }
                const excerpts = plan.pending.flatMap(m => m.corpusSources);
                const manual = excerpts.filter(e => e.match === 'manual').length;
                const refreshed = plan.pending.filter(m => m.referencesChanged).length;
                const calls = plan.pending.reduce((a, m) => a + familyModulesOf(m).length, 0);
                const opinionCount = plan.pending.filter((m) => m.family === 'opinion').length;
                const chars = plan.pending.reduce((a, m) => a + m.chars, 0);
                const truncatedCount = plan.pending.filter((m) => m.truncated).length;
                if (!confirm(`Audit ${plan.pending.length} member${plan.pending.length === 1 ? '' : 's'} of this corpus?\n\n`
                    + (plan.audited.length ? `${plan.audited.length} already audited — reused for free.\n` : '')
                    + (refreshed ? `Changed comparison sources for ${refreshed} previously audited captures. A new audit keeps the earlier results.\n` : '')
                    + `This sends up to ${calls} module calls (~${Math.round(chars / 1000)}k characters, one call per dimension) to the configured model.\n`
                    + (opinionCount ? `${opinionCount} member${opinionCount === 1 ? ' is' : 's are'} opinion/analysis and run the opinion module family.\n` : '')
                    + (excerpts.length ? `${excerpts.length} source excerpts (${manual} manually linked, ~${Math.round(corpusSourcesChars(excerpts) / 1000)}k characters) will be included for comparison. Published findings can contain source URLs and quotes.\n` : '')
                    + (truncatedCount ? `${truncatedCount} over-limit member${truncatedCount === 1 ? ' is' : 's are'} audited on their first ~120k characters (keyed to that slice).\n` : '')
                    + 'Each member imports as it completes — a failure keeps everything already paid for.')) {
                    status.textContent = '';
                    return;
                }

                let done = 0;
                let failedMembers = 0;
                let moduleFailures = 0;
                for (const m of plan.pending) {
                    if (!stillCurrent()) { status.textContent = 'Stopped — the view changed; completed members are saved.'; return; }
                    status.textContent = `Auditing member ${done + 1}/${plan.pending.length}: ${m.title.slice(0, 60)}…`;
                    const draft = await loadAuditDraft(m.localHash);
                    const existing = reusableAuditModules(draft, m.family, m.sourceKey);
                    const memberModules = familyModulesOf(m);
                    const missing = memberModules.filter((n) => !existing[n]);
                    const { modules, failures, model } = await orchestrateModuleRuns({
                        moduleNames: missing,
                        send: async (name) => {
                            const res = await sendMessage({
                                type: 'xray:audit:module',
                                request: {
                                    module: name, markdown: m.markdown,
                                    articleUrl: m.url, articleTitle: m.title,
                                    ...(name === comparisonModule(m.family) && m.corpusSources.length
                                        ? { corpusSources: m.corpusSources } : {})
                                }
                            });
                            if (res && res.ok && res.findings) {
                                await appendAuditDraft(m.localHash, name, res.findings, res.model, m.sourceKey);
                            }
                            return res;
                        },
                        onProgress: (p) => {
                            status.textContent = `Auditing member ${done + 1}/${plan.pending.length}`
                                + ` (${Object.keys(existing).length + p.okCount}/${memberModules.length} modules): ${m.title.slice(0, 60)}…`;
                        }
                    });
                    const merged = { ...existing, ...modules };
                    moduleFailures += failures.length;
                    if (Object.keys(merged).length === 0) { failedMembers++; done++; continue; }
                    try {
                        const audit = await assembleAudit({
                            toolInput: { modules: merged },
                            model: model || (draft && draft.model) || 'unknown',
                            markdown: m.markdown,
                            metadata: m.metadata,
                            family: m.family || 'news',
                            // The caveat survives only for the OQ.4
                            // forced-news case; the opinion family IS
                            // the methodology otherwise (R5/OP.4).
                            standingCaveat: m.forcedOpinion ? STANDING_OPINION_CAVEAT : null
                        });
                        await importAuditJson(audit, {
                            localArticleHash: m.localHash,
                            source: 'background',
                            captureArticleHash: m.captureHash, sourceKey: m.sourceKey
                        });
                        if (failures.length === 0) await clearAuditDraft(m.localHash);
                    } catch (err) {
                        Utils.error('Corpus audit: member import failed', m.url, err);
                        failedMembers++;
                    }
                    done++;
                }
                const okMembers = plan.pending.length - failedMembers;
                status.textContent = `Audited ${okMembers}/${plan.pending.length} member${plan.pending.length === 1 ? '' : 's'}`
                    + (plan.audited.length ? ` (${plan.audited.length} already cached)` : '')
                    + (moduleFailures ? `; ${moduleFailures} module call${moduleFailures === 1 ? '' : 's'} failed — re-run to fill the gaps (completed modules are saved)` : '')
                    + '. Refresh the case to see the audit surfaces update.';
                if (typeof callbacks.onReloadCase === 'function') callbacks.onReloadCase();
            } catch (err) {
                Utils.error('Corpus audit failed', err);
                status.textContent = `Corpus audit failed: ${(err && err.message) || 'unknown error'}`;
            } finally {
                keepalive.stop();
                runBtn.disabled = false;
                setAnalysis(false);
            }
        });
    })().catch((err) => Utils.error('Corpus audit block render failed', err));
}
