// Vision image pre-triage via TypeSafe Jev 1.14+ — Slice J.6.
//
// PURE module: no chrome.*, no network, no DOM.
// Pre-classifies captured PNG/JPEG images before expensive Claude Vision
// (`xray:vision:describe`), identifying ad banners, avatars, decorative
// icons, and text-bearing charts/documents so users skip junk images.

import { VISION_CONTENT_KINDS } from './vision-prompts.js';

export const JEV_VISION_VERSION = 'jev-vision-v1';
export const VISION_AD_SKIP_THRESHOLD = 0.72;
export const VISION_TEXT_THRESHOLD = 0.60;

export const VISION_KIND_CRITERIA = Object.freeze({
    photo:      'Real-world photograph of people, places, objects, or events.',
    'text-page':'Scanned page, document image, letter, filing, or slide primarily composed of text.',
    mixed:      'Combination of photograph/illustration and substantial overlaid text or captions.',
    chart:      'Data visualization, graph, bar/line/pie chart, or numeric plot.',
    diagram:    'Technical diagram, flowchart, schematic, or infographic.',
    map:        'Geographic or thematic map.',
    screenshot: 'Screenshot of a social media post, tweet, chat, webpage, or software UI.',
    artwork:    'Illustration, cartoon, painting, decorative graphic, logo, or banner.',
    other:      'Icon, badge, spacer, ad graphic, or anything not matching above.'
});

/**
 * Build one Jev 1.14+ image-triage request for a prepared PNG/JPEG image.
 */
export function buildVisionTriageRequest({
    imageBase64,
    mediaType = 'image/jpeg',
    alt = '',
    captionText = '',
    articleTitle = ''
} = {}) {
    const cleanB64 = String(imageBase64 || '').trim();
    const mime = mediaType === 'image/png' ? 'image/png' : 'image/jpeg';
    const dataUrl = cleanB64 ? `data:${mime};base64,${cleanB64}` : '';

    const kindCriteria = {};
    for (const k of VISION_CONTENT_KINDS) kindCriteria[k] = VISION_KIND_CRITERIA[k];

    const state = {
        image: dataUrl,
        alt_text: String(alt || '').slice(0, 240),
        caption: String(captionText || '').slice(0, 240),
        article_title: String(articleTitle || '').slice(0, 200)
    };

    const questions = {
        content_kind: {
            type: 'choice',
            instructions: 'Classify what kind of image this is.',
            criteria: kindCriteria
        },
        has_legible_text: {
            type: 'noul',
            instructions: 'Does this image contain legible substantive text, numbers, chart labels, or document text worth transcribing?'
        },
        is_ad_or_decorative: {
            type: 'noul',
            instructions: 'Is this image an advertisement banner, sponsor/newsletter promo graphic, site logo, tiny avatar, social share button, or decorative stock art with no evidentiary value?'
        }
    };

    return { state, questions };
}

function clampProb(v) {
    const n = Number(v);
    if (!Number.isFinite(n)) return null;
    return Math.max(0, Math.min(1, n));
}

export function interpretVisionTriage(answers = {}) {
    const kindAns = answers && answers.content_kind && typeof answers.content_kind === 'object'
        ? answers.content_kind : {};
    const contentKind = VISION_CONTENT_KINDS.includes(kindAns.choice) ? kindAns.choice : 'other';
    const hasTextProb = answers && answers.has_legible_text ? clampProb(answers.has_legible_text.noul) : null;
    const adProb = answers && answers.is_ad_or_decorative ? clampProb(answers.is_ad_or_decorative.noul) : null;

    const hasLegibleText = hasTextProb !== null && hasTextProb >= VISION_TEXT_THRESHOLD;
    const isAdOrDecorative = adProb !== null && adProb >= VISION_AD_SKIP_THRESHOLD;
    // Never recommend skipping an image with substantive legible text.
    const recommendSkip = isAdOrDecorative && !hasLegibleText;

    return {
        version: JEV_VISION_VERSION,
        contentKind,
        hasLegibleText,
        hasTextProb: hasTextProb !== null ? Math.round(hasTextProb * 1000) / 1000 : null,
        isAdOrDecorative,
        adProb: adProb !== null ? Math.round(adProb * 1000) / 1000 : null,
        recommendSkip
    };
}
