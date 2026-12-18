// Media & transcript modal — Phase 22 (URL-first media metadata).
//
// The maintainer's reframe: the URL is the identity. "Podcast" or
// "video" is user-declared METADATA on a capture (never inferred), and
// a transcript ATTACHES to the capture rather than forming a new
// record. This modal edits three things on the open article:
//
//   - article.media     ('podcast' | 'video' | absent) — the Phase-22
//     wire tag; what the URL CONTAINS, distinct from contentType
//     (what the extractor produced).
//   - article.podcast   — the 21.3 identity block (show / feed GUID /
//     episode GUID / feed URL / iTunes id). The GUID i-tags are what
//     join the same episode captured at its Spotify, Apple, Substack,
//     YouTube, or custom-site URLs.
//   - an optional pasted/uploaded transcript, parsed with the Phase-21
//     parser and returned as `parse` — reader/index.js owns the
//     canonical-side branch, the body upsert, and the hash/save
//     consequences.
//
// The adjudicate-modal idiom: Promise-returning, body-appended overlay
// + backdrop + Escape, self-injected <style> (xr-media-* only).

import { parseTranscript, describeTranscriptParse } from '../shared/transcript-parse.js';
import { scanPodcastSignals, describePodcastLookup } from '../shared/podcast-identity.js';
import {
    SOURCE_TYPES, SOURCE_TYPE_LABELS, suggestSourceType,
    isValidSourceType, EVIDENCE_ROLES, EVIDENCE_ROLE_LABELS
} from '../shared/truth-taxonomy.js';
import { formatSourceTypeSpread } from '../shared/jev-triage.js';
// The same https-only predicate the Transcribe button and runTranscribeFlow
// enforce (transcribe-flow.js is deliberately import-free, so this is safe)
// — the modal must never promise a job the flow will immediately refuse.
import { isFetchableMediaUrl } from './transcribe-flow.js';

// Cap the per-link role editor so an article with hundreds of links
// doesn't build a runaway modal. External links only.
const MAX_LINK_ROWS = 60;

function escapeHtml(s) {
    return String(s == null ? '' : s)
        .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function isHttpUrl(v) {
    try { const u = new URL(v); return u.protocol === 'http:' || u.protocol === 'https:'; }
    catch (_) { return false; }
}

function field(label, id, value, placeholder, hint) {
    return `
      <label class="xr-media__field">
        <span class="xr-media__label">${escapeHtml(label)}</span>
        <input type="text" spellcheck="false" id="${id}"
               value="${escapeHtml(value || '')}"
               placeholder="${escapeHtml(placeholder || '')}" />
        ${hint ? `<span class="xr-media__hint">${escapeHtml(hint)}</span>` : ''}
      </label>`;
}

// The external outbound links available to role-tag (deduped by the
// capture already). Returns [] when the article carries none.
function externalLinks(article) {
    return (Array.isArray(article.links) ? article.links : [])
        .filter((l) => l && l.url && !l.internal)
        .slice(0, MAX_LINK_ROWS);
}

function linksSection(article, canSuggestRoles) {
    const links = externalLinks(article);
    if (!links.length) return '';
    const roleOpts = (sel) => ['<option value="">no role</option>']
        .concat(EVIDENCE_ROLES.map((r) =>
            `<option value="${r}" ${sel === r ? 'selected' : ''}>${escapeHtml(EVIDENCE_ROLE_LABELS[r])}</option>`))
        .join('');
    const rows = links.map((l) => {
        const label = l.text ? l.text : l.url;
        return `
          <div class="xr-media__link">
            <span class="xr-media__link-label" title="${escapeHtml(l.url)}">${escapeHtml(label)}</span>
            <select class="xr-media__link-role" data-link-url="${escapeHtml(l.url)}">
              ${roleOpts(EVIDENCE_ROLES.includes(l.role) ? l.role : '')}
            </select>
          </div>`;
    }).join('');
    const total = (article.links || []).filter((l) => l && l.url && !l.internal).length;
    const more = total > links.length ? `<span class="xr-media__hint">Showing ${links.length} of ${total} links.</span>` : '';
    const suggestBar = canSuggestRoles
        ? `<div class="xr-media__row" style="margin:6px 0;"><button type="button" class="xr-media__btn" id="xr-media-suggest-roles">⚡ Suggest roles (Jev)</button><span class="xr-media__hint" id="xr-media-roles-status" style="align-self:center;"></span></div>`
        : '';
    return `
      <details class="xr-media__links">
        <summary>Outbound links — how they're cited (${links.length})</summary>
        <span class="xr-media__hint">Mark each link's role: is it the primary source cited as evidence, or merely mentioned, supported, disputed, reviewed?</span>
        ${suggestBar}
        ${rows}
        ${more}
      </details>`;
}

function buildHtml(article, canTranscribe, jevTriage, canSuggestRoles) {
    const media = article.media || '';
    const pod = article.podcast || {};
    const hasTranscript = !!article.transcript_meta;
    const opt = (v, label) =>
        `<option value="${v}" ${media === v ? 'selected' : ''}>${label}</option>`;

    // Source type — prefill from the stored value, else the suggestion
    // (a hint, not an auto-set: the dropdown stays on "not set" until
    // the user picks). Phase 23.1 + Slice J.2 Jev estimate fallback.
    const srcType = article.source_type || '';
    const suggestion = srcType ? null : suggestSourceType(article);
    const jevSt = (!srcType && jevTriage && jevTriage.sourceType
        && isValidSourceType(jevTriage.sourceType.suggested))
        ? jevTriage.sourceType : null;
    const jevSpread = jevSt ? formatSourceTypeSpread(jevSt) : '';
    const sourceTypeHint = suggestion
        ? `What KIND of source this is. Suggested: <strong>${escapeHtml(SOURCE_TYPE_LABELS[suggestion])}</strong> — confirm or change.`
        : jevSt
            ? `What KIND of source this is. Estimate (Jev): <strong>${escapeHtml(SOURCE_TYPE_LABELS[jevSt.suggested])}</strong>${jevSpread ? ` (${escapeHtml(jevSpread)})` : ''} — confirm or change.`
            : 'What KIND of source this is — a primary record/paper vs. reporting, analysis, or a summary.';
    const srcOpt = (v) =>
        `<option value="${v}" ${srcType === v ? 'selected' : ''}>${escapeHtml(SOURCE_TYPE_LABELS[v])}</option>`;

    return `
      <div class="xr-media__backdrop"></div>
      <div class="xr-media__card" role="dialog" aria-label="Media, source and transcript">
        <header class="xr-media__head">
          <h3 class="xr-media__title">🎙 Media &amp; source</h3>
        </header>
        <div class="xr-media__body">
          <label class="xr-media__field">
            <span class="xr-media__label">Source type</span>
            <select id="xr-media-srctype">
              <option value="">not declared</option>
              ${SOURCE_TYPES.map(srcOpt).join('\n              ')}
            </select>
            <span class="xr-media__hint">${sourceTypeHint}</span>
          </label>

          ${linksSection(article, canSuggestRoles)}

          <label class="xr-media__field">
            <span class="xr-media__label">This URL contains</span>
            <select id="xr-media-type">
              ${opt('', 'no declared media')}
              ${opt('podcast', 'a podcast episode')}
              ${opt('video', 'a video')}
            </select>
            <span class="xr-media__hint">Your declaration — published as a media tag, never inferred.</span>
          </label>

          <fieldset class="xr-media__ids" id="xr-media-ids" ${media === 'podcast' ? '' : 'hidden'}>
            <legend>Podcast identity (optional — joins this capture with the same episode elsewhere)</legend>
            ${field('Show', 'xr-media-show', pod.show, 'Podcast / show name')}
            ${field('Feed GUID', 'xr-media-feedguid', pod.feed_guid, 'podcast:guid feed GUID')}
            ${field('Episode GUID', 'xr-media-epguid', pod.episode_guid, 'episode GUID (case-sensitive)')}
            ${field('Feed URL', 'xr-media-feedurl', pod.feed_url, 'RSS feed URL')}
            ${field('iTunes ID', 'xr-media-itunes', pod.itunes_id, 'Apple collection id (digits)')}
            <div class="xr-media__row">
              <button type="button" class="xr-media__btn" id="xr-media-find">🔍 Find identity</button>
            </div>
            <span class="xr-media__hint">Auto-discovers these IDs from the capture's
              links and the show's public RSS feed, then prefills EMPTY fields for you
              to confirm — nothing is saved until you press Save. If the capture has no
              Apple or feed link, a Spotify link is resolved through Spotify's public
              oEmbed API (that link is sent to Spotify) and the show name or episode
              title is sent to Apple's iTunes Search API to find the feed.</span>
            <div class="xr-media__find-note" id="xr-media-find-note" hidden></div>
          </fieldset>

          <div class="xr-media__transcript">
            <span class="xr-media__label">Attach a transcript</span>
            ${hasTranscript
                ? '<div class="xr-media__warn">⚠ A transcript is already attached — attaching a new one REPLACES the existing ## Transcript section.</div>'
                : ''}
            <textarea id="xr-media-text" rows="7"
                placeholder="Paste a transcript — SRT, WebVTT, or &quot;Speaker: text&quot; lines… (optional)"></textarea>
            <div class="xr-media__row">
              <button type="button" class="xr-media__btn" id="xr-media-upload">Upload .txt / .srt / .vtt</button>
              <input type="file" id="xr-media-file" accept=".txt,.srt,.vtt,text/plain,text/vtt" hidden />
            </div>
            <div class="xr-media__preview" id="xr-media-preview"></div>
          </div>

          <div class="xr-media__err" hidden></div>
        </div>
        <footer class="xr-media__foot">
          <span class="xr-media__foot-gap"></span>
          <button type="button" class="xr-media__btn" data-action="cancel">Cancel</button>
          ${canTranscribe ? `<button type="button" class="xr-media__btn" id="xr-media-transcribe"
                  title="Save this metadata, then fetch the media at this URL and transcribe it">
            🎙 Transcribe from source
          </button>` : ''}
          <button type="button" class="xr-media__btn xr-media__btn--primary" data-action="save">Save</button>
        </footer>
      </div>`;
}

/**
 * @param {object} article  the open article (prefills; never mutated here)
 * @param {object} [opts]   { autoFind, canTranscribe } — `autoFind`
 *   reveals the podcast identity block and runs 🔍 Find identity
 *   immediately. Only the Media-button nudge passes it: the user
 *   clicked "identity found — confirm?", and that click IS the consent
 *   gesture for the lookup. `canTranscribe` gates the "Transcribe from
 *   source" footer button — the caller resolves the localTranscription
 *   flag BEFORE opening the modal (the flag can only flip in Options,
 *   never mid-render here) so the flag-off invariant every other
 *   surface in this feature honors ("flag off ⇒ no surface exists")
 *   holds for this one too; omitted/false renders no button at all.
 * @returns {Promise<{media: string|null, sourceType: string|null, linkRoles: object, podcast: object|null, parse: object|null, transcribe: boolean}|null>}
 *   null on cancel. `parse` is a parseTranscript result (turns present)
 *   when the user pasted a transcript, else null. `transcribe` is true
 *   when the user pressed "Transcribe from source" — the caller applies
 *   the metadata first, then starts the companion job.
 */
export function openMediaModal(article, opts = {}) {
    ensureStyles();
    const canTranscribe = !!(opts && opts.canTranscribe);
    const jevTriage = (opts && opts.jevTriage) || null;
    const suggestCitationRoles = (opts && typeof opts.suggestCitationRoles === 'function')
        ? opts.suggestCitationRoles : null;

    return new Promise((resolve) => {
        const host = document.createElement('div');
        host.className = 'xr-media';
        host.innerHTML = buildHtml(article || {}, canTranscribe, jevTriage, !!suggestCitationRoles);
        document.body.appendChild(host);
        const $ = (sel) => host.querySelector(sel);

        const close = (result) => {
            document.removeEventListener('keydown', onKey);
            if (host.parentNode) host.parentNode.removeChild(host);
            resolve(result);
        };
        const onKey = (ev) => { if (ev.key === 'Escape') close(null); };
        const showError = (msg) => {
            const err = $('.xr-media__err');
            err.textContent = msg;
            err.hidden = false;
        };

        const suggestBtn = $('#xr-media-suggest-roles');
        const rolesStatus = $('#xr-media-roles-status');
        if (suggestBtn && suggestCitationRoles) {
            suggestBtn.addEventListener('click', async () => {
                suggestBtn.disabled = true;
                if (rolesStatus) rolesStatus.textContent = 'Classifying links…';
                try {
                    const suggestions = await suggestCitationRoles(externalLinks(article || {}));
                    let filled = 0;
                    if (suggestions && typeof suggestions === 'object') {
                        host.querySelectorAll('.xr-media__link-role').forEach((sel) => {
                            if (sel.value) return;   // never overwrite a user-chosen role
                            const url = sel.getAttribute('data-link-url');
                            const hit = url && suggestions[url];
                            if (hit && EVIDENCE_ROLES.includes(hit.role)) {
                                sel.value = hit.role;
                                const pct = hit.prob != null ? ` (${Math.round(hit.prob * 100)}%)` : '';
                                sel.title = `Suggested by TypeSafe Jev${pct} — review before clicking Save`;
                                filled++;
                            }
                        });
                    }
                    if (rolesStatus) {
                        rolesStatus.textContent = filled
                            ? `Suggested ${filled} role${filled === 1 ? '' : 's'} (Jev) — review and press Save.`
                            : 'No high-confidence role suggestions for unset links.';
                    }
                } catch (err) {
                    if (rolesStatus) rolesStatus.textContent = (err && err.message) || 'Role suggestion failed.';
                } finally {
                    suggestBtn.disabled = false;
                }
            });
        }

        let lastParse = null;
        // "Transcribe from source" sets this, then delegates to the ONE
        // save path so metadata and intent travel in a single result.
        let transcribeRequested = false;
        let previewTimer = null;
        // sel → machine-prefilled value (🔍 Find identity); consulted by
        // Save when the identity fieldset is hidden.
        const machinePrefilled = new Map();
        const schedulePreview = () => {
            if (previewTimer) clearTimeout(previewTimer);
            previewTimer = setTimeout(() => {
                const text = $('#xr-media-text').value;
                const preview = $('#xr-media-preview');
                if (!text.trim()) { preview.replaceChildren(); lastParse = null; return; }
                lastParse = parseTranscript(text);
                preview.replaceChildren();
                const line = document.createElement('div');
                line.className = 'xr-media__detected';
                line.textContent = describeTranscriptParse(lastParse);
                preview.appendChild(line);
                for (const w of lastParse.warnings) {
                    const warn = document.createElement('div');
                    warn.className = 'xr-media__warn';
                    warn.textContent = `⚠ ${w}`;
                    preview.appendChild(warn);
                }
            }, 300);
        };

        $('#xr-media-type').addEventListener('change', () => {
            $('#xr-media-ids').hidden = $('#xr-media-type').value !== 'podcast';
        });
        $('#xr-media-text').addEventListener('input', schedulePreview);
        $('#xr-media-upload').addEventListener('click', () => $('#xr-media-file').click());
        $('#xr-media-file').addEventListener('change', async () => {
            const input = $('#xr-media-file');
            const file = input.files && input.files[0];
            input.value = '';
            if (!file) return;
            try { $('#xr-media-text').value = await file.text(); schedulePreview(); }
            catch (_) { showError('Could not read that file.'); }
        });

        // 🔍 Find identity — SW-side discovery (xray:media:lookup),
        // prefilling EMPTY id fields only: a value the user already
        // typed (or a stored one) is never overwritten, and nothing
        // saves until the Save button — identity stays user-declared.
        const runFind = async () => {
            const note = $('#xr-media-find-note');
            const say = (text, isError) => {
                note.hidden = !text;
                note.textContent = text;
                note.classList.toggle('xr-media__find-note--err', !!isError);
            };
            if (typeof chrome === 'undefined' || !chrome.runtime || !chrome.runtime.sendMessage) {
                say('Lookup unavailable outside the extension.', true);
                return;
            }
            const btn = $('#xr-media-find');
            btn.disabled = true;
            const prevLabel = btn.textContent;
            btn.textContent = 'Looking…';
            say('');
            try {
                const signals = scanPodcastSignals(article || {});
                const resp = await chrome.runtime.sendMessage({ type: 'xray:media:lookup', signals });
                if (!resp || !resp.ok) {
                    // Failure diagnostics matter: the notes may disclose
                    // egress that already happened and name the real
                    // cause (dead feed vs missing signals).
                    const lines = [`Lookup failed: ${(resp && resp.error) || 'no response'}`];
                    for (const n of (resp && resp.notes) || []) lines.push(`· ${n}`);
                    say(lines.join('\n'), true);
                    return;
                }
                const fill = (sel, value) => {
                    const el = $(sel);
                    if (!el || !value || el.value.trim()) return false;
                    el.value = value;
                    // Remember machine-prefills: a value the user never
                    // affirmatively confirmed must not survive a Save
                    // made while the fieldset is hidden.
                    machinePrefilled.set(sel, String(value));
                    return true;
                };
                const c = resp.candidate || {};
                const filled = [];
                if (fill('#xr-media-show', c.show)) filled.push('show');
                if (fill('#xr-media-feedguid', c.feed_guid)) filled.push('feed GUID');
                if (fill('#xr-media-epguid', c.episode_guid)) filled.push('episode GUID');
                if (fill('#xr-media-feedurl', c.feed_url)) filled.push('feed URL');
                if (fill('#xr-media-itunes', c.itunes_id)) filled.push('iTunes ID');
                const lines = [describePodcastLookup(resp)];
                lines.push(filled.length
                    ? `Prefilled: ${filled.join(', ')} — review, then Save.`
                    : 'All discovered fields were already set — nothing overwritten.');
                for (const n of (resp.notes || [])) lines.push(`· ${n}`);
                say(lines.filter(Boolean).join('\n'));
            } catch (err) {
                say(`Lookup failed: ${(err && err.message) || err}`, true);
            } finally {
                btn.disabled = false;
                btn.textContent = prevLabel;
            }
        };
        $('#xr-media-find').addEventListener('click', runFind);

        // The nudge handoff: reveal the identity block and run the
        // discovery at once, so the click that promised "confirm?"
        // visibly delivers. An undeclared media type is preselected to
        // "a podcast episode" as a SUGGESTION — like every prefill it
        // only becomes a declaration when the user presses Save.
        if (opts && opts.autoFind) {
            const typeSel = $('#xr-media-type');
            if (!typeSel.value) typeSel.value = 'podcast';
            $('#xr-media-ids').hidden = false;
            runFind();
        }

        $('.xr-media__backdrop').addEventListener('click', () => close(null));
        $('[data-action="cancel"]').addEventListener('click', () => close(null));
        document.addEventListener('keydown', onKey);

        // "Transcribe from source": the same save, plus a request to
        // run the companion job on this capture's URL. Deliberately
        // exclusive with a pasted transcript — attaching one transcript
        // while fetching another is a contradiction the user should
        // resolve, not something to silently order.
        // The button itself is absent when canTranscribe is false
        // (buildHtml never renders it) — this listener only wires up
        // when there's something to wire.
        const transcribeBtn = $('#xr-media-transcribe');
        if (transcribeBtn) {
            transcribeBtn.addEventListener('click', () => {
                if ($('#xr-media-text').value.trim()) {
                    showError('Attach a pasted transcript OR transcribe from source — not both in one save.');
                    return;
                }
                if (!isFetchableMediaUrl((article && article.url) || '')) {
                    showError('This capture has no https:// URL to fetch media from — the companion only fetches https sources.');
                    return;
                }
                // Stamp the intent BEFORE delegating: the save handler is
                // the only path that calls close(), so the flag must
                // already be set when it builds its result. Delegating
                // (rather than duplicating the save body) keeps one
                // validation path.
                transcribeRequested = true;
                $('[data-action="save"]').click();
            });
        }

        $('[data-action="save"]').addEventListener('click', () => {
            $('.xr-media__err').hidden = true;

            // Single-use: consume the intent immediately so a Save that
            // bails on validation cannot leave it armed for a later,
            // ordinary Save click. Any of this handler's early returns
            // below (bad feed URL, bad iTunes id, unparseable transcript)
            // must land on a Save that no longer carries the request.
            const wantsTranscribe = transcribeRequested;
            transcribeRequested = false;

            const media = $('#xr-media-type').value || null;
            // The confirm gate: machine-discovered values are only a
            // declaration when saved VISIBLY. If the user switched the
            // media type away from podcast after 🔍 Find prefilled the
            // (now hidden) fieldset, drop every prefill the user never
            // edited — user-typed values still save, matching the
            // pre-assist behavior of hidden fields.
            if (media !== 'podcast') {
                for (const [sel, prefilled] of machinePrefilled) {
                    const el = $(sel);
                    if (el && el.value.trim() === prefilled) el.value = '';
                }
            }
            const val = (id) => $(id).value.trim();
            const feedUrl = val('#xr-media-feedurl');
            const itunes = val('#xr-media-itunes');
            if (feedUrl && !isHttpUrl(feedUrl)) {
                showError('Feed URL must be a full http(s) URL.');
                return;
            }
            if (itunes && !/^\d+$/.test(itunes)) {
                showError('iTunes ID is digits only (the Apple collection id).');
                return;
            }

            const podcast = {};
            if (val('#xr-media-show')) podcast.show = val('#xr-media-show');
            if (val('#xr-media-feedguid')) podcast.feed_guid = val('#xr-media-feedguid');
            if (val('#xr-media-epguid')) podcast.episode_guid = val('#xr-media-epguid');
            if (feedUrl) podcast.feed_url = feedUrl;
            if (itunes) podcast.itunes_id = itunes;

            // A pasted transcript must actually parse into turns — the
            // debounced preview may lag the last keystroke, so re-parse
            // the verbatim text at save time (the parse is cheap).
            let parse = null;
            const text = $('#xr-media-text').value;
            if (text.trim()) {
                parse = parseTranscript(text);
                if (!parse.turns.length) {
                    showError('No transcript turns detected in the pasted text.');
                    return;
                }
            }

            const sourceType = $('#xr-media-srctype').value || null;

            // Per-link evidence roles → { url: role } (set values only).
            const linkRoles = {};
            host.querySelectorAll('.xr-media__link-role').forEach((sel) => {
                const url = sel.getAttribute('data-link-url');
                if (url && sel.value) linkRoles[url] = sel.value;
            });

            close({
                media,
                sourceType,
                linkRoles,
                podcast: Object.keys(podcast).length ? podcast : null,
                parse,
                transcribe: wantsTranscribe
            });
        });
    });
}

let stylesInjected = false;
function ensureStyles() {
    if (stylesInjected || typeof document === 'undefined') return;
    stylesInjected = true;
    const style = document.createElement('style');
    style.id = 'xr-media-styles';
    style.textContent = `
.xr-media { position: fixed; inset: 0; z-index: 10010; }
.xr-media__backdrop { position: absolute; inset: 0; background: rgba(0,0,0,.55); }
.xr-media__card {
  position: relative; margin: 4vh auto 0; width: min(560px, calc(100vw - 32px));
  max-height: 90vh; display: flex; flex-direction: column;
  background: var(--xr-surface, #242424); color: var(--xr-text, #e6e6e6);
  border: 1px solid var(--xr-border, #333); border-radius: 10px;
  font: 14px/1.45 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
}
.xr-media__head, .xr-media__foot { display: flex; align-items: center; gap: 8px; padding: 12px 16px; }
.xr-media__head { border-bottom: 1px solid var(--xr-border, #333); }
.xr-media__foot { border-top: 1px solid var(--xr-border, #333); }
.xr-media__foot-gap { flex: 1; }
.xr-media__title { margin: 0; font-size: 15px; flex: 1; }
.xr-media__body { padding: 12px 16px; overflow-y: auto; display: flex; flex-direction: column; gap: 12px; }
.xr-media__field { display: flex; flex-direction: column; gap: 4px; }
.xr-media__label { font-weight: 600; font-size: 13px; }
.xr-media__hint { font-size: 12px; opacity: .65; }
.xr-media__field input, .xr-media__field select, .xr-media__transcript textarea {
  background: var(--xr-surface-2, #1c1c1c); color: inherit;
  border: 1px solid var(--xr-border, #333); border-radius: 6px; padding: 6px 8px;
  font: inherit;
}
.xr-media__ids { border: 1px solid var(--xr-border, #333); border-radius: 8px;
  padding: 8px 12px 12px; display: flex; flex-direction: column; gap: 8px; }
/* The class's display:flex outranks the UA [hidden] rule — without
   this, the fieldset shows for every media type (Phase-22 latent bug,
   surfaced by the Find-identity walk). */
.xr-media__ids[hidden] { display: none; }
.xr-media__ids legend { font-size: 12px; opacity: .75; padding: 0 4px; }
.xr-media__links { border: 1px solid var(--xr-border, #333); border-radius: 8px; padding: 6px 10px; }
.xr-media__links summary { cursor: pointer; font-weight: 600; font-size: 13px; }
.xr-media__link { display: flex; align-items: center; gap: 8px; margin: 6px 0; }
.xr-media__link-label { flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 12px; }
.xr-media__link-role { flex: 0 0 auto; }
.xr-media__transcript { display: flex; flex-direction: column; gap: 6px; }
.xr-media__transcript textarea { width: 100%; box-sizing: border-box; resize: vertical; }
.xr-media__row { display: flex; gap: 8px; }
.xr-media__preview { display: flex; flex-direction: column; gap: 2px; }
.xr-media__detected { font-size: 12px; opacity: .85; }
.xr-media__warn { font-size: 12px; color: var(--xr-warning, #fbbf24); }
.xr-media__err { font-size: 13px; color: var(--xr-danger, #f87171); }
.xr-media__find-note { font-size: 12px; opacity: .85; white-space: pre-line; }
.xr-media__find-note--err { color: var(--xr-danger, #f87171); opacity: 1; }
.xr-media__btn {
  background: transparent; color: inherit; border: 1px solid var(--xr-border, #444);
  border-radius: 6px; padding: 6px 12px; cursor: pointer; font: inherit;
}
.xr-media__btn:hover { border-color: var(--xr-accent, #7aa2f7); }
.xr-media__btn--primary { background: var(--xr-accent, #7aa2f7); color: #111; border-color: transparent; }
`;
    document.head.appendChild(style);
}
