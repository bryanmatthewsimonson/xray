// Capture triage via TypeSafe Jev — Slice J.2.
//
// PURE module: no chrome.*, no network, no DOM.
// Evaluates a single captured article excerpt in ONE parallel Jev request:
//   1. `source_type` (`choice` over truth-taxonomy SOURCE_TYPES) +
//      `is_opinion` (`noul` cross-check to detect mixed reporting/commentary
//      and guard against choice positional bias).
//   2. Content-integrity flags (`noul`): satire, sponsored/advertorial,
//      paywall truncation, broken/bot-wall capture.
//   3. Canonical `beats-v1` topic suggestions: 24 parallel `noul` checks
//      (multi-label, no single-winner forcing).
//
// Constitutional posture (CONSTITUTION Art. 4.1, Art. 5.2):
//   - Local-only, non-binding suggestions — never auto-writes, never emits
//     wire judgment kinds.
//   - Every returned result carries a licensed-estimate metadata block
//     passing `isLicensedEstimate()` (declared, method-shown, spread-shown,
//     stakes-bounded).

import { SOURCE_TYPES, SOURCE_TYPE_LABELS, isValidSourceType } from './truth-taxonomy.js';
import { BEATS, BEATS_VERSION } from './audit/beats.js';

export const JEV_TRIAGE_VERSION = 'jev-triage-v1';
export const JEV_TRIAGE_MAX_BODY_CHARS = 16000;
export const BEAT_SUGGEST_THRESHOLD = 0.68;
export const MAX_SUGGESTED_BEATS = 4;
export const FLAG_ALERT_THRESHOLD = 0.75;
export const MIXED_MARGIN_THRESHOLD = 0.25;

// Criteria definitions pinned 1:1 to `SOURCE_TYPES` in truth-taxonomy.js.
export const SOURCE_TYPE_CRITERIA = Object.freeze({
    'primary-record':
        'Official or original document, verbatim transcript, raw recording, court filing, statute, ruling, dataset, or primary statement being examined.',
    'primary-research':
        'Original scientific paper, academic study, preprint, clinical trial, or empirical research report presenting original data or methodology.',
    'reporting':
        'First-hand news journalism, straight news dispatch, investigative report, or eyewitness reporting focused on recounting factual events rather than arguing a thesis.',
    'analysis':
        'Opinion piece, op-ed, editorial, column, essay, commentary, review, podcast/video monologue, or secondary analysis primarily advancing an argument, critique, or interpretation.',
    'reference':
        'Tertiary summary, encyclopedia or wiki article, neutral explainer, glossary, FAQ, or link aggregator summarizing established background.'
});

// Criteria descriptions pinned 1:1 to `BEATS` (`beats-v1`) in audit/beats.js.
export const BEAT_DESCRIPTIONS = Object.freeze({
    'monetary-policy':        'central banks, interest rates, inflation, money supply, or the Federal Reserve',
    'bitcoin':                'Bitcoin, the Bitcoin protocol, mining, Lightning, or Bitcoin economics (not general altcoin crypto)',
    'banking':                'commercial or investment banking, bank runs, credit markets, lending, or bank regulation',
    'fiscal-policy':          'government budgets, taxation, sovereign debt, deficits, or public spending',
    'free-speech':            'free expression, censorship, speech laws, platform moderation, or press freedom',
    'religion':               'religious institutions, theology, faith communities, church governance, or religious history',
    'media-criticism':        'journalism standards, newsroom bias, media coverage analysis, or press accountability',
    'family-law':             'divorce, child custody, alimony, marriage law, or family courts',
    'mens-issues':            'issues specifically affecting men and boys (health, education, legal disparities, fatherhood)',
    'immigration':            'immigration policy, border enforcement, visas, asylum, or migration trends',
    'drug-policy':            'drug laws, prohibition, legalization, harm reduction, or narcotics enforcement',
    'housing-policy':         'housing affordability, zoning, land-use regulation, real estate policy, or homelessness',
    'civil-asset-forfeiture': 'government seizure of property or assets via civil or criminal forfeiture laws',
    'occupational-licensing': 'government licensing requirements, credential barriers, or professional board restrictions',
    'education-policy':       'K-12 schools, universities, curriculum, school choice, accreditation, or education funding',
    'courts-legal':           'court rulings, litigation, judicial procedure, constitutional law, or legal doctrine',
    'elections':              'voting, campaigns, election administration, ballots, polling, or electoral systems',
    'foreign-policy':         'diplomacy, international relations, treaties, sanctions, foreign aid, or geopolitics',
    'national-security':      'military defense, intelligence agencies, warfare, surveillance, or counterterrorism',
    'tech-policy':            'technology regulation, antitrust in tech, privacy law, telecom, or internet governance',
    'ai':                     'artificial intelligence, machine learning models, AI safety, or AI industry developments',
    'public-health':          'epidemiology, vaccines, infectious disease, FDA/CDC/WHO guidance, or population health policy',
    'crime-justice':          'policing, violent or property crime, prosecutions, sentencing, or prisons',
    'labor-economics':        'wages, employment, unions, workforce participation, automation impacts, or labor markets'
});

function cleanStr(v, max = 400) {
    return String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, max);
}

/**
 * Build the bounded `state` and parallel `questions` map for one capture.
 *
 * @param {object} input
 * @returns {{ state: object, questions: object, truncated: boolean }}
 */
export function buildTriageRequest(input = {}) {
    const rawBody = String(input.bodyText || '').trim();
    const truncated = rawBody.length > JEV_TRIAGE_MAX_BODY_CHARS;
    const excerpt = truncated ? rawBody.slice(0, JEV_TRIAGE_MAX_BODY_CHARS) : rawBody;

    const state = {
        title: cleanStr(input.title, 300),
        url: cleanStr(input.url, 500),
        domain: cleanStr(input.domain, 200),
        byline: cleanStr(input.byline, 200),
        site_name: cleanStr(input.siteName, 160),
        content_type: cleanStr(input.contentType, 60),
        platform: cleanStr(input.platform, 60),
        schema_type: cleanStr(input.structuredType, 80),
        word_count: Number.isFinite(Number(input.wordCount)) ? Math.max(0, Math.floor(Number(input.wordCount))) : null,
        excerpt_truncated: truncated,
        body_excerpt: excerpt
    };

    const sourceCriteria = {};
    for (const st of SOURCE_TYPES) {
        sourceCriteria[st] = SOURCE_TYPE_CRITERIA[st];
    }

    const questions = {
        source_type: {
            type: 'choice',
            instructions: 'Classify what kind of source artifact this capture is based on its title, metadata, and excerpt.',
            criteria: sourceCriteria
        },
        is_opinion: {
            type: 'noul',
            instructions: 'Is this piece primarily opinion, commentary, editorializing, essay, or argument rather than straight news reporting, primary research, or a raw primary record?'
        },
        is_satire: {
            type: 'noul',
            instructions: 'Is this piece satire, parody, or humor not intended to be read as literal factual reporting?'
        },
        is_sponsored: {
            type: 'noul',
            instructions: 'Is this piece native advertising, paid partner content, a sponsored advertorial, or a promotional press release?'
        },
        is_paywall_truncated: {
            type: 'noul',
            instructions: 'Does the captured excerpt appear cut off prematurely by a paywall, subscriber gate, registration wall, or teaser truncation (not merely because our excerpt was sliced at the end of a long piece)?'
        },
        is_broken_capture: {
            type: 'noul',
            instructions: 'Is the captured body mostly a CAPTCHA, cookie consent wall, login prompt, 404/error page, or broken navigation chrome instead of real content?'
        }
    };

    for (const slug of BEATS) {
        const desc = BEAT_DESCRIPTIONS[slug] || slug;
        questions[`beat_${slug}`] = {
            type: 'noul',
            instructions: `Is ${desc} a substantive topic of this captured piece (not just a passing mention)?`
        };
    }

    return { state, questions, truncated };
}

function clampProb(v) {
    const n = Number(v);
    if (!Number.isFinite(n)) return null;
    return Math.max(0, Math.min(1, n));
}

function readNoul(answers, key) {
    const entry = answers && answers[key];
    if (!entry || typeof entry !== 'object') return null;
    return clampProb(entry.noul);
}

/**
 * Normalize raw Jev `answers` into X-Ray's local triage result with
 * Art. 5.2 licensed-estimate metadata.
 *
 * @param {object} answers
 * @param {object} [meta]
 */
export function interpretTriageAnswers(answers = {}, { model = 'jev', usage = null, truncated = false } = {}) {
    const srcAns = answers && answers.source_type && typeof answers.source_type === 'object'
        ? answers.source_type : {};
    const rawProbs = srcAns.probabilities && typeof srcAns.probabilities === 'object'
        ? srcAns.probabilities : {};

    const distribution = [];
    for (const type of SOURCE_TYPES) {
        const prob = clampProb(rawProbs[type]);
        if (prob !== null) {
            distribution.push({
                type,
                label: SOURCE_TYPE_LABELS[type],
                prob: Math.round(prob * 1000) / 1000
            });
        }
    }
    distribution.sort((a, b) => b.prob - a.prob || a.type.localeCompare(b.type));

    let chosen = isValidSourceType(srcAns.choice) ? srcAns.choice : null;
    if (!chosen && distribution.length > 0) chosen = distribution[0].type;

    const topProb = distribution.length > 0 ? distribution[0].prob : null;
    const secondProb = distribution.length > 1 ? distribution[1].prob : null;
    const confidence = clampProb(srcAns.confidence);
    const opinionProb = readNoul(answers, 'is_opinion');

    const closeTopTwo = topProb !== null && secondProb !== null && (topProb - secondProb) < MIXED_MARGIN_THRESHOLD;
    const opinionDisagrees = (chosen === 'reporting' && opinionProb !== null && opinionProb >= 0.60)
        || (chosen === 'analysis' && opinionProb !== null && opinionProb <= 0.35);
    const mixed = Boolean(closeTopTwo || opinionDisagrees);

    const beats = [];
    for (const slug of BEATS) {
        const prob = readNoul(answers, `beat_${slug}`);
        if (prob !== null && prob >= BEAT_SUGGEST_THRESHOLD) {
            beats.push({ slug, prob: Math.round(prob * 1000) / 1000 });
        }
    }
    beats.sort((a, b) => b.prob - a.prob || a.slug.localeCompare(b.slug));
    const topBeats = beats.slice(0, MAX_SUGGESTED_BEATS);

    const flagOf = (key) => {
        const prob = readNoul(answers, key);
        return {
            flagged: prob !== null && prob >= FLAG_ALERT_THRESHOLD,
            prob: prob !== null ? Math.round(prob * 1000) / 1000 : null
        };
    };

    const flags = {
        isSatire: flagOf('is_satire'),
        isSponsored: flagOf('is_sponsored'),
        isPaywallTruncated: flagOf('is_paywall_truncated'),
        isBrokenCapture: flagOf('is_broken_capture')
    };

    const modelName = String(model || 'jev');
    return {
        version: JEV_TRIAGE_VERSION,
        beatsVersion: BEATS_VERSION,
        model: modelName,
        truncated: Boolean(truncated),
        usage: usage || null,
        sourceType: {
            suggested: chosen,
            label: chosen ? SOURCE_TYPE_LABELS[chosen] : null,
            prob: topProb,
            confidence: confidence !== null ? Math.round(confidence * 1000) / 1000 : null,
            opinionProb: opinionProb !== null ? Math.round(opinionProb * 1000) / 1000 : null,
            mixed,
            recommendedAuditFamily: chosen === 'analysis' ? 'opinion' : 'news',
            distribution
        },
        beats: topBeats,
        flags,
        // CONSTITUTION Art. 5.2 licensed-estimate envelope (passes isLicensedEstimate).
        estimate: {
            estimate: true,
            method: `${JEV_TRIAGE_VERSION} / ${modelName}`,
            spread: {
                sourceType: distribution.map(({ type, prob }) => ({ type, prob })),
                isOpinion: opinionProb !== null ? Math.round(opinionProb * 1000) / 1000 : null
            },
            n: 1
        }
    };
}

/**
 * Format a concise human-readable spread string for the top 2–3 source types
 * (e.g., "62% Analysis / commentary, 31% First-hand reporting").
 */
export function formatSourceTypeSpread(sourceType) {
    if (!sourceType || !Array.isArray(sourceType.distribution) || sourceType.distribution.length === 0) {
        return '';
    }
    return sourceType.distribution
        .filter((d) => d.prob >= 0.05)
        .slice(0, 3)
        .map((d) => `${Math.round(d.prob * 100)}% ${d.label}`)
        .join(' · ');
}
