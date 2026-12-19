// Standards: archival — docs/DISCIPLINES.md §12.
// Two-stage Jev + LLM Captured & Normalized Question extraction pipeline
// (`kind 30072`) plus automatic FAQ clustering via dense vectors or lexical
// Jaccard fallback.
//
// PURE module: zero DOM, zero chrome.*, zero network.
//   Stage 1 (cheap, parallel): Deterministic scanner across article body,
//            diarized transcripts, AND captured YouTube/Substack comments +
//            TypeSafe Jev (`System One`) substantive-question filter.
//   Stage 2 (structured LLM pass `question-extract`): Generalizes specific
//            verbatim questions into reusable `canonical_question` FAQ forms,
//            identifies `asked_by` / `directed_to` / `answer_status`, and
//            hard-grounds every `verbatim` + optional `in_source_answer` span.

import { JEV_MAX_STATE_CHARS } from '../jev-config.js';
import { createGroundingIndex } from '../quote-grounding.js';
import { parseInlineTimestampSec, tokenize } from './chunker.js';
import { cosineSimilarity } from './retrieval.js';
import {
    QUESTION_TYPES,
    QUESTION_ASKER_ROLES,
    QUESTION_ANSWER_STATUSES,
    QUESTION_SPECIFICITIES,
    isValidQuestionType,
    isValidAskerRole,
    isValidAnswerStatus,
    isValidSpecificity
} from '../question-model.js';
import { normalizeBeat } from '../audit/beats.js';

export const QUESTION_EXTRACT_PROMPT_VERSION = 'question-extract-v1';
export const QUESTION_EXTRACT_TOOL_NAME = 'submit_extracted_questions';
export const MAX_QUESTION_EXTRACT_CHARS = 48000;
export const MAX_QUESTION_EXTRACT_OUTPUT_TOKENS = 8192;
export const JEV_QUESTION_MAX_CANDIDATES = 24;

const QUESTION_TYPE_CRITERIA = Object.freeze({
    factual:        'Asks whether a fact, figure, date, event, or claim is true or what happened.',
    causal:         'Asks why something occurred, what caused an effect, or what consequences follow.',
    methodological: 'Asks how something works, how a study/measurement was conducted, or how to evaluate it.',
    normative:      'Asks what should be done, whether a policy/action is justified, or raises an ethical/value question.',
    objection:      'Raises a pointed challenge, counter-example, skepticism, or pushback framed as a question.',
    clarification:  'Asks to define terms, disambiguate scope, or clarify a speaker’s exact meaning.'
});

const ASKER_ROLE_CRITERIA = Object.freeze({
    author:             'Posed by the article author or essay writer.',
    host_interviewer:   'Asked by a podcast host, journalist, panel moderator, or hearing questioner.',
    guest_speaker:      'Posed by an interviewee, witness, or guest speaker.',
    audience:           'Asked by a live audience member or caller.',
    commenter:          'Asked by a reader or viewer in the comments section.',
    quoted_third_party: 'A question posed by a third party quoted inside the article.'
});

const IMPLICIT_Q_RE = /\b(?:people often ask|frequently asked|the (?:real|key|central|open) question is|readers? ask|critics ask|one might wonder|the mystery is)\b[^.!?\n]{12,260}[.?!]/gi;
const SPEAKER_LINE_RE = /^\*\*([^*]{1,80}):\*\*\s*/;

function flattenComments(tree, out = [], cap = 80) {
    if (!Array.isArray(tree)) return out;
    for (const node of tree) {
        if (out.length >= cap) break;
        if (!node || typeof node !== 'object') continue;
        const text = String(node.text || node.body || node.content || '').replace(/\s+/g, ' ').trim();
        if (text.includes('?') && text.length >= 20) {
            out.push({
                author: String(node.author || node.authorName || node.handle || '').trim(),
                text
            });
        }
        if (Array.isArray(node.replies) && node.replies.length) {
            flattenComments(node.replies, out, cap);
        }
    }
    return out;
}

/**
 * Deterministically harvest candidate questions from an article body,
 * diarized transcript turns, and captured YouTube/Substack comments.
 */
export function extractQuestionCandidates(article, bodyText, maxCandidates = JEV_QUESTION_MAX_CANDIDATES) {
    const text = String(bodyText || (article && (article.markdown || article.textContent)) || '');
    const cap = Math.min(JEV_QUESTION_MAX_CANDIDATES, Math.max(1, Number(maxCandidates) || JEV_QUESTION_MAX_CANDIDATES));
    const candidates = [];
    const seen = new Set();

    const pushCand = (excerpt, context, { askerHint = '', roleHint = 'author', start = null, end = null, fromComment = false } = {}) => {
        if (candidates.length >= cap) return;
        const clean = String(excerpt || '').replace(/\s+/g, ' ').trim();
        if (clean.length < 18 || clean.length > 500) return;
        const key = clean.toLowerCase().slice(0, 120);
        if (seen.has(key)) return;
        seen.add(key);
        const startSec = parseInlineTimestampSec(context || clean);
        candidates.push({
            idx: candidates.length,
            excerpt: clean,
            context: String(context || clean).replace(/\s+/g, ' ').trim().slice(0, 520),
            askerHint: String(askerHint || '').trim(),
            roleHint,
            start,
            end,
            startSec,
            fromComment
        });
    };

    if (text.trim()) {
        // 1. Explicit `?`-terminated sentences in body / transcript
        const qRe = /(?:^|[\n.!?]\s*)([^.!?\n]{18,420}\?)/g;
        let m;
        while ((m = qRe.exec(text)) !== null && candidates.length < cap) {
            let raw = m[1].trim();
            let askerHint = '';
            let roleHint = 'author';
            const sp = SPEAKER_LINE_RE.exec(raw);
            if (sp) {
                askerHint = sp[1].trim();
                roleHint = 'host_interviewer';
                raw = raw.slice(sp[0].length).replace(/\[(\d{1,2}:\d{2}(?::\d{2})?)\]\([^)]*\)\s*/g, '').trim();
            }
            const start = m.index + m[0].indexOf(m[1]);
            const end = start + m[1].length;
            const ctx = text.slice(Math.max(0, start - 100), Math.min(text.length, end + 340));
            pushCand(raw, ctx, { askerHint, roleHint, start, end, fromComment: false });
        }

        // 2. Implicit question framing when room remains
        let im;
        IMPLICIT_Q_RE.lastIndex = 0;
        while ((im = IMPLICIT_Q_RE.exec(text)) !== null && candidates.length < cap) {
            const start = im.index;
            const end = start + im[0].length;
            const ctx = text.slice(Math.max(0, start - 80), Math.min(text.length, end + 300));
            pushCand(im[0], ctx, { roleHint: 'author', start, end, fromComment: false });
        }
    }

    // 3. Captured YouTube / Substack comments containing questions!
    const tree = (article && article.youtube && article.youtube.comments && article.youtube.comments.tree)
        || (article && article.comments && (article.comments.tree || article.comments))
        || null;
    if (Array.isArray(tree) && candidates.length < cap) {
        const commList = flattenComments(tree, [], 60);
        for (const c of commList) {
            if (candidates.length >= cap) break;
            const qMatch = /[^.!?\n]{18,400}\?/.exec(c.text);
            const excerpt = qMatch ? qMatch[0].trim() : c.text.slice(0, 350);
            pushCand(excerpt, c.text, {
                askerHint: c.author,
                roleHint: 'commenter',
                fromComment: true
            });
        }
    }

    return candidates;
}

/**
 * Build one parallel TypeSafe Jev (`System One`) request separating
 * substantive questions from rhetorical/conversational filler.
 */
export function buildJevQuestionDetectRequest(article, candidates) {
    if (!Array.isArray(candidates) || candidates.length === 0) return null;
    const title = String((article && article.title) || '').trim();
    const author = String((article && (article.author || article.byline)) || '').trim();
    const lines = [
        `CAPTURE TITLE: ${title}`,
        author ? `AUTHOR / CHANNEL: ${author}` : '',
        '',
        'CANDIDATE QUESTIONS (from article, transcript, or comments):'
    ].filter(Boolean);

    const questions = {};
    const accepted = [];
    let usedChars = lines.join('\n').length;

    for (const c of candidates.slice(0, JEV_QUESTION_MAX_CANDIDATES)) {
        const n = accepted.length + 1;
        const originTag = c.fromComment ? `Comment by ${c.askerHint || 'viewer'}` : (c.askerHint || 'Body');
        const block = `[Q${n}] (${originTag})\nQuestion: ${c.excerpt.slice(0, 300)}\nFollowing context: ${c.context.slice(0, 400)}`;
        if (usedChars + block.length + 4 > JEV_MAX_STATE_CHARS) break;
        lines.push(block);
        usedChars += block.length + 4;
        accepted.push(c);

        questions[`q${n}_sub`] = {
            type: 'noul',
            instructions: `Is [Q${n}] a substantive informational, analytical, or FAQ-worthy question (NOT conversational filler like "Right?", "Can you hear me?", or clickbait like "Subscribe below?")?`
        };
        questions[`q${n}_type`] = {
            type: 'choice',
            instructions: `Classify the category of question [Q${n}].`,
            criteria: QUESTION_TYPE_CRITERIA
        };
        questions[`q${n}_role`] = {
            type: 'choice',
            instructions: `Identify the role of the person asking [Q${n}].`,
            criteria: ASKER_ROLE_CRITERIA
        };
        questions[`q${n}_ans`] = {
            type: 'noul',
            instructions: `Does the immediately following context directly answer or attempt to answer [Q${n}]?`
        };
    }

    if (accepted.length === 0) return null;
    return {
        state: lines.join('\n\n'),
        questions,
        candidates: accepted
    };
}

function readNoulYes(ans) {
    if (!ans || typeof ans !== 'object') return { yes: false, prob: null };
    const prob = ans.probabilities && Number.isFinite(ans.probabilities.yes)
        ? ans.probabilities.yes
        : (Number.isFinite(ans.probability) ? ans.probability : null);
    const val = typeof ans.answer === 'string' ? ans.answer.toLowerCase() : (typeof ans.choice === 'string' ? ans.choice.toLowerCase() : '');
    const yes = val === 'yes' || val === 'true' || ans.value === true || (prob !== null && prob >= 0.65);
    return { yes, prob };
}

export function interpretJevQuestionDetect(answers, candidates, { threshold = 0.6 } = {}) {
    if (!answers || typeof answers !== 'object' || !Array.isArray(candidates)) return [];
    const out = [];
    for (let i = 0; i < candidates.length; i++) {
        const n = i + 1;
        const c = candidates[i];
        const sub = readNoulYes(answers[`q${n}_sub`]);
        if (!sub.yes) continue;
        if (sub.prob !== null && sub.prob < threshold) continue;

        const tAns = answers[`q${n}_type`];
        const rawType = String((tAns && (tAns.choice || tAns.answer)) || '').trim().toLowerCase();
        const questionType = isValidQuestionType(rawType) ? rawType : 'factual';

        const rAns = answers[`q${n}_role`];
        const rawRole = String((rAns && (rAns.choice || rAns.answer)) || '').trim().toLowerCase();
        const askerRole = isValidAskerRole(rawRole) ? rawRole : (c.roleHint || 'author');

        const answered = readNoulYes(answers[`q${n}_ans`]);
        out.push({
            ...c,
            substantiveProb: sub.prob,
            question_type: questionType,
            asker_role: askerRole,
            answer_status: answered.yes ? 'answered_in_source' : 'open'
        });
    }
    return out;
}

// ------------------------------------------------------------------
// Stage 2: Structured LLM Question Generalization & FAQ Normalization
// ------------------------------------------------------------------

export function buildQuestionExtractTool() {
    return {
        name: QUESTION_EXTRACT_TOOL_NAME,
        description: 'Submit substantive captured questions preserving both exact verbatim wording and a generalized canonical FAQ question.',
        input_schema: {
            type: 'object',
            required: ['questions'],
            properties: {
                questions: {
                    type: 'array',
                    description: 'Substantive questions found in the capture body or comments (up to 15 highest-signal).',
                    items: {
                        type: 'object',
                        required: ['verbatim', 'canonical_question', 'question_type', 'asker_role', 'answer_status'],
                        properties: {
                            verbatim: {
                                type: 'string',
                                description: 'Exact verbatim question copied WORD-FOR-WORD from the capture text or captured comments.'
                            },
                            canonical_question: {
                                type: 'string',
                                description: 'Generalized, self-contained FAQ form of the question that strips transient pronouns/specifics while keeping the underlying inquiry clear and broadly reusable.'
                            },
                            specificity: {
                                type: 'string',
                                enum: [...QUESTION_SPECIFICITIES]
                            },
                            question_type: {
                                type: 'string',
                                enum: [...QUESTION_TYPES]
                            },
                            asked_by: {
                                type: 'string',
                                description: 'Who asked this question (host name, author, commenter handle, or "Audience").'
                            },
                            directed_to: {
                                type: 'string',
                                description: 'Optional person or organization the question was directed to.'
                            },
                            asker_role: {
                                type: 'string',
                                enum: [...QUESTION_ASKER_ROLES]
                            },
                            answer_status: {
                                type: 'string',
                                enum: [...QUESTION_ANSWER_STATUSES]
                            },
                            in_source_answer: {
                                type: 'string',
                                description: 'Optional short verbatim excerpt from the capture directly answering this question (leave empty if unanswered).'
                            },
                            beats: {
                                type: 'array',
                                items: { type: 'string' },
                                description: 'Optional canonical beats-v1 topic slugs (e.g., monetary-policy, bitcoin, media-criticism).'
                            }
                        }
                    }
                }
            }
        }
    };
}

export function buildQuestionExtractSystemPrompt() {
    return [
        'You are an investigative research archivist extracting substantive questions from captured articles, interviews, transcripts, and reader comments to build a provenance-grounded FAQ knowledge base.',
        '',
        'Rules:',
        '1. Every `verbatim` string MUST be copied word-for-word from the supplied capture text or comments — never fabricate or alter wording.',
        '2. For each verbatim question, write a crisp `canonical_question` that generalizes specific/local phrasing into the broader underlying question people repeatedly ask (e.g., "Why did Acme leave Chile out of its Q3 report?" → "How are supply-chain disruptions disclosed in quarterly production reports?").',
        '3. Skip conversational filler ("Right?", "Make sense?", "Like and subscribe?"). Focus on real factual, causal, methodological, normative, or skeptical questions.',
        '4. Preserve `asked_by`, `directed_to`, and `asker_role` accurately.',
        '5. If the source answers the question immediately afterward, copy a concise verbatim `in_source_answer` excerpt and set `answer_status` to `answered_in_source` or `partially_answered`; otherwise set `open` or `disputed`.'
    ].join('\n');
}

export function buildQuestionExtractUserPrompt({
    title = '', author = '', url = '', bodyText = '', commentsText = '', jevCandidates = []
} = {}) {
    const parts = [
        `TITLE: ${String(title || '').trim()}`,
        author ? `AUTHOR / CHANNEL: ${String(author).trim()}` : '',
        url ? `URL: ${String(url).trim()}` : ''
    ].filter(Boolean);

    if (Array.isArray(jevCandidates) && jevCandidates.length > 0) {
        const hints = jevCandidates.slice(0, 16).map((c, i) =>
            `${i + 1}. [${c.question_type} | ${c.asker_role} | ${c.answer_status}] "${c.excerpt.slice(0, 240)}"`
        ).join('\n');
        parts.push('', 'PRE-SCREENED SUBSTANTIVE QUESTIONS (from TypeSafe Jev):', hints);
    }

    parts.push('', 'CAPTURE TEXT:', String(bodyText || '').slice(0, MAX_QUESTION_EXTRACT_CHARS));
    if (commentsText && String(commentsText).trim()) {
        parts.push('', 'CAPTURED READER / VIEWER COMMENTS:', String(commentsText).slice(0, 12000));
    }
    parts.push('', `Call ${QUESTION_EXTRACT_TOOL_NAME} with the grounded verbatim + canonical questions.`);
    return parts.join('\n');
}

function resolveTimeForOffset(timeMap, start, end, fallbackText) {
    if (Array.isArray(timeMap) && timeMap.length > 0 && Number.isFinite(start)) {
        const hits = timeMap.filter((e) => e && Number.isFinite(e.start) && Number.isFinite(e.end)
            && e.end > start && e.start < Math.max(end, start + 1));
        if (hits.length > 0) {
            const startSec = Number.isFinite(hits[0].startSec) ? hits[0].startSec : null;
            const endSec = Number.isFinite(hits[hits.length - 1].endSec) ? hits[hits.length - 1].endSec : startSec;
            if (startSec !== null) return { startSec, endSec };
        }
    }
    const inline = parseInlineTimestampSec(fallbackText);
    return inline !== null ? { startSec: inline, endSec: inline } : { startSec: null, endSec: null };
}

/**
 * Validate and hard-ground extracted questions against `bodyText` (or
 * captured comments text) via `createGroundingIndex().locate()`.
 * Ungrounded verbatim questions are dropped; ungrounded answers are cleared.
 */
export function validateAndGroundExtractedQuestions(raw, bodyText, { article = null, commentsText = '', model = '' } = {}) {
    if (!raw || typeof raw !== 'object' || !Array.isArray(raw.questions)) {
        return { ok: false, error: 'Model returned no questions array.', questions: [], dropped: 0 };
    }
    const body = String(bodyText || '');
    const comm = String(commentsText || '');
    const bodyIndex = createGroundingIndex(body);
    const commIndex = comm ? createGroundingIndex(comm) : null;
    const timeMap = (article && Array.isArray(article.timeMap)) ? article.timeMap : null;
    const mediaArchive = (article && Array.isArray(article.mediaArchive)) ? article.mediaArchive : [];
    const primaryMedia = mediaArchive.find((m) => m && m.sha256 && /^(video|audio)\//.test(m.mime || m.type || ''));
    const blossomSha256 = primaryMedia ? String(primaryMedia.sha256).toLowerCase() : '';

    const grounded = [];
    const seen = new Set();
    let dropped = 0;

    for (const q of raw.questions) {
        if (!q || typeof q.verbatim !== 'string' || !q.verbatim.trim()) {
            dropped += 1;
            continue;
        }
        let hit = bodyIndex.locate(q.verbatim.trim());
        let fromComments = false;
        let sourceStr = body;
        if ((!hit || hit.status === 'missing') && commIndex) {
            hit = commIndex.locate(q.verbatim.trim());
            if (hit && hit.status !== 'missing') {
                fromComments = true;
                sourceStr = comm;
            }
        }
        if (!hit || hit.status === 'missing' || !hit.exact) {
            dropped += 1;
            continue;
        }

        const exact = hit.exact;
        const dedupeKey = exact.toLowerCase().replace(/\s+/g, ' ');
        if (seen.has(dedupeKey)) continue;
        seen.add(dedupeKey);

        const prefix = sourceStr.slice(Math.max(0, hit.start - 40), hit.start);
        const suffix = sourceStr.slice(hit.end, Math.min(sourceStr.length, hit.end + 40));
        const selectors = [
            { type: 'TextQuoteSelector', exact, prefix, suffix },
            ...(fromComments ? [] : [{ type: 'TextPositionSelector', start: hit.start, end: hit.end }])
        ];
        const { startSec, endSec } = fromComments
            ? resolveTimeForOffset(null, null, null, prefix + exact + suffix)
            : resolveTimeForOffset(timeMap, hit.start, hit.end, prefix + exact + suffix);
        if (Number.isFinite(startSec)) {
            const val = Number.isFinite(endSec) && endSec > startSec ? `t=${startSec},${endSec}` : `t=${startSec}`;
            selectors.push({ type: 'FragmentSelector', conformsTo: 'http://www.w3.org/TR/media-frags/', value: val });
        }

        // Ground optional in_source_answer against bodyText (never keep fabricated answer)
        let inSourceAnswer = '';
        let inSourceAnswerAnchor = null;
        if (typeof q.in_source_answer === 'string' && q.in_source_answer.trim()) {
            const aHit = bodyIndex.locate(q.in_source_answer.trim());
            if (aHit && aHit.status !== 'missing' && aHit.exact) {
                inSourceAnswer = aHit.exact;
                inSourceAnswerAnchor = {
                    start: aHit.start,
                    end: aHit.end,
                    selector: [
                        { type: 'TextQuoteSelector', exact: aHit.exact, prefix: body.slice(Math.max(0, aHit.start - 32), aHit.start), suffix: body.slice(aHit.end, Math.min(body.length, aHit.end + 32)) },
                        { type: 'TextPositionSelector', start: aHit.start, end: aHit.end }
                    ]
                };
            }
        }

        const canonical = String(q.canonical_question || '').trim() || exact;
        const qType = isValidQuestionType(q.question_type) ? q.question_type : 'factual';
        const role = isValidAskerRole(q.asker_role) ? q.asker_role : (fromComments ? 'commenter' : 'author');
        const status = isValidAnswerStatus(q.answer_status) ? q.answer_status : (inSourceAnswer ? 'answered_in_source' : 'open');
        const spec = isValidSpecificity(q.specificity) ? q.specificity : (canonical.toLowerCase() !== exact.toLowerCase() ? 'specific' : 'general');
        const beats = [...new Set((Array.isArray(q.beats) ? q.beats : []).map((b) => normalizeBeat(b)).filter(Boolean))];

        grounded.push({
            verbatim: exact,
            canonical_question: canonical,
            specificity: spec,
            question_type: qType,
            asked_by: String(q.asked_by || '').trim(),
            directed_to: String(q.directed_to || '').trim(),
            asker_role: role,
            answer_status: status,
            in_source_answer: inSourceAnswer,
            in_source_answer_anchor: inSourceAnswerAnchor,
            beats,
            blossom_sha256: blossomSha256,
            anchor: { start: fromComments ? null : hit.start, end: fromComments ? null : hit.end, selector: selectors },
            suggested_by: model ? `llm:${model}` : 'user'
        });
    }

    return { ok: true, questions: grounded, dropped };
}

// ------------------------------------------------------------------
// Automatic FAQ Clustering (dense cosine vectors OR lexical Jaccard)
// ------------------------------------------------------------------

function jaccardSim(tokensA, tokensB) {
    if (tokensA.size === 0 || tokensB.size === 0) return 0;
    let inter = 0;
    for (const t of tokensA) if (tokensB.has(t)) inter += 1;
    return inter / (tokensA.size + tokensB.size - inter);
}

/**
 * Group saved `kind 30072` questions into canonical FAQ clusters using
 * dense vector cosine similarity when vectors are cached in `xray-rag-index`,
 * falling back seamlessly to token Jaccard similarity offline.
 *
 * @param {Array<object>} questions
 * @param {{ vectorsByChunkId?: Map<string, Float32Array>|null, vectorThreshold?: number, lexicalThreshold?: number }} [opts]
 * @returns {Array<{ clusterId: string, canonicalQuestion: string, questionType: string, beats: string[], occurrences: Array<object>, sourceCount: number, answeredCount: number, openCount: number, disputedCount: number }>}
 */
export function clusterCanonicalQuestions(questions, {
    vectorsByChunkId = null,
    vectorThreshold = 0.80,
    lexicalThreshold = 0.45
} = {}) {
    const list = (Array.isArray(questions) ? questions : []).filter((q) => q && q.id);
    if (list.length === 0) return [];

    const items = list.map((q) => {
        const canonical = String(q.canonical_question || q.verbatim || '').trim();
        const chunkId = `question:${q.id}#0`;
        const vec = (vectorsByChunkId && vectorsByChunkId.get(chunkId)) || null;
        return {
            q,
            canonical,
            normKey: canonical.toLowerCase().replace(/[^a-z0-9\s]/g, '').replace(/\s+/g, ' ').trim(),
            tokens: new Set(tokenize(canonical)),
            vec
        };
    });

    const clusters = [];
    for (const item of items) {
        let bestCluster = null;
        let bestScore = 0;
        for (const cl of clusters) {
            const rep = cl._rep;
            let score = 0;
            if (item.normKey && item.normKey === rep.normKey) {
                score = 1.0;
            } else if (item.vec && rep.vec && item.vec.length === rep.vec.length) {
                const cos = cosineSimilarity(item.vec, rep.vec);
                if (cos >= vectorThreshold) score = cos;
            } else {
                const jac = jaccardSim(item.tokens, rep.tokens);
                if (jac >= lexicalThreshold) score = jac;
            }
            if (score > bestScore) {
                bestScore = score;
                bestCluster = cl;
            }
        }
        if (bestCluster) {
            bestCluster.items.push(item);
            // Prefer a shorter, cleaner general phrasing as representative label
            if (item.q.specificity === 'general' && bestCluster._rep.q.specificity !== 'general') {
                bestCluster._rep = item;
            }
        } else {
            clusters.push({ _rep: item, items: [item] });
        }
    }

    return clusters
        .map((cl, idx) => {
            const occs = cl.items.map((x) => x.q);
            const sources = new Set(occs.map((q) => q.source_url).filter(Boolean));
            const beats = [...new Set(occs.flatMap((q) => q.beats || []))];
            const answeredCount = occs.filter((q) => q.answer_status === 'answered_in_source' || q.answer_status === 'partially_answered').length;
            const disputedCount = occs.filter((q) => q.answer_status === 'disputed').length;
            const openCount = occs.filter((q) => q.answer_status === 'open').length;
            return {
                clusterId: `faq_${idx + 1}_${cl._rep.q.id}`,
                canonicalQuestion: cl._rep.canonical,
                questionType: cl._rep.q.question_type || 'factual',
                beats,
                occurrences: occs,
                sourceCount: sources.size,
                answeredCount,
                openCount,
                disputedCount
            };
        })
        .sort((a, b) => b.occurrences.length - a.occurrences.length || b.sourceCount - a.sourceCount);
}
