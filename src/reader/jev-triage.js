// Reader-side TypeSafe Jev controller (Slices J.2–J.6).
//
// Extracted from reader/index.js (respecting structure-guards rule 5's
// line ceiling, mirroring ./blossom-flow.js).
//
// Responsibilities:
//   - J.2: Gates `#xr-jev-classify` on `xray:jev:config`, runs capture triage
//     (`source_type`, `beats-v1`, paywall/integrity warnings) on click or
//     opt-in `autoTriage`, renders dismissible `#xr-jev-triage-host` card.
//   - J.3: Provides `classifySelection` (manual entity tagger) and
//     `resolveEntities` (LLM review modal semantic candidate enrichment).
//   - J.4: Provides `suggestCitationRoles` (Media modal outbound links).
//   - J.5: Non-destructive YouTube/podcast sponsor detection (SponsorBlock
//     first → Jev fallback), folding display classes on `.xr-article__body`
//     without mutating `article.markdown` or `articleHash`, plus copy-only
//     timestamps helper.
//   - J.6: Explicit pre-publish reviewable inline ad/boilerplate strip
//     (`openCleanupModal` → `applyApprovedBlockRemovals` → `articleHash`
//     recompute) and Vision modal image pre-filtering (`xray:jev:vision-triage`).

import { SOURCE_TYPE_LABELS, isValidSourceType } from '../shared/truth-taxonomy.js';
import { formatSourceTypeSpread } from '../shared/jev-triage.js';
import { EntityModel } from '../shared/entity-model.js';
import { shortlistRegistryCandidates } from '../shared/jev-entity.js';
import { SPONSOR_CATEGORY_LABELS, formatTimestamp } from '../shared/jev-sponsors.js';
import { applyApprovedBlockRemovals } from '../shared/jev-cleanup.js';
import {
    isSponsorScanEligible,
    youtubeVideoIdOf,
    applySponsorFoldingToDom,
    copySponsorTimestamps
} from './jev-sponsors.js';
import { openCleanupModal, applyCleanedArticleBody } from './jev-cleanup.js';

function escapeHtml(s) {
    return String(s == null ? '' : s)
        .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

/**
 * Pure input builder for `xray:jev:triage`.
 */
export function buildTriageInputFromArticle(article, bodyText = '') {
    const a = article || {};
    return {
        title: a.title || '',
        url: a.url || '',
        domain: a.domain || '',
        byline: a.byline || a.author || '',
        siteName: a.siteName || '',
        contentType: a.contentType || '',
        platform: a.platform || '',
        structuredType: (a.structuredData && a.structuredData.type) || a.contentSchemaType || '',
        wordCount: a.wordCount || null,
        bodyText: String(bodyText || a.markdown || a.textContent || '')
    };
}

/**
 * Case-insensitive check whether `article.keywords` already contains `slug`.
 */
export function hasBeatKeyword(article, slug) {
    const target = String(slug || '').trim().toLowerCase();
    if (!target || !article || !Array.isArray(article.keywords)) return false;
    return article.keywords.some((k) => String(k || '').trim().toLowerCase() === target);
}

/**
 * Append a canonical beat slug to `article.keywords` (deduped, case-insensitive).
 * Returns `true` if added, `false` if already present or invalid.
 */
export function addBeatKeyword(article, slug) {
    const clean = String(slug || '').trim().toLowerCase();
    if (!clean || !article) return false;
    if (!Array.isArray(article.keywords)) article.keywords = [];
    if (hasBeatKeyword(article, clean)) return false;
    article.keywords.push(clean);
    return true;
}

let stylesInjected = false;
function ensureStyles() {
    if (stylesInjected || typeof document === 'undefined') return;
    stylesInjected = true;
    const style = document.createElement('style');
    style.id = 'xr-jev-triage-styles';
    style.textContent = `
.xr-jev {
  color-scheme: dark;
  max-width: 780px;
  margin: 10px auto 0;
  padding: 12px 14px;
  border: 1px solid var(--xr-border, #333);
  border-radius: 10px;
  background: var(--xr-surface, #1e1e24);
  color: var(--xr-text, #e6e6e6);
  font: 13px/1.45 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.xr-jev__head {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.xr-jev__title { font-weight: 600; font-size: 13px; }
.xr-jev__meta { font-size: 11.5px; opacity: 0.72; flex: 1; }
.xr-jev__row {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.xr-jev__label { font-weight: 600; font-size: 12px; opacity: 0.85; min-width: 82px; }
.xr-jev__spread { font-size: 12px; opacity: 0.78; }
.xr-jev__pill {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 8px;
  border-radius: 999px;
  border: 1px solid var(--xr-border, #444);
  background: transparent;
  color: inherit;
  font: inherit;
  font-size: 12px;
  cursor: pointer;
}
.xr-jev__pill:hover { border-color: var(--xr-accent, #7aa2f7); }
.xr-jev__pill--applied {
  border-color: var(--xr-accent, #7aa2f7);
  background: rgba(122, 162, 247, 0.16);
  cursor: default;
}
.xr-jev__badge {
  display: inline-flex;
  align-items: center;
  padding: 1px 7px;
  border-radius: 999px;
  font-size: 11.5px;
  border: 1px solid var(--xr-border, #444);
}
.xr-jev__badge--warn {
  border-color: var(--xr-warning, #fbbf24);
  color: var(--xr-warning, #fbbf24);
}
.xr-jev__badge--danger {
  border-color: var(--xr-danger, #f87171);
  color: var(--xr-danger, #f87171);
}
.xr-jev__btn {
  background: transparent;
  color: inherit;
  border: 1px solid var(--xr-border, #444);
  border-radius: 6px;
  padding: 3px 9px;
  cursor: pointer;
  font: inherit;
  font-size: 12px;
}
.xr-jev__btn:hover { border-color: var(--xr-accent, #7aa2f7); }
.xr-jev__btn--primary {
  background: var(--xr-accent, #7aa2f7);
  color: #111;
  border-color: transparent;
  font-weight: 600;
}
.xr-jev__btn--icon {
  padding: 2px 6px;
  border-color: transparent;
  opacity: 0.75;
}
.xr-jev__btn--icon:hover { opacity: 1; border-color: var(--xr-border, #444); }
@media (prefers-color-scheme: light) {
  .xr-jev {
    color-scheme: light;
    background: var(--xr-surface, #f7f8fa);
    color: var(--xr-text, #1a1c20);
    border-color: var(--xr-border, #d4d8df);
  }
  .xr-jev__badge--warn { color: #9a6700; border-color: #d4a72c; }
  .xr-jev__badge--danger { color: #cf222e; border-color: #cf222e; }
  .xr-jev__pill--applied { background: rgba(9, 105, 218, 0.12); border-color: #0969da; }
  .xr-jev__btn--primary { color: #fff; background: #0969da; }
}
`;
    document.head.appendChild(style);
}

/**
 * Create the Reader-side Jev controller spanning Slices J.2–J.6.
 */
export function createReaderJevTriageController({
    chromeApi,
    getState,
    getBodyText,
    getBodyEl,
    onTagsChanged,
    onCheckRelays,
    onOpenMedia,
    onApplyCleanedMarkdown,
    toast,
    buttonEl,
    hostEl
}) {
    let _cfg = { enabled: false, hasKey: false, ready: false, model: '', autoTriage: false };
    let _triage = null;
    let _cached = false;
    let _running = false;
    let _dismissed = false;
    let _sponsorResult = null;
    let _sponsorsExpanded = new Set();

    function currentSponsorSegments() {
        if (_sponsorResult && Array.isArray(_sponsorResult.segments)) return _sponsorResult.segments;
        const st = getState();
        const saved = st && st.article && st.article.localAnnotations && st.article.localAnnotations.sponsorSegments;
        return Array.isArray(saved) ? saved : [];
    }

    function applySponsorFolding(bodyEl) {
        const el = bodyEl || (typeof getBodyEl === 'function' ? getBodyEl() : null);
        const segs = currentSponsorSegments();
        if (!el || !segs.length) return 0;
        return applySponsorFoldingToDom(el, segs, { expandedIndices: _sponsorsExpanded });
    }

    function render() {
        if (!hostEl) return;
        const state = getState();
        const article = state && state.article;
        const segs = currentSponsorSegments();
        if ((!_triage && !segs.length) || _dismissed || !article) {
            hostEl.replaceChildren();
            return;
        }
        ensureStyles();

        const st = (_triage && _triage.sourceType) || {};
        const declared = article.source_type || '';
        const suggested = isValidSourceType(st.suggested) ? st.suggested : null;
        const spread = formatSourceTypeSpread(st);
        const familyText = st.recommendedAuditFamily === 'opinion'
            ? 'Opinion audit family'
            : 'News audit family';

        const card = document.createElement('section');
        card.className = 'xr-jev';
        card.setAttribute('aria-label', 'TypeSafe Jev fast classification');

        const metaParts = _triage ? [
            `Estimate · ${_triage.version} / ${_triage.model}`,
            _cached ? 'session cache' : null,
            _triage.truncated ? 'opening excerpt' : null
        ].filter(Boolean).join(' · ') : 'Local sponsor annotations';

        let sourceRowHtml = '';
        if (suggested) {
            const matchesDeclared = declared === suggested;
            const applyHtml = matchesDeclared
                ? `<span class="xr-jev__badge">✓ Declared: ${escapeHtml(SOURCE_TYPE_LABELS[declared])}</span>`
                : `<button type="button" class="xr-jev__btn xr-jev__btn--primary" data-jev-apply-source="${escapeHtml(suggested)}">Apply “${escapeHtml(SOURCE_TYPE_LABELS[suggested])}”</button>`;
            const mixedHtml = st.mixed
                ? '<span class="xr-jev__badge xr-jev__badge--warn" title="Top source-type probabilities are close or disagree with the opinion cross-check — review before applying">Mixed signal</span>'
                : '';
            sourceRowHtml = `
              <div class="xr-jev__row">
                <span class="xr-jev__label">Source type</span>
                <strong>${escapeHtml(SOURCE_TYPE_LABELS[suggested])}</strong>
                ${mixedHtml}
                ${spread ? `<span class="xr-jev__spread">(${escapeHtml(spread)})</span>` : ''}
                <span class="xr-jev__spread">→ ${escapeHtml(familyText)}</span>
                ${applyHtml}
                <button type="button" class="xr-jev__btn" data-jev-open-media="1">Media…</button>
              </div>`;
        }

        const beats = (_triage && Array.isArray(_triage.beats)) ? _triage.beats : [];
        let beatsRowHtml = '';
        if (beats.length > 0) {
            const pills = beats.map(({ slug, prob }) => {
                const applied = hasBeatKeyword(article, slug);
                const pct = Math.round(prob * 100);
                return applied
                    ? `<span class="xr-jev__pill xr-jev__pill--applied" title="Already tagged on this capture">✓ ${escapeHtml(slug)}</span>`
                    : `<button type="button" class="xr-jev__pill" data-jev-beat="${escapeHtml(slug)}" title="Click to add canonical beats-v1 tag (${pct}% estimate)">+ ${escapeHtml(slug)} (${pct}%)</button>`;
            }).join('');
            beatsRowHtml = `
              <div class="xr-jev__row">
                <span class="xr-jev__label">Beats (v1)</span>
                ${pills}
              </div>`;
        }

        const flags = (_triage && _triage.flags) || {};
        const warnings = [];
        if (flags.isPaywallTruncated && flags.isPaywallTruncated.flagged) {
            warnings.push(
                `<span class="xr-jev__badge xr-jev__badge--warn">Probable paywall truncation (${Math.round(flags.isPaywallTruncated.prob * 100)}%)</span>`
                + '<button type="button" class="xr-jev__btn" data-jev-check-relays="1">Check relays</button>'
            );
        }
        if (flags.isBrokenCapture && flags.isBrokenCapture.flagged) {
            warnings.push(`<span class="xr-jev__badge xr-jev__badge--danger">Possible CAPTCHA / login / error page (${Math.round(flags.isBrokenCapture.prob * 100)}%)</span>`);
        }
        if (flags.isSatire && flags.isSatire.flagged) {
            warnings.push(`<span class="xr-jev__badge xr-jev__badge--warn">Likely satire / parody (${Math.round(flags.isSatire.prob * 100)}%)</span>`);
        }
        if (flags.isSponsored && flags.isSponsored.flagged) {
            warnings.push(`<span class="xr-jev__badge xr-jev__badge--warn">Likely sponsored / advertorial (${Math.round(flags.isSponsored.prob * 100)}%)</span>`);
        }
        const warningsRowHtml = warnings.length > 0
            ? `<div class="xr-jev__row"><span class="xr-jev__label">Signals</span>${warnings.join('')}</div>`
            : '';

        // J.5 sponsor strip (non-destructive folding + copy timestamps).
        let sponsorsRowHtml = '';
        if (segs.length > 0) {
            const pills = segs.map((seg, i) => {
                const expanded = _sponsorsExpanded.has(i);
                const lbl = SPONSOR_CATEGORY_LABELS[seg.category] || seg.category;
                const src = seg.source === 'sponsorblock' ? 'SB' : 'Jev';
                return `<button type="button" class="xr-jev__pill ${expanded ? 'xr-jev__pill--applied' : ''}" data-jev-toggle-sponsor="${i}" title="Click to ${expanded ? 'fold' : 'expand'} this segment in the reader (archived text unchanged)">${expanded ? '▾' : '▸'} ${escapeHtml(lbl)} ${escapeHtml(formatTimestamp(seg.startSec))}–${escapeHtml(formatTimestamp(seg.endSec))} (${src})</button>`;
            }).join('');
            sponsorsRowHtml = `
              <div class="xr-jev__row">
                <span class="xr-jev__label">Sponsors</span>
                ${pills}
                <button type="button" class="xr-jev__btn" data-jev-copy-sponsors="1" title="Copy timestamp ranges (never auto-submitted)">Copy timestamps</button>
              </div>`;
        }

        // Action strip for Slice J.5 (Sponsors) and Slice J.6 (Inline ad cleanup).
        const canSponsor = isSponsorScanEligible(article);
        const toolsHtml = _cfg.ready ? `
          <div class="xr-jev__row">
            <span class="xr-jev__label">Tools</span>
            ${canSponsor ? '<button type="button" class="xr-jev__btn" data-jev-sponsors="1" title="Query SponsorBlock first, then fall back to Jev to fold sponsor blocks non-destructively">⏭ Detect sponsors</button>' : ''}
            ${!canSponsor ? '<button type="button" class="xr-jev__btn" data-jev-cleanup="1" title="Scan for inline ads, subscribe CTAs, and boilerplate to review and strip before publish">🧹 Clean ads / promos…</button>' : ''}
          </div>` : '';

        card.innerHTML = `
          <div class="xr-jev__head">
            <span class="xr-jev__title">⚡ Fast Classification</span>
            <span class="xr-jev__meta">${escapeHtml(metaParts)}</span>
            <button type="button" class="xr-jev__btn xr-jev__btn--icon" data-jev-refresh="1" title="Re-run Jev triage">↻</button>
            <button type="button" class="xr-jev__btn xr-jev__btn--icon" data-jev-dismiss="1" title="Hide triage suggestions">✕</button>
          </div>
          ${sourceRowHtml}
          ${beatsRowHtml}
          ${warningsRowHtml}
          ${sponsorsRowHtml}
          ${toolsHtml}
        `;

        card.addEventListener('click', async (ev) => {
            const btn = ev.target && ev.target.closest ? ev.target.closest('button') : null;
            if (!btn) return;

            if (btn.dataset.jevDismiss) { _dismissed = true; render(); return; }
            if (btn.dataset.jevRefresh) { await runTriage({ force: true }); return; }
            if (btn.dataset.jevApplySource) {
                const chosen = btn.dataset.jevApplySource;
                if (isValidSourceType(chosen) && article) {
                    article.source_type = chosen;
                    if (typeof onTagsChanged === 'function') onTagsChanged();
                    render();
                    if (typeof toast === 'function') toast(`Source type set to ${SOURCE_TYPE_LABELS[chosen]}`, 'success', 2500);
                }
                return;
            }
            if (btn.dataset.jevBeat) {
                const slug = btn.dataset.jevBeat;
                if (addBeatKeyword(article, slug)) {
                    if (typeof onTagsChanged === 'function') onTagsChanged();
                    render();
                    if (typeof toast === 'function') toast(`Added beat tag: ${slug}`, 'success', 2000);
                }
                return;
            }
            if (btn.dataset.jevCheckRelays) {
                btn.disabled = true; btn.textContent = 'Checking…';
                try { if (typeof onCheckRelays === 'function') await onCheckRelays(); }
                finally { btn.disabled = false; btn.textContent = 'Check relays'; }
                return;
            }
            if (btn.dataset.jevOpenMedia && typeof onOpenMedia === 'function') { onOpenMedia(); return; }
            if (btn.dataset.jevSponsors) {
                btn.disabled = true; btn.textContent = '⏭ Scanning…';
                try { await detectSponsors(); }
                finally { btn.disabled = false; btn.textContent = '⏭ Detect sponsors'; }
                return;
            }
            if (btn.dataset.jevToggleSponsor !== undefined) {
                const idx = Number(btn.dataset.jevToggleSponsor);
                if (_sponsorsExpanded.has(idx)) _sponsorsExpanded.delete(idx);
                else _sponsorsExpanded.add(idx);
                applySponsorFolding();
                render();
                return;
            }
            if (btn.dataset.jevCopySponsors) {
                const ok = await copySponsorTimestamps(segs).catch(() => false);
                if (typeof toast === 'function') {
                    toast(ok ? 'Copied sponsor timestamps to clipboard.' : 'Could not copy timestamps.', ok ? 'success' : 'error', 2200);
                }
                return;
            }
            if (btn.dataset.jevCleanup) {
                btn.disabled = true; btn.textContent = '🧹 Scanning…';
                try { await runCleanupFlow(); }
                finally { btn.disabled = false; btn.textContent = '🧹 Clean ads / promos…'; }
            }
        });

        hostEl.replaceChildren(card);
    }

    async function runTriage({ force = false, quiet = false } = {}) {
        if (_running || !_cfg.ready) return null;
        const state = getState();
        if (!state || !state.article) return null;

        _running = true;
        _dismissed = false;
        if (buttonEl) { buttonEl.disabled = true; buttonEl.textContent = '⚡ Classifying…'; }
        try {
            const bodyText = typeof getBodyText === 'function' ? getBodyText() : '';
            const input = buildTriageInputFromArticle(state.article, bodyText);
            const resp = await chromeApi.runtime.sendMessage({
                type: 'xray:jev:triage',
                articleHash: state.articleHash || null,
                input,
                force
            });
            if (!resp || !resp.ok || !resp.triage) {
                if (!quiet && typeof toast === 'function') {
                    toast((resp && resp.error) || 'Jev classification failed.', 'error', 5000);
                }
                return null;
            }
            _triage = resp.triage;
            _cached = Boolean(resp.cached);
            render();
            return _triage;
        } catch (err) {
            if (!quiet && typeof toast === 'function') {
                toast((err && err.message) || 'Jev classification failed.', 'error', 5000);
            }
            return null;
        } finally {
            _running = false;
            if (buttonEl) { buttonEl.disabled = !_cfg.ready; buttonEl.textContent = '⚡ Classify'; }
        }
    }

    async function classifySelection({ text, context } = {}) {
        if (!_cfg.ready || !text) return null;
        try {
            const all = (await EntityModel.getAll()) || {};
            const candidates = shortlistRegistryCandidates({ name: text }, all, { limit: 8 });
            const resp = await chromeApi.runtime.sendMessage({
                type: 'xray:jev:classify-entity',
                selectedText: text,
                contextSnippet: context || '',
                candidates
            });
            return (resp && resp.ok && resp.classification) ? resp.classification : null;
        } catch (_) { return null; }
    }

    async function resolveEntities(items) {
        if (!_cfg.ready || !Array.isArray(items) || items.length === 0) return {};
        try {
            const resp = await chromeApi.runtime.sendMessage({
                type: 'xray:jev:resolve-entities',
                items
            });
            return (resp && resp.ok && resp.results) ? resp.results : {};
        } catch (_) { return {}; }
    }

    async function suggestCitationRoles(links) {
        if (!_cfg.ready) return {};
        const state = getState();
        const article = state && state.article;
        if (!article) return {};
        const bodyText = typeof getBodyText === 'function' ? getBodyText() : '';
        const resp = await chromeApi.runtime.sendMessage({
            type: 'xray:jev:citation-roles',
            title: article.title || '',
            bodyText,
            links
        });
        if (!resp || !resp.ok) throw new Error((resp && resp.error) || 'Citation role suggestion failed.');
        return resp.suggestions || {};
    }

    async function detectSponsors() {
        const state = getState();
        const article = state && state.article;
        if (!article) return null;
        const bodyText = typeof getBodyText === 'function' ? getBodyText() : '';
        const ytTracks = article.youtube && Array.isArray(article.youtube.transcripts) ? article.youtube.transcripts : [];
        const primaryTrack = ytTracks.find((t) => t && Array.isArray(t.events) && t.events.length > 0);
        const resp = await chromeApi.runtime.sendMessage({
            type: 'xray:jev:detect-sponsors',
            videoId: youtubeVideoIdOf(article),
            title: article.title || '',
            channel: article.byline || '',
            timeMap: Array.isArray(article.timeMap) ? article.timeMap : null,
            cues: primaryTrack ? primaryTrack.events : null,
            bodyText
        });
        if (!resp || !resp.ok) {
            if (typeof toast === 'function') toast((resp && resp.error) || 'Sponsor detection failed.', 'error', 5000);
            return null;
        }
        _sponsorResult = resp;
        _sponsorsExpanded = new Set();
        const segs = Array.isArray(resp.segments) ? resp.segments : [];
        if (segs.length > 0) {
            article.localAnnotations = { ...(article.localAnnotations || {}), sponsorSegments: segs };
            if (typeof onTagsChanged === 'function') onTagsChanged();
            applySponsorFolding();
            if (typeof toast === 'function') {
                const via = resp.source === 'sponsorblock' ? 'SponsorBlock' : 'TypeSafe Jev';
                toast(`Found ${segs.length} sponsor/promo block${segs.length === 1 ? '' : 's'} via ${via} (folded non-destructively).`, 'success', 3500);
            }
        } else if (typeof toast === 'function') {
            toast('No sponsor or promotional blocks detected.', 'info', 2500);
        }
        render();
        return resp;
    }

    async function runCleanupFlow() {
        if (!_cfg.ready) return;
        const state = getState();
        const article = state && state.article;
        if (!article) return;
        const markdown = typeof getBodyText === 'function' ? getBodyText() : '';
        if (!markdown.trim()) {
            if (typeof toast === 'function') toast('Nothing to scan.', 'info', 2000);
            return;
        }
        const resp = await chromeApi.runtime.sendMessage({
            type: 'xray:jev:cleanup-scan',
            title: article.title || '',
            domain: article.domain || '',
            markdown
        });
        if (!resp || !resp.ok) {
            if (typeof toast === 'function') toast((resp && resp.error) || 'Ad/boilerplate scan failed.', 'error', 5000);
            return;
        }
        const approved = await openCleanupModal({
            flagged: resp.flagged || [],
            totalBlocks: resp.totalBlocks || 0,
            model: resp.model || _cfg.model || 'jev'
        });
        if (!approved || approved.length === 0) return;
        const { markdown: cleaned, removedCount } = applyApprovedBlockRemovals(markdown, approved);
        if (removedCount > 0 && typeof onApplyCleanedMarkdown === 'function') {
            await onApplyCleanedMarkdown(cleaned, removedCount, applyCleanedArticleBody);
        }
    }

    async function preFilterVisionImage(img) {
        if (!_cfg.ready || !img) return { ok: false, error: 'Jev not ready.' };
        const state = getState();
        const article = state && state.article;
        return chromeApi.runtime.sendMessage({
            type: 'xray:jev:vision-triage',
            ref: img.ref,
            alt: img.alt || '',
            captionText: img.captionText || '',
            articleTitle: (article && article.title) || ''
        });
    }

    async function setup() {
        if (!buttonEl) return;
        const state = getState();
        if (state && state.readOnlyOpen) { buttonEl.hidden = true; return; }
        try {
            const resp = await chromeApi.runtime.sendMessage({ type: 'xray:jev:config' });
            _cfg = (resp && resp.ok)
                ? {
                    enabled: !!resp.enabled, hasKey: !!resp.hasKey, ready: !!resp.ready,
                    model: resp.model || '', autoTriage: !!resp.autoTriage
                }
                : { enabled: false, hasKey: false, ready: false, model: '', autoTriage: false };
        } catch (_) {
            _cfg = { enabled: false, hasKey: false, ready: false, model: '', autoTriage: false };
        }

        if (currentSponsorSegments().length > 0) {
            applySponsorFolding();
            render();
        }

        if (!_cfg.enabled) { buttonEl.hidden = true; return; }
        buttonEl.hidden = false;
        if (!_cfg.hasKey) {
            buttonEl.disabled = true;
            buttonEl.title = 'Set a TypeSafe API key in Settings → Advanced → Fast Classification';
            return;
        }

        buttonEl.disabled = false;
        buttonEl.title = 'Fast classification with TypeSafe Jev (source type, beats-v1 tags, paywall check, sponsors, ad cleanup)';
        buttonEl.onclick = () => { runTriage({ force: !!_triage && !_dismissed }); };

        if (_cfg.autoTriage) {
            runTriage({ force: false, quiet: true }).catch(() => {});
        }
    }

    return {
        setup,
        runTriage,
        refresh: render,
        isReady: () => _cfg.ready,
        getTriage: () => _triage,
        classifySelection,
        resolveEntities,
        suggestCitationRoles,
        detectSponsors,
        applySponsorFolding,
        runCleanupFlow,
        preFilterVisionImage
    };
}
