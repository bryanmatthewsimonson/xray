// Standards: archival — docs/DISCIPLINES.md §12.
// Grounded RAG synthesis prompt, tool schema, and citation/quote verifier.
//
// PURE module: zero DOM, zero chrome.*, zero network.
// Runs over user-selected retrieved passages (never uninspected whole-archive
// dumps) through the existing `xray:llm:job:*` multi-provider worker path
// (Anthropic, OpenAI /v1/responses, and Google Gemini).

import { createGroundingIndex } from '../quote-grounding.js';
import { formatTimestampSec } from './retrieval.js';

export const RAG_PROMPT_VERSION = 'rag-v1';
export const RAG_ANSWER_TOOL_NAME = 'submit_rag_answer';
export const MAX_RAG_PASSAGES = 30;
export const MAX_RAG_PASSAGE_CHARS = 1600;
export const MAX_RAG_OUTPUT_TOKENS = 16384;

export function buildRagAnswerTool() {
    return {
        name: RAG_ANSWER_TOOL_NAME,
        description: 'Submit a grounded, cited synthesis answering the user query strictly from the numbered retrieved passages.',
        input_schema: {
            type: 'object',
            required: ['answer_markdown', 'key_findings', 'contradictions_or_tensions', 'gaps_and_followups'],
            properties: {
                answer_markdown: {
                    type: 'string',
                    description: 'Clear, direct answer in Markdown with inline numeric citations like [1], [2] referencing the supplied passages. Never cite a number outside the supplied list. Never fabricate facts not present in the passages.'
                },
                key_findings: {
                    type: 'array',
                    description: 'Key factual findings supported by the retrieved passages, each pinned to exact passage citations and (when helpful) a short verbatim quote copied directly from one cited passage.',
                    items: {
                        type: 'object',
                        required: ['statement', 'citations'],
                        properties: {
                            statement: { type: 'string' },
                            citations: {
                                type: 'array',
                                items: { type: 'integer', minimum: 1 }
                            },
                            quote: {
                                type: 'string',
                                description: 'Optional short verbatim excerpt copied word-for-word from one of the cited passages.'
                            }
                        }
                    }
                },
                contradictions_or_tensions: {
                    type: 'array',
                    description: 'Explicit disagreements, shifting stories, or tensions across the retrieved passages. Empty array if the passages agree or cover non-overlapping angles.',
                    items: {
                        type: 'object',
                        required: ['summary', 'side_a_citations', 'side_b_citations'],
                        properties: {
                            summary: { type: 'string' },
                            side_a_citations: {
                                type: 'array',
                                items: { type: 'integer', minimum: 1 }
                            },
                            side_b_citations: {
                                type: 'array',
                                items: { type: 'integer', minimum: 1 }
                            }
                        }
                    }
                },
                gaps_and_followups: {
                    type: 'array',
                    description: 'What the retrieved passages do NOT establish, missing primary sources, or concrete follow-up queries to run next.',
                    items: { type: 'string' }
                }
            }
        }
    };
}

export function buildRagAnswerSystemPrompt() {
    return [
        'You are an investigative research analyst synthesizing ONLY the numbered passages retrieved from the user\'s local X-Ray archive.',
        '',
        'Rules:',
        '1. Ground every factual statement in the supplied passages using inline numeric citations like [1] or [2][5]. Never invent citations or rely on outside memory as if it were in the archive.',
        '2. Preserve speaker attribution, dates, and video/podcast timestamps when present in a passage header.',
        '3. Surface contradictions, caveats, and disagreements across sources side by side — never smooth over conflicting testimony or declare a winner when the sources disagree.',
        '4. State honestly in `gaps_and_followups` when the retrieved passages do not answer part of the question.',
        '5. Any `quote` in `key_findings` must be copied verbatim from one of its cited passages (or omitted if paraphrasing).',
        '6. Never conflate quantitative figures across different time periods, units, or denominators (nominal vs real, per-capita vs aggregate) — state each figure\'s exact period and scope side by side.',
        '7. When retrieved `definition` passages show speakers defining a key term differently, surface that definitional divergence explicitly in `contradictions_or_tensions`.'
    ].join('\n');
}

/**
 * Format user query + numbered retrieved passages into the user prompt.
 *
 * @param {{ query: string, passages: Array<object> }} input
 * @returns {string}
 */
export function buildRagAnswerUserPrompt({ query, passages = [] } = {}) {
    const q = String(query || '').trim();
    const list = Array.isArray(passages) ? passages.slice(0, MAX_RAG_PASSAGES) : [];
    const lines = [
        `RESEARCH QUESTION:\n${q}`,
        '',
        `RETRIEVED ARCHIVE PASSAGES (${list.length}):`
    ];

    list.forEach((p, idx) => {
        const num = idx + 1;
        const meta = [];
        if (p.kind) meta.push(p.kind);
        if (p.sourceType) meta.push(p.sourceType);
        if (p.title) meta.push(p.title);
        if (p.author) meta.push(`by ${p.author}`);
        if (p.publication) meta.push(p.publication);
        if (p.publishedAt) {
            const ms = p.publishedAt < 1e12 ? p.publishedAt * 1000 : p.publishedAt;
            const yr = new Date(ms).getUTCFullYear();
            if (yr >= 1900 && yr <= 2100) meta.push(String(yr));
        }
        if (p.heading) meta.push(`§ ${p.heading}`);
        if (p.speaker) meta.push(`Speaker: ${p.speaker}`);
        if (Number.isFinite(p.startSec)) {
            const ts = formatTimestampSec(p.startSec);
            const endTs = Number.isFinite(p.endSec) && p.endSec > p.startSec ? `–${formatTimestampSec(p.endSec)}` : '';
            meta.push(`t=${ts}${endTs}`);
        }
        if (p.graphReason) meta.push(`graph:${p.graphReason}`);
        if (p.url) meta.push(p.url);
        const body = String(p.text || '').trim().slice(0, MAX_RAG_PASSAGE_CHARS);
        let block = `--- [${num}] ${meta.join(' | ')} ---\n${body}`;
        if (Array.isArray(p.graphRelations) && p.graphRelations.length > 0) {
            const relNotes = p.graphRelations.slice(0, 3)
                .map((r) => `  - [${r.relationship}] ${String(r.targetText || r.targetClaimId || '').slice(0, 180)}`)
                .join('\n');
            block += `\nLinked 30055 graph relations:\n${relNotes}`;
        }
        lines.push(block);
    });

    lines.push('', `Call ${RAG_ANSWER_TOOL_NAME} with your grounded synthesis.`);
    return lines.join('\n\n');
}

function validCitations(raw, maxIndex) {
    if (!Array.isArray(raw)) return [];
    const out = [];
    const seen = new Set();
    for (const v of raw) {
        const n = Number(v);
        if (Number.isInteger(n) && n >= 1 && n <= maxIndex && !seen.has(n)) {
            seen.add(n);
            out.push(n);
        }
    }
    return out;
}

/**
 * Validate and ground a raw `submit_rag_answer` tool output against the
 * supplied passages. Out-of-range citations are stripped and disclosed;
 * quotes are checked verbatim against their cited passages via
 * `quote-grounding.js`.
 *
 * @param {object} raw
 * @param {Array<object>} passages
 * @returns {{ ok: true, answer: object, stats: { invalidCitationsDropped: number, ungroundedQuotesDropped: number } } | { ok: false, error: string }}
 */
export function validateAndGroundRagAnswer(raw, passages = []) {
    if (!raw || typeof raw !== 'object') {
        return { ok: false, error: 'Model returned an empty RAG answer.' };
    }
    const answerMarkdown = typeof raw.answer_markdown === 'string' ? raw.answer_markdown.trim() : '';
    if (!answerMarkdown) {
        return { ok: false, error: 'Model returned no answer_markdown.' };
    }

    const maxIndex = Array.isArray(passages) ? passages.length : 0;
    const groundingIndexes = (passages || []).map((p) => createGroundingIndex(String((p && p.text) || '')));

    let invalidCitationsDropped = 0;
    let ungroundedQuotesDropped = 0;

    const cleanCites = (arr) => {
        const rawList = Array.isArray(arr) ? arr : [];
        const kept = validCitations(rawList, maxIndex);
        if (rawList.length > kept.length) invalidCitationsDropped += (rawList.length - kept.length);
        return kept;
    };

    const keyFindings = [];
    for (const f of (Array.isArray(raw.key_findings) ? raw.key_findings : [])) {
        if (!f || typeof f.statement !== 'string' || !f.statement.trim()) continue;
        const citations = cleanCites(f.citations);
        let quote = typeof f.quote === 'string' ? f.quote.trim() : '';
        let grounded = false;
        if (quote && citations.length > 0) {
            for (const cNum of citations) {
                const idx = groundingIndexes[cNum - 1];
                const hit = idx ? idx.locate(quote) : null;
                if (hit && hit.status !== 'missing' && hit.exact) {
                    quote = hit.exact;
                    grounded = true;
                    break;
                }
            }
            if (!grounded) {
                ungroundedQuotesDropped += 1;
                quote = '';
            }
        } else if (quote) {
            ungroundedQuotesDropped += 1;
            quote = '';
        }
        keyFindings.push({
            statement: f.statement.trim(),
            citations,
            quote,
            grounded
        });
    }

    const contradictions = [];
    for (const c of (Array.isArray(raw.contradictions_or_tensions) ? raw.contradictions_or_tensions : [])) {
        if (!c || typeof c.summary !== 'string' || !c.summary.trim()) continue;
        contradictions.push({
            summary: c.summary.trim(),
            side_a_citations: cleanCites(c.side_a_citations),
            side_b_citations: cleanCites(c.side_b_citations)
        });
    }

    const gaps = (Array.isArray(raw.gaps_and_followups) ? raw.gaps_and_followups : [])
        .map((g) => (typeof g === 'string' ? g.trim() : ''))
        .filter(Boolean);

    return {
        ok: true,
        answer: {
            answer_markdown: answerMarkdown,
            key_findings: keyFindings,
            contradictions_or_tensions: contradictions,
            gaps_and_followups: gaps
        },
        stats: {
            invalidCitationsDropped,
            ungroundedQuotesDropped
        }
    };
}
