import { action, dialog, el } from './dom.js';
import { sourceDate } from './browse-model.js';
import { evidenceBatch, groundBatch, requestFor, runInvestigation, validateLeads } from './investigation-model.js';
import { INVESTIGATION_VERSION } from '../shared/llm-investigation.js';

const send = message => chrome.runtime.sendMessage(message);
const explain = reasons => [...new Set(reasons)].map(r =>
    reasons.filter(v => v === r).length + ' ' + r.toLowerCase()).join(' · ');

function citation({ claim, row }, view) {
    const card = el('section', 'compare-side');
    const ref = el('div', 'compare-row');
    ref.append(el('b', '', claim.side), el('strong', '', claim.title));
    card.append(ref, el('small', '', [claim.speaker, row.item.location, sourceDate(row.entry.sourceTime)].filter(Boolean).join(' · ')),
        el('h3', '', claim.text), el('blockquote', '', claim.quote), action('View passage', () => view(row)));
    return card;
}

export async function investigation({ left, right, back, sources, events, open, compare }, page = 0) {
    const host = dialog('Investigate claims');
    host.classList.add('comparison', 'wide-compare');
    host.scrollTop = 0;
    const bar = el('div', 'compare-bar');
    const status = el('p', 'message', 'Checking verbatim passages against the saved editions…');
    status.setAttribute('role', 'status');
    const content = el('div', 'investigation');
    host.append(bar, status, content);
    const live = () => host.open && content.isConnected;
    const { groups, pages } = evidenceBatch(left, right, page);
    const go = index => investigation({ left, right, back, sources, events, open, compare }, index);
    bar.append(action('Back to Compare', back));
    if (pages > 1) {
        bar.append(el('span', '', 'Batch ' + (page + 1) + ' of ' + pages));
        if (page) bar.append(action('Previous batch', () => go(page - 1)));
        if (page + 1 < pages) bar.append(action('Next batch', () => go(page + 1)));
    }
    let resume = () => go(page);
    const view = row => {
        host.close();
        open(row.entry, { ...row.item, itemId: row.item.id, resumeInvestigation: resume });
    };
    const load = () => groundBatch(groups, sources(), events());
    try {
        const [{ evidence, skipped }, config] = await Promise.all([load(), send({ type: 'xray:llm:corpus-config' })]);
        if (!live()) return;
        const disclosure = evidence.length + ' of ' + groups.flat().length + ' claims matched verbatim in this batch.' +
            (skipped.length ? ' Skipped · ' + explain(skipped) : '');
        status.textContent = disclosure;
        const controls = el('div', 'investigation-controls');
        const columns = el('div', 'compare-slots');
        for (const side of ['A', 'B']) {
            const column = el('div', 'investigation-group');
            const items = evidence.filter(e => e.claim.side === side);
            for (const e of items) column.append(citation(e, view));
            if (!items.length) column.append(el('p', '', 'No verified passages on side ' + side + '.'));
            columns.append(column);
        }
        content.append(controls, columns);
        if (!config?.enabled || !config.hasKey) {
            controls.append(el('p', '', 'To investigate with a model, enable LLM assist and Case synthesis in Settings and configure a provider key. These evidence checks ran locally.'),
                action('Settings', () => chrome.runtime.openOptionsPage()), action('Check again', () => go(page)));
            return;
        }
        let request;
        try { request = requestFor(evidence, config); }
        catch (err) { controls.append(el('p', '', err.message)); return; }
        const data = JSON.stringify(request.claims);
        const details = el('details', 'publish-details');
        details.append(el('summary', '', 'Inspect ' + data.length.toLocaleString() + ' characters of claim data'),
            el('pre', '', JSON.stringify(request.claims, null, 2)));
        const run = action('Run investigation', analyze, 'primary');
        controls.append(el('strong', '', config.provider + ' · ' + config.model),
            el('p', '', 'Send this batch of claims, quotations and attribution to the configured provider. Charges may apply. Private reasoning and full articles stay here. Nothing is published.'),
            el('small', '', 'Identical requests reuse the local result until you dismiss it or the job expires.'),
            details, run);
        const fingerprint = rows => JSON.stringify(rows.map(e => [e.claim, e.row.entry.articleHash, e.row.item.eventId]));
        async function recheck() {
            const latest = await load();
            if (fingerprint(latest.evidence) !== fingerprint(evidence)) throw new Error('Evidence changed. Review a fresh batch.');
        }
        async function analyze() {
            if (run.disabled) return;
            run.disabled = true;
            status.textContent = 'Rechecking the selected editions…';
            try {
                await recheck();
                if (!live()) return;
                status.textContent = 'Investigating the verified claims… Reopening the same batch can recover this job.';
                const result = await runInvestigation(request, send, seconds => {
                    if (live()) status.textContent = 'Investigating the verified claims… ' + seconds + 's';
                });
                if (!live()) return;
                await recheck();
                if (!live()) return;
                let review;
                try { review = validateLeads(result.linksInput, evidence); }
                catch (err) { await result.dismiss(); throw err; }
                function render() {
                    resume = render;
                    const leadHost = dialog('Investigation results');
                    leadHost.scrollTop = 0;
                    leadHost.classList.add('comparison', 'wide-compare');
                    const results = el('div', 'investigation');
                    leadHost.append(bar, results);
                    results.append(el('small', '', [result.model || config.model, INVESTIGATION_VERSION, disclosure].join(' · ')),
                        el('p', '', 'Model suggestions for review. Check both quotations and the alternative explanation before linking claims.'));
                    if (review.rejected.length) results.append(el('p', 'message', 'Withheld · ' + explain(review.rejected)));
                    if (!review.accepted.length) results.append(el('h3', '', 'No comparison passed review in this batch.'));
                    for (const lead of review.accepted) {
                        const block = el('article', 'investigation-lead');
                        const pair = el('div', 'compare-slots');
                        pair.append(citation(lead.a, view), citation(lead.b, view));
                        const select = action('Compare these claims', () => compare(lead.a.row, lead.b.row, render), 'primary');
                        block.append(el('h3', '', lead.label), pair);
                        for (const [title, line] of [['Alternative explanation', lead.alternative],
                            ['What to investigate', lead.observation], ['What to check', lead.check]]) {
                            const p = el('p');
                            p.append(el('strong', '', title + ' · '), line);
                            block.append(p);
                        }
                        block.append(select);
                        results.append(block);
                    }
                    const dismiss = action('Dismiss results', async () => {
                        dismiss.disabled = true;
                        const reply = await result.dismiss();
                        if (!results.isConnected) return;
                        if (reply?.ok) back();
                        else {
                            dismiss.disabled = false;
                            dismiss.textContent = 'Could not dismiss. Retry';
                        }
                    });
                    results.append(el('p', 'compare-hint', 'Dismissing removes the local job. A new run may incur charges.'), dismiss);
                }
                render();
            } catch (error) {
                if (live()) {
                    status.textContent = error.message;
                    run.disabled = false;
                }
            }
        }
    } catch (err) {
        if (live()) status.textContent = err.message;
    }
}
