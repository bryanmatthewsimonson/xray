// Reviewable inline ad & boilerplate cleanup via TypeSafe Jev — Slice J.6.
//
// PURE module: no chrome.*, no network, no DOM.
// Maintainer ruling OQ.4 (2026-12-15):
//   Explicit pre-publish reviewable strip in the Reader (recomputing
//   `articleHash` as a user edit) — NEVER runs silently at capture time.

export const JEV_CLEANUP_VERSION = 'jev-cleanup-v1';
export const MAX_CLEANUP_CANDIDATES = 48;
export const CLEANUP_FLAG_THRESHOLD = 0.72;
export const CLEANUP_AUTOCHECK_THRESHOLD = 0.85;

export const CLEANUP_CATEGORIES = Object.freeze([
    'body', 'ad_or_sponsor', 'newsletter_cta', 'related_links_junk', 'nav_boilerplate'
]);

export const CLEANUP_CATEGORY_CRITERIA = Object.freeze({
    body:               'Legitimate article prose, heading, blockquote, caption, footnote, author bio note, or substantive content that belongs in the archived piece.',
    ad_or_sponsor:      'Inline advertisement, sponsored box, native ad callout, affiliate disclosure box, or paid product pitch inserted into the page.',
    newsletter_cta:     'Newsletter signup prompt, "Subscribe / Upgrade to paid" banner, donation ask, or share/follow CTA interrupting the text.',
    related_links_junk: 'Unrelated "Read more", "Trending now", "Recommended stories", or recirculation link dump scraped beside the article.',
    nav_boilerplate:    'Site navigation, breadcrumb, cookie notice, comment-policy footer, copyright boilerplate, or UI chrome mistakenly captured by Readability.'
});

export const CLEANUP_CATEGORY_LABELS = Object.freeze({
    ad_or_sponsor:      'Inline ad / sponsor',
    newsletter_cta:     'Newsletter / subscribe CTA',
    related_links_junk: 'Related-links clutter',
    nav_boilerplate:    'Navigation / page boilerplate'
});

const SUSPICIOUS_RE = /\b(subscribe|newsletter|sign\s*up|upgrade\s+to\s+paid|sponsored|advertisement|partner\s+content|affiliate|read\s+more|related\s+(stories|articles|posts)|recommended\s+for\s+you|trending\s+now|share\s+this\s+post|follow\s+us|cookie|privacy\s+policy|terms\s+of\s+service|all\s+rights\s+reserved|donate|support\s+our\s+journalism)\b/i;

/**
 * Split canonical markdown into top-level blank-line-separated blocks.
 */
export function splitMarkdownBlocks(markdown) {
    const raw = String(markdown || '').replace(/\r\n/g, '\n');
    if (!raw.trim()) return [];
    const parts = raw.split(/\n{2,}/);
    const blocks = [];
    for (const p of parts) {
        const trimmed = p.trim();
        if (!trimmed) continue;
        blocks.push({ index: blocks.length, text: trimmed });
    }
    return blocks;
}

/**
 * Choose up to `MAX_CLEANUP_CANDIDATES` blocks to classify in one Jev call.
 * Short articles send every block; very long captures prioritize suspicious,
 * link-heavy, short, and boundary (head/tail) blocks.
 */
export function selectCleanupCandidates(blocks, { maxBlocks = MAX_CLEANUP_CANDIDATES } = {}) {
    const list = Array.isArray(blocks) ? blocks : [];
    if (list.length <= maxBlocks) return list;

    const scored = list.map((b, idx) => {
        let score = 0;
        if (SUSPICIOUS_RE.test(b.text)) score += 4;
        if (idx < 6 || idx >= list.length - 8) score += 2;
        if (b.text.length <= 280) score += 1.5;
        if (/\[[^\]]+\]\(https?:\/\//i.test(b.text)) score += 1;
        return { b, score };
    });
    scored.sort((x, y) => y.score - x.score || x.b.index - y.b.index);
    return scored.slice(0, maxBlocks).map((s) => s.b).sort((a, b) => a.index - b.index);
}

/**
 * Build one parallel Jev request scanning candidate blocks for removable
 * non-article clutter.
 */
export function buildCleanupScanRequest({ title = '', domain = '', blocks = [] } = {}) {
    const candidates = selectCleanupCandidates(blocks);
    const compact = candidates.map((b) => ({
        index: b.index,
        text: b.text.slice(0, 600)
    }));

    const questions = {};
    for (const b of compact) {
        questions[`cat_${b.index}`] = {
            type: 'choice',
            instructions: `Classify markdown block ${b.index}. Prefer "body" whenever a block could plausibly be part of the author's actual piece.`,
            criteria: { ...CLEANUP_CATEGORY_CRITERIA }
        };
        questions[`junk_${b.index}`] = {
            type: 'noul',
            instructions: `Is markdown block ${b.index} clearly non-article clutter (ad, subscribe CTA, unrelated recirculation links, or page chrome) that does NOT belong in the article body?`
        };
    }

    return {
        state: {
            article_title: String(title || '').slice(0, 240),
            domain: String(domain || '').slice(0, 140),
            markdown_blocks: compact
        },
        questions,
        candidates
    };
}

function clampProb(v) {
    const n = Number(v);
    if (!Number.isFinite(n)) return null;
    return Math.max(0, Math.min(1, n));
}

export function interpretCleanupAnswers(answers = {}, candidates = [], {
    threshold = CLEANUP_FLAG_THRESHOLD,
    autoCheckThreshold = CLEANUP_AUTOCHECK_THRESHOLD
} = {}) {
    const flagged = [];
    for (const b of (Array.isArray(candidates) ? candidates : [])) {
        const catAns = answers && answers[`cat_${b.index}`];
        const junkAns = answers && answers[`junk_${b.index}`];
        if (!catAns || typeof catAns !== 'object') continue;
        const category = catAns.choice;
        if (!CLEANUP_CATEGORIES.includes(category) || category === 'body') continue;
        const catProb = catAns.probabilities ? clampProb(catAns.probabilities[category]) : clampProb(catAns.confidence);
        const junkProb = junkAns && typeof junkAns === 'object' ? clampProb(junkAns.noul) : catProb;
        if (junkProb === null || junkProb < threshold) continue;
        flagged.push({
            index: b.index,
            category,
            label: CLEANUP_CATEGORY_LABELS[category] || category,
            prob: catProb !== null ? Math.round(catProb * 1000) / 1000 : null,
            junkProb: Math.round(junkProb * 1000) / 1000,
            defaultRemove: junkProb >= autoCheckThreshold,
            preview: b.text.slice(0, 320)
        });
    }
    return flagged.sort((a, b) => a.index - b.index);
}

/**
 * Deterministically remove ONLY the human-approved block indices from markdown.
 */
export function applyApprovedBlockRemovals(markdown, approvedIndices = []) {
    const blocks = splitMarkdownBlocks(markdown);
    const drop = new Set((Array.isArray(approvedIndices) ? approvedIndices : []).map(Number));
    const kept = [];
    let removedCount = 0;
    for (const b of blocks) {
        if (drop.has(b.index)) removedCount++;
        else kept.push(b.text);
    }
    return {
        markdown: kept.join('\n\n'),
        removedCount
    };
}
