// Reader-side text-selection entity tagger — Phase 4 C2 (issue #15).
//
// Flow:
//   1. User selects a span of text in the article body.
//   2. `mouseup` inside the body, if the selection is non-empty and
//      the selection's common ancestor is inside the body, opens the
//      tagger popover anchored near the bottom-right corner of the
//      selection bounding rect.
//   3. Popover shows: an autocomplete search box (pre-filled with the
//      selected text), the top existing-entity matches grouped by
//      type, and a "Create new as …" row of four type-icon buttons
//      that create a brand-new entity (name = the search box value)
//      and tag the selection with it.
//   4. Tagging:
//        - wraps the selected range in
//          `<span class="xr-entity xr-entity--<type>"
//                 data-entity-id data-entity-type>…</span>`
//          so the mark is visible in the reader (and legibly
//          distinguishable by type).
//        - invokes the caller-supplied onTag callback with the
//          `{entity_id, context, type, name}` ref so the reader can
//          push it onto `state.article.entities`.
//
// Escape key or click-outside closes the popover. The popover is a
// plain DOM node appended to document.body, positioned absolutely.

import { mountWikidata } from '../shared/identity/wikidata-picker.js';
import { EntityModel, ENTITY_ICONS } from '../shared/entity-model.js';
import { captureFromRange } from '../shared/metadata/anchor-capture.js';

let popover = null;
let currentSelectionRange = null;
let currentSelectionText  = '';
let onTagCallback         = null;
let onClaimCallback       = null;
let onReferenceCallback   = null;
let onFindingCallback     = null;
let onClassifyCallback    = null;
let taggerRoot            = null;
let popoverEpoch          = 0;

/**
 * Wire the tagger up to a container element (typically the article
 * body). Returns an uninstall function.
 *
 * @param {{
 *   container: HTMLElement,
 *   onTag:      (ref)  => void,
 *   onClaim?:   (info) => void, // the popover's "Add as claim" and
 *                               // "❝ Quote" rows (info.quoteMode)
 *   onReference?: (info) => void, // selected wording and enclosing link
 *   onFinding?: (info) => void, // the popover's "Mark finding" row —
 *                               // the reader opens the finding modal
 *                               // seeded with the selected span
 * }} opts
 */
export function installEntityTagger({ container, onTag, onClaim, onReference, onFinding, onClassifySelection }) {
    if (!container) return () => {};
    onTagCallback = onTag;
    onClaimCallback = onClaim || null;
    onReferenceCallback = onReference || null;
    onFindingCallback = onFinding || null;
    onClassifyCallback = onClassifySelection || null;
    taggerRoot = container;

    const onMouseUp = (ev) => {
        // Small delay so selection state has settled — some browsers
        // clear the selection on mousedown of a subsequent click and
        // the popover itself is a subsequent click.
        setTimeout(() => {
            handleSelection(container, ev);
        }, 0);
    };

    const onKeyDown = (ev) => {
        if (ev.key === 'Escape' && popover) {
            closePopover();
            ev.preventDefault();
        }
    };

    const onDocClick = (ev) => {
        if (!popover) return;
        if (popover.contains(ev.target)) return;    // click inside popover
        if (container.contains(ev.target))  return; // new selection underway
        closePopover();
    };

    container.addEventListener('mouseup', onMouseUp);
    document.addEventListener('keydown', onKeyDown);
    document.addEventListener('mousedown', onDocClick, true);

    return () => {
        container.removeEventListener('mouseup', onMouseUp);
        document.removeEventListener('keydown', onKeyDown);
        document.removeEventListener('mousedown', onDocClick, true);
        closePopover();
    };
}

function handleSelection(container) {
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || sel.rangeCount === 0) {
        // click without a selection — if the popover is still open from
        // a prior selection, leave it alone; closePopover is handled by
        // the outside-click listener.
        return;
    }

    const range = sel.getRangeAt(0);
    // Only fire if the selection is entirely inside the container.
    // `commonAncestorContainer` may be a text node; walk up to an
    // element node for the contains() check.
    const anc = range.commonAncestorContainer.nodeType === 1
        ? range.commonAncestorContainer
        : range.commonAncestorContainer.parentElement;
    if (!anc || !container.contains(anc)) return;

    const text = sel.toString().trim();
    if (!text || text.length > 500) return;   // reject empty or comically long

    currentSelectionRange = range.cloneRange();
    currentSelectionText  = text;

    const rect = range.getBoundingClientRect();
    openPopover({ x: rect.right, y: rect.bottom, initialText: text });
}

// ------------------------------------------------------------------
// Popover DOM
// ------------------------------------------------------------------

function openPopover({ x, y, initialText }) {
    closePopover();

    popover = document.createElement('div');
    popover.className = 'xr-tagger-popover';
    popover.innerHTML = `
      <div class="xr-tagger-popover__head">
        <input type="text" class="xr-tagger-popover__search"
               placeholder="Search or create entity" spellcheck="false"
               value="${escapeHtml(initialText)}" />
        <button type="button" class="xr-tagger-popover__close"
                aria-label="Close" tabindex="-1">×</button>
      </div>
      <div class="xr-tagger-popover__results"></div>
      <div class="xr-tagger-popover__create">
        <span class="xr-tagger-popover__create-label">New as:</span>
        <button type="button" class="xr-tagger-popover__type-btn" data-type="person"
                title="Person">${ENTITY_ICONS.person}</button>
        <button type="button" class="xr-tagger-popover__type-btn" data-type="organization"
                title="Organization">${ENTITY_ICONS.organization}</button>
        <button type="button" class="xr-tagger-popover__type-btn" data-type="place"
                title="Place">${ENTITY_ICONS.place}</button>
        <button type="button" class="xr-tagger-popover__type-btn" data-type="thing"
                title="Thing">${ENTITY_ICONS.thing}</button>
        <button type="button" class="xr-tagger-popover__type-btn" data-type="case"
                title="Case">${ENTITY_ICONS.case}</button>
      </div>
      <div class="xr-tagger-popover__handoff">
        <button type="button" class="xr-tagger-popover__claim-btn" title="Open the claim form with this selection">
          📋 Add as claim
        </button>
        <button type="button" class="xr-tagger-popover__quote-btn" title="Capture this selection as a quote — pick who said it">
          ❝ Quote
        </button>
        ${onReferenceCallback ? `<button type="button" class="xr-tagger-popover__reference-btn" title="Link these words to another saved capture">
          🔗 Link reference
        </button>` : ''}
        <button type="button" class="xr-tagger-popover__finding-btn" title="Name a behavioral maneuver, anchored to this selection">
          🔎 Mark finding
        </button>
      </div>
    `;

    // Position — near the selection's bottom-right, clamped to viewport.
    const POPOVER_WIDTH = 320;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const left = Math.min(Math.max(8, x), vw - POPOVER_WIDTH - 8);
    const top  = Math.max(8, Math.min(y + 6, vh - 460));
    popover.style.left = `${left + window.scrollX}px`;
    popover.style.top  = `${top  + window.scrollY}px`;

    document.body.appendChild(popover);

    const search = popover.querySelector('.xr-tagger-popover__search');
    const results = popover.querySelector('.xr-tagger-popover__results');
    const caseBtn = popover.querySelector('[data-type="case"]');
    const picker = mountWikidata(search, { onChange: () => { caseBtn.disabled = !!picker.value; } });

    search.addEventListener('input', async () => {
        renderResults(results, search.value);
    });

    search.addEventListener('keydown', (ev) => {
        if (ev.key === 'Enter') {
            // Default action: if there's exactly one result, pick it;
            // otherwise create a new person (the most common type).
            const first = results.querySelector('.xr-tagger-popover__result');
            if (first && !picker.value) { first.click(); ev.preventDefault(); return; }
            const personBtn = popover.querySelector('.xr-tagger-popover__type-btn[data-type="person"]');
            personBtn && personBtn.click();
            ev.preventDefault();
        }
    });

    popover.querySelectorAll('.xr-tagger-popover__type-btn').forEach((btn) => {
        btn.addEventListener('click', async () => {
            const type = btn.dataset.type;
            const name = (search.value || '').trim() || currentSelectionText;
            if (!name) return;
            try {
                const entity = await EntityModel.create({ name, type, wikidata: picker.value });
                applyTag(entity);
            } catch (err) {
                // Surface the failure IN the popover — Option C made
                // creation refuse without a local primary, and a
                // console-only error would read as a dead button.
                results.textContent = '';
                const line = document.createElement('div');
                line.className = 'xr-tagger-popover__error';
                line.textContent = 'Create failed: ' + ((err && err.message) || err);
                results.appendChild(line);
            }
        });
    });

    popover.querySelector('.xr-tagger-popover__close')
        .addEventListener('click', closePopover);

    // "Add as claim" / "❝ Quote" handoff — close the popover and invoke
    // the caller-supplied onClaim callback with the selected text +
    // anchor, so the reader can open the claim modal. A quote is the
    // SAME claim record underneath (its `quote` is the verbatim span,
    // its `source` the speaker); quoteMode only reframes the modal with
    // the speaker picker front-and-center.
    const handOffToClaim = (quoteMode) => {
        const text = currentSelectionText;
        // Grab a short surrounding-paragraph context for the claim
        // record — useful for the kind-30040 event body and later
        // rehydration.
        const context = extractParagraphContext(currentSelectionRange);
        // Capture a W3C text-anchor from the *cloned* range (the live
        // selection is cleared just below, so we can't read it after).
        // `anchor` is the selector array; null if capture failed.
        const captured = currentSelectionRange
            ? captureFromRange(currentSelectionRange, taggerRoot)
            : null;
        const anchor = captured ? captured.selectors : null;
        closePopover();
        // Clear selection so the body click doesn't reopen the
        // popover immediately.
        const sel = window.getSelection();
        if (sel) sel.removeAllRanges();
        currentSelectionRange = null;
        currentSelectionText  = '';
        if (typeof onClaimCallback === 'function') {
            onClaimCallback({ text, context, anchor, quoteMode });
        }
    };
    const claimBtn = popover.querySelector('.xr-tagger-popover__claim-btn');
    if (claimBtn) claimBtn.addEventListener('click', () => handOffToClaim(false));
    const quoteBtn = popover.querySelector('.xr-tagger-popover__quote-btn');
    if (quoteBtn) quoteBtn.addEventListener('click', () => handOffToClaim(true));

    popover.querySelector('.xr-tagger-popover__reference-btn')?.addEventListener('click', () => {
        // The entity search has already taken focus. Use the original
        // range, never the edited contents of its search field.
        const node = currentSelectionRange?.commonAncestorContainer;
        const element = node?.nodeType === 1 ? node : node?.parentElement;
        const href = element?.closest('a[href]')?.href || '';
        const text = currentSelectionText;
        closePopover();
        window.getSelection()?.removeAllRanges();
        currentSelectionRange = null;
        currentSelectionText = '';
        onReferenceCallback({ text, href });
    });

    // "Mark finding" handoff — same cloned-range capture as the claim
    // path, handed to the reader so it can open the finding modal with
    // this span as the seed evidence anchor.
    const findingBtn = popover.querySelector('.xr-tagger-popover__finding-btn');
    if (findingBtn) {
        findingBtn.addEventListener('click', () => {
            const text = currentSelectionText;
            const captured = currentSelectionRange
                ? captureFromRange(currentSelectionRange, taggerRoot)
                : null;
            const anchor = captured ? captured.selectors : null;
            closePopover();
            const sel = window.getSelection();
            if (sel) sel.removeAllRanges();
            currentSelectionRange = null;
            currentSelectionText  = '';
            if (typeof onFindingCallback === 'function') {
                onFindingCallback({ text, anchor });
            }
        });
    }

    search.focus();
    search.select();
    // Initial render — seed autocomplete with the pre-filled text.
    renderResults(results, search.value);

    // Slice J.3: non-blocking TypeSafe Jev type + semantic-match hint.
    if (typeof onClassifyCallback === 'function') {
        const epoch = ++popoverEpoch;
        const context = extractParagraphContext(currentSelectionRange);
        Promise.resolve(onClassifyCallback({ text: initialText, context }))
            .then(async (hint) => {
                if (!hint || !popover || epoch !== popoverEpoch) return;
                if (hint.suggestedType) {
                    const btn = popover.querySelector(`.xr-tagger-popover__type-btn[data-type="${hint.suggestedType}"]`);
                    if (btn) {
                        btn.classList.add('xr-tagger-popover__type-btn--suggested');
                        const sub = hint.subtype ? ` · ${hint.subtype}` : '';
                        btn.title = `${btn.title} — suggested by Jev${sub}`;
                    }
                }
                if (Array.isArray(hint.matchedIds) && hint.matchedIds.length > 0 && search.value.trim() === initialText.trim()) {
                    const shown = new Set([...results.querySelectorAll('.xr-tagger-popover__result')].map((b) => b.dataset.id));
                    const extra = [];
                    for (const id of hint.matchedIds) {
                        if (shown.has(id)) continue;
                        const rec = await EntityModel.get(id);
                        if (rec) extra.push(rec);
                    }
                    if (!popover || epoch !== popoverEpoch || extra.length === 0) return;
                    const head = document.createElement('div');
                    head.className = 'xr-tagger-popover__jev-head';
                    head.textContent = '⚡ Possible existing (Jev — review)';
                    results.appendChild(head);
                    for (const e of extra) {
                        const row = document.createElement('button');
                        row.type = 'button';
                        row.className = 'xr-tagger-popover__result';
                        row.dataset.id = e.id;
                        row.innerHTML = `
                          <span class="xr-tagger-popover__result-icon">${ENTITY_ICONS[e.type] || '🔷'}</span>
                          <span class="xr-tagger-popover__result-name">${escapeHtml(e.name)}</span>
                        `;
                        row.addEventListener('click', async () => {
                            const entity = await EntityModel.get(e.id);
                            if (entity) applyTag(entity);
                        });
                        results.appendChild(row);
                    }
                }
            })
            .catch(() => { /* non-blocking hint */ });
    }
}

/**
 * Walk up from the selection's common ancestor to the nearest block
 * element and return its plain-text content, trimmed to a reasonable
 * size. Used as the `context` field on the claim record — gives any
 * downstream consumer (including our own rehydrate path) enough to
 * anchor the claim even if the exact selection text moves.
 */
export function extractParagraphContext(range) {
    if (!range) return '';
    let node = range.commonAncestorContainer;
    if (node.nodeType === 3) node = node.parentElement;
    while (node && !/^(P|LI|BLOCKQUOTE|DIV|ARTICLE|SECTION|MAIN)$/.test(node.tagName || '')) {
        node = node.parentElement;
    }
    if (!node) return '';
    const text = (node.textContent || '').replace(/\s+/g, ' ').trim();
    return text.slice(0, 800);
}

function closePopover() {
    popoverEpoch++;
    if (popover && popover.parentNode) popover.parentNode.removeChild(popover);
    popover = null;
}

async function renderResults(container, query) {
    const matches = await EntityModel.search(query, { limit: 8, activeCasesOnly: true });
    if (matches.length === 0) {
        container.innerHTML = `<div class="xr-tagger-popover__empty">No matching entities — create one below.</div>`;
        return;
    }
    container.innerHTML = matches.map((e) => `
      <button type="button" class="xr-tagger-popover__result" data-id="${escapeAttr(e.id)}">
        <span class="xr-tagger-popover__result-icon">${ENTITY_ICONS[e.type] || '🔷'}</span>
        <span class="xr-tagger-popover__result-name">${escapeHtml(e.name)}</span>
        ${e.canonical_id
            ? '<span class="xr-tagger-popover__result-alias" title="Alias">→</span>'
            : ''}
      </button>
    `).join('');
    container.querySelectorAll('.xr-tagger-popover__result').forEach((btn) => {
        btn.addEventListener('click', async () => {
            const id = btn.dataset.id;
            const entity = await EntityModel.get(id);
            if (entity) applyTag(entity);
        });
    });
}

// ------------------------------------------------------------------
// Apply tag: wrap the stored range, call onTag, close popover
// ------------------------------------------------------------------

function applyTag(entity) {
    if (!currentSelectionRange || !entity) { closePopover(); return; }
    try {
        wrapRangeWithEntityMark(currentSelectionRange, entity);
    } catch (err) {
        // surroundContents throws for selections that cross element
        // boundaries. In that case we skip the visual mark but still
        // fire onTag so the publish flow p-tags the entity — the
        // metadata is more important than the highlight.
        console.warn('[X-Ray Tagger] could not wrap range; tagging without visual mark:', err);
    }
    if (typeof onTagCallback === 'function') {
        onTagCallback({
            entity_id: entity.id,
            type:      entity.type,
            name:      entity.name,
            context:   currentSelectionText
        });
    }
    closePopover();
    // Clear the selection so a subsequent mouseup without re-selection
    // doesn't reopen the popover.
    const sel = window.getSelection();
    if (sel) sel.removeAllRanges();
    currentSelectionRange = null;
    currentSelectionText  = '';
}

/**
 * Wrap the given Range in an entity-mark span.
 *
 * `range.surroundContents()` only works when the range doesn't partially
 * enclose a non-text node. For cross-element selections we fall back to
 * extract + insert.
 */
function wrapRangeWithEntityMark(range, entity) {
    const mark = document.createElement('span');
    mark.className = `xr-entity xr-entity--${entity.type}`;
    mark.setAttribute('data-entity-id',   entity.id);
    mark.setAttribute('data-entity-type', entity.type);
    mark.setAttribute('data-entity-name', entity.name);
    mark.setAttribute('title', `${entity.type}: ${entity.name}`);

    try {
        range.surroundContents(mark);
    } catch (_) {
        const frag = range.extractContents();
        mark.appendChild(frag);
        range.insertNode(mark);
    }
}

// ------------------------------------------------------------------
// Rehydration — apply marks for refs already on state.article.entities
// when the reader re-renders.
// ------------------------------------------------------------------

export const DEFAULT_ENTITIES_LIMIT = 80;
export const MAX_ENTITY_MARKS = 200;

function buildEntityTextIndex(container) {
    const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
    const nodes = [];
    const starts = [];
    const ends = [];
    const parts = [];
    let pos = 0;
    let node;
    while ((node = walker.nextNode())) {
        if (node.parentElement && node.parentElement.closest('.xr-entity')) continue;
        const val = node.nodeValue || '';
        if (!val) continue;
        nodes.push(node);
        starts.push(pos);
        pos += val.length;
        ends.push(pos);
        parts.push(val);
    }
    return { nodes, starts, ends, fullText: parts.join('') };
}

function findSegmentIdx(starts, ends, offset) {
    let lo = 0;
    let hi = starts.length - 1;
    while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (offset < starts[mid]) hi = mid - 1;
        else if (offset >= ends[mid]) lo = mid + 1;
        else return mid;
    }
    return -1;
}

/**
 * Given a container that's just been filled with article HTML and an
 * array of `{entity_id, context, type, name}` refs, find occurrences
 * of each `context` text inside the container and wrap the first
 * unwrapped match in an entity-mark span. Single registry read +
 * single DOM text walk + reverse-order wrapping so large articles with
 * hundreds of tagged entities never thrash storage or layout.
 */
export async function rehydrateEntityMarks(container, entityRefs) {
    if (!container || !Array.isArray(entityRefs) || entityRefs.length === 0) return;
    let entitiesById = {};
    try { entitiesById = (await EntityModel.getAll()) || {}; }
    catch (_) { entitiesById = {}; }

    const idx = buildEntityTextIndex(container);
    if (!idx.fullText || idx.nodes.length === 0) return;

    // Collect non-overlapping single-node matches first, then wrap in
    // reverse offset order so splitting a text node never invalidates
    // earlier node/offset pairs.
    const planned = [];
    const usedRanges = [];
    const overlaps = (s, e) => usedRanges.some(([us, ue]) => s < ue && e > us);

    for (const ref of entityRefs) {
        if (planned.length >= MAX_ENTITY_MARKS) break;
        if (!ref || !ref.context || !ref.entity_id) continue;
        const entity = entitiesById[ref.entity_id];
        if (!entity) continue;
        const needle = String(ref.context);
        let from = 0;
        while (from < idx.fullText.length) {
            const hit = idx.fullText.indexOf(needle, from);
            if (hit < 0) break;
            const end = hit + needle.length;
            if (!overlaps(hit, end)) {
                const segIdx = findSegmentIdx(idx.starts, idx.ends, hit);
                if (segIdx >= 0 && end <= idx.ends[segIdx]) {
                    planned.push({
                        start: hit,
                        end,
                        node: idx.nodes[segIdx],
                        startOff: hit - idx.starts[segIdx],
                        endOff: end - idx.starts[segIdx],
                        entity
                    });
                    usedRanges.push([hit, end]);
                    break;
                }
            }
            from = hit + 1;
        }
    }

    planned.sort((a, b) => b.start - a.start);
    for (const m of planned) {
        const range = document.createRange();
        try {
            range.setStart(m.node, m.startOff);
            range.setEnd(m.node, m.endOff);
            wrapRangeWithEntityMark(range, m.entity);
        } catch (_) { /* ignore */ }
    }
}

// ------------------------------------------------------------------
// Entities bar (the tagged-entities summary — the claims-bar sibling)
// ------------------------------------------------------------------

/**
 * Render the article's tagged entities as a chip row. Resolves the
 * registry ONCE (never N concurrent storage reads) and progressively
 * windows huge lists so 200+ entity articles stay fast on load.
 *
 * @param {Array<object>} entityRefs  state.article.entities
 * @param {{ limit?: number }} [opts]
 * @returns {Promise<string>} section HTML
 */
export async function renderEntitiesBar(entityRefs, { limit = DEFAULT_ENTITIES_LIMIT } = {}) {
    const refs = Array.isArray(entityRefs) ? entityRefs.filter((r) => r && r.entity_id) : [];
    if (refs.length === 0) {
        return `
          <section class="xr-entities" id="xr-entities-bar">
            <header class="xr-entities__head">
              <h2 class="xr-entities__title">Entities</h2>
            </header>
            <div class="xr-entities__empty">No entities tagged on this article yet. Select a name in the body to tag it.</div>
          </section>`;
    }
    let entitiesById = {};
    try { entitiesById = (await EntityModel.getAll()) || {}; }
    catch (_) { entitiesById = {}; }

    const cap = (Number.isFinite(limit) && limit > 0) ? limit : refs.length;
    const visible = refs.length > cap ? refs.slice(0, cap) : refs;
    const remaining = refs.length - visible.length;

    const chips = visible.map((ref) => {
        const entity = entitiesById[ref.entity_id] || null;
        const name = (entity && entity.name) || ref.name || '(unnamed)';
        const type = (entity && entity.type) || ref.type || '';
        const icon = ENTITY_ICONS[type] || '🔷';
        const mention = String(ref.context || '').trim();
        const mentionNote = mention && mention !== name ? ` — mentioned as “${mention}”` : '';
        return `<button type="button" class="xr-entities__chip" data-entity-id="${escapeAttr(ref.entity_id)}"
                    title="${escapeAttr(`${type}: ${name}${mentionNote}. Click to show in the article.`)}">
                  <span class="xr-entities__chip-icon">${icon}</span>
                  <span class="xr-entities__chip-name">${escapeHtml(name)}</span>
                  <span class="xr-entities__chip-type">${escapeHtml(type)}</span>
                </button>`;
    });

    if (remaining > 0) {
        const step = Math.min(100, remaining);
        chips.push(`<button type="button" class="xr-entities__chip xr-entities__more" data-action="show-more-entities" data-next-limit="${visible.length + step}">Show ${step} more (${remaining} left)</button>`);
        chips.push(`<button type="button" class="xr-entities__chip xr-entities__more" data-action="show-all-entities">Show all ${refs.length}</button>`);
    }

    return `
      <section class="xr-entities" id="xr-entities-bar">
        <header class="xr-entities__head">
          <h2 class="xr-entities__title">Entities <span class="xr-entities__count">${refs.length}</span></h2>
        </header>
        <div class="xr-entities__chips">${chips.join('')}</div>
      </section>`;
}

// ------------------------------------------------------------------
// Helpers
// ------------------------------------------------------------------

function escapeHtml(s) {
    return String(s ?? '')
        .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;').replace(/'/g, '&#039;');
}

function escapeAttr(s) {
    return escapeHtml(s);
}
