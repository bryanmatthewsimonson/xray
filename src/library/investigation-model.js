import { INVESTIGATION_CHARS, INVESTIGATION_LIMIT, INVESTIGATION_VERSION, LEAD_LIMIT, PATTERNS, investigationTool }
    from '../shared/llm-investigation.js';
import { INTENT_WORDS } from '../shared/forensic-corpus.js';
import { makeClaimRefCanonicalizer } from '../shared/claim-ref.js';
import { ackLlmJob, jobElapsedSeconds, jobFailureNote, llmJobRequestHash, llmJobScopeKey, runLlmJob } from '../shared/llm-jobs.js';
import { comparisonBody } from './browse-article.js';
import { turnAt } from './speakers.js';
import { location } from './review-model.js';
import { claimCandidates, workKey } from './claim-picker.js';
import { textIndex, findPassage } from './review.js';

// Page the cross product. When one side is a single claim it remains in
// every batch. No clipping of statements or quotations to fit a prompt.
export function evidenceBatch(left, right, page = 0) {
    const width = Math.max(1, INVESTIGATION_LIMIT / 2);
    const a = Math.max(width, INVESTIGATION_LIMIT - right.length);
    const b = Math.max(width, INVESTIGATION_LIMIT - left.length);
    const across = Math.ceil(right.length / b);
    const i = Math.floor(page / across) * a, j = (page % across) * b;
    return {
        groups: [left.slice(i, i + a), right.slice(j, j + b)],
        pages: Math.ceil(left.length / a) * across
    };
}

const space = text => String(text || '').trim().replace(/\s+/g, ' ');

async function lookupPassages(entry) {
    const { body, speakers, turns } = await comparisonBody(entry, true);
    const index = textIndex(body);
    return item => {
        const hit = findPassage(index, item);
        if (!hit.range) return null;
        // The Reader can navigate typography/case variants. An actual
        // citation must reproduce the saved words, including their case.
        const exact = hit.range.toString();
        if (space(exact) !== space(item.quote || item.text)) return null;
        const turn = turns ? turnAt(hit.range, turns) : {};
        return {
            quote: exact,
            speaker: speakers?.get(item.speaker) || item.speaker || turn.speaker || '',
            location: item.location || (turn.selector ? location([turn.selector]) : '')
        };
    };
}

export async function groundBatch(groups, sources, events, lookup = lookupPassages) {
    const [rows, canon] = await Promise.all([claimCandidates(sources, events), makeClaimRefCanonicalizer()]);
    const registry = new Map(rows.map(r => [canon(r.item.claimId), r]));
    const byEdition = new Map(), skipped = [], evidence = [];
    for (const [i, group] of groups.entries()) {
        for (const { entry, item } of group) {
            const ref = canon(item.claimId);
            const current = registry.get(ref);
            const source = entry && sources.find(s => s.id === entry.id && s.articleHash === entry.articleHash && s.url === entry.url);
            if (!source || source.claimOnly || !source.articleHash) {
                skipped.push('Missing source edition');
                continue;
            }
            if (!current || item.kind !== 'Claim' || current.item.text !== item.text ||
                workKey(current.entry.url) !== workKey(source.url) ||
                (current.item.articleHash && current.item.articleHash !== source.articleHash) ||
                (item.eventId && current.item.eventId && item.eventId !== current.item.eventId) ||
                space(item.quote || item.text) !== space(current.item.quote || current.item.text) ||
                JSON.stringify(item.anchor || null) !== JSON.stringify(current.item.anchor || null)) {
                skipped.push('Claim or attribution changed');
                continue;
            }
            if (!byEdition.has(source.id)) byEdition.set(source.id, { source, items: [] });
            byEdition.get(source.id).items.push({ item, captured: current.item, side: i ? 'B' : 'A' });
        }
    }
    for (const { source, items } of byEdition.values()) {
        // Build one index at a time, then release it even for long transcripts.
        let locate;
        try { locate = await lookup(source); }
        catch { skipped.push(...items.map(() => 'Edition unreadable or changed')); continue; }
        for (const { item, captured, side } of items) {
            const hit = locate(captured);
            if (!hit?.quote) { skipped.push('Missing, repeated or inexact quotation'); continue; }
            if ((item.speaker || '') !== (captured.speaker || '') && (!item.speaker || item.speaker !== hit.speaker)) {
                skipped.push('Speaker changed');
                continue;
            }
            const claim = {
                id: item.claimId, side, text: item.text, quote: hit.quote, speaker: hit.speaker || '',
                date: source.sourceTime ? new Date(source.sourceTime * 1000).toISOString().slice(0, 10) : '',
                title: source.title || ''
            };
            evidence.push({ claim, row: { entry: source, item: { ...item, speaker: claim.speaker, location: hit.location } } });
        }
    }
    return { evidence, skipped };
}

export function requestFor(evidence, { model, provider }) {
    const claims = evidence.map(e => e.claim);
    if (!['A', 'B'].every(side => claims.some(c => c.side === side))) throw new Error('A verified quotation is needed on both sides.');
    if (new Set(claims.map(c => c.id)).size !== claims.length || claims.length > INVESTIGATION_LIMIT ||
        JSON.stringify(claims).length > INVESTIGATION_CHARS) throw new Error('Narrow the selection to fewer claims. No text was shortened.');
    // Bind reuse to the same edition even if both copied spans survived
    // an edit. Only claims are included in the provider's user message.
    const editions = evidence.map(e => [e.row.entry.articleHash, e.row.item.eventId || '']);
    return { investigation: true, version: INVESTIGATION_VERSION, model, provider, claims, editions };
}

export async function runInvestigation(request, sendMessage, progress) {
    const started = Date.now();
    const result = await runLlmJob({
        pass: 'corpus-links', request, sendMessage,
        scopeKey: llmJobScopeKey(INVESTIGATION_VERSION, await llmJobRequestHash(request)),
        onTick(st) { if (st.status === 'running') progress?.(jobElapsedSeconds(st, started)); }
    });
    if (!result.ok) throw new Error((result.error || 'Investigation failed.') + jobFailureNote(result, 'Run investigation'));
    // The staged job is the only local copy. Never discard a paid result
    // just because the researcher opened a passage or left the Library.
    return { ...result, dismiss: () => ackLlmJob(sendMessage, result.jobId) };
}

export function validateLeads(input, evidence) {
    if (!Array.isArray(input?.leads)) throw new Error('The model returned an unreadable investigation.');
    const byId = new Map(evidence.map(e => [e.claim.id, e]));
    const fields = investigationTool.input_schema.properties.leads.items.required;
    const accepted = [], rejected = [], seen = new Set();
    for (const lead of input.leads) {
        if (!lead || !fields.every(k => typeof lead[k] === 'string' && lead[k].trim()) ||
            Object.keys(lead).some(k => !fields.includes(k)) || !Object.hasOwn(PATTERNS, lead.pattern)) {
            rejected.push('Incomplete or unknown analysis'); continue;
        }
        const a = byId.get(lead.a), b = byId.get(lead.b);
        if (a?.claim.side !== 'A' || b?.claim.side !== 'B' || lead.a === lead.b ||
            workKey(a.row.entry.url) === workKey(b.row.entry.url) ||
            a.row.entry.articleHash === b.row.entry.articleHash) {
            rejected.push('Invalid claim pair'); continue;
        }
        if (a.claim.quote !== lead.quote_a || b.claim.quote !== lead.quote_b) {
            rejected.push('Quotation did not match'); continue;
        }
        const prose = [lead.observation, lead.alternative, lead.check].join(' ');
        if (prose.length > 2000 || /["“”]|https?:\/\/|\b(?:lied|liars?|deceiv\w*|dishonest\w*|intentionally|deliberately)\b/i.test(prose) ||
            INTENT_WORDS.test(prose) || space(lead.observation) === space(lead.alternative)) {
            rejected.push('Unsupported language or missing alternative'); continue;
        }
        if (['later_disclosure', 'explanation'].includes(lead.pattern) &&
            (!a.claim.date || !b.claim.date || a.claim.date === b.claim.date)) {
            rejected.push('Unclear chronology'); continue;
        }
        const key = JSON.stringify([lead.a, lead.b]);
        if (seen.has(key) || accepted.length >= LEAD_LIMIT) { rejected.push('Duplicate or excess pair'); continue; }
        seen.add(key);
        accepted.push({ a, b, label: PATTERNS[lead.pattern], observation: lead.observation,
            alternative: lead.alternative, check: lead.check });
    }
    return { accepted, rejected };
}
