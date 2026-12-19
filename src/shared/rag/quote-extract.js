// Standards: archival — docs/DISCIPLINES.md §12.
// Two-stage Jev + LLM Attributed Quote extraction & chain-of-custody
// grounding pipeline (`kind 30073`).
//
// PURE module: zero DOM, zero chrome.*, zero network.
//   Stage 1 (cheap, parallel): Deterministic candidate scanner + TypeSafe
//            Jev (`System One`) notable-quote / function / attribution-chain
//            classifier.
//   Stage 2 (structured LLM pass `quote-extract`): Separates `speaker` vs
//            `cited_by`, writes situational `context_note` and optional
//            `normalized_summary`, and hard-grounds every `verbatim` span
//            via `createGroundingIndex().locate()` + W3C anchor selectors.

import { JEV_MAX_STATE_CHARS } from '../jev-config.js';
import { createGroundingIndex } from '../quote-grounding.js';
import { parseInlineTimestampSec } from './chunker.js';
import {
    QUOTE_ATTRIBUTION_CHAINS,
    QUOTE_FUNCTIONS,
    isValidAttributionChain,
    isValidQuoteFunction
} from '../quote-model.js';

export const QUOTE_EXTRACT_PROMPT_VERSION = 'quote-extract-v1';
export const QUOTE_EXTRACT_TOOL_NAME = 'submit_extracted_quotes';
export const MAX_QUOTE_EXTRACT_CHARS = 48000;
export const MAX_QUOTE_EXTRACT_OUTPUT_TOKENS = 8192;
export const JEV_QUOTE_MAX_CANDIDATES = 24;

const QUOTE_FUNCTION_CRITERIA = Object.freeze({
    admission:          'A notable admission, concession, acknowledgment of fault/error, or revealing statement against interest.',
    commitment_promise: 'An explicit pledge, promise, vow, policy commitment, or binding assurance about future action.',
    definition:         'An explicit definition, redefinition, or framing of a key or contested term.',
    thesis_framing:     'A sharp core thesis statement, memorable framing, or defining summary of a position.',
    eyewitness:         'First-hand observational testimony describing an event the speaker witnessed directly.',
    rebuttal:           'A direct counter-statement, denial, correction, or refutation of another claim.',
    aphorism:           'A notable, diagnostic, or quotable remark worth preserving verbatim.'
});

const ATTRIBUTION_CHAIN_CRITERIA = Object.freeze({
    firsthand_direct:     'Spoken or written directly by the article author or a direct speaker in an interview/transcript.',
    reported_secondary:   'A third party quoted by the article author, interviewer, or host.',
    nested_citation:      'A quote relayed through an intermediary citing another publication, book, filing, or post.',
    anonymous_attributed: 'Attributed only to an unnamed or anonymous source (e.g. "a senior official", "sources familiar").'
});

const SPEAKER_TURN_RE = /^\*\*([^*]{1,80}):\*\*\s*(.+)$/;

/**
 * Deterministically harvest candidate quote spans from an article or
 * diarized transcript: explicit `"…"` / `“…”` quotations, markdown `> `
 * blockquotes, and substantive speaker turns.
 *
 * @param {object} article
 * @param {string} bodyText
 * @param {number} [maxCandidates=24]
 * @returns {Array<{ idx: number, excerpt: string, context: string, speakerHint: string, start: number, end: number, startSec: number|null }>}
 */
export function extractQuoteCandidates(article, bodyText, maxCandidates = JEV_QUOTE_MAX_CANDIDATES) {
    const text = String(bodyText || (article && (article.markdown || article.textContent)) || '');
    if (!text.trim()) return [];
    const cap = Math.min(JEV_QUOTE_MAX_CANDIDATES, Math.max(1, Number(maxCandidates) || JEV_QUOTE_MAX_CANDIDATES));
    const candidates = [];
    const seen = new Set();

    const pushCand = (excerpt, start, end, speakerHint = '') => {
        if (candidates.length >= cap) return;
        const clean = String(excerpt || '').replace(/\s+/g, ' ').trim();
        if (clean.length < 28 || clean.length > 700) return;
        const key = clean.toLowerCase().slice(0, 120);
        if (seen.has(key)) return;
        seen.add(key);
        const ctxStart = Math.max(0, start - 140);
        const ctxEnd = Math.min(text.length, end + 140);
        const context = text.slice(ctxStart, ctxEnd).replace(/\s+/g, ' ').trim();
        const startSec = parseInlineTimestampSec(context);
        candidates.push({
            idx: candidates.length,
            excerpt: clean,
            context,
            speakerHint: String(speakerHint || '').trim(),
            start,
            end,
            startSec
        });
    };

    // 1. Markdown blockquotes (`> ...`)
    const bqRe = /(?:^|\n)(>\s*[^\n]+(?:\n>\s*[^\n]+)*)/g;
    let m;
    while ((m = bqRe.exec(text)) !== null && candidates.length < cap) {
        const cleaned = m[1].replace(/(^|\n)>\s?/g, '$1').trim();
        pushCand(cleaned, m.index, m.index + m[0].length, '');
    }

    // 2. Explicit inline quoted spans ("..." or “...”)
    const inlineQuoteRe = /["“]([^"”\n]{28,550})["”]/g;
    while ((m = inlineQuoteRe.exec(text)) !== null && candidates.length < cap) {
        pushCand(m[1], m.index + 1, m.index + 1 + m[1].length, '');
    }

    // 3. Diarized transcript speaker turns (`**Speaker:** ...`) when we still have room
    if (candidates.length < cap) {
        const paraRe = /[^\n]+/g;
        while ((m = paraRe.exec(text)) !== null && candidates.length < cap) {
            const sp = SPEAKER_TURN_RE.exec(m[0].trim());
            if (!sp) continue;
            const body = sp[2].replace(/\[(\d{1,2}:\d{2}(?::\d{2})?)\]\([^)]*\)\s*/g, '').trim();
            if (body.length >= 45) {
                pushCand(body.slice(0, 420), m.index, m.index + m[0].length, sp[1]);
            }
        }
    }

    return candidates;
}

/**
 * Build one parallel TypeSafe Jev (`System One`) request classifying
 * candidate quote spans on notability, function, attribution chain, and
 * out-of-context risk.
 */
export function buildJevQuoteDetectRequest(article, candidates) {
    if (!Array.isArray(candidates) || candidates.length === 0) return null;
    const title = String((article && article.title) || '').trim();
    const author = String((article && (article.author || article.byline)) || '').trim();
    const lines = [
        `ARTICLE TITLE: ${title}`,
        author ? `ARTICLE AUTHOR / CHANNEL: ${author}` : '',
        '',
        'CANDIDATE QUOTE SPANS:'
    ].filter(Boolean);

    const questions = {};
    const acceptedCandidates = [];
    let usedChars = lines.join('\n').length;

    for (const c of candidates.slice(0, JEV_QUOTE_MAX_CANDIDATES)) {
        const n = acceptedCandidates.length + 1;
        const block = `[Q${n}]${c.speakerHint ? ` (Speaker hint: ${c.speakerHint})` : ''}\nQuote: "${c.excerpt.slice(0, 320)}"\nContext: ${c.context.slice(0, 400)}`;
        if (usedChars + block.length + 4 > JEV_MAX_STATE_CHARS) break;
        lines.push(block);
        usedChars += block.length + 4;
        acceptedCandidates.push(c);

        questions[`q${n}_notable`] = {
            type: 'noul',
            instructions: `Is candidate [Q${n}] a notable, revealing, or load-bearing verbatim quote worth archiving separately (not filler, boilerplate, or generic transition)?`
        };
        questions[`q${n}_fn`] = {
            type: 'choice',
            instructions: `Classify the primary rhetorical or evidentiary function of [Q${n}].`,
            criteria: QUOTE_FUNCTION_CRITERIA
        };
        questions[`q${n}_chain`] = {
            type: 'choice',
            instructions: `Classify the attribution chain of [Q${n}] relative to this article/transcript.`,
            criteria: ATTRIBUTION_CHAIN_CRITERIA
        };
        questions[`q${n}_ctx`] = {
            type: 'noul',
            instructions: `Would [Q${n}] risk misleading a reader if quoted without its immediate surrounding context?`
        };
    }

    if (acceptedCandidates.length === 0) return null;
    return {
        state: lines.join('\n\n'),
        questions,
        candidates: acceptedCandidates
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

/**
 * Parse Jev answers into scored quote detections, keeping notable spans.
 */
export function interpretJevQuoteDetect(answers, candidates, { threshold = 0.6 } = {}) {
    if (!answers || typeof answers !== 'object' || !Array.isArray(candidates)) return [];
    const out = [];
    for (let i = 0; i < candidates.length; i++) {
        const n = i + 1;
        const c = candidates[i];
        const notable = readNoulYes(answers[`q${n}_notable`]);
        if (!notable.yes) continue;
        if (notable.prob !== null && notable.prob < threshold) continue;

        const fnAns = answers[`q${n}_fn`];
        const rawFn = String((fnAns && (fnAns.choice || fnAns.answer)) || '').trim().toLowerCase();
        const quoteFunction = isValidQuoteFunction(rawFn) ? rawFn : 'aphorism';

        const chAns = answers[`q${n}_chain`];
        const rawChain = String((chAns && (chAns.choice || chAns.answer)) || '').trim().toLowerCase();
        const attributionChain = isValidAttributionChain(rawChain) ? rawChain : 'firsthand_direct';

        const ctxRisk = readNoulYes(answers[`q${n}_ctx`]);
        out.push({
            ...c,
            notableProb: notable.prob,
            quote_function: quoteFunction,
            attribution_chain: attributionChain,
            requires_context: ctxRisk.yes
        });
    }
    return out;
}

// ------------------------------------------------------------------
// Stage 2: Structured LLM Quote Attribution & Context Pass
// ------------------------------------------------------------------

export function buildQuoteExtractTool() {
    return {
        name: QUOTE_EXTRACT_TOOL_NAME,
        description: 'Submit high-signal verbatim attributed quotes with explicit chain-of-custody provenance.',
        input_schema: {
            type: 'object',
            required: ['quotes'],
            properties: {
                quotes: {
                    type: 'array',
                    description: 'High-signal verbatim quotes copied WORD-FOR-WORD from the capture text.',
                    items: {
                        type: 'object',
                        required: ['verbatim', 'speaker', 'attribution_chain', 'quote_function'],
                        properties: {
                            verbatim: {
                                type: 'string',
                                description: 'Exact verbatim substring copied word-for-word from the source text (no ellipses added, no paraphrasing).'
                            },
                            speaker: {
                                type: 'string',
                                description: 'Who actually spoke or wrote these exact words (person or institutional voice; "Anonymous source" if unnamed).'
                            },
                            cited_by: {
                                type: 'string',
                                description: 'Who relayed or published this quote in the captured artifact (article author, podcast host, or speaker quoting someone else). Leave empty if identical to speaker on firsthand direct quote.'
                            },
                            attribution_chain: {
                                type: 'string',
                                enum: [...QUOTE_ATTRIBUTION_CHAINS]
                            },
                            quote_function: {
                                type: 'string',
                                enum: [...QUOTE_FUNCTIONS]
                            },
                            context_note: {
                                type: 'string',
                                description: 'Brief 1-sentence situational context (e.g., what question prompted it or what event it addresses) so the quote cannot be read out of context.'
                            },
                            normalized_summary: {
                                type: 'string',
                                description: 'Optional 1-sentence plain-English gloss if the quote uses idioms, pronouns, or metaphors, to help retrieval find it.'
                            },
                            original_source_url: {
                                type: 'string',
                                description: 'Optional URL of the original primary source if explicitly cited in the text.'
                            },
                            spoken_at: {
                                type: 'string',
                                description: 'Optional date/year when the words were spoken if mentioned and distinct from capture date (e.g., "2023-05" or "2019").'
                            },
                            requires_context: {
                                type: 'boolean',
                                description: 'True if quoting this sentence alone without context_note would mislead a reader.'
                            }
                        }
                    }
                }
            }
        }
    };
}

export function buildQuoteExtractSystemPrompt() {
    return [
        'You are an archival provenance specialist extracting standalone attributed quotes from a captured article or transcript for X-Ray.',
        '',
        'Rules:',
        '1. Every `verbatim` string MUST be copied word-for-word from the capture text (never alter wording, never insert `[...]` ellipses, never paraphrase).',
        '2. Provenance chain is sacred: distinguish `speaker` (who originated the words) from `cited_by` (the author, host, or publication relaying the quote in this capture).',
        '3. Choose `attribution_chain` accurately: `firsthand_direct` only when the author or a direct recorded speaker said it themselves; `reported_secondary` when an author quotes an interviewee/source; `nested_citation` when relaying a quote from another publication/book/filing; `anonymous_attributed` for unnamed sources.',
        '4. Prioritize admissions, explicit promises/commitments, definitions of key terms, eyewitness accounts, sharp thesis statements, and direct rebuttals (up to 12 highest-signal quotes).',
        '5. Always supply a concise `context_note` when surrounding context matters, and set `requires_context: true` if reading the quote alone would distort its meaning.'
    ].join('\n');
}

export function buildQuoteExtractUserPrompt({ title = '', author = '', url = '', bodyText = '', jevCandidates = [] } = {}) {
    const parts = [
        `TITLE: ${String(title || '').trim()}`,
        author ? `AUTHOR / CHANNEL: ${String(author).trim()}` : '',
        url ? `URL: ${String(url).trim()}` : ''
    ].filter(Boolean);

    if (Array.isArray(jevCandidates) && jevCandidates.length > 0) {
        const hints = jevCandidates.slice(0, 16).map((c, i) =>
            `${i + 1}. [${c.quote_function} | ${c.attribution_chain}${c.requires_context ? ' | needs-context' : ''}] "${c.excerpt.slice(0, 260)}"`
        ).join('\n');
        parts.push('', 'PRE-SCREENED CANDIDATES (from TypeSafe Jev — inspect, verify attribution, and include any other high-signal quotes from the body):', hints);
    }

    parts.push('', 'CAPTURE TEXT:', String(bodyText || '').slice(0, MAX_QUOTE_EXTRACT_CHARS));
    parts.push('', `Call ${QUOTE_EXTRACT_TOOL_NAME} with the grounded verbatim quotes.`);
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
 * Validate and hard-ground extracted quotes against the capture body via
 * `createGroundingIndex().locate()`. Any quote that cannot be verified
 * verbatim in `bodyText` is dropped and counted honestly.
 */
export function validateAndGroundExtractedQuotes(raw, bodyText, { article = null, model = '' } = {}) {
    if (!raw || typeof raw !== 'object' || !Array.isArray(raw.quotes)) {
        return { ok: false, error: 'Model returned no quotes array.', quotes: [], dropped: 0 };
    }
    const body = String(bodyText || '');
    const index = createGroundingIndex(body);
    const timeMap = (article && Array.isArray(article.timeMap)) ? article.timeMap : null;
    const mediaArchive = (article && Array.isArray(article.mediaArchive)) ? article.mediaArchive : [];
    const primaryMedia = mediaArchive.find((m) => m && m.sha256 && /^(video|audio)\//.test(m.mime || m.type || ''));
    const blossomSha256 = primaryMedia ? String(primaryMedia.sha256).toLowerCase() : '';

    const grounded = [];
    const seen = new Set();
    let dropped = 0;

    for (const q of raw.quotes) {
        if (!q || typeof q.verbatim !== 'string' || !q.verbatim.trim()) {
            dropped += 1;
            continue;
        }
        const hit = index.locate(q.verbatim.trim());
        if (!hit || hit.status === 'missing' || !hit.exact) {
            dropped += 1;
            continue;
        }
        const exact = hit.exact;
        const dedupeKey = exact.toLowerCase().replace(/\s+/g, ' ');
        if (seen.has(dedupeKey)) continue;
        seen.add(dedupeKey);

        const prefix = body.slice(Math.max(0, hit.start - 48), hit.start);
        const suffix = body.slice(hit.end, Math.min(body.length, hit.end + 48));
        const selectors = [
            { type: 'TextQuoteSelector', exact, prefix, suffix },
            { type: 'TextPositionSelector', start: hit.start, end: hit.end }
        ];
        const { startSec, endSec } = resolveTimeForOffset(timeMap, hit.start, hit.end, prefix + exact + suffix);
        if (Number.isFinite(startSec)) {
            const val = Number.isFinite(endSec) && endSec > startSec ? `t=${startSec},${endSec}` : `t=${startSec}`;
            selectors.push({ type: 'FragmentSelector', conformsTo: 'http://www.w3.org/TR/media-frags/', value: val });
        }

        const chain = isValidAttributionChain(q.attribution_chain) ? q.attribution_chain : 'firsthand_direct';
        const fn = isValidQuoteFunction(q.quote_function) ? q.quote_function : 'aphorism';
        const speaker = String(q.speaker || '').trim() || String((article && (article.author || article.byline)) || '');
        const citedBy = String(q.cited_by || '').trim();

        grounded.push({
            verbatim: exact,
            speaker,
            cited_by: citedBy && citedBy.toLowerCase() !== speaker.toLowerCase() ? citedBy : '',
            attribution_chain: chain,
            quote_function: fn,
            context_note: String(q.context_note || '').trim(),
            normalized_summary: String(q.normalized_summary || '').trim(),
            original_source_url: String(q.original_source_url || '').trim(),
            spoken_at: String(q.spoken_at || '').trim(),
            requires_context: !!q.requires_context,
            verified_against_primary: chain === 'firsthand_direct'
                ? (blossomSha256 ? 'direct_recording' : 'direct_text')
                : 'unverified_secondary',
            blossom_sha256: blossomSha256,
            anchor: { start: hit.start, end: hit.end, selector: selectors },
            suggested_by: model ? `llm:${model}` : 'user'
        });
    }

    return { ok: true, quotes: grounded, dropped };
}
