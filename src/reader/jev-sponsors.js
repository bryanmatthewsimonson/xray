// Reader-side non-destructive sponsor folding UI (Slice J.5).
//
// CONSTITUTION Art. 3 & Art. 4.2 + Maintainer Ruling OQ.4:
//   - NEVER deletes sponsor text from `article.markdown`, `state.markdownDraft`,
//     or canonical `articleHash`.
//   - NEVER inserts synthetic DOM nodes inside `contenteditable` `.xr-article__body`
//     (mirrors `decorateSpeakerLabels` — display-only classes/attributes on
//     existing `<p>` elements so `body.innerHTML` / Turndown / `articleHash`
//     remain 100% pure).
//   - Interactive Show/Hide toggles and Copy Timestamps live in the sponsor
//     strip rendered outside `.xr-article__body`.
//   - Stores intervals only in `article.localAnnotations.sponsorSegments`
//     (ignored by `event-builder.js`). NEVER auto-submits to SponsorBlock.

import {
    SPONSOR_CATEGORY_LABELS,
    formatTimestamp,
    parseTimestampSecondsFromText,
    matchingSponsorSegment,
    formatSponsorCopyText
} from '../shared/jev-sponsors.js';

let stylesInjected = false;
function ensureStyles() {
    if (stylesInjected || typeof document === 'undefined') return;
    stylesInjected = true;
    const style = document.createElement('style');
    style.id = 'xr-jev-sponsors-styles';
    style.textContent = `
.xr-sponsor-folded {
  display: none !important;
}
.xr-sponsor-lead-folded {
  display: block !important;
  font-size: 0 !important;
  line-height: 0 !important;
  margin: 8px 0 !important;
  padding: 6px 10px !important;
  border-radius: 8px;
  border: 1px dashed var(--xr-warning, #fbbf24);
  background: rgba(251, 191, 36, 0.08);
  cursor: pointer;
}
.xr-sponsor-lead-folded::before {
  content: attr(data-xr-sponsor-banner);
  font: 12.5px/1.4 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
  color: var(--xr-text, #e6e6e6);
}
.xr-sponsor-revealed {
  border-left: 3px solid var(--xr-warning, #fbbf24);
  padding-left: 10px;
  opacity: 0.85;
}
@media (prefers-color-scheme: light) {
  .xr-sponsor-lead-folded {
    color-scheme: light;
    background: rgba(212, 167, 44, 0.12);
    border-color: #9a6700;
  }
  .xr-sponsor-lead-folded::before {
    color: var(--xr-text, #1a1c20);
  }
  .xr-sponsor-revealed {
    border-left-color: #9a6700;
  }
}
@media (prefers-color-scheme: dark) {
  .xr-sponsor-lead-folded {
    color-scheme: dark;
  }
}
`;
    document.head.appendChild(style);
}

/**
 * Determine whether an article has timestamped audiovisual content eligible
 * for sponsor-block detection.
 */
export function isSponsorScanEligible(article) {
    if (!article) return false;
    if (article.platform === 'youtube' || article.contentType === 'video') return true;
    if (article.media === 'podcast' || article.media === 'video') return true;
    if (Array.isArray(article.timeMap) && article.timeMap.length > 0) return true;
    if (article.transcript_meta) return true;
    return false;
}

/**
 * Extract the YouTube videoId from an article if present.
 */
export function youtubeVideoIdOf(article) {
    if (!article) return '';
    if (article.youtube && article.youtube.videoId) return String(article.youtube.videoId);
    if (article.videoMeta && article.videoMeta.videoId) return String(article.videoMeta.videoId);
    const url = String(article.url || '');
    const m = url.match(/[?&]v=([A-Za-z0-9_-]{6,20})\b/) || url.match(/\/shorts\/([A-Za-z0-9_-]{6,20})\b/);
    return m ? m[1] : '';
}

/**
 * Non-destructively fold paragraphs inside `.xr-article__body` that fall
 * inside `segments` using display-only classes and data attributes (zero
 * inserted DOM nodes).
 */
export function applySponsorFoldingToDom(bodyEl, segments = [], { expandedIndices = new Set() } = {}) {
    if (!bodyEl) return 0;
    ensureStyles();

    bodyEl.querySelectorAll('.xr-sponsor-folded, .xr-sponsor-lead-folded, .xr-sponsor-revealed').forEach((el) => {
        el.classList.remove('xr-sponsor-folded', 'xr-sponsor-lead-folded', 'xr-sponsor-revealed');
        delete el.dataset.xrSponsorGroup;
        delete el.dataset.xrSponsorBanner;
    });

    if (!Array.isArray(segments) || segments.length === 0) return 0;

    const paras = [...bodyEl.querySelectorAll('p')];
    const groups = new Map();
    for (const p of paras) {
        const href = (p.querySelector('a[href]') && p.querySelector('a[href]').getAttribute('href')) || '';
        const sec = parseTimestampSecondsFromText(href) ?? parseTimestampSecondsFromText(p.textContent || '');
        if (sec === null) continue;
        const segIdx = segments.findIndex((s) => matchingSponsorSegment(sec, [s]) !== null);
        if (segIdx === -1) continue;
        if (!groups.has(segIdx)) groups.set(segIdx, { seg: segments[segIdx], segIdx, nodes: [] });
        groups.get(segIdx).nodes.push(p);
    }

    let matchedGroups = 0;
    for (const { seg, segIdx, nodes } of groups.values()) {
        if (!nodes.length) continue;
        matchedGroups++;
        const expanded = expandedIndices.has(segIdx);
        const label = SPONSOR_CATEGORY_LABELS[seg.category] || seg.category;
        const srcTag = seg.source === 'sponsorblock'
            ? 'SponsorBlock'
            : `Jev${seg.confidence != null ? ` ${Math.round(seg.confidence * 100)}%` : ''}`;
        const banner = `⏭ ${label} · ${formatTimestamp(seg.startSec)}–${formatTimestamp(seg.endSec)} (${srcTag}) — ${nodes.length} paragraph${nodes.length === 1 ? '' : 's'} folded · click to expand`;

        nodes.forEach((n, idx) => {
            n.dataset.xrSponsorGroup = String(segIdx);
            if (expanded) {
                n.classList.add('xr-sponsor-revealed');
            } else if (idx === 0) {
                n.classList.add('xr-sponsor-lead-folded');
                n.dataset.xrSponsorBanner = banner;
            } else {
                n.classList.add('xr-sponsor-folded');
            }
        });
    }

    if (!bodyEl.dataset.xrSponsorClickWired) {
        bodyEl.dataset.xrSponsorClickWired = '1';
        bodyEl.addEventListener('click', (ev) => {
            const lead = ev.target && ev.target.closest ? ev.target.closest('.xr-sponsor-lead-folded') : null;
            if (!lead) return;
            const grp = lead.dataset.xrSponsorGroup;
            if (grp === undefined) return;
            bodyEl.querySelectorAll(`[data-xr-sponsor-group="${grp}"]`).forEach((n) => {
                n.classList.remove('xr-sponsor-folded', 'xr-sponsor-lead-folded');
                n.classList.add('xr-sponsor-revealed');
            });
        });
    }

    return matchedGroups;
}

/**
 * Copy sponsor timestamp summary to clipboard (helper for manual review).
 */
export async function copySponsorTimestamps(segments) {
    const text = formatSponsorCopyText(segments);
    if (!text || typeof navigator === 'undefined' || !navigator.clipboard) return false;
    await navigator.clipboard.writeText(text);
    return true;
}
