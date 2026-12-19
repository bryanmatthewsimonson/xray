// TypeSafe Jev Slice J.7 — unified-archive RAG semantic reranker and
// cross-article claim-link pre-screener.
//
// PURE module: zero DOM, zero chrome.*, zero network.
// Builds typed `choice` requests for `runJevDecision` (`api.typesafe.ai/v1/systemone`)
// so top-K local BM25/vector candidates can be semantically reranked in
// one fast non-generative pass without losing user-visible retrieval provenance.

import { JEV_MAX_STATE_CHARS } from '../jev-config.js';

export const JEV_RAG_RERANK_VERSION = 'jev-rag-rerank-v1';
export const JEV_RERANK_MAX_CANDIDATES = 24;
export const JEV_RERANK_SNIPPET_CHARS = 360;

export const RELEVANCE_LEVELS = Object.freeze(['direct', 'supporting', 'tangential', 'unrelated']);

const RELEVANCE_RANK = Object.freeze({
    direct: 3,
    supporting: 2,
    tangential: 1,
    unrelated: 0
});

const RELEVANCE_CRITERIA = Object.freeze({
    direct: 'Directly answers, confirms, refutes, or states core evidence about the user query.',
    supporting: 'Provides useful background, related testimony, context, or secondary evidence for the query.',
    tangential: 'Mentions an overlapping entity or keyword but does not materially inform the query.',
    unrelated: 'Off-topic or false-positive lexical match that does not help answer the query.'
});

/**
 * Build a single-request Jev `System One` rerank payload for up to 24
 * retrieved candidate passages.
 *
 * @param {string} query
 * @param {Array<{ chunkId: string, title?: string, heading?: string, speaker?: string, kind?: string, text: string }>} candidates
 * @returns {{ state: string, questions: Record<string, object>, candidateIds: string[] }|null}
 */
export function buildRagRerankRequest(query, candidates) {
    const q = String(query || '').trim();
    if (!q || !Array.isArray(candidates) || candidates.length === 0) return null;

    const batch = candidates.slice(0, JEV_RERANK_MAX_CANDIDATES);
    const lines = [`USER RESEARCH QUERY: ${q}`, '', 'CANDIDATE PASSAGES:'];
    const questions = {};
    const candidateIds = [];

    let usedChars = lines.join('\n').length;
    for (let i = 0; i < batch.length; i++) {
        const c = batch[i];
        if (!c || !c.chunkId || !c.text) continue;
        const idx = candidateIds.length + 1;
        const meta = [c.kind, c.title, c.heading, c.speaker].filter(Boolean).join(' · ').slice(0, 140);
        const snippet = String(c.text).replace(/\s+/g, ' ').trim().slice(0, JEV_RERANK_SNIPPET_CHARS);
        const block = `[P${idx}] (${meta})\n${snippet}`;
        if (usedChars + block.length + 2 > JEV_MAX_STATE_CHARS) break;
        lines.push(block);
        usedChars += block.length + 2;
        candidateIds.push(c.chunkId);
        questions[`p${idx}`] = {
            type: 'choice',
            instructions: `Classify how relevant passage [P${idx}] is to answering the USER RESEARCH QUERY.`,
            criteria: RELEVANCE_CRITERIA
        };
    }

    if (candidateIds.length === 0) return null;
    return {
        state: lines.join('\n\n'),
        questions,
        candidateIds
    };
}

/**
 * Parse Jev answers into `{ [chunkId]: { relevance, confidence } }`.
 */
export function interpretRagRerank(answers, candidateIds) {
    const out = {};
    if (!answers || typeof answers !== 'object' || !Array.isArray(candidateIds)) return out;
    for (let i = 0; i < candidateIds.length; i++) {
        const id = candidateIds[i];
        const ans = answers[`p${i + 1}`];
        if (!ans || typeof ans !== 'object') continue;
        const chosen = typeof ans.choice === 'string'
            ? ans.choice.trim().toLowerCase()
            : (typeof ans.answer === 'string' ? ans.answer.trim().toLowerCase() : '');
        if (!RELEVANCE_LEVELS.includes(chosen)) continue;
        const conf = Number.isFinite(ans.confidence) ? ans.confidence : null;
        out[id] = { relevance: chosen, confidence: conf };
    }
    return out;
}

/**
 * Re-order hybrid retrieval candidates using Jev semantic relevance tiers
 * while preserving original RRF ordering within each tier and keeping
 * transparent `jevRelevance` labels on every reranked hit (nothing is
 * silently deleted; unrelated hits simply sink to the bottom).
 *
 * @param {Array<object>} candidates - output of `fuseHybridResults`
 * @param {Record<string, { relevance: string, confidence: number|null }>} judgments
 * @returns {Array<object>}
 */
export function applyJevRerank(candidates, judgments) {
    if (!Array.isArray(candidates) || !judgments || typeof judgments !== 'object') {
        return Array.isArray(candidates) ? candidates.slice() : [];
    }
    const enriched = candidates.map((item, origIdx) => {
        const j = item && item.chunk ? judgments[item.chunk.chunkId] : null;
        return {
            ...item,
            jevRelevance: j ? j.relevance : null,
            jevConfidence: j ? j.confidence : null,
            _origIdx: origIdx
        };
    });

    enriched.sort((a, b) => {
        const ra = a.jevRelevance ? RELEVANCE_RANK[a.jevRelevance] : 1;
        const rb = b.jevRelevance ? RELEVANCE_RANK[b.jevRelevance] : 1;
        if (rb !== ra) return rb - ra;
        return a._origIdx - b._origIdx;
    });

    return enriched.map(({ _origIdx, ...rest }) => rest);
}

// ------------------------------------------------------------------
// Slice J.7 companion helper: cross-article claim-link pre-screener
// ------------------------------------------------------------------

const LINK_PRESCREEN_CRITERIA = Object.freeze({
    contradicts: 'Candidate claim directly conflicts with or undermines the focal claim.',
    supports: 'Candidate claim provides corroborating evidence or depends on / reinforces the focal claim.',
    updates: 'Candidate claim revises, supersedes, or qualifies the focal claim over time.',
    unrelated: 'No meaningful evidentiary or logical relationship between the two claims.'
});

/**
 * Pre-screen up to 20 candidate claims against one focal claim before
 * running a full generative `corpus-links` LLM pass.
 */
export function buildClaimLinkPrescreenRequest(focalClaim, candidateClaims) {
    if (!focalClaim || !focalClaim.text || !Array.isArray(candidateClaims) || candidateClaims.length === 0) {
        return null;
    }
    const batch = candidateClaims.slice(0, 20);
    const lines = [`FOCAL CLAIM: ${String(focalClaim.text).trim().slice(0, 500)}`, '', 'CANDIDATE CLAIMS:'];
    const questions = {};
    const candidateIds = [];

    for (const c of batch) {
        if (!c || !c.id || !c.text) continue;
        const idx = candidateIds.length + 1;
        lines.push(`[C${idx}] ${String(c.text).trim().slice(0, 360)}`);
        candidateIds.push(c.id);
        questions[`c${idx}`] = {
            type: 'choice',
            instructions: `Classify the evidentiary relationship between candidate claim [C${idx}] and the FOCAL CLAIM.`,
            criteria: LINK_PRESCREEN_CRITERIA
        };
    }

    if (candidateIds.length === 0) return null;
    return { state: lines.join('\n\n'), questions, candidateIds };
}

export function interpretClaimLinkPrescreen(answers, candidateIds) {
    const kept = [];
    if (!answers || typeof answers !== 'object' || !Array.isArray(candidateIds)) return kept;
    for (let i = 0; i < candidateIds.length; i++) {
        const ans = answers[`c${i + 1}`];
        const choice = ans && typeof (ans.choice || ans.answer) === 'string'
            ? String(ans.choice || ans.answer).trim().toLowerCase()
            : '';
        if (choice && choice !== 'unrelated' && Object.hasOwn(LINK_PRESCREEN_CRITERIA, choice)) {
            kept.push({ claimId: candidateIds[i], relationship: choice });
        }
    }
    return kept;
}
