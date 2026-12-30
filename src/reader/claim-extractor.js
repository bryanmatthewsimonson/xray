// Reader-side claim extractor — Phase 5 C2 (issue #16).
//
// The entity tagger popover (entity-tagger.js) now includes an
// "📋 Add as claim" row. Clicking it hands off to this module's
// `openClaimModal()`, which opens a bigger form for the structured
// claim fields: type, crux + confidence, subject/predicate/object
// triple, attribution, claimant, quote-date.
//
// Save → check related claims locally before persisting the record.
// The reader then re-renders its claims bar (below the article body)
// and wraps the selection in a `<span class="xr-claim xr-claim--<type>">`
// so the passage is visibly linked to a claim.
//
// Edit flow: clicking an existing claim's ✎ in the claims bar opens
// the same modal seeded with the current values — actually calls
// `ClaimModel.update()` on save.
//
// Unlike the entity model, we DO NOT track claim refs on
// `state.article.claims`. Claims are keyed in storage by their
// `source_url`, and `ClaimModel.getBySourceUrl(article.url)` is the
// single source of truth at render and publish time.

import { createReviewedClaim } from './claim-lookup.js';
import { authorDirectory } from '../network/author-directory.js';
import { authorChip } from '../shared/researcher.js';
import { Storage } from '../shared/storage.js';
import {
    ClaimModel,
    CLAIM_TYPE_ICONS,
    exactFromAnchor,
    pageFromAnchor
} from '../shared/claim-model.js';
import {
    EvidenceLinker,
    EVIDENCE_RELATIONSHIPS, RELATIONSHIP_HELP,
    EVIDENCE_RELATIONSHIP_LABELS,
    EVIDENCE_RELATIONSHIP_ICONS
} from '../shared/evidence-linker.js';
import { EntityModel, ENTITY_ICONS, ENTITY_TYPES } from '../shared/entity-model.js';
import { resolveSelectors } from '../shared/metadata/anchor-resolver.js';
import { openAssessModal, renderAssessmentBadges, assessmentsByCanonicalRef } from '../shared/assess-modal.js';
import { renderAdjudicationBadges, adjudicationsByClaimId } from '../shared/adjudicate-modal.js';
import { EVIDENCE_TIERS, EVIDENCE_TIER_LABELS } from '../shared/truth-taxonomy.js';
import { AssessmentModel } from '../shared/assessment-model.js';
import { makeClaimRefCanonicalizer, isLocalClaimId } from '../shared/claim-ref.js';
import { collectClaimCandidates, candidateHay, matchesCandidateQuery } from '../shared/claim-candidates.js';
import { resolveEventWebIdentity } from '../shared/context/anchor-resolve.js';
import { buildClaimLookupFilters, filterClaimsForPage, mergeRelayQueryResponses, isImportedDocumentUrl } from '../shared/context/relay-pull.js';

// ------------------------------------------------------------------
// Modal — used for create AND edit
// ------------------------------------------------------------------

/**
 * Open the claim form modal. Returns a promise that resolves with
 * the saved claim on success, or null on cancel.
 *
 * @param {{
 *   sourceUrl:    string,
 *   initialText?: string,
 *   initialClaim?: object,   // pass to pre-populate for edit mode
 *   context?:     string,    // surrounding-paragraph text for the `context` field
 *   quoteMode?:   boolean,   // quote-framed variant: same record, the
 *                            // speaker picker front-and-center
 *   defaultSource?: {entityId?: string, suggestedName?: string}
 *                            // the article-author default: an existing
 *                            // entity preselects; a bare name prefills
 *                            // the picker search for one-click create
 * }} opts
 */
export function openClaimModal(opts) {
    return new Promise((resolve) => {
        const { sourceUrl, initialText = '', initialClaim = null, context = '', anchor = null,
                quote = null, articleHash = null, initialAbout = [], quoteMode = false,
                defaultSource = null } = opts;

        const isEdit = !!initialClaim;
        const initial = initialClaim || {
            text:    initialText,
            about:   initialAbout,    // sticky session default (Phase 11.3)
            // The asserter matters (usually the article's author) — a
            // resolved author entity is the default; the user overrides
            // per claim when the quoted text attributes someone else.
            source:  (defaultSource && defaultSource.entityId) || null,
            is_key:  false,
            context
        };
        const sourceSearchPrefill = (!isEdit && !initial.source && defaultSource && defaultSource.suggestedName)
            ? defaultSource.suggestedName : '';

        const modal = document.createElement('div');
        modal.className = 'xr-claim-modal';
        modal.innerHTML = buildModalHtml(initial, isEdit, quoteMode, sourceSearchPrefill);
        document.body.appendChild(modal);

        wireModal(modal, initial, isEdit, quoteMode, async (saved) => {
            if (!saved) { closeModal(); resolve(null); return; }
            try {
                const result = isEdit
                    ? await ClaimModel.update(initialClaim.id, saved)
                    : await createReviewedClaim({
                        ...saved, source_url: sourceUrl, anchor,
                        quote, article_hash: articleHash
                    });
                closeModal();
                resolve(result);
            } catch (err) {
                showModalError(modal, err.message || String(err));
            }
        });

        function closeModal() { if (modal.parentNode) modal.parentNode.removeChild(modal); }
    });
}

function buildModalHtml(initial, isEdit, quoteMode = false, sourceSearchPrefill = '') {
    const title = quoteMode ? 'Capture quote' : (isEdit ? 'Edit claim' : 'Add claim');
    // `source` is an entity id, free text, or null (= the article).
    const sourceIsEntity = typeof initial.source === 'string' && /^entity_/.test(initial.source);
    const sourceText = (initial.source && !sourceIsEntity) ? initial.source : '';

    // Entities are the PRIMARY way of identifying the asserter — entity
    // mode is the default everywhere (free text stays as the fallback
    // radio; an existing free-text source still opens in text mode).
    // The quote-framed variant only changes the framing: the speaker
    // picker moves to the top because the speaker is what makes this a
    // quote.
    const sourcePicker = buildEntityOrTextPicker('source',
        quoteMode ? 'Who said it' : 'Who said it (usually the article’s author)',
        sourceIsEntity ? [initial.source] : [], sourceText, true, sourceSearchPrefill)
        + (quoteMode
            ? '<small class="xr-claim-modal__hint">The speaker is what makes this a quote — e.g. W.H.O. The selected text is captured verbatim.</small>'
            : '');

    return `
      <div class="xr-claim-modal__backdrop"></div>
      <div class="xr-claim-modal__card">
        <header class="xr-claim-modal__head">
          <h2 class="xr-claim-modal__title">${escapeHtml(title)}</h2>
          <button type="button" class="xr-claim-modal__close" aria-label="Cancel">✕</button>
        </header>

        <div class="xr-claim-modal__body">
          <div class="xr-claim-modal__err" hidden></div>

          <label class="xr-claim-modal__field">
            <span class="xr-claim-modal__label">${quoteMode ? 'Quote text' : 'Claim text'}</span>
            <textarea class="xr-claim-modal__text" rows="3"
              ${isEdit ? 'readonly' : ''}
              placeholder="The exact wording of the claim">${escapeHtml(initial.text || '')}</textarea>
            ${isEdit ? '<small class="xr-claim-modal__hint">Text is immutable after creation. Delete + recreate to change it.</small>' : ''}
          </label>

          ${quoteMode ? sourcePicker : ''}

          ${buildAboutPicker(initial.about)}

          ${quoteMode ? '' : sourcePicker}

          <div class="xr-claim-modal__field xr-claim-modal__field--inline">
            <label class="xr-claim-modal__checkbox">
              <input type="checkbox" class="xr-claim-modal__key" ${initial.is_key ? 'checked' : ''} />
              <span>⭐ Key claim — central to the piece</span>
            </label>
          </div>
        </div>

        <footer class="xr-claim-modal__foot">
          <button type="button" class="xr-claim-modal__btn xr-claim-modal__btn--ghost" data-action="cancel">Cancel</button>
          <button type="button" class="xr-claim-modal__btn xr-claim-modal__btn--primary" data-action="save">${isEdit ? 'Save changes' : 'Save claim'}</button>
        </footer>
      </div>
    `;
}

/**
 * "About" picker — a multi-select of the entities this claim concerns.
 * Entity-only (the queryable core); if an entity isn't tagged yet the
 * search shows a hint to tag it from the article body first.
 */
function buildAboutPicker(entityIds) {
    return `
      <div class="xr-claim-modal__field xr-claim-modal__picker" data-prefix="about">
        <span class="xr-claim-modal__label">About <em>(the people / orgs / things this claim concerns)</em></span>
        <div class="xr-claim-modal__picker-entity">
          <div class="xr-claim-modal__picked" data-role="picked">
            ${(entityIds || []).map((id) => `<span class="xr-claim-modal__pill" data-id="${escapeHtml(id)}">Loading…<button type="button" class="xr-claim-modal__pill-x">×</button></span>`).join('')}
          </div>
          <input type="text" class="xr-claim-modal__picker-search" data-role="search"
                 placeholder="Search entities by name…" spellcheck="false" />
          <div class="xr-claim-modal__picker-results" data-role="results" hidden></div>
          ${buildPickerCreateRow()}
        </div>
      </div>
    `;
}

/**
 * Subject / Object field: radio between "Pick entity" and "Free text"
 * — structured when possible, prose when not. Internally we render
 * the entity picker as a search input with a dropdown of matches.
 */
function buildEntityOrTextPicker(prefix, label, entityIds, textValue, forceEntityMode = false, searchPrefill = '') {
    const isEntityMode = (Array.isArray(entityIds) && entityIds.length > 0)
        || (forceEntityMode && !textValue);
    return `
      <div class="xr-claim-modal__field xr-claim-modal__picker" data-prefix="${prefix}">
        <span class="xr-claim-modal__label">${escapeHtml(label)}</span>
        <div class="xr-claim-modal__picker-mode">
          <label class="xr-claim-modal__radio">
            <input type="radio" name="${prefix}-mode" value="entity" ${isEntityMode ? 'checked' : ''} />
            <span>Entity</span>
          </label>
          <label class="xr-claim-modal__radio">
            <input type="radio" name="${prefix}-mode" value="text" ${isEntityMode ? '' : 'checked'} />
            <span>Free text</span>
          </label>
        </div>
        <div class="xr-claim-modal__picker-entity" ${isEntityMode ? '' : 'hidden'}>
          <div class="xr-claim-modal__picked" data-role="picked">
            ${(entityIds || []).map((id) => `<span class="xr-claim-modal__pill" data-id="${escapeHtml(id)}">Loading…<button type="button" class="xr-claim-modal__pill-x">×</button></span>`).join('')}
          </div>
          <input type="text" class="xr-claim-modal__picker-search" data-role="search"
                 placeholder="Search entities by name…" spellcheck="false"
                 value="${escapeHtml(searchPrefill || '')}" />
          <div class="xr-claim-modal__picker-results" data-role="results" hidden></div>
          ${buildPickerCreateRow()}
        </div>
        <input type="text" class="xr-claim-modal__picker-text" ${isEntityMode ? 'hidden' : ''}
               placeholder="Free-text ${escapeHtml(label.toLowerCase())}"
               value="${escapeHtml(textValue || '')}" />
      </div>
    `;
}

// One-click entity create inside the picker (the tagger popover's
// "New as:" pattern) — the user picks the TYPE, so no wrong-typed
// entity is ever minted silently (ids are derived from type+name,
// a wrong guess would be permanent). Hidden until the search has text.
function buildPickerCreateRow() {
    return `
      <div class="xr-claim-modal__picker-create" data-role="create" hidden>
        <span class="xr-claim-modal__picker-create-label">New as:</span>
        ${ENTITY_TYPES.map((t) => `
          <button type="button" class="xr-claim-modal__picker-create-btn" data-type="${t}"
                  title="Create as ${t}">${ENTITY_ICONS[t] || '🔷'}</button>`).join('')}
      </div>
    `;
}

// ------------------------------------------------------------------
// Modal wiring
// ------------------------------------------------------------------

function wireModal(modal, initial, isEdit, quoteMode, onSubmit) {
    const $ = (sel) => modal.querySelector(sel);

    // Close / cancel
    const close = () => onSubmit(null);
    $('.xr-claim-modal__close').addEventListener('click', close);
    $('.xr-claim-modal__backdrop').addEventListener('click', close);
    modal.querySelector('[data-action="cancel"]').addEventListener('click', close);
    document.addEventListener('keydown', escHandler);
    function escHandler(ev) { if (ev.key === 'Escape') { document.removeEventListener('keydown', escHandler); close(); } }

    const keyCb = $('.xr-claim-modal__key');

    // Pickers: `about` is a multi-select of entities (no text mode);
    // `source` is single, entity-or-text ("who said it"). Entity mode
    // is the default everywhere — an existing free-text source is the
    // only thing that opens in text mode (must match
    // buildEntityOrTextPicker's rendering, or the radios and state
    // disagree).
    const sourceIsEntity = typeof initial.source === 'string' && /^entity_/.test(initial.source);
    const sourceIsFreeText = !!(initial.source && !sourceIsEntity);
    const pickerState = {
        about:   { mode: 'entity', ids: (initial.about || []).slice(), text: '' },
        source: {
            mode: sourceIsFreeText ? 'text' : 'entity',
            ids:  sourceIsEntity ? [initial.source] : [],
            text: sourceIsFreeText ? initial.source : ''
        }
    };

    modal.querySelectorAll('.xr-claim-modal__picker').forEach((picker) => {
        const prefix = picker.dataset.prefix;
        // `source` is single-select; `about` is multi.
        wirePicker(picker, pickerState[prefix], prefix, prefix !== 'about');
    });

    // The article-author default with no matching entity yet: the
    // search arrives prefilled — fire the search once so the matches
    // and the one-click "New as:" create row are visible on open.
    const sourceSearch = modal.querySelector('.xr-claim-modal__picker[data-prefix="source"] [data-role="search"]');
    if (sourceSearch && sourceSearch.value.trim()) {
        sourceSearch.dispatchEvent(new Event('input'));
    }

    // Hydrate entity pills async so the user sees real names instead of "Loading…".
    hydratePills(modal).catch((err) => console.warn('[X-Ray Claim] pill hydrate failed:', err));

    // Save
    modal.querySelector('[data-action="save"]').addEventListener('click', async () => {
        const text = $('.xr-claim-modal__text').value.trim();
        if (!text) { showModalError(modal, quoteMode ? 'Quote text is required' : 'Claim text is required'); return; }

        // `source`: an entity id (entity mode), free text (text mode), or
        // null (= the article).
        let source = null;
        if (pickerState.source.mode === 'entity' && pickerState.source.ids[0]) {
            source = pickerState.source.ids[0];
        } else if (pickerState.source.mode === 'text' && pickerState.source.text.trim()) {
            source = pickerState.source.text.trim();
        }

        const record = {
            text,
            about:   pickerState.about.ids.slice(),
            source,
            is_key:  keyCb.checked,
            context: initial.context || ''
        };

        document.removeEventListener('keydown', escHandler);
        onSubmit(record);
    });
}

function wirePicker(pickerEl, state, prefix, isSingle, onChange = null) {
    const modeRadios = pickerEl.querySelectorAll(`input[name="${prefix}-mode"]`);
    const entityWrap = pickerEl.querySelector('.xr-claim-modal__picker-entity');
    const textInput  = pickerEl.querySelector('.xr-claim-modal__picker-text');
    const search     = pickerEl.querySelector('[data-role="search"]');
    const picked     = pickerEl.querySelector('[data-role="picked"]');
    const results    = pickerEl.querySelector('[data-role="results"]');
    const createRow  = pickerEl.querySelector('[data-role="create"]');

    if (modeRadios.length > 0) {
        modeRadios.forEach((r) => {
            r.addEventListener('change', () => {
                state.mode = r.value;
                if (entityWrap) entityWrap.hidden = state.mode !== 'entity';
                if (textInput)  textInput.hidden  = state.mode !== 'text';
            });
        });
    }

    if (textInput) {
        textInput.addEventListener('input', () => { state.text = textInput.value; });
    }

    const selectEntity = async (id) => {
        if (isSingle) state.ids = [id];
        else if (!state.ids.includes(id)) state.ids.push(id);
        await rerenderPicked(picked, state.ids);
        search.value = '';
        results.hidden = true;
        results.innerHTML = '';
        if (createRow) createRow.hidden = true;
        if (onChange) await onChange();
    };

    // Entity search + pick
    search.addEventListener('input', async () => {
        const q = search.value.trim();
        if (createRow) createRow.hidden = !q;
        if (!q) { results.hidden = true; results.innerHTML = ''; return; }
        const matches = await EntityModel.search(q, { limit: 6 });
        if (matches.length === 0) {
            results.innerHTML = `<div class="xr-claim-modal__picker-empty">No match — create it with a type below.</div>`;
            results.hidden = false;
            return;
        }
        results.innerHTML = matches.map((e) => `
          <button type="button" class="xr-claim-modal__picker-match" data-id="${escapeHtml(e.id)}">
            <span>${ENTITY_ICONS[e.type] || '🔷'}</span>
            <span>${escapeHtml(e.name)}</span>
          </button>
        `).join('');
        results.hidden = false;

        results.querySelectorAll('.xr-claim-modal__picker-match').forEach((btn) => {
            btn.addEventListener('click', () => selectEntity(btn.dataset.id));
        });
    });

    // One-click create ("New as: 👤 🏢 …") — the user names the type,
    // so a mistyped registry entry is never minted silently. Create is
    // idempotent on (type, name), so re-clicking an existing pair just
    // selects it.
    if (createRow) {
        createRow.querySelectorAll('.xr-claim-modal__picker-create-btn').forEach((btn) => {
            btn.addEventListener('click', async () => {
                const name = search.value.trim();
                if (!name) return;
                try {
                    const entity = await EntityModel.create({ name, type: btn.dataset.type });
                    await selectEntity(entity.id);
                } catch (err) {
                    // Surface the failure IN the picker (Option C made
                    // creation refuse without a local primary) — a
                    // console-only error reads as a dead button. The
                    // next search re-render clears it.
                    results.textContent = '';
                    results.hidden = false;
                    const line = document.createElement('div');
                    line.className = 'xr-claim-modal__picker-error';
                    line.textContent = 'Create failed: ' + ((err && err.message) || err);
                    results.appendChild(line);
                }
            });
        });
    }

    // Remove-pill delegation
    picked.addEventListener('click', async (ev) => {
        const btn = ev.target.closest('.xr-claim-modal__pill-x');
        if (!btn) return;
        const pill = btn.closest('.xr-claim-modal__pill');
        const id = pill && pill.dataset.id;
        state.ids = state.ids.filter((x) => x !== id);
        await rerenderPicked(picked, state.ids);
        if (onChange) await onChange();
    });
}

async function rerenderPicked(container, ids) {
    if (!ids || ids.length === 0) { container.innerHTML = ''; return; }
    const rows = await Promise.all(ids.map(async (id) => {
        const e = await EntityModel.get(id);
        const label = e ? `${ENTITY_ICONS[e.type] || '🔷'} ${e.name}` : `⚠️ missing (${id.slice(0, 12)}…)`;
        return `<span class="xr-claim-modal__pill" data-id="${escapeHtml(id)}">${escapeHtml(label)}<button type="button" class="xr-claim-modal__pill-x">×</button></span>`;
    }));
    container.innerHTML = rows.join('');
}

async function hydratePills(modal) {
    const pills = modal.querySelectorAll('.xr-claim-modal__pill[data-id]');
    for (const pill of pills) {
        const id = pill.dataset.id;
        const e = await EntityModel.get(id);
        const label = e ? `${ENTITY_ICONS[e.type] || '🔷'} ${e.name}` : `⚠️ missing`;
        pill.innerHTML = `${escapeHtml(label)}<button type="button" class="xr-claim-modal__pill-x">×</button>`;
    }
}

function showModalError(modal, msg) {
    const el = modal.querySelector('.xr-claim-modal__err');
    el.textContent = msg;
    el.hidden = false;
}

// ------------------------------------------------------------------
// Evidence-link modal
// ------------------------------------------------------------------

/**
 * Open the evidence-link modal. User picks a target claim (restricted
 * to the candidate list we pass in — typically all other claims on
 * this article), picks a relationship, optionally adds a note, saves.
 *
 * Returns the saved link on success, null on cancel.
 *
 * @param {{
 *   sourceClaim: object,
 *   candidates:  object[]   // every other claim on this article
 * }} opts
 */
export function openEvidenceLinkModal({ sourceClaim }) {
    return new Promise(async (resolve) => {
        const candidates = await collectLinkCandidates(sourceClaim.id);

        const modal = document.createElement('div');
        modal.className = 'xr-claim-modal';
        modal.innerHTML = buildLinkModalHtml(sourceClaim, candidates);
        document.body.appendChild(modal);

        const $ = (sel) => modal.querySelector(sel);
        const close = () => {
            document.removeEventListener('keydown', escHandler);
            if (modal.parentNode) modal.parentNode.removeChild(modal);
            resolve(null);
        };
        function escHandler(ev) { if (ev.key === 'Escape') close(); }
        document.addEventListener('keydown', escHandler);
        $('.xr-claim-modal__close').addEventListener('click', close);
        $('.xr-claim-modal__backdrop').addEventListener('click', close);
        modal.querySelector('[data-action="cancel"]').addEventListener('click', close);

        // Search across all candidates — tokenized (every word must
        // match, any order) over text + quote + speaker + url, same
        // matcher as the truth modals' pickers.
        const search = $('.xr-link-modal__search');
        if (search) {
            search.addEventListener('input', () => {
                modal.querySelectorAll('.xr-link-modal__target').forEach((btn) => {
                    btn.hidden = !matchesCandidateQuery(btn.dataset.hay, search.value);
                });
            });
        }

        // Pick target — selection is the candidate index (refs may be
        // coordinates; claim text never goes into data attributes).
        let target = null;
        modal.querySelectorAll('.xr-link-modal__target').forEach((btn) => {
            btn.addEventListener('click', () => {
                modal.querySelectorAll('.xr-link-modal__target').forEach((b) =>
                    b.classList.remove('xr-link-modal__target--active'));
                btn.classList.add('xr-link-modal__target--active');
                target = candidates[Number(btn.dataset.idx)] || null;
                // Auto-scroll so the user sees the relationship picker below.
                const relRow = $('.xr-link-modal__rel-row');
                if (relRow) relRow.scrollIntoView({ block: 'center', behavior: 'smooth' });
            });
        });

        // Pick relationship — contradicts is the Phase 11 core, so it
        // leads the enum and is the default.
        let rel = EVIDENCE_RELATIONSHIPS[0];
        modal.querySelectorAll('.xr-link-modal__rel-btn').forEach((btn) => {
            if (btn.dataset.rel === rel) btn.classList.add('xr-link-modal__rel-btn--active');
            btn.addEventListener('click', () => {
                modal.querySelectorAll('.xr-link-modal__rel-btn').forEach((b) =>
                    b.classList.remove('xr-link-modal__rel-btn--active'));
                btn.classList.add('xr-link-modal__rel-btn--active');
                rel = btn.dataset.rel;
                // Attestation metadata rides supports links only (15.2).
                const attest = $('.xr-link-modal__attest');
                if (attest) attest.hidden = rel !== 'supports';
                showRelHelp();
            });
        });
        { const attest = $('.xr-link-modal__attest'); if (attest) attest.hidden = rel !== 'supports'; }
        // Claim dependency D.3 — the authoring test, shown only while the
        // picked relationship carries one (depends-on), before Save.
        function showRelHelp() {
            const help = $('.xr-link-modal__rel-help');
            if (!help) return;
            const text = RELATIONSHIP_HELP[rel] || '';
            help.textContent = text;
            help.hidden = !text;
        }
        showRelHelp();

        modal.querySelector('[data-action="save"]').addEventListener('click', async () => {
            if (!target) {
                showModalError(modal, 'Pick a target claim first.');
                return;
            }
            try {
                // Attestation attaches only when the user asserts an
                // origin — the linker validates the rest (tier, etc.).
                const originKey = rel === 'supports' ? $('.xr-link-modal__attest-origin').value.trim() : '';
                const attestation = originKey ? {
                    tier:              $('.xr-link-modal__attest-tier').value || null,
                    origin_key:        originKey,
                    independence_note: $('.xr-link-modal__attest-indep').value.trim()
                } : undefined;
                const link = await EvidenceLinker.create({
                    source_claim_id: sourceClaim.id,
                    target_claim_id: target.ref,
                    relationship:    rel,
                    attestation,
                    note:            $('.xr-link-modal__note').value.trim(),
                    // Foreign endpoints carry their snapshot so the link
                    // renders/exports without a relay round-trip; local
                    // ones auto-fill from the registry.
                    target_snapshot: target.origin === 'local' ? null : {
                        url: target.url, url_raw: target.url_raw || target.url, text: target.text,
                        author_pubkey: target.author_pubkey || null
                    }
                });
                document.removeEventListener('keydown', escHandler);
                if (modal.parentNode) modal.parentNode.removeChild(modal);
                resolve(link);
            } catch (err) {
                showModalError(modal, err.message || String(err));
            }
        });
    });
}

/**
 * Cross-source link candidates (Phase 11.4): every locally captured
 * claim across ALL articles, plus assessed-foreign claims (their
 * coordinate + url/text snapshots live in claim_assessments), plus
 * foreign claims from the most recent others'-claims render. Deduped
 * by canonical ref; the source claim is excluded under any
 * representation.
 */
async function collectLinkCandidates(sourceId) {
    // Shared pool (claim-candidates.js) + this reader session's
    // last-seen network claims as the injected extra.
    return await collectClaimCandidates({
        exclude: [sourceId],
        extra: lastSeenForeignClaims().map((f) => ({
            ref: f.coord, text: f.text, url: f.url, origin: 'network'
        }))
    });
}

function buildLinkModalHtml(sourceClaim, candidates) {
    const srcType = CLAIM_TYPE_ICONS[sourceClaim.type] || '📋';

    const host = (u) => { try { return new URL(u).host; } catch { return u || ''; } };
    const ORIGIN_ICONS = { local: '📋', assessed: '⚖', network: '🌐' };
    const candidateHtml = candidates.length === 0
        ? `<div class="xr-claim-modal__picker-empty">No other captured claims yet. Capture or assess a second claim first, then come back to link them.</div>`
        : candidates.map((c, idx) => `
            <button type="button" class="xr-link-modal__target" data-idx="${idx}"
                    data-hay="${escapeHtml(candidateHay(c))}">
              <span class="xr-link-modal__target-type" title="${escapeHtml(c.origin)}">${ORIGIN_ICONS[c.origin] || '📋'}</span>
              <span class="xr-link-modal__target-text">${escapeHtml(c.text)}</span>
              <span class="xr-link-modal__target-host">${escapeHtml(host(c.url))}</span>
            </button>`).join('');

    const relHtml = EVIDENCE_RELATIONSHIPS.map((r) => `
      <button type="button" class="xr-link-modal__rel-btn" data-rel="${r}">
        ${EVIDENCE_RELATIONSHIP_ICONS[r]} ${escapeHtml(EVIDENCE_RELATIONSHIP_LABELS[r])}
      </button>
    `).join('');

    return `
      <div class="xr-claim-modal__backdrop"></div>
      <div class="xr-claim-modal__card xr-link-modal__card">
        <header class="xr-claim-modal__head">
          <h2 class="xr-claim-modal__title">Link evidence</h2>
          <button type="button" class="xr-claim-modal__close" aria-label="Cancel">✕</button>
        </header>

        <div class="xr-claim-modal__body">
          <div class="xr-claim-modal__err" hidden></div>

          <div class="xr-claim-modal__field">
            <span class="xr-claim-modal__label">From this claim</span>
            <div class="xr-link-modal__source">
              <span class="xr-link-modal__target-type">${srcType}</span>
              <span class="xr-link-modal__target-text">${escapeHtml(sourceClaim.text)}</span>
            </div>
          </div>

          <div class="xr-claim-modal__field">
            <span class="xr-claim-modal__label">To target claim <em>(across all captures — 📋 local · ⚖ assessed foreign · 🌐 seen on relays)</em></span>
            <input type="search" class="xr-link-modal__search" placeholder="Search claims…" spellcheck="false" />
            <div class="xr-link-modal__target-list">${candidateHtml}</div>
          </div>

          <div class="xr-claim-modal__field xr-link-modal__rel-row">
            <span class="xr-claim-modal__label">Relationship</span>
            <div class="xr-link-modal__rels">${relHtml}</div>
            <div class="xr-link-modal__rel-help" hidden></div>
          </div>

          <div class="xr-claim-modal__field xr-link-modal__attest" hidden>
            <span class="xr-claim-modal__label">Attestation <em>(optional, supports-only — marks the source claim as an
              attesting artifact; §3.2: two outlets on one wire are ONE source)</em></span>
            <div class="xr-link-modal__attest-row">
              <select class="xr-link-modal__attest-tier">
                <option value="">tier —</option>
                ${EVIDENCE_TIERS.map((t) => `<option value="${t}">${escapeHtml(EVIDENCE_TIER_LABELS[t])}</option>`).join('')}
              </select>
              <input type="text" class="xr-link-modal__attest-origin" spellcheck="false"
                     placeholder="origin key — the upstream this traces to (e.g. ap-wire)" />
            </div>
            <input type="text" class="xr-link-modal__attest-indep" spellcheck="false"
                   placeholder="independence note — WHY this origin is independent of the others (demonstrated, not assumed)" />
          </div>

          <label class="xr-claim-modal__field">
            <span class="xr-claim-modal__label">Note <em>(optional — stored with the link)</em></span>
            <textarea class="xr-link-modal__note" rows="2"
                      placeholder="Why does this link hold?"></textarea>
          </label>
        </div>

        <footer class="xr-claim-modal__foot">
          <button type="button" class="xr-claim-modal__btn xr-claim-modal__btn--ghost" data-action="cancel">Cancel</button>
          <button type="button" class="xr-claim-modal__btn xr-claim-modal__btn--primary" data-action="save">Save link</button>
        </footer>
      </div>
    `;
}

// ------------------------------------------------------------------
// Claims bar — below the article body
// ------------------------------------------------------------------

export const DEFAULT_CLAIMS_LIMIT = 50;
export const MAX_CLAIM_MARKS = 200;

/**
 * Render the list of claims attached to the current article. Returns
 * the HTML string for an outer element that the reader replaces
 * wholesale on re-render.
 *
 * Fetches every shared registry (`entities`, `evidence_links`,
 * `assessments`, `adjudications`, and if needed `article_claims`)
 * ONCE up front so articles with 200+ claims never fire an N+1 storm
 * of concurrent `chrome.storage.local` reads and `JSON.parse()` calls.
 */
export async function renderClaimsBar(claims, { limit = DEFAULT_CLAIMS_LIMIT } = {}) {
    if (!claims || claims.length === 0) {
        return `
          <section class="xr-claims" id="xr-claims">
            <header class="xr-claims__head">
              <h2 class="xr-claims__title">Claims</h2>
            </header>
            <div class="xr-claims__empty">No claims on this article yet. Select text in the body and pick “Add as claim”.</div>
          </section>`;
    }

    const [assessMap, adjudicationMap, canon, entitiesById, allLinks, corrections] = await Promise.all([
        assessmentsByCanonicalRef(),
        adjudicationsByClaimId(),
        makeClaimRefCanonicalizer(),
        EntityModel.getAll().catch(() => ({})),
        EvidenceLinker.getAll().catch(() => ({})),
        Storage.get('claim_corrections', {})
    ]);

    const claimsById = new Map();
    for (const c of claims) if (c && c.id) claimsById.set(c.id, c);

    // Index all links by canonical endpoint ONCE in memory.
    const linksByClaim = new Map();
    for (const l of Object.values(allLinks || {})) {
        if (!l) continue;
        const src = canon(l.source_claim_id);
        const tgt = canon(l.target_claim_id);
        if (claimsById.has(src)) {
            let arr = linksByClaim.get(src);
            if (!arr) { arr = []; linksByClaim.set(src, arr); }
            arr.push(l);
        }
        if (tgt !== src && claimsById.has(tgt)) {
            let arr = linksByClaim.get(tgt);
            if (!arr) { arr = []; linksByClaim.set(tgt, arr); }
            arr.push(l);
        }
    }
    for (const arr of linksByClaim.values()) {
        arr.sort((a, b) => (a.created || 0) - (b.created || 0));
    }

    const cap = (Number.isFinite(limit) && limit > 0) ? limit : claims.length;
    const visible = claims.length > cap ? claims.slice(0, cap) : claims;
    const remaining = claims.length - visible.length;

    // Only read the full `article_claims` store if a visible link
    // actually points to a cross-article local claim.
    let needExternalClaims = false;
    for (const c of visible) {
        const links = linksByClaim.get(c.id);
        if (!links) continue;
        for (const l of links) {
            const otherRef = canon(l.source_claim_id) === c.id ? l.target_claim_id : l.source_claim_id;
            const otherCanon = canon(otherRef);
            if (!claimsById.has(otherCanon) && isLocalClaimId(otherCanon)) {
                needExternalClaims = true;
                break;
            }
        }
        if (needExternalClaims) break;
    }
    const allClaimsMap = needExternalClaims ? await ClaimModel.getAll().catch(() => ({})) : null;

    const suggestedBy = c => /^nostr:([a-f0-9]{64})$/i.exec(c.suggested_by)?.[1];
    const contributor = await authorDirectory(visible.map(suggestedBy));
    const rows = visible.map((c) => {
        const from = suggestedBy(c);
        const attribution = from
            ? `<div class="xr-claims__triple">From ${authorChip(contributor(from))} · Excluded from your publications</div>`
            : '';
        const about = describePartySync(c.about, '', entitiesById);
        const note = corrections?.[c.id];
        const correction = note?.correctsClaimId === c.id && note.source_url === c.source_url &&
            note.article_hash === c.article_hash && note.quote === c.quote && c.about?.includes(note.entityId)
            ? `<div class="xr-claims__triple"><strong>Local correction</strong> · ${escapeHtml(note.text)}</div>` : '';
        const source = describeSourceSync(c.source, entitiesById);
        const links = linksByClaim.get(c.id) || [];
        const assessment = assessMap.get(c.id) || null;
        const adjudication = adjudicationMap.get(c.id) || null;
        const key = c.is_key
            ? `<span class="xr-claims__crux" title="Key claim — central to the piece">⭐ key</span>`
            : '';
        const aboutLine = about
            ? `<div class="xr-claims__triple">About <em>${escapeHtml(about)}</em></div>`
            : '';
        const claimQuoteText = String(c.quote || exactFromAnchor(c.anchor) || '').trim();
        const sourceLine = (source && !claimQuoteText)
            ? `<div class="xr-claims__claimant">Per <em>${escapeHtml(source)}</em></div>`
            : '';
        const pubDot = c.publishedAt
            ? `<span class="xr-claims__pub" title="Published ${new Date(c.publishedAt * 1000).toLocaleString()}">🌐</span>`
            : '';
        const warn = links.some((l) => l.relationship === 'contradicts')
            ? `<span class="xr-claims__warn" title="In a contradiction — see the linked claim below">⚠</span>`
            : '';
        const linksBlock = links.length > 0
            ? `<div class="xr-claims__links">${
                links.map((l) => {
                    const symmetric  = l.relationship === 'contradicts' || l.relationship === 'duplicates';
                    const isOutgoing = canon(l.source_claim_id) === c.id;
                    const otherRef   = isOutgoing ? l.target_claim_id : l.source_claim_id;
                    const otherSnap  = isOutgoing ? l.target_snapshot : l.source_snapshot;
                    const otherCanon = canon(otherRef);
                    let otherText = '', otherUrl = '';
                    const onArticle = claimsById.get(otherCanon);
                    if (onArticle) { otherText = onArticle.text; otherUrl = onArticle.source_url; }
                    else if (allClaimsMap && allClaimsMap[otherCanon]) {
                        otherText = allClaimsMap[otherCanon].text;
                        otherUrl = allClaimsMap[otherCanon].source_url;
                    }
                    if (!otherText && otherSnap) { otherText = otherSnap.text || ''; otherUrl = otherSnap.url || ''; }
                    const otherLabel = otherText
                        ? escapeHtml(otherText.slice(0, 80))
                        : escapeHtml(`(claim ${String(otherRef).slice(0, 18)}…)`);
                    const hostPill = (otherUrl && otherUrl !== c.source_url)
                        ? `<span class="xr-claims__link-host" title="${escapeHtml(otherUrl)}">${escapeHtml(hostOf(otherUrl))}</span>`
                        : '';
                    const arrow      = symmetric ? '↔' : (isOutgoing ? '→' : '←');
                    const relIcon    = EVIDENCE_RELATIONSHIP_ICONS[l.relationship] || '◇';
                    const relLabel   = EVIDENCE_RELATIONSHIP_LABELS[l.relationship] || l.relationship;
                    const linkPub    = l.publishedAt ? ' 🌐' : '';
                    const noteLine   = l.note ? `<span class="xr-claims__link-note"> — ${escapeHtml(l.note)}</span>` : '';
                    return `<div class="xr-claims__link${l.relationship === 'contradicts' ? ' xr-claims__link--warn' : ''}" data-link-id="${escapeHtml(l.id)}">
                              <span class="xr-claims__link-rel">${relIcon} ${escapeHtml(relLabel)}${linkPub}</span>
                              <span class="xr-claims__link-arrow">${arrow}</span>
                              <span class="xr-claims__link-other">${otherLabel}</span>
                              ${hostPill}
                              ${noteLine}
                              <button type="button" class="xr-claims__link-del" data-link-id="${escapeHtml(l.id)}" title="Remove this link">✕</button>
                            </div>`;
                }).join('')
              }</div>`
            : '';
        const quoteText = claimQuoteText;
        const pdfPage = pageFromAnchor(c.anchor);
        const quoteLine = quoteText
            ? `<blockquote class="xr-claims__quote" data-action="locate"
                   title="Show this passage in the article">${
                   source ? `<span class="xr-claims__speaker">${escapeHtml(source)}</span> — ` : ''
               }“${
                   escapeHtml(quoteText.length > 240 ? quoteText.slice(0, 239) + '…' : quoteText)
               }”${pdfPage ? ` <span class="xr-claims__page" title="PDF page">p. ${pdfPage}</span>` : ''}</blockquote>`
            : '';
        return `
          <article class="xr-claims__item ${c.is_key ? 'xr-claims__item--crux' : ''}" data-id="${escapeHtml(c.id)}">
            <div class="xr-claims__row-top">
              ${key}
              ${warn}
              ${pubDot}
              <div class="xr-claims__row-actions">
                <button type="button" class="xr-claims__btn" data-action="assess" title="${assessment ? 'Edit your assessment' : 'Assess this claim'}">${assessment ? '⚖✓' : '⚖'}</button>
                <button type="button" class="xr-claims__btn" data-action="adjudicate" title="${adjudication ? 'Adjudicate — propositions exist on this claim' : 'Adjudicate this claim (atomize + rule)'}">${adjudication ? '🏛✓' : '🏛'}</button>
                <button type="button" class="xr-claims__btn" data-action="link" title="Link to another claim">🔗</button>
                <button type="button" class="xr-claims__btn" data-action="edit" title="Edit claim">✎</button>
                <button type="button" class="xr-claims__btn xr-claims__btn--danger" data-action="delete" title="Delete claim">🗑</button>
              </div>
            </div>
            <div class="xr-claims__text" data-action="locate" title="Show this claim's passage in the article">${escapeHtml(c.text)}</div>
            ${correction}
            ${quoteLine}
            ${renderAssessmentBadges(assessment, globalThis.document)}
            ${adjudication ? renderAdjudicationBadges(adjudication.propositions, adjudication.activeVerdictByPropId, globalThis.document) : ''}
            ${attribution}
            ${aboutLine}
            ${sourceLine}
            ${linksBlock}
          </article>`;
    });

    const moreBlock = remaining > 0
        ? `<div class="xr-claims__more" style="display:flex;gap:8px;margin-top:10px;flex-wrap:wrap;">
             <button type="button" class="xr-claims__others-btn" data-action="show-more-claims" data-next-limit="${visible.length + 50}">
               Show ${Math.min(50, remaining)} more (${remaining} remaining)
             </button>
             <button type="button" class="xr-claims__others-btn" data-action="show-all-claims">
               Show all ${claims.length}
             </button>
           </div>`
        : '';

    return `
      <section class="xr-claims" id="xr-claims">
        <header class="xr-claims__head">
          <h2 class="xr-claims__title">Claims <span class="xr-claims__count">${claims.length}</span></h2>
          <button type="button" class="xr-claims__others-btn" id="xr-claims-others"
                  title="Fetch kind-30040 events for this article from the configured relays">
            🌐 Others' claims
          </button>
          <button type="button" class="xr-claims__others-btn" id="xr-claims-integrity"
                  title="Adjudicate a words-vs-deeds match from your stated/enacted propositions">
            🤝 Integrity…
          </button>
        </header>
        <div class="xr-claims__list">${rows.join('')}</div>
        ${moreBlock}
      </section>`;
}

function describeEntitySync(id, entitiesById) {
    const e = entitiesById && entitiesById[id];
    if (!e) return '(missing entity)';
    return `${ENTITY_ICONS[e.type] || '🔷'} ${e.name}`;
}

function describePartySync(entityIds, freetext, entitiesById) {
    if (Array.isArray(entityIds) && entityIds.length > 0) {
        return entityIds.map((id) => describeEntitySync(id, entitiesById)).filter(Boolean).join(', ');
    }
    return freetext || '';
}

function describeSourceSync(source, entitiesById) {
    if (!source) return '';
    if (/^entity_/.test(source)) return describeEntitySync(source, entitiesById);
    return String(source);
}

// ------------------------------------------------------------------
// Others' claims — relay query + modal render (Phase 5 C5)
// ------------------------------------------------------------------

/**
 * Render a modal populated by a kind-30040 relay query filtered by
 * the article URL. Two-state UI:
 *
 *   loading  — skeleton with a spinner + "Querying N relays…"
 *   result   — one card per distinct event, grouped by author npub.
 *
 * Kind-30040 events include the full structured tag set produced by
 * `event-builder.buildClaimEvent` — we reuse that tag vocabulary to
 * reconstruct the display (claim-text, claim-type, crux, confidence,
 * attribution, subject, object, predicate, claimant, claim-ref on
 * evidence links).
 *
 * @param {{ url: string, relays: string[] }} opts
 */
export function openOthersClaimsModal({ url, relays }) {
    return new Promise((resolve) => {
        const modal = document.createElement('div');
        modal.className = 'xr-claim-modal';
        modal.innerHTML = `
          <div class="xr-claim-modal__backdrop"></div>
          <div class="xr-claim-modal__card xr-others-modal__card">
            <header class="xr-claim-modal__head">
              <h2 class="xr-claim-modal__title">Others' claims on this article</h2>
              <button type="button" class="xr-claim-modal__close" aria-label="Close">✕</button>
            </header>
            <div class="xr-claim-modal__body">
              <div class="xr-others-modal__url">
                <span class="xr-claim-modal__label">URL</span>
                <code>${escapeHtml(url)}</code>
              </div>
              <div class="xr-others-modal__body" id="xr-others-body">
                <div class="xr-others-modal__loading">
                  <span class="xr-others-modal__spinner"></span>
                  Querying ${relays.length} relay${relays.length === 1 ? '' : 's'}…
                </div>
              </div>
            </div>
            <footer class="xr-claim-modal__foot">
              <button type="button" class="xr-claim-modal__btn xr-claim-modal__btn--ghost" data-action="close">Close</button>
            </footer>
          </div>
        `;
        document.body.appendChild(modal);

        let anyAssessed = false;
        let childOpen = false;
        const close = () => {
            document.removeEventListener('keydown', esc);
            if (modal.parentNode) modal.parentNode.removeChild(modal);
            // Tell the caller whether any judgment changed, so the
            // claims bar can refresh its badges (a "foreign" claim can
            // be one of ours seen from the network).
            resolve(anyAssessed ? { assessed: true } : null);
        };
        function esc(ev) { if (ev.key === 'Escape' && !childOpen) close(); }
        document.addEventListener('keydown', esc);
        modal.querySelector('.xr-claim-modal__close').addEventListener('click', close);
        modal.querySelector('.xr-claim-modal__backdrop').addEventListener('click', close);
        modal.querySelector('[data-action="close"]').addEventListener('click', close);

        const body = modal.querySelector('#xr-others-body');

        // Render + wire the foreign-claim cards (re-run after each
        // assessment so badges update in place).
        const paint = async (events, byRelay, partialFailure = false) => {
            const importUrl = isImportedDocumentUrl(url) ? url : '';
            const refs = [];
            body.innerHTML = await renderOthersClaims(events, byRelay, { partialFailure, importUrl, refs });
            foreignClaimRefs = refs;
            body.querySelectorAll('[data-action="assess-foreign"]').forEach((btn) => {
                btn.addEventListener('click', async () => {
                    const ref = refs[Number(btn.dataset.fidx)];
                    if (!ref) return;
                    childOpen = true;
                    if (modal.style) modal.style.display = 'none';
                    let result = null;
                    try {
                        result = await openAssessModal({ doc: document,
                            claimRef: { coord: ref.coord, url: ref.url, text: ref.text, event_id: ref.event_id, about_pubkeys: ref.about_pubkeys },
                            claimText: ref.text
                            // no anchorContext: the article DOM isn't this page's
                        });
                    } finally {
                        childOpen = false;
                        if (modal.style) modal.style.display = '';
                    }
                    if (result) {
                        anyAssessed = true;
                        await paint(events, byRelay, partialFailure);
                    }
                });
            });
        };

        // Kick off `#r` + NIP-73 `#i` queries via the SW — it owns the relay pool.
        const filters = buildClaimLookupFilters(url, { limit: 200 });
        if (filters.length === 0) {
            body.innerHTML = `<div class="xr-others-modal__empty xr-others-modal__empty--err">Query failed: ${escapeHtml(url ? 'invalid url' : 'missing url')}</div>`;
            return;
        }
        const queryOne = (filter) => new Promise((resolveQuery) => {
            try {
                chrome.runtime.sendMessage({
                    type: 'xray:relay:query',
                    relays,
                    filter,
                    timeoutMs: 6000
                }, (resp) => {
                    const lastErr = chrome.runtime && chrome.runtime.lastError;
                    if (lastErr) resolveQuery({ ok: false, error: lastErr.message || String(lastErr) });
                    else resolveQuery(resp || { ok: false, error: 'no response from service worker' });
                });
            } catch (err) {
                resolveQuery({ ok: false, error: (err && err.message) || String(err) });
            }
        });
        Promise.all(filters.map(queryOne)).then((responses) => {
            const merged = mergeRelayQueryResponses(responses);
            if (merged.allUnreachable) {
                body.innerHTML = `<div class="xr-others-modal__empty xr-others-modal__empty--err">Query failed: ${escapeHtml(merged.error || 'no response from service worker')}</div>`;
                return;
            }
            const pageClaims = filterClaimsForPage(merged.events, url);
            paint(pageClaims, merged.byRelay, merged.partialFailure).catch((err) => {
                body.innerHTML = `<div class="xr-others-modal__empty xr-others-modal__empty--err">Render failed: ${escapeHtml(err.message || String(err))}</div>`;
            });
        }).catch((err) => {
            body.innerHTML = `<div class="xr-others-modal__empty xr-others-modal__empty--err">Query failed: ${escapeHtml((err && err.message) || String(err))}</div>`;
        });
    });
}

/**
 * Group kind-30040 events by author pubkey, parse tags into
 * display-ready rows, and render cards. Async since 11.3: fetches the
 * canonical-keyed assessment map so already-judged foreign claims
 * render their badges.
 */
async function renderOthersClaims(events, byRelay, { partialFailure, importUrl, refs }) {
    const [assessMap, canon, author] = await Promise.all([
        assessmentsByCanonicalRef(),
        makeClaimRefCanonicalizer(),
        authorDirectory((events || []).map(ev => ev.pubkey))
    ]);
    const relayCount = Object.keys(byRelay || {}).length;
    const eventCount = (events || []).length;
    const partialCue = partialFailure ? ' <span class="xr-others-modal__partial">(partial — some queries failed)</span>' : '';

    // Summary strip: how many events came from how many relays.
    const summary = `<div class="xr-others-modal__summary">
      ${eventCount} claim${eventCount === 1 ? '' : 's'} across ${relayCount} relay${relayCount === 1 ? '' : 's'}.${partialCue}
      ${Object.entries(byRelay || {}).map(([url, s]) => {
        const dot = s.received > 0 ? '🟢' : ((!s.failed && s.eose) ? '⚪' : '🔴');
        return `<span class="xr-others-modal__relay" title="${escapeHtml(url)} — ${s.received} event deliver${s.received === 1 ? 'y' : 'ies'}">${dot} ${escapeHtml(url.replace(/^wss?:\/\//, ''))}</span>`;
      }).join('')}
    </div>`;

    if (eventCount === 0) {
        if (partialFailure) return summary + `<div class="xr-others-modal__empty">No claims returned so far. Some queries did not finish. Try again to check for more claims.</div>`;
        return summary + `<div class="xr-others-modal__empty">No kind-30040 events for this URL on the queried relays — you may be first, or the piece hasn't been tagged yet.</div>`;
    }

    // Group by pubkey so one author's batch of claims renders together.
    const byAuthor = new Map();
    for (const ev of events) {
        if (!byAuthor.has(ev.pubkey)) byAuthor.set(ev.pubkey, []);
        byAuthor.get(ev.pubkey).push(ev);
    }

    const authorCards = [...byAuthor.entries()].map(([pubkey, evs]) => {
        evs.sort((a, b) => (b.created_at || 0) - (a.created_at || 0));
        const claims = evs.map((ev) => renderForeignClaim(ev, assessMap, canon, importUrl, refs)).join('');
        return `
          <section class="xr-others-modal__author">
            <header class="xr-others-modal__author-head">
              <span class="xr-others-modal__author-pub">👤 ${authorChip(author(pubkey))}</span>
              <span class="xr-others-modal__author-count">${evs.length} claim${evs.length === 1 ? '' : 's'}</span>
            </header>
            ${claims}
          </section>`;
    }).join('');

    return summary + authorCards;
}

// Foreign claims rendered by the most recent others'-claims query, as
// assessable refs: { coord, url, text }. Module state so the assess
// wiring (and 11.4's link-candidate search) can reach them without
// stuffing claim text into data attributes.
let foreignClaimRefs = [];

/** Foreign claims seen in the most recent others'-claims render. */
export function lastSeenForeignClaims() {
    return [...foreignClaimRefs];
}

// Render one foreign (others') kind-30040. Dual-read: understands both the
// thin vocabulary (Phase 10.2 — content=text, `entity …about`, `source`,
// `key`) and the legacy one (`claim-text`, `subject`/`object`, `claimant`,
// `crux`) so claims published before the redesign still display.
// Phase 11.3: each row carries an Assess action + any existing
// assessment's badges (matched by the event's coordinate — which
// collapses to the local id when the claim is actually ours).
function renderForeignClaim(event, assessMap, canon, importUrl, refs) {
    const tags = event.tags || [];
    const firstOf = (name) => {
        const t = tags.find((x) => x[0] === name);
        return t ? t[1] : '';
    };
    // `entity` name tags carry their role in slot 2 ('about'); fall back to
    // the legacy subject/object tags.
    const entityNames = (role) => tags.filter((x) => x[0] === 'entity' && x[2] === role).map((x) => x[1]);

    // Text: thin events put it in content; legacy used a claim-text tag.
    const text    = firstOf('claim-text') || (event.content || '');
    const isKey   = firstOf('key') === 'true' || firstOf('crux') === 'true';
    const about   = entityNames('about');
    if (about.length === 0) {                       // legacy fallback
        for (const n of [...tagVals(tags, 'subject'), ...tagVals(tags, 'object')]) about.push(n);
    }
    const source  = firstOf('source') || firstOf('claimant');
    const when    = event.created_at ? new Date(event.created_at * 1000).toLocaleDateString() : '';

    const keyLine    = isKey ? `<span class="xr-claims__crux">⭐ key</span>` : '';
    const aboutLine  = about.length ? `<div class="xr-claims__triple">About <em>${escapeHtml(about.join(', '))}</em></div>` : '';
    const sourceLine = source    ? `<div class="xr-claims__claimant">Per <em>${escapeHtml(source)}</em></div>` : '';

    // Assessability needs a coordinate (d + author pubkey) and the
    // url/text snapshots the assessment record stores.
    const dTag = firstOf('d');
    // filterClaimsForPage already verified the literal first r for this import.
    const url = importUrl || resolveEventWebIdentity(event).primaryUrl;
    let assessBlock = '';
    let badges = '';
    if (dTag && event.pubkey && text && url) {
        const coord = `30040:${event.pubkey}:${dTag}`;
        const aboutPubkeys = tags.filter((t) => t[0] === 'p' && t[3] === 'about').map((t) => t[1]);
        const idx = refs.push({ coord, url, text, event_id: event.id || null, about_pubkeys: aboutPubkeys }) - 1;
        const existing = assessMap && canon ? assessMap.get(canon(coord)) : null;
        badges = renderAssessmentBadges(existing, globalThis.document);
        assessBlock = `<button type="button" class="xr-claims__btn" data-action="assess-foreign" data-fidx="${idx}"
                          title="${existing ? 'Edit your assessment' : 'Assess this claim'}">${existing ? '⚖✓' : '⚖'}</button>`;
    }

    return `
      <article class="xr-claims__item ${isKey ? 'xr-claims__item--crux' : ''}">
        <div class="xr-claims__row-top">
          ${keyLine}
          <span class="xr-others-modal__when">${escapeHtml(when)}</span>
          <div class="xr-claims__row-actions">${assessBlock}</div>
        </div>
        <div class="xr-claims__text">${escapeHtml(text)}</div>
        ${badges}
        ${aboutLine}
        ${sourceLine}
      </article>`;
}

function tagVals(tags, name) {
    return tags.filter((x) => x[0] === name).map((x) => x[1]);
}

function hostOf(url) {
    try { return new URL(url).host; } catch { return String(url || ''); }
}

// ------------------------------------------------------------------
// Rehydrate visual marks on the article body
// ------------------------------------------------------------------

const BLOCK_TAGS = /^(P|LI|DIV|BLOCKQUOTE|H[1-6]|SECTION|ARTICLE|MAIN|TD|TH|TR|UL|OL|PRE)$/;

function nearestBlock(node, root) {
    let cur = node && node.nodeType === 3 ? node.parentElement : node;
    while (cur && cur !== root) {
        if (BLOCK_TAGS.test(cur.tagName || '')) return cur;
        cur = cur.parentElement;
    }
    return root;
}

function buildClaimTextIndex(container) {
    const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
    const nodes = [];
    const starts = [];
    const ends = [];
    const parts = [];
    const markedFlags = [];
    let pos = 0;
    let node;
    while ((node = walker.nextNode())) {
        const val = node.nodeValue || '';
        const len = val.length;
        nodes.push(node);
        starts.push(pos);
        pos += len;
        ends.push(pos);
        parts.push(val);
        markedFlags.push(!!(node.parentElement && node.parentElement.closest('.xr-claim')));
    }
    return { nodes, starts, ends, markedFlags, fullText: parts.join('') };
}

function findSegmentAt(starts, ends, offset, inclusiveEnd = false) {
    let lo = 0;
    let hi = starts.length - 1;
    while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (inclusiveEnd) {
            if (offset <= starts[mid]) hi = mid - 1;
            else if (offset > ends[mid]) lo = mid + 1;
            else return mid;
        } else {
            if (offset < starts[mid]) hi = mid - 1;
            else if (offset >= ends[mid]) lo = mid + 1;
            else return mid;
        }
    }
    return -1;
}

/**
 * Single-pass claim mark rehydration: builds ONE text-node offset map
 * over `container` (zero repeated `container.textContent` serializations
 * and zero repeated `TreeWalker` scans), resolves all anchor/quote
 * offsets in pure JS, filters overlaps, and wraps in reverse document
 * order so earlier text nodes stay intact.
 */
export function rehydrateClaimMarks(container, claims) {
    if (!container || !Array.isArray(claims) || claims.length === 0) return;
    const idx = buildClaimTextIndex(container);
    if (!idx.fullText || idx.nodes.length === 0) return;

    const virtualRoot = { textContent: idx.fullText };
    // Build a lazy whitespace-collapsed shadow only if a fallback search needs it.
    let collapsedCache = null;
    const getCollapsed = () => {
        if (collapsedCache) return collapsedCache;
        const normChars = [];
        const rawStarts = [];
        const rawEnds = [];
        let inWs = false;
        const raw = idx.fullText;
        for (let i = 0; i < raw.length; i++) {
            const ch = raw[i];
            if (/\s/.test(ch)) {
                if (inWs) {
                    rawEnds[rawEnds.length - 1] = i + 1;
                } else {
                    normChars.push(' ');
                    rawStarts.push(i);
                    rawEnds.push(i + 1);
                    inWs = true;
                }
            } else {
                normChars.push(ch);
                rawStarts.push(i);
                rawEnds.push(i + 1);
                inWs = false;
            }
        }
        collapsedCache = { text: normChars.join(''), rawStarts, rawEnds };
        return collapsedCache;
    };

    const planned = [];
    const usedRanges = [];
    const overlaps = (s, e) => usedRanges.some(([us, ue]) => s < ue && e > us);

    for (const claim of claims) {
        if (planned.length >= MAX_CLAIM_MARKS) break;
        if (!claim || !claim.text) continue;
        let textStart = -1;
        let textEnd = -1;

        if (Array.isArray(claim.anchor) && claim.anchor.length > 0) {
            const textOnly = claim.anchor.every((s) => !s || s.type === 'TextQuoteSelector' || s.type === 'TextPositionSelector' || s.type === 'FragmentSelector');
            const resolved = resolveSelectors(claim.anchor, textOnly ? virtualRoot : container);
            if (resolved && resolved.range && Number.isFinite(resolved.range.textStart) && Number.isFinite(resolved.range.textEnd)) {
                textStart = resolved.range.textStart;
                textEnd = resolved.range.textEnd;
            }
        }

        if (textStart < 0 || textEnd <= textStart) {
            const needle = String(claim.quote || claim.text || '').trim();
            if (!needle) continue;
            const exactIdx = idx.fullText.indexOf(needle);
            if (exactIdx >= 0) {
                textStart = exactIdx;
                textEnd = exactIdx + needle.length;
            } else {
                const normNeedle = needle.replace(/\s+/g, ' ').trim();
                if (!normNeedle) continue;
                const col = getCollapsed();
                const hit = col.text.indexOf(normNeedle);
                if (hit >= 0) {
                    textStart = col.rawStarts[hit];
                    textEnd = col.rawEnds[hit + normNeedle.length - 1];
                }
            }
        }

        if (textStart < 0 || textEnd <= textStart || textEnd > idx.fullText.length) continue;
        if (overlaps(textStart, textEnd)) continue;

        const startSeg = findSegmentAt(idx.starts, idx.ends, textStart, false);
        const endSeg = findSegmentAt(idx.starts, idx.ends, textEnd, true);
        if (startSeg < 0 || endSeg < 0) continue;

        // Skip spans already inside a claim mark or spanning across separate
        // block elements (wrapping across <p> boundaries in contenteditable
        // splits paragraphs and multiplies DOM nodes).
        let blocked = false;
        for (let s = startSeg; s <= endSeg; s++) {
            if (idx.markedFlags[s]) { blocked = true; break; }
        }
        if (blocked) continue;
        if (startSeg !== endSeg && nearestBlock(idx.nodes[startSeg], container) !== nearestBlock(idx.nodes[endSeg], container)) {
            continue;
        }

        planned.push({
            start: textStart,
            end: textEnd,
            startNode: idx.nodes[startSeg],
            startOff: textStart - idx.starts[startSeg],
            endNode: idx.nodes[endSeg],
            endOff: textEnd - idx.starts[endSeg],
            claim
        });
        usedRanges.push([textStart, textEnd]);
    }

    planned.sort((a, b) => b.start - a.start);
    for (const m of planned) {
        const range = document.createRange();
        try {
            range.setStart(m.startNode, m.startOff);
            range.setEnd(m.endNode, m.endOff);
            wrapRangeWithClaimMark(range, m.claim);
        } catch (_) { /* ignore */ }
    }
}

function wrapRangeWithClaimMark(range, claim) {
    const mark = document.createElement('span');
    mark.className = `xr-claim${claim.is_key ? ' xr-claim--crux' : ''}`;
    mark.setAttribute('data-claim-id', claim.id);
    mark.setAttribute('title', `${claim.is_key ? '⭐ key claim' : 'Claim'}: ${claim.text.slice(0, 180)}`);
    try { range.surroundContents(mark); }
    catch (_) {
        const frag = range.extractContents();
        mark.appendChild(frag);
        range.insertNode(mark);
    }
}

// ------------------------------------------------------------------
// Helpers
// ------------------------------------------------------------------

function escapeHtml(s) {
    return String(s ?? '')
        .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;').replace(/'/g, '&#039;');
}
