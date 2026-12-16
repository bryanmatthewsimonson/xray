// Outbound citation intent (`EVIDENCE_ROLES`) via TypeSafe Jev — Slice J.4.
//
// PURE module: no chrome.*, no network, no DOM.
// Evaluates external outbound links in ONE parallel Jev call, returning
// non-binding role suggestions matching `truth-taxonomy.js` EVIDENCE_ROLES.

import { EVIDENCE_ROLES, isValidEvidenceRole } from './truth-taxonomy.js';

export const JEV_CITATIONS_VERSION = 'jev-citations-v1';
export const MAX_CITATION_LINKS = 40;
export const CITATION_ROLE_THRESHOLD = 0.68;

export const EVIDENCE_ROLE_CRITERIA = Object.freeze({
    evidence: 'Primary source, study, filing, dataset, or document relied upon directly as factual evidence.',
    mention:  'Referenced for background context, attribution, or general information without arguing for or against it.',
    supports: 'Explicitly agreed with, endorsed, or cited as supporting the author’s thesis.',
    disputes: 'Explicitly argued against, rebutted, contradicted, or challenged by the author.',
    reviews:  'Substantively analyzed, critiqued, or reviewed as the subject of discussion.',
    none:     'Navigation link, social profile, promo/subscribe link, or not a meaningful citation.'
});

/**
 * Extract a ±240-char context window around a link's URL or anchor text
 * inside the article body.
 */
export function extractLinkContext(bodyText, link) {
    const body = String(bodyText || '');
    const url = String((link && link.url) || '').trim();
    const anchor = String((link && link.text) || '').trim();
    if (!body) return anchor || url;

    let idx = -1;
    if (url) idx = body.indexOf(url);
    if (idx === -1 && anchor.length >= 4) {
        idx = body.toLowerCase().indexOf(anchor.toLowerCase());
    }
    if (idx === -1) return anchor || url;

    const start = Math.max(0, idx - 240);
    const end = Math.min(body.length, idx + Math.max(url.length, anchor.length) + 240);
    return body.slice(start, end).replace(/\s+/g, ' ').trim();
}

/**
 * Build one parallel Jev request classifying up to `MAX_CITATION_LINKS`
 * external outbound links.
 */
export function buildCitationRolesRequest({ title = '', bodyText = '', links = [], maxLinks = MAX_CITATION_LINKS } = {}) {
    const cap = Math.min(MAX_CITATION_LINKS, Math.max(1, Number(maxLinks) || MAX_CITATION_LINKS));
    const filtered = (Array.isArray(links) ? links : [])
        .filter((l) => l && typeof l.url === 'string' && l.url.trim() && !l.internal)
        .slice(0, cap);

    const items = filtered.map((l, idx) => ({
        index: idx,
        url: l.url.trim(),
        anchor_text: String(l.text || '').replace(/\s+/g, ' ').trim().slice(0, 180),
        context: extractLinkContext(bodyText, l).slice(0, 520)
    }));

    const criteria = {};
    for (const role of EVIDENCE_ROLES) criteria[role] = EVIDENCE_ROLE_CRITERIA[role];
    criteria.none = EVIDENCE_ROLE_CRITERIA.none;

    const questions = {};
    items.forEach((item, idx) => {
        questions[`role_${idx}`] = {
            type: 'choice',
            instructions: `Classify how the article uses outbound link ${idx} (${item.anchor_text || item.url}) based on its surrounding context.`,
            criteria
        };
    });

    return {
        state: {
            article_title: String(title || '').slice(0, 240),
            outbound_links: items
        },
        questions,
        links: items
    };
}

function clampProb(v) {
    const n = Number(v);
    if (!Number.isFinite(n)) return null;
    return Math.max(0, Math.min(1, n));
}

export function interpretCitationRoles(answers = {}, links = [], { threshold = CITATION_ROLE_THRESHOLD } = {}) {
    const suggestions = {};
    (Array.isArray(links) ? links : []).forEach((item, idx) => {
        const ans = answers && answers[`role_${idx}`];
        if (!ans || typeof ans !== 'object') return;
        const choice = ans.choice;
        if (!isValidEvidenceRole(choice)) return;
        const prob = ans.probabilities ? clampProb(ans.probabilities[choice]) : clampProb(ans.confidence);
        if (prob !== null && prob < threshold) return;
        suggestions[item.url] = {
            role: choice,
            prob: prob !== null ? Math.round(prob * 1000) / 1000 : null,
            confidence: clampProb(ans.confidence)
        };
    });
    return {
        version: JEV_CITATIONS_VERSION,
        suggestions
    };
}
