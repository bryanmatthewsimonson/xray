import { articleMemberUnit, corpusMapRequest, corpusExtractKey, corpusInputHash, digestDossier, groundCaseBrief,
    linkAssertionsToClaims, loadBearingSubset, validateCaseBrief, validateCorpusExtract } from '../shared/case-synthesis.js';
import { CORPUS_PROMPT_VERSION } from '../shared/corpus-prompts.js';
import { ensureArticleExtract } from '../shared/article-pass.js';
import { getCaseBrief, getCorpusExtract, saveCaseBrief } from '../shared/audit/audit-cache.js';
import { createGroundingIndex } from '../shared/quote-grounding.js';
import { ackLlmJob, jobElapsedSeconds, jobFailureNote, llmJobRequestHash, llmJobScopeKey, runLlmJob } from '../shared/llm-jobs.js';
import { Storage } from '../shared/storage.js';
import { Utils } from '../shared/utils.js';
import { articleText } from './browse-article.js';
import { claimCandidates } from './claim-picker.js';
import { appendProjectEntries, ENTRIES } from './projects.js';

export const send = message => chrome.runtime.sendMessage(message);
export const corpusConfig = () => send({ type: 'xray:llm:corpus-config' });
export const questionKey = question => question.trim().toLowerCase().replace(/\s+/g, ' ').replace(/[?？]+$/, '').trim();

// A private, append-only review trail. A new synthesis can replace the
// current brief, never a researcher's decisions or their cited passages.
function timeline(entries, project) {
    const threads = new Map();
    for (const row of entries) {
        if (row.type !== 'crux' || !project.family.has(row.projectId)) continue;
        const key = questionKey(row.question);
        const thread = threads.get(key) || { question: row.question, events: [] };
        thread.events.push(row);
        threads.set(key, thread);
    }
    for (const thread of threads.values()) {
        thread.events.sort((a, b) => a.at - b.at);
        thread.latest = thread.events.at(-1);
        thread.review = thread.events.findLast(e => e.review)?.review;
        thread.origin = thread.events[0];
    }
    return threads;
}

export async function caseThreads(project) {
    return timeline(Object.values(await Storage.getStrict(ENTRIES, {})), project);
}

export function liveCitation(plan, ref) {
    const unit = plan.units.get(ref.article_hash);
    if (!unit || !ref.quote?.trim()) return false;
    const start = unit.text.indexOf(ref.quote);
    return start >= 0 && start === unit.text.lastIndexOf(ref.quote);
}

export async function recordDecision(plan, question, previous, change) {
    const { project, stamp } = plan;
    const key = questionKey(question);
    const { state, reason, refs = [] } = change;
    if (!key || !['open', 'investigating', 'closed'].includes(state)) throw new Error('Choose a crux question and status.');
    if (state === 'closed' && (!reason?.trim() || !refs.length || !refs.every(r => liveCitation(plan, r)))) {
        throw new Error('Choose current, unambiguous evidence and explain your answer before closing.');
    }
    const event = { ...change, question: question.trim(), state, type: 'crux', stamp, scope: project.focus,
        at: Math.max(Date.now(), (previous?.at || 0) + 1) };
    await appendProjectEntries(project.id, [event], entries => {
        const last = timeline(entries, project).get(key)?.latest;
        if (last?.id !== previous?.id) throw new Error('Another review changed this question. Reopen the case brief.');
        if (!last && state !== 'open') throw new Error('Track this question first.');
        if (last?.state === 'closed' && state !== 'open') throw new Error('Reopen the question before continuing.');
    });
}

// Read the Library editions, including published-only pins. Collapse
// repeated hashes before any paid work. Never attach a claim by title.
export async function planCase(project, sources, events, io = {}) {
    const units = new Map(), missing = [];
    for (const entry of sources) {
        const hash = entry.articleHash;
        if (units.has(hash)) continue;
        try {
            if (!hash) throw new Error('Missing edition');
            const article = { content: await (io.text || articleText)(entry), _contentIsMarkdown: true };
            const args = { article, articleHash: hash, url: Utils.normalizeUrl(entry.url) || entry.url, title: entry.title };
            const unit = articleMemberUnit(args);
            if (!unit.text.trim()) throw new Error('Missing text');
            const key = await corpusExtractKey(corpusMapRequest(unit));
            const hit = await (io.cache || getCorpusExtract)(key).catch(() => null);
            const cached = hit?.extract && validateCorpusExtract(hit.extract).ok ? hit : null;
            units.set(hash, { ...unit, entry, args, key, cached });
        } catch { missing.push(entry.title); }
    }
    const claims = [];
    for (const { item, entry, key } of await (io.candidates || claimCandidates)(sources, events)) {
        const hash = entry.articleHash;
        const unit = units.get(hash);
        if (!unit || entry.claimOnly || !item.claimId || (item.articleHash && item.articleHash !== hash)) continue;
        const claim = { id: item.claimId, text: item.text, quote: item.quote || item.text, article_hash: hash, is_key: !!key };
        if (!liveCitation({ units }, claim)) continue;
        // Keep the real anchor, speaker, event and edition for Compare.
        // Only the narrow claim index below enters the model request.
        unit.claims.push({ ...claim, item, entry });
        claims.push(claim);
    }
    const members = [...units.values()];
    const inputHash = await corpusInputHash(members, claims.map(c => c.id));
    const stamp = await llmJobRequestHash({ name: project.name, question: project.focus, inputHash,
        inputs: members.map(m => m.key).sort(), missing: missing.slice().sort(),
        claims: claims.map(c => JSON.stringify(c)).sort() });
    return { project, units, members, claims, inputHash, stamp, missing };
}

function groundedInput(extract, unit, index) {
    const joined = linkAssertionsToClaims(loadBearingSubset(extract), unit, index);
    const key_assertions = [];
    for (const atom of joined.key_assertions || []) {
        const hit = index.ground(atom.quote);
        if (hit.status === 'exact' || hit.status === 'normalized') key_assertions.push({ ...atom, quote: hit.exact });
    }
    return { ...joined, key_assertions };
}

export async function analyzeCase(plan, config, thread, progress, current, io = {}) {
    const { project, members, claims, inputHash, stamp, missing } = plan;
    const scopeQuestion = thread?.question || project.focus;
    const frame = { caseName: project.name, scopeQuestion };
    const extracts = [], indexes = Object.create(null);
    const failedSources = [], limited = [];
    let cached = 0;
    const guard = async () => {
        if (!current()) throw new Error('The active project changed.');
        const live = await (io.config || corpusConfig)();
        if (!scopeQuestion || !live.enabled || !live.hasKey || live.provider !== config.provider || live.model !== config.model) {
            throw new Error('Check the case question and model settings, then review the request again.');
        }
    };
    for (const [i, unit] of members.entries()) {
        await guard();
        progress('Reading source ' + (i + 1) + ' of ' + members.length + ' · ' + unit.title);
        // A reviewed cache hit must never silently become a billable miss.
        const result = await (io.extract || ensureArticleExtract)({ ...unit.args, frame, sendMessage: send },
            unit.cached ? { getExtract: () => unit.cached } : {});
        if (!result.extract) {
            failedSources.push(unit.title + ' · ' + (result.error || 'Extraction unavailable'));
            continue;
        }
        if (result.status === 'cached') cached++;
        if (result.truncated || result.partial) limited.push(unit.title);
        const hash = unit.article_hash;
        // Restrict the shared grounder to exact and typographic matches.
        // A fuzzy near-match must never stand in for a different assertion.
        const index = indexes[hash] = { ground: createGroundingIndex(unit.text).locate };
        extracts.push({ article_hash: hash, title: unit.title, extract: groundedInput(result.extract, unit, index) });
    }
    if (!extracts.length) throw new Error(failedSources[0] || 'Add a readable source first.');
    await guard();
    const coverage = { members: members.length + missing.length, analyzed: extracts.length, limited: limited.length };
    const request = { ...frame, extracts, dossierDigest: digestDossier({ coverage }, {
        claims: claims.filter(c => indexes[c.article_hash])
    }) };
    const started = Date.now();
    progress('Comparing sources against the question…');
    const result = await runLlmJob({
        pass: 'corpus-reduce', request, sendMessage: io.send || send,
        scopeKey: llmJobScopeKey(project.id, CORPUS_PROMPT_VERSION, config.model, await llmJobRequestHash(request)),
        onTick(st) { if (st.status === 'running') progress('Comparing sources · ' + jobElapsedSeconds(st, started) + 's'); }
    });
    if (!result.ok) throw new Error((result.error || 'Analysis failed.') + jobFailureNote(result, 'Analyze again'));
    if (!validateCaseBrief(result.briefInput).ok) throw new Error('The model returned an unreadable brief.');
    const { brief, checked, dropped } = groundCaseBrief(result.briefInput, indexes);
    const record = { caseId: project.id, scopeQuestion, stamp, inputHash, brief, grounding: { checked, dropped },
        model: result.model || config.model, promptVersion: CORPUS_PROMPT_VERSION, analyzedAt: Date.now(),
        members: coverage.members, analyzed: extracts.length, cached, failed: failedSources.length + missing.length,
        unavailable: [...missing, ...failedSources], limited };
    if (thread) {
        // Follow-ups are private and never replace the parent brief.
        const review = { ...record, brief: { ...brief, proposals: [] } };
        if (!current()) throw new Error('The active project changed.');
        await recordDecision(plan, scopeQuestion, thread.latest, { state: 'investigating', review });
    } else {
        const prior = await (io.get || getCaseBrief)(project.id);
        if (!current()) throw new Error('The active project changed.');
        await (io.save || saveCaseBrief)({ ...record, triage: prior?.triage || {} });
    }
    if (result.jobId) await ackLlmJob(io.send || send, result.jobId).catch(() => {});
    return record;
}
