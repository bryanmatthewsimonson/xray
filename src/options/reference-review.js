import { Crypto } from '../shared/crypto.js';
import { Storage } from '../shared/storage.js';
import { EntityModel } from '../shared/entity-model.js';
import { DECISIONS_FORMAT } from '../shared/entity-decisions.js';
import { HISTORY_FORMAT } from '../shared/history-review.js';
import { ALIAS_FORMAT } from '../shared/alias-review.js';
import { getArticleByHash, listArticleSummaries } from '../shared/archive-cache.js';
import { indexSignedArticles, indexSignedClaims } from '../shared/archive-reprocess.js';
import { getByEventId, listEventIds, listEventsByKinds } from '../shared/event-journal.js';
import { historyKinds, indexEntityHistory, verifyHistoryBatch } from '../shared/entity-reconciliation.js';
import { referenceReport } from '../shared/reference-report.js';

function remainingSummary(held) {
    const dormant = held.filter(h => h.reason === 'dormant').length;
    return (dormant ? `${dormant} dormant IDs unchanged. ` : '') +
        (held.length !== dormant || !dormant ? `${held.length - dormant} unresolved IDs left alone. ` : '');
}

// Compare in memory only. No keys or key digests are displayed or saved.
async function referenceInventory() {
    const keys = await Storage.getStrict('local_keys', {});
    const primary = await Storage.getStrict('local_primary_identity');
    const profiles = await Storage.getStrict('identity_profiles', {});
    const ids = await listEventIds();
    return {
        keyCount: Object.keys(keys).length, eventCount: ids.length,
        keys: await Crypto.sha256(JSON.stringify([keys, primary, profiles])),
        events: await Crypto.sha256(JSON.stringify(ids))
    };
}

export function bindReferenceReview() {
    const input = document.getElementById('saved-reference-plan');
    document.getElementById('review-entity-references').addEventListener('click', () => reviewEntityReferences());
    document.getElementById('review-saved-references').addEventListener('click', () => input.click());
    document.getElementById('reprocess-archive').addEventListener('click', () => reviewEntityReferences(null, true));
    input.addEventListener('change', () => {
        const file = input.files[0];
        input.value = '';
        if (file) reviewEntityReferences(file);
    });
}

export async function reviewEntityReferences(file = null, reprocess = false) {
    const button = document.getElementById('review-entity-references');
    const savedButton = document.getElementById('review-saved-references');
    const archiveButton = document.getElementById('reprocess-archive');
    const status = document.getElementById('reference-status');
    if (button.disabled) return;
    button.disabled = savedButton.disabled = archiveButton.disabled = true;
    let applied = 0, aliasReview = false;
    try {
        const active = (await Storage.getStrict('local_primary_identity'))?.pubkey;
        if (!active || (await Storage.getStrict('preferences'))?.signing_method !== 'local') {
            throw new Error('Select and save a local identity in Signing first.');
        }
        let savedPlan = null;
        if (file) {
            if (file.size > 16 * 1024 * 1024) throw new Error('Select the small reference plan file, not a full backup.');
            try { savedPlan = JSON.parse(await file.text()); } catch { throw new Error('Unreadable reference plan.'); }
            if (!['xray-reference-plan/1', 'xray-claim-review/1', DECISIONS_FORMAT, HISTORY_FORMAT, ALIAS_FORMAT].includes(savedPlan?.format) || savedPlan.active !== active) {
                throw new Error('Choose a reference plan for this local signing identity.');
            }
            aliasReview = savedPlan.format === ALIAS_FORMAT;
            reprocess = !aliasReview && savedPlan.format !== 'xray-reference-plan/1';
        }
        status.textContent = 'Reading local public history…';
        const rows = await listEventsByKinds(historyKinds);
        const events = indexEntityHistory(rows);
        const delegated = new Map(await verifyHistoryBatch(events.values(), n => {
            status.textContent = `Verifying local signatures (${n} of ${events.size})…`;
        }));
        const articles = await listArticleSummaries();
        const archive = reprocess ? {
            claims: await Storage.getStrict('article_claims', {}),
            dismissals: await Storage.getStrict('entity_dedupe_dismissals', {}),
            readArticle: getArticleByHash,
            readEvent: getByEventId,
            signedArticles: indexSignedArticles(await listEventsByKinds([30023])),
            signedClaims: indexSignedClaims(await listEventsByKinds([30040])),
            progress: (n, count) => { status.textContent = `Reprocessing saved content (${n} of ${count})…`; }
        } : null;
        const checkHistory = async () => {
            const current = await listEventsByKinds(historyKinds, { idsOnly: true });
            if (current.length !== events.size || current.some(id => !events.has(id))) {
                throw new Error('Signed history changed. Review the references again.');
            }
            if (archive) {
                const ids = await listEventsByKinds([30023], { idsOnly: true });
                const claimIds = await listEventsByKinds([30040], { idsOnly: true });
                if (ids.length !== archive.signedArticles.size || ids.some(id => !archive.signedArticles.has(id)) ||
                    claimIds.length !== archive.signedClaims.size || claimIds.some(id => !archive.signedClaims.has(id)) ||
                    JSON.stringify(await Storage.getStrict('entity_dedupe_dismissals', {})) !== JSON.stringify(archive.dismissals) ||
                    JSON.stringify(await Storage.getStrict('article_claims', {})) !== JSON.stringify(archive.claims) ||
                    JSON.stringify(await listArticleSummaries()) !== JSON.stringify(articles)) {
                    throw new Error('The archive changed. Restart the review.');
                }
            }
        };
        await checkHistory();
        const inventory = await referenceInventory();
        const result = await EntityModel.reviewReferences({
            active, history: { events, delegated }, articles, savedPlan, archive,
            review: async ({ changes, held, fingerprint, evidence, claimMatches, skipped, decisions, historical, aliases }) => {
                if (aliases) {
                    const label = name => name ? name.replace(/\s+/g, ' ') : 'independent';
                    const lines = aliases.map(a => label(a.name) + (a.changed
                        ? ' — ' + label(a.before) + ' → ' + label(a.after)
                        : ' — keep ' + label(a.after)));
                    if (!confirm('Apply ' + changes.length + ' local alias changes for ' + active + '?\n\n' +
                        lines.join('\n') + '\n\nOnly alias links and their edit times change. ' +
                        'Keys, original claims, corrections and signed events stay intact. Nothing will be published.' +
                        '\n\nReview fingerprint ' + fingerprint)) return false;
                    await checkHistory();
                    return true;
                }
                const total = kind => changes.filter(c => c.kind === kind).length;
                const fromClaims = claimMatches.length ?
                    `Signed claims verify ${total('claimLocal')} local and ${total('claimForeign')} read-only references.\n` +
                    claimMatches.slice(0, 12).join(', ') + (claimMatches.length > 12 ? '…' : '') + '\n' : '';
                const extra = archive ? `Checked ${articles.length} saved records including prior versions.\n` +
                    `Found saved text for ${evidence.checkedClaims - evidence.quoteEvidence.unconfirmed} of ${evidence.checkedClaims} affected claims.\n` +
                    `Recovered ${total('derived')} local public references from their original root and ` +
                    `${total('imported')} read-only references from signed imports.\n` : '';
                const summary = historical ?
                    `Verified ${total('historicalArticle')} article matches, ${total('historicalSync')} matches from saved sync records and ` +
                    `${total('historicalSource')} source-specific references.\n` +
                    `Linked ${historical.relationships} historical relationships. All references remain read-only. No keys will be installed.\n` :
                    decisions ? (decisions.claims ? `Reviewed ${decisions.claims} claims across ${decisions.urls} sources.\n` :
                        `Checked ${decisions.details.reduce((n, d) => n + d.articleTags, 0)} saved article tags. No claim links change.\n`) +
                    decisions.details.map(d =>
                    `${d.name} — ${d.mode === 'fresh' ? 'new public reference' : d.mode === 'foreign' ? 'read-only' : 'local'}` +
                    (d.exceptions ? ` (${d.exceptions} source exception${d.exceptions === 1 ? '' : 's'})` : '')).join('\n') +
                    (decisions.dormant.length ? `\n\nKeep dormant without public references\n${decisions.dormant.join('\n')}` : '') +
                    (decisions.correction ? `\n\nSeparate local correction\n${decisions.correction.text}` : '') +
                    `\n\nDecision fingerprint ${decisions.fingerprint}\n` :
                    extra + fromClaims + `Public history adds ${total('local')} local subjects, ${total('foreign')} read-only references and ${total('missingId')} missing IDs.\n`;
                if (!confirm(`Repair ${changes.length} public references for ${active}?\n\n` + summary +
                    (skipped ? `${skipped} additional matches are outside this file and will be skipped.\n` : '') +
                    remainingSummary(held) + '\n\n' +
                    `Repair fingerprint ${fingerprint}\n\n` +
                    'All keys, original claims and signed events stay intact. Nothing will be published.')) return false;
                await checkHistory();
                return true;
            }
        });
        applied = result.applied;
        if (!applied && result.changes.length) {
            status.textContent = aliasReview ? 'No alias changes made.' :
                `No changes made. ${result.changes.length} repairable references. ` + remainingSummary(result.held);
            return;
        }
        const summary = aliasReview ? (applied ? 'Updated ' + applied + ' alias links. ' : 'All alias decisions already match. ')
            : `Repaired ${applied} public references. `;
        status.textContent = summary + 'Running local publication dry run…';
        const entityCount = Object.keys(await EntityModel.readRecordsStrict()).length;
        const report = await referenceReport({ active, rows, articles, entityCount });
        const after = await referenceInventory();
        if (inventory.keys !== after.keys || inventory.events !== after.events) {
            throw new Error('The keys or signed event IDs changed during review. Recheck this archive.');
        }
        const { graph, due } = report;
        status.textContent = summary + remainingSummary(result.held) +
            (result.skipped ? `${result.skipped} additional matches were outside the selected file. ` : '') +
            `Keys unchanged (${inventory.keyCount} local keys). ${inventory.eventCount} signed event IDs unchanged. ` +
            `Dry run found ${report.subjects.due} entity records (${due.otherAuthor} under other identities, ` +
            `${due.legacyProfiles} legacy profiles, ${due.changed} updated, ${due.new} new). ` +
            `${graph.missingEdges} unresolved relationships affect ${graph.affectedClaims} claims across ${graph.affectedUrls} URLs. ` +
            `${graph.unmatchedRelationships} signed relationships lack a matching local subject. Nothing published.`;
    } catch (err) {
        status.textContent = (applied ? 'Saved ' + applied + (aliasReview ? ' alias changes. ' : ' references. ') +
            'Post-repair check stopped. ' : 'Reference check stopped. ') + err.message;
    } finally {
        button.disabled = savedButton.disabled = archiveButton.disabled = false;
    }
}
