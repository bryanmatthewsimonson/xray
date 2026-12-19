// Standards: archival — docs/DISCIPLINES.md §12.
// Structured Quantitative Data Points & Contested Definitions extractor
// for X-Ray Local RAG (Phase 4).
//
// PURE module: zero DOM, zero chrome.*, zero network.
// Extracts two precision-critical atom families from any captured article
// or transcript and hard-grounds every `verbatim_quote` via
// `createGroundingIndex().locate()`:
//   1. Quantitative Data Points (`datapoint`): explicit metric, value,
//      unit, time_period, denominator_scope, and source_dataset — stops
//      RAG synthesis from conflating numbers across years or denominators.
//   2. Contested / Key Definitions (`definition`): explicit term,
//      definition_summary, and speaker — surfaces hidden equivocation
//      when sources define loaded terms differently.

import { createGroundingIndex } from '../quote-grounding.js';
import { parseInlineTimestampSec } from './chunker.js';

export const FACTS_DEFS_PROMPT_VERSION = 'facts-defs-v1';
export const FACTS_DEFS_TOOL_NAME = 'submit_facts_and_definitions';
export const MAX_FACTS_DEFS_CHARS = 48000;
export const MAX_FACTS_DEFS_OUTPUT_TOKENS = 8192;

export function buildFactsDefinitionsTool() {
    return {
        name: FACTS_DEFS_TOOL_NAME,
        description: 'Submit verbatim-grounded quantitative data points and explicit term definitions extracted from the capture.',
        input_schema: {
            type: 'object',
            required: ['data_points', 'definitions'],
            properties: {
                data_points: {
                    type: 'array',
                    description: 'Load-bearing quantitative figures (numbers, rates, dollar amounts, sample sizes, dates) with explicit scope and timeframe.',
                    items: {
                        type: 'object',
                        required: ['metric', 'value', 'verbatim_quote'],
                        properties: {
                            metric: {
                                type: 'string',
                                description: 'What is being measured (e.g., "Emergency facility balance sheet expansion", "Q3 refinery output change").'
                            },
                            value: {
                                type: 'string',
                                description: 'The stated numeric value (e.g., "300 billion", "-18", "4.2").'
                            },
                            unit: {
                                type: 'string',
                                description: 'Unit or scale (e.g., "USD", "percent", "basis points", "metric tons", "patients").'
                            },
                            time_period: {
                                type: 'string',
                                description: 'Explicit timeframe or date of the figure (e.g., "Q3 2025", "March 2023", "1990-2020"). Leave empty if unstated.'
                            },
                            denominator_scope: {
                                type: 'string',
                                description: 'Population, geography, adjustment basis, or denominator (e.g., "US-chartered banks, nominal USD", "age-adjusted per 100k").'
                            },
                            source_dataset: {
                                type: 'string',
                                description: 'Cited dataset, filing, or study if named (e.g., "Federal Reserve H.4.1 release", "CBP manifest").'
                            },
                            speaker: {
                                type: 'string',
                                description: 'Who stated or reported this figure.'
                            },
                            verbatim_quote: {
                                type: 'string',
                                description: 'Exact verbatim substring copied word-for-word from the capture containing this figure.'
                            }
                        }
                    }
                },
                definitions: {
                    type: 'array',
                    description: 'Explicit definitions, operational criteria, or contested framings of key terms used by the author or speakers.',
                    items: {
                        type: 'object',
                        required: ['term', 'definition_summary', 'verbatim_quote'],
                        properties: {
                            term: {
                                type: 'string',
                                description: 'The key or contested term being defined (e.g., "inflation", "excess mortality", "core yield").'
                            },
                            definition_summary: {
                                type: 'string',
                                description: 'Concise neutral summary of how this source defines or operationalizes the term.'
                            },
                            speaker: {
                                type: 'string',
                                description: 'Author or speaker advancing this definition.'
                            },
                            verbatim_quote: {
                                type: 'string',
                                description: 'Exact verbatim substring copied word-for-word from the capture stating or implying the definition.'
                            }
                        }
                    }
                }
            }
        }
    };
}

export function buildFactsDefinitionsSystemPrompt() {
    return [
        'You are a precision data archivist extracting structured quantitative data points and explicit term definitions from a captured article or transcript for X-Ray.',
        '',
        'Rules:',
        '1. Every `verbatim_quote` MUST be copied word-for-word from the capture text — never paraphrase or insert ellipses.',
        '2. For `data_points`, capture the exact `time_period`, `unit`, `denominator_scope` (e.g., nominal vs real, per-capita vs aggregate, sample size), and `source_dataset` whenever stated; leave blank rather than guessing if omitted in the text.',
        '3. For `definitions`, capture any explicit or load-bearing operational definition of a key or contested term so later synthesis can detect equivocation across sources.',
        '4. Prioritize high-signal, non-redundant entries (up to 20 data points and 10 definitions).'
    ].join('\n');
}

export function buildFactsDefinitionsUserPrompt({ title = '', author = '', url = '', bodyText = '' } = {}) {
    return [
        `TITLE: ${String(title || '').trim()}`,
        author ? `AUTHOR / CHANNEL: ${String(author).trim()}` : '',
        url ? `URL: ${String(url).trim()}` : '',
        '',
        'CAPTURE TEXT:',
        String(bodyText || '').slice(0, MAX_FACTS_DEFS_CHARS),
        '',
        `Call ${FACTS_DEFS_TOOL_NAME} with the verbatim-grounded data points and definitions.`
    ].filter(Boolean).join('\n');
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
 * Validate and hard-ground extracted quantitative data points and term
 * definitions against `bodyText` via `createGroundingIndex().locate()`.
 */
export function validateAndGroundFactsDefinitions(raw, bodyText, { article = null, model = '' } = {}) {
    if (!raw || typeof raw !== 'object') {
        return { ok: false, error: 'Model returned empty facts/definitions payload.', dataPoints: [], definitions: [], dropped: 0 };
    }
    const body = String(bodyText || '');
    const index = createGroundingIndex(body);
    const timeMap = (article && Array.isArray(article.timeMap)) ? article.timeMap : null;

    let dropped = 0;
    const dataPoints = [];
    const seenDp = new Set();

    const buildAnchor = (hit) => {
        const prefix = body.slice(Math.max(0, hit.start - 40), hit.start);
        const suffix = body.slice(hit.end, Math.min(body.length, hit.end + 40));
        const selectors = [
            { type: 'TextQuoteSelector', exact: hit.exact, prefix, suffix },
            { type: 'TextPositionSelector', start: hit.start, end: hit.end }
        ];
        const { startSec, endSec } = resolveTimeForOffset(timeMap, hit.start, hit.end, prefix + hit.exact + suffix);
        if (Number.isFinite(startSec)) {
            const val = Number.isFinite(endSec) && endSec > startSec ? `t=${startSec},${endSec}` : `t=${startSec}`;
            selectors.push({ type: 'FragmentSelector', conformsTo: 'http://www.w3.org/TR/media-frags/', value: val });
        }
        return { start: hit.start, end: hit.end, startSec, endSec, selector: selectors };
    };

    for (const dp of (Array.isArray(raw.data_points) ? raw.data_points : [])) {
        if (!dp || typeof dp.metric !== 'string' || !dp.metric.trim() || typeof dp.verbatim_quote !== 'string') {
            dropped += 1;
            continue;
        }
        const hit = index.locate(dp.verbatim_quote.trim());
        if (!hit || hit.status === 'missing' || !hit.exact) {
            dropped += 1;
            continue;
        }
        const key = `${dp.metric.trim().toLowerCase()}|${String(dp.value || '').trim().toLowerCase()}|${String(dp.time_period || '').trim().toLowerCase()}`;
        if (seenDp.has(key)) continue;
        seenDp.add(key);

        const anchor = buildAnchor(hit);
        dataPoints.push({
            metric: dp.metric.trim().slice(0, 220),
            value: String(dp.value ?? '').trim().slice(0, 80),
            unit: String(dp.unit || '').trim().slice(0, 80),
            time_period: String(dp.time_period || '').trim().slice(0, 80),
            denominator_scope: String(dp.denominator_scope || '').trim().slice(0, 200),
            source_dataset: String(dp.source_dataset || '').trim().slice(0, 160),
            speaker: String(dp.speaker || '').trim().slice(0, 120),
            verbatim_quote: hit.exact,
            startSec: anchor.startSec,
            endSec: anchor.endSec,
            anchor: { start: anchor.start, end: anchor.end, selector: anchor.selector },
            suggested_by: model ? `llm:${model}` : 'user'
        });
    }

    const definitions = [];
    const seenDef = new Set();
    for (const df of (Array.isArray(raw.definitions) ? raw.definitions : [])) {
        if (!df || typeof df.term !== 'string' || !df.term.trim() || typeof df.verbatim_quote !== 'string') {
            dropped += 1;
            continue;
        }
        const hit = index.locate(df.verbatim_quote.trim());
        if (!hit || hit.status === 'missing' || !hit.exact) {
            dropped += 1;
            continue;
        }
        const key = `${df.term.trim().toLowerCase()}|${hit.exact.toLowerCase().slice(0, 80)}`;
        if (seenDef.has(key)) continue;
        seenDef.add(key);

        const anchor = buildAnchor(hit);
        definitions.push({
            term: df.term.trim().slice(0, 120),
            definition_summary: String(df.definition_summary || '').trim().slice(0, 400),
            speaker: String(df.speaker || '').trim().slice(0, 120),
            verbatim_quote: hit.exact,
            startSec: anchor.startSec,
            endSec: anchor.endSec,
            anchor: { start: anchor.start, end: anchor.end, selector: anchor.selector },
            suggested_by: model ? `llm:${model}` : 'user'
        });
    }

    return { ok: true, dataPoints, definitions, dropped };
}
