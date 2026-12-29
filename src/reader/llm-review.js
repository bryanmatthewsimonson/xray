// LLM-assist review panel — Phase 14.5.3
// (docs/PHASE_14_5_LLM_ASSIST_KICKOFF.md).
//
// The human-in-the-loop surface. It takes raw proposals — since UA.3
// derived from the article extract (shared/article-pass.js), plus the
// legacy parked-import and local-drafts producers — groups + validates
// them (llm-proposals), and
// renders a modal grouped by artifact type. For each proposal the user
// can Accept / Edit / Reject:
//
//   - Accept funnels the proposal through the EXISTING capture model
//     (EntityModel / ClaimModel / AssessmentModel / EvidenceLinker /
//     ForensicModel / ForensicBaseline) with provenance
//     `suggested_by: 'llm:<model>'`. The model's create() is the real
//     validation firewall.
//   - Edit toggles a compact inline form over the proposal's editable
//     fields — including the claim quote and finding evidence quotes,
//     so an unlocatable quote can be re-anchored in place. Applying a
//     content edit flips that proposal's provenance to 'user' (honest
//     record-keeping); a quote-only edit keeps 'llm:<model>' — the
//     assertion is still the model's, and the anchor is machine-
//     verified against the article either way.
//   - Reject discards it.
//
// Provenance is grounded (Phase 14.5 hardening): ONE grounding index is
// built over the article text, every quote a proposal stakes provenance
// on is located through it (exact → typography-normalized → guarded
// fuzzy), each row shows how its quotes grounded, and displayed/stored
// quote text is the ARTICLE'S OWN span — the model's rendition is only
// a search key. A claim or finding whose quote cannot be located is
// invalid (rejected-with-reason) until re-anchored.
//
// Nothing here saves without an explicit Accept, and nothing publishes —
// publishing stays behind assessmentPublishing / forensicPublishing.
// Invalid proposals render "rejected-with-reason" and cannot be accepted
// until fixed.

import { EntityModel } from '../shared/entity-model.js';
import { createReviewedClaim } from './claim-lookup.js';
import { AssessmentModel } from '../shared/assessment-model.js';
import { EvidenceLinker } from '../shared/evidence-linker.js';
import { ForensicModel, ForensicBaseline } from '../shared/forensic-model.js';
import { SUGGESTABLE_ENTITY_TYPES } from '../shared/llm-prompts.js';
import { STANCE_VALUES, STANCE_LABELS, PROPOSABLE_RELATIONSHIPS, REVISION_RELATIONSHIPS } from '../shared/assessment-taxonomy.js';
import { ROLES, BASIS_VALUES } from '../shared/forensic-taxonomy.js';
import {
    normalizeProposals, validateProposal, subjectLabelOf, PROPOSAL_ORDER,
    buildEntityInput, buildClaimInput, buildAssessmentInput, buildLinkInput,
    buildFindingInput, buildBaselineInput
} from '../shared/llm-proposals.js';
// UA.2 — the resolution ladder: ranked link-or-create candidates
// (identity rungs pre-select; near-name rungs need the human's pick),
// replacing both the prompt-time vocabulary and the flat token match.
import { rankEntityCandidates, mergeSemanticCandidates, defaultEntityChoice, rungLabel } from '../shared/entity-resolution.js';
import { shortlistRegistryCandidates } from '../shared/jev-entity.js';
import { createGroundingIndex } from '../shared/quote-grounding.js';
import { pageFragmentSelector } from '../shared/pdf-layout.js';
import { timeFragmentSelector } from '../shared/diarized-transcript.js';

/**
 * A proposal's list field, as a list — always.
 *
 * `(p.field || [])` rescues only FALSY values, so a truthy wrong type
 * (the model emitting `about` as an object, `labels` as a string) reaches
 * `.map`/`.filter` and throws. Here that is the WORST place for it:
 * summarize() runs inside render(), render() runs synchronously inside
 * openLlmReview's Promise executor, so the throw REJECTS the promise —
 * the modal never opens and every proposal in the batch is lost, for one
 * malformed field on one row. The proposals are model-produced through a
 * non-strict forced tool, so no layer upstream guarantees the type.
 *
 * Note the inline editor further down this file already did
 * `Array.isArray(...)` for the same fields; the summary path simply
 * never got the same treatment.
 */
function asList(v) { return Array.isArray(v) ? v : []; }

const KIND_TITLES = {
    entity: 'Entities', claim: 'Claims', assessment: 'Assessments',
    relationship: 'Relationships', revision: 'Revisions',
    finding: 'Findings', baseline: 'Baselines'
};

// Compact, data-driven inline editor — the editable fields per kind.
// Quotes are editable in place (claims' quote, findings' anchor
// quotes) so an unlocatable quote can be re-anchored without
// rejecting the whole proposal; labels stay as proposed (the full
// pickers live in the capture modals).
const EDIT_FIELDS = {
    entity: [
        { key: 'name', label: 'Name', type: 'text' },
        // The suggestable subset — the validator rejects `case`, so the
        // select must not offer it (a workspace is created in the side
        // panel, never inside a per-article review).
        { key: 'entity_type', label: 'Type', type: 'select', options: SUGGESTABLE_ENTITY_TYPES },
        { key: 'mention', label: 'Verbatim mention (checked against the article)', type: 'textarea' }
    ],
    claim: [
        { key: 'text', label: 'Claim text', type: 'textarea' },
        { key: 'quote', label: 'Verbatim quote (checked against the article)', type: 'textarea' }
        // No is_key editor (UA.1 guard rail 6): the article PASS never
        // writes claim.is_key — the remaining writers are the reduce's
        // case-level promotion and the human's own checkbox in the
        // MANUAL claim modal (claim-extractor.js). The ⭐ here only
        // DISPLAYS the extract's article-relative load_bearing flag.
    ],
    assessment: [
        { key: 'stance', label: 'Stance', type: 'stance' },
        { key: 'rationale', label: 'Rationale', type: 'textarea' }
    ],
    relationship: [
        { key: 'relationship', label: 'Relationship', type: 'select', options: PROPOSABLE_RELATIONSHIPS },
        { key: 'note', label: 'Note', type: 'text' }
    ],
    revision: [
        { key: 'relationship', label: 'Revision', type: 'select', options: REVISION_RELATIONSHIPS },
        { key: 'note', label: 'Note', type: 'text' }
    ],
    finding: [
        // 27 F.3 — the misattribution backstop: the subject is
        // correctable at review time (it was the ONE field you
        // couldn't fix, before or after accept).
        { key: 'subject_ref', label: 'Subject entity ref (E1, E2…; blank = use label — the ref wins when both are set)', type: 'text' },
        { key: 'subject_label', label: 'Subject label (who PERFORMS the move — used only when the ref is blank)', type: 'text' },
        { key: 'role', label: 'Role', type: 'select', options: ROLES },
        { key: 'maneuver', label: 'Maneuver', type: 'text' },
        { key: 'basis', label: 'Basis', type: 'select', options: BASIS_VALUES },
        { key: 'anchors', label: 'Evidence quotes (checked against the article)', type: 'anchors' },
        { key: 'note', label: 'Note', type: 'textarea' },
        { key: 'counter_note', label: 'Counter-read (required)', type: 'textarea' }
    ],
    baseline: [
        // Review fix (27 F.3): the ref is editable/clearable here too —
        // without it, correcting a baseline's subject via the label was
        // cosmetic while the identity join kept the old keyspace.
        { key: 'subject_ref', label: 'Subject entity ref (E1, E2…; blank = use label — the ref wins when both are set)', type: 'text' },
        { key: 'subject_label', label: 'Subject label (used only when the ref is blank)', type: 'text' },
        { key: 'note', label: 'Note', type: 'textarea' }
    ]
};

function escapeHtml(s) {
    return String(s ?? '').replace(/[&<>"']/g, (c) => ({
        '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    }[c]));
}

function truncate(s, n) {
    const str = String(s || '');
    return str.length > n ? `${str.slice(0, n - 1)}…` : str;
}

/**
 * Open the review modal.
 *
 * @param {object} opts
 * @param {Array<object>} opts.proposals  raw proposals from the SW pass
 * @param {string} opts.model             the model id used (for provenance)
 * @param {string} opts.articleText       body text, for quote→anchor resolution
 * @param {string} opts.sourceUrl
 * @param {string} [opts.articleHash]      canonical article hash — stamped on
 *                                         accepted claims as text provenance
 * @param {object} [opts.sourceRef]        { url, title }
 * @param {function} [opts.onAccepted]     called after each accept (refresh bars)
 * @param {function} [opts.onEntityTag]    called when an accepted entity should
 *                                         be tagged onto the article ({entity_id,
 *                                         type, name, context})
 * @returns {Promise<{accepted: number}>}
 */
export async function openLlmReview(opts) {
    const { proposals, model, articleText = '', sourceUrl = '', articleHash = '', sourceRef = {},
            onAccepted, onEntityTag, pageForQuote, timeRangeForQuote = null,
            defaultSourceEntityId = null, sourceForQuote = null, resolveEntitiesWithJev = null } = opts;
    const suggestedByLlm = `llm:${model}`;
    const norm = normalizeProposals(proposals);
    // ONE grounding index for the whole panel — validation, badges, and
    // the accept-time builders all locate quotes through it (memoized).
    const grounding = createGroundingIndex(articleText);
    // entityTypeByRef is LIVE: "use existing" re-points a ref at a
    // registry record, whose type then governs validation.
    const ctx = { claimRefs: norm.claimRefs, entityRefs: norm.entityRefs,
                  entityLabelByRef: norm.entityLabelByRef,
                  entityTypeByRef: norm.entityTypeByRef, grounding };

    // The existing registry, for accept-time resolution: the ladder
    // ranks the records a proposed entity might already be, offered as
    // "use existing" instead of minting a near-duplicate id.
    let recordsById = {};
    try { recordsById = (await EntityModel.getAll()) || {}; }
    catch (_) { recordsById = {}; }

    // Nice summaries: claim text by ref.
    const claimTextByRef = {};
    for (const c of norm.byKind.claim) if (c.ref) claimTextByRef[c.ref] = c.text;

    // Accept-time maps, filled as the user accepts in dependency order.
    const entityIdByRef = {};
    const claimIdByRef = {};

    // One mutable row per proposal.
    const rows = norm.all.map((p) => ({
        pid: p.pid, kind: p.kind, ref: p.ref,
        prop: { ...p },
        status: 'pending',         // pending | accepted | rejected
        suggestedBy: suggestedByLlm,
        editing: false,
        message: '',
        messageKind: ''
    }));

    // Ladder candidates for an entity row (UA.2). The pre-selection
    // policy lives in defaultEntityChoice: an identity-rung top
    // candidate (what the registry would merge anyway) or a single
    // near-name candidate pre-selects "use existing"; multiple
    // near-name candidates default to "create new" — the human picks.
    async function refreshEntityMatches(row) {
        row.entityMatches = await rankEntityCandidates(
            { name: String(row.prop.name || ''), type: row.prop.entity_type }, recordsById);
        row.entityChoice = defaultEntityChoice(row.entityMatches);
    }
    // The ladder's id rung hashes asynchronously — resolve every entity
    // row before the first render so pre-selections never pop in late.
    await Promise.all(rows.filter((r) => r.kind === 'entity').map(refreshEntityMatches));
    const rowByPid = new Map(rows.map((r) => [r.pid, r]));
    const SECTION_PAGE_SIZE = 40;
    const sectionLimits = new Map();
    let batchBusy = false;

    return new Promise((resolve) => {
        const host = document.createElement('div');
        host.className = 'xr-llm';
        document.body.appendChild(host);
        let acceptedCount = 0;

        let closed = false;
        const close = () => {
            if (batchBusy) return;
            closed = true;
            document.removeEventListener('keydown', onKey);
            if (host.parentNode) host.parentNode.removeChild(host);
            resolve({ accepted: acceptedCount });
        };
        const onKey = (ev) => { if (ev.key === 'Escape') close(); };
        document.addEventListener('keydown', onKey);

        // Single delegated event handlers — avoids binding 1,600+ per-row
        // closures on every repaint when the LLM suggests 400+ items.
        host.addEventListener('click', (ev) => {
            const target = ev.target;
            if (!target || typeof target.closest !== 'function') return;
            if (target.closest('.xr-llm__close') || target.classList.contains('xr-llm__backdrop')) {
                close();
                return;
            }
            const btn = target.closest('[data-act]');
            if (!btn) return;
            const act = btn.dataset.act;
            if (act === 'done') { close(); return; }
            if (batchBusy) return;
            if (act === 'accept-all') { acceptAllValid(); return; }
            if (act === 'accept-kind') { acceptAllOf([btn.dataset.kind]); return; }
            if (act === 'section-more') {
                const k = btn.dataset.kind;
                sectionLimits.set(k, Number(btn.dataset.nextLimit || SECTION_PAGE_SIZE + 60));
                render();
                return;
            }
            if (act === 'section-all') {
                sectionLimits.set(btn.dataset.kind, Infinity);
                render();
                return;
            }
            const rowEl = btn.closest('.xr-llm__row');
            const row = rowEl && rowByPid.get(rowEl.dataset.pid);
            if (!row) return;
            if (act === 'accept') acceptRow(row);
            else if (act === 'reject') { row.status = 'rejected'; render(); }
            else if (act === 'edit') { row.editing = true; render(); }
            else if (act === 'edit-cancel') { row.editing = false; row.message = ''; render(); }
            else if (act === 'edit-apply') applyEdit(row, rowEl);
        });

        host.addEventListener('change', (ev) => {
            const choice = ev.target && ev.target.closest && ev.target.closest('[data-act="entity-choice"]');
            if (!choice || batchBusy) return;
            const rowEl = choice.closest('.xr-llm__row');
            const row = rowEl && rowByPid.get(rowEl.dataset.pid);
            if (!row) return;
            row.entityChoice = choice.value;
            row.userTouchedChoice = true;
            if (row.ref) {
                const existing = choice.value !== 'new' ? recordsById[choice.value] : null;
                ctx.entityTypeByRef[row.ref] = existing ? existing.type : (row.prop.entity_type || null);
                render();
            }
        });

        function validityOf(row) {
            return validateProposal(row.prop, ctx);
        }

        // How a quote grounded, as a chip. The displayed/stored text is
        // the article's own span; the model's rendition survives only
        // as the chip tooltip when it was repaired.
        function anchorChip(g) {
            if (!g || g.status === 'missing') {
                return `<span class="xr-llm__anchor xr-llm__anchor--bad" title="This text could not be located in the article — edit the quote to match it exactly">⚓ not found in article</span>`;
            }
            if (g.status === 'exact') {
                return `<span class="xr-llm__anchor xr-llm__anchor--ok" title="Found in the article verbatim">⚓ verbatim</span>`;
            }
            if (g.status === 'normalized') {
                return `<span class="xr-llm__anchor xr-llm__anchor--ok" title="Found after normalizing punctuation/whitespace — the anchor stores the article's own text">⚓ verbatim (typography normalized)</span>`;
            }
            return `<span class="xr-llm__anchor xr-llm__anchor--warn" title="Close match (${Math.round(g.score * 100)}%) — the anchor stores the article's own text; check it says what the item needs">⚓ close match ${Math.round(g.score * 100)}%</span>`;
        }

        // Grounded quote display: the article's span when located, the
        // proposed text (flagged by the chip) when not. The tooltip is
        // deliberately neutral about WHO wrote the proposed quote — it
        // may be the model's, or the user's after a re-anchor edit.
        function quoteHtml(quote, { max = 140 } = {}) {
            const q = String(quote || '').trim();
            if (!q) return '';
            const g = grounding.ground(q);
            const shown = g.status === 'missing' ? q : g.exact;
            const repaired = g.status !== 'missing' && g.status !== 'exact' && g.exact !== q;
            const tip = repaired ? ` title="Located from: ${escapeHtml(truncate(q, 300))}"` : '';
            return `<blockquote class="xr-llm__quote"${tip}>${escapeHtml(truncate(shown, max))}</blockquote>${anchorChip(g)}`;
        }

        function summarize(row) {
            const p = row.prop;
            switch (row.kind) {
                case 'entity': {
                    // A mechanically-defaulted type is disclosed on the
                    // row — the human sees it before any Accept.
                    const typeNote = p.type_defaulted
                        ? ` — type defaulted${p.type_original ? ` from “${escapeHtml(String(p.type_original))}”` : ' (model omitted it)'}`
                        : '';
                    const base = `${escapeHtml(p.name || '(unnamed)')} <span class="xr-llm__dim">· ${escapeHtml(p.entity_type || '?')}${typeNote}</span>`;
                    const mention = quoteHtml(p.mention, { max: 80 });
                    let dedupe = '';
                    if (row.status === 'pending' && row.entityMatches && row.entityMatches.length) {
                        // Ranked ladder candidates (UA.2 + Slice J.3): rung wording
                        // rides each option's tooltip; the chip reflects
                        // the TOP rung so an identity match reads
                        // differently from a near-name or semantic guess.
                        const options = [
                            `<option value="new" ${row.entityChoice === 'new' ? 'selected' : ''}>Create new entity</option>`
                        ].concat(row.entityMatches.map((e) =>
                            `<option value="${escapeHtml(e.id)}" ${row.entityChoice === e.id ? 'selected' : ''} title="${escapeHtml(rungLabel(e.rung))}">Use existing: ${escapeHtml(e.name)}${e.rung === 'semantic-candidate' ? ' (Jev)' : ''}</option>`
                        )).join('');
                        const homonym = row.homonymWarning
                            ? ' <span class="xr-llm__anchor xr-llm__anchor--bad" title="Jev flagged that this mention may refer to a different entity in context — verify before linking">⚠ context may differ</span>'
                            : '';
                        dedupe = `<div class="xr-llm__dedupe"><span class="xr-llm__anchor xr-llm__anchor--warn" title="${escapeHtml(rungLabel(row.entityMatches[0].rung))} — link it instead of minting a duplicate">≈ may already exist</span> <select data-act="entity-choice">${options}</select>${homonym}</div>`;
                    }
                    const typeHint = (row.status === 'pending' && row.jevSuggestedType && row.jevSuggestedType !== p.entity_type)
                        ? ` <span class="xr-llm__anchor xr-llm__anchor--warn" title="TypeSafe Jev suggests this mention is a ${escapeHtml(row.jevSuggestedType)} — use Edit to change">⚡ Jev: ${escapeHtml(row.jevSuggestedType)}?</span>`
                        : '';
                    return base + typeHint + mention + dedupe;
                }
                case 'claim': {
                    const about = asList(p.about).map((r) => norm.entityLabelByRef[String(r)]).filter(Boolean);
                    // ⭐ is display-only: `load_bearing` from the article
                    // extract (UA.1) — with its why as the tooltip — or
                    // the legacy is_key on parked pre-UA.1 batches.
                    // Neither writes claim.is_key at accept (guard rail 6).
                    // Claim dependency D.3: the words "load-bearing" now
                    // name the MEASURED dependent count on the case
                    // dashboard; this model-asserted flag is labelled as
                    // the model's reading of the article.
                    const why = p.load_bearing && p.why_load_bearing
                        ? ` title="Argument-critical (the model's reading of this article): ${escapeHtml(truncate(p.why_load_bearing, 200))}"` : '';
                    const star = (p.load_bearing || p.is_key) ? `<span${why}>⭐ </span>` : '';
                    const ab = about.length ? ` <span class="xr-llm__dim">about ${escapeHtml(about.join(', '))}</span>` : '';
                    return `${star}${escapeHtml(truncate(p.text, 160))}${ab}${quoteHtml(p.quote)}`;
                }
                case 'assessment': {
                    const st = (p.stance === null || p.stance === undefined) ? '' : `stance: ${escapeHtml(STANCE_LABELS[String(p.stance)] || String(p.stance))}`;
                    const labels = asList(p.labels).map((l) => l && l.label).filter(Boolean);
                    const lb = labels.length ? `labels: ${escapeHtml(labels.join(', '))}` : '';
                    // Label quotes are optional anchors: an unlocatable one
                    // is saved WITHOUT an anchor (never fabricated) — say so.
                    const lost = asList(p.labels).filter((l) => l && String(l.quote || '').trim()
                        && grounding.ground(String(l.quote).trim()).status === 'missing').length;
                    const warn = lost ? `<br><small class="xr-llm__anchor xr-llm__anchor--warn">⚓ ${lost} label quote${lost > 1 ? 's' : ''} not found — those labels save without an anchor</small>` : '';
                    return `<span class="xr-llm__dim">on</span> ${escapeHtml(truncate(claimTextByRef[p.claim_ref] || p.claim_ref, 90))}<br><small>${[st, lb].filter(Boolean).join(' · ')}</small>${warn}`;
                }
                case 'relationship':
                case 'revision':
                    return `${escapeHtml(truncate(claimTextByRef[p.source_claim_ref] || p.source_claim_ref, 60))} <strong>${escapeHtml(p.relationship)}</strong> ${escapeHtml(truncate(claimTextByRef[p.target_claim_ref] || p.target_claim_ref, 60))}`;
                case 'finding': {
                    const anchors = asList(p.anchors).filter((a) => a && String(a.quote || '').trim());
                    const quotes = anchors.map((a) => quoteHtml(a.quote)).join('');
                    return `<strong>${escapeHtml(subjectLabelOf(p, ctx) || '(subject)')}</strong> — <span class="xr-llm__man">${escapeHtml(p.maneuver || '?')}</span> <span class="xr-llm__dim">(${escapeHtml(p.role || '?')}, ${escapeHtml(p.basis || '?')})</span>${quotes}<small class="xr-llm__counter">↔ ${escapeHtml(truncate(p.counter_note || '(no counter-read)', 140))}</small>`;
                }
                case 'baseline':
                    return `<strong>${escapeHtml(subjectLabelOf(p, ctx) || '(subject)')}</strong> — ${escapeHtml(truncate(p.note, 160))}`;
                default:
                    return escapeHtml(row.kind);
            }
        }

        function editorHtml(row) {
            const fields = EDIT_FIELDS[row.kind] || [];
            const p = row.prop;
            const inputs = fields.map((f) => {
                const id = `${row.pid}__${f.key}`;
                if (f.type === 'textarea') {
                    return `<label class="xr-llm__f"><span>${escapeHtml(f.label)}</span><textarea data-k="${f.key}" rows="2">${escapeHtml(p[f.key] || '')}</textarea></label>`;
                }
                if (f.type === 'checkbox') {
                    return `<label class="xr-llm__f xr-llm__f--inline"><input type="checkbox" data-k="${f.key}" ${p[f.key] ? 'checked' : ''}/><span>${escapeHtml(f.label)}</span></label>`;
                }
                if (f.type === 'select') {
                    const opts = f.options.map((o) => `<option value="${escapeHtml(o)}" ${p[f.key] === o ? 'selected' : ''}>${escapeHtml(o)}</option>`).join('');
                    return `<label class="xr-llm__f"><span>${escapeHtml(f.label)}</span><select data-k="${f.key}">${opts}</select></label>`;
                }
                if (f.type === 'stance') {
                    const cur = (p.stance === undefined ? null : p.stance);
                    const opts = [`<option value="" ${cur === null ? 'selected' : ''}>(no stance)</option>`]
                        .concat(STANCE_VALUES.map((v) => `<option value="${v}" ${cur === v ? 'selected' : ''}>${escapeHtml(STANCE_LABELS[String(v)])}</option>`)).join('');
                    return `<label class="xr-llm__f"><span>${escapeHtml(f.label)}</span><select data-k="stance">${opts}</select></label>`;
                }
                if (f.type === 'anchors') {
                    const anchors = Array.isArray(p.anchors) ? p.anchors : [];
                    if (anchors.length === 0) return '';
                    const areas = anchors.map((a, i) =>
                        `<textarea data-k="anchor-quote" data-i="${i}" rows="2">${escapeHtml((a && a.quote) || '')}</textarea>`
                    ).join('');
                    return `<label class="xr-llm__f"><span>${escapeHtml(f.label)}</span>${areas}</label>`;
                }
                // text
                return `<label class="xr-llm__f"><span>${escapeHtml(f.label)}</span><input type="text" data-k="${f.key}" value="${escapeHtml(p[f.key] || '')}"/></label>`;
            }).join('');
            return `<div class="xr-llm__editor">${inputs}
                <div class="xr-llm__editor-actions">
                  <button type="button" class="xr-llm__btn" data-act="edit-cancel">Cancel</button>
                  <button type="button" class="xr-llm__btn xr-llm__btn--primary" data-act="edit-apply">Apply edits</button>
                </div></div>`;
        }

        function rowHtml(row, v) {
            const val = v || validityOf(row);
            let badge = '';
            if (row.status === 'accepted') badge = `<span class="xr-llm__badge xr-llm__badge--ok">✓ accepted</span>`;
            else if (row.status === 'rejected') badge = `<span class="xr-llm__badge xr-llm__badge--rej">✕ rejected</span>`;
            else if (!val.ok) badge = `<span class="xr-llm__badge xr-llm__badge--bad" title="${escapeHtml(val.reason)}">✗ ${escapeHtml(val.reason)}</span>`;
            else if (row.suggestedBy === 'user') badge = `<span class="xr-llm__badge xr-llm__badge--edit">✎ edited (you)</span>`;

            const actions = (row.status === 'pending') ? `
                <div class="xr-llm__row-actions">
                  <button type="button" class="xr-llm__btn xr-llm__btn--primary" data-act="accept" ${val.ok ? '' : 'disabled'}>Accept</button>
                  <button type="button" class="xr-llm__btn" data-act="edit">Edit</button>
                  <button type="button" class="xr-llm__btn xr-llm__btn--ghost" data-act="reject">Reject</button>
                </div>` : '';

            return `<div class="xr-llm__row xr-llm__row--${row.status}" data-pid="${row.pid}">
                <div class="xr-llm__row-main">
                  <div class="xr-llm__summary">${summarize(row)}</div>
                  ${badge}
                  ${row.message ? `<div class="xr-llm__msg${row.messageKind === 'info' ? ' xr-llm__msg--info' : ''}">${escapeHtml(row.message)}</div>` : ''}
                  ${row.editing ? editorHtml(row) : ''}
                </div>
                ${actions}
              </div>`;
        }

        function sectionsHtml(metaByPid) {
            const parts = [];
            for (const kind of PROPOSAL_ORDER) {
                const list = rows.filter((r) => r.kind === kind);
                if (list.length === 0) continue;
                let acceptable = 0;
                for (const r of list) {
                    const m = metaByPid.get(r.pid);
                    if (r.status === 'pending' && m.v.ok && !m.blocked) acceptable += 1;
                }
                const sectionBtn = acceptable > 0
                    ? `<button type="button" class="xr-llm__btn xr-llm__btn--section" data-act="accept-kind" data-kind="${kind}">Accept all ${escapeHtml((KIND_TITLES[kind] || kind).toLowerCase())} (${acceptable})</button>`
                    : '';
                const lim = sectionLimits.has(kind) ? sectionLimits.get(kind) : SECTION_PAGE_SIZE;
                const visible = list.length > lim ? list.slice(0, lim) : list;
                const remaining = list.length - visible.length;
                const moreControls = remaining > 0
                    ? `<div class="xr-llm__more" style="display:flex;gap:8px;margin-top:8px;">
                         <button type="button" class="xr-llm__btn" data-act="section-more" data-kind="${kind}" data-next-limit="${visible.length + 60}">Show ${Math.min(60, remaining)} more (${remaining} left)</button>
                         <button type="button" class="xr-llm__btn xr-llm__btn--ghost" data-act="section-all" data-kind="${kind}">Show all ${list.length}</button>
                       </div>`
                    : '';
                parts.push(`<section class="xr-llm__section">
                    <h3 class="xr-llm__section-title">${escapeHtml(KIND_TITLES[kind] || kind)} <span class="xr-llm__dim">(${list.length})</span>${sectionBtn}</h3>
                    ${visible.map((r) => rowHtml(r, metaByPid.get(r.pid).v)).join('')}
                    ${moreControls}
                  </section>`);
            }
            return parts.join('') || `<p class="xr-llm__empty">The model returned no proposals for this article.</p>`;
        }

        function render() {
            const total = rows.length;
            let acc = 0;
            let pendingValid = 0;
            const metaByPid = new Map();
            for (const r of rows) {
                const v = validityOf(r);
                const blocked = r.status === 'pending' ? blockedReason(r) : '';
                metaByPid.set(r.pid, { v, blocked });
                if (r.status === 'accepted') acc += 1;
                else if (r.status === 'pending' && v.ok && !blocked) pendingValid += 1;
            }
            const prevBody = host.querySelector('.xr-llm__body');
            const scrollTop = prevBody ? prevBody.scrollTop : 0;
            host.innerHTML = `
              <div class="xr-llm__backdrop"></div>
              <div class="xr-llm__card" role="dialog" aria-label="LLM suggestions">
                <header class="xr-llm__head">
                  <h2 class="xr-llm__title">✨ Suggestions <span class="xr-llm__dim">(${total})</span></h2>
                  <span class="xr-llm__model" title="Model used">${escapeHtml(model)}</span>
                  <span class="xr-llm__gap"></span>
                  <button type="button" class="xr-llm__close" aria-label="Close">✕</button>
                </header>
                <p class="xr-llm__disclosure">These are <strong>drafts</strong> — nothing is saved until you Accept, and nothing is published. Every quote is checked against the article text (⚓): stored anchors carry the article's own words, and an item whose quote can't be located must be re-anchored (Edit) or rejected. Accepted items appear in the claims / findings bars, tagged <code>suggested_by: ${escapeHtml(suggestedByLlm)}</code>.</p>
                <div class="xr-llm__body">${sectionsHtml(metaByPid)}</div>
                <footer class="xr-llm__foot">
                  <span class="xr-llm__status">${acc} accepted</span>
                  <span class="xr-llm__gap"></span>
                  <button type="button" class="xr-llm__btn" data-act="accept-all" ${pendingValid ? '' : 'disabled'}>Accept all valid (${pendingValid})</button>
                  <button type="button" class="xr-llm__btn xr-llm__btn--primary" data-act="done">Done</button>
                </footer>
              </div>`;
            const newBody = host.querySelector('.xr-llm__body');
            if (newBody && scrollTop) newBody.scrollTop = scrollTop;
        }

        async function applyEdit(row, el) {
            const fields = EDIT_FIELDS[row.kind] || [];
            const changed = new Set();
            for (const f of fields) {
                if (f.type === 'anchors') {
                    el.querySelectorAll('[data-k="anchor-quote"]').forEach((ta) => {
                        const i = Number(ta.dataset.i);
                        const a = Array.isArray(row.prop.anchors) ? row.prop.anchors[i] : null;
                        if (!a || String(a.quote || '') === ta.value) return;
                        a.quote = ta.value;
                        changed.add('anchors');
                    });
                    continue;
                }
                const input = el.querySelector(`[data-k="${f.key === 'stance' ? 'stance' : f.key}"]`);
                if (!input) continue;
                if (f.type === 'checkbox') {
                    // Truthiness, mirroring how the checkbox is RENDERED —
                    // a schema-drifted truthy value must not read as a change.
                    const next = input.checked;
                    if (Boolean(row.prop[f.key]) !== next) { row.prop[f.key] = next; changed.add(f.key); }
                } else if (f.type === 'stance') {
                    const next = input.value === '' ? null : Number(input.value);
                    const cur = row.prop.stance === undefined ? null : row.prop.stance;
                    if (cur !== next) { row.prop.stance = next; changed.add('stance'); }
                } else {
                    if (String(row.prop[f.key] ?? '') !== input.value) { row.prop[f.key] = input.value; changed.add(f.key); }
                }
            }
            // A human-chosen type supersedes the mechanical default —
            // drop the marker so the row reads as their decision.
            if (changed.has('entity_type')) {
                delete row.prop.type_defaulted;
                delete row.prop.type_original;
            }
            // Provenance honesty: a substantive (content) edit makes the
            // artifact the user's. A quote-only edit does NOT — the
            // assertion is still the model's; the quote is just being
            // re-anchored, and it is machine-verified either way.
            const quoteOnly = changed.size > 0
                && [...changed].every((k) => k === 'quote' || k === 'anchors' || k === 'mention');
            if (changed.size > 0 && !quoteOnly) row.suggestedBy = 'user';
            // Name/type edits change what the proposal duplicates —
            // re-run the ladder (async: the identity rung hashes).
            if (row.kind === 'entity' && (changed.has('name') || changed.has('entity_type'))) {
                await refreshEntityMatches(row);
            }
            row.editing = false;
            row.message = quoteOnly ? 'Quote re-checked against the article.' : '';
            row.messageKind = quoteOnly ? 'info' : '';
            render();
        }

        // Accept gating: an item can only be created once the items it
        // references have been accepted (their ids are in the maps).
        function blockedReason(row) {
            const p = row.prop;
            if (row.kind === 'assessment' && !claimIdByRef[p.claim_ref]) return 'Accept its claim first.';
            if ((row.kind === 'relationship' || row.kind === 'revision')
                && (!claimIdByRef[p.source_claim_ref] || !claimIdByRef[p.target_claim_ref])) {
                return 'Accept both linked claims first.';
            }
            // 27 F.3 review fix: the identity join is order-dependent —
            // a finding/baseline accepted BEFORE its subject entity
            // would silently land label-keyed (fragmented, silently
            // unpublishable). Label-only
            // subjects (no ref) stay acceptable as before.
            if ((row.kind === 'finding' || row.kind === 'baseline')
                    && p.subject_ref && !entityIdByRef[p.subject_ref]) {
                return 'Accept its subject entity first.';
            }
            return '';
        }

        async function acceptRow(row) {
            if (row.status !== 'pending') return;
            row.messageKind = '';
            const v = validityOf(row);
            if (!v.ok) { row.message = v.reason; render(); return; }
            const blocked = blockedReason(row);
            if (blocked) { row.message = blocked; render(); return; }
            try {
                const note = await createFor(row);
                row.status = 'accepted';
                row.message = note || '';
                row.messageKind = note ? 'info' : '';
                acceptedCount += 1;
                if (typeof onAccepted === 'function') { try { await onAccepted(row.kind); } catch (_) { /* refresh best-effort */ } }
            } catch (err) {
                // The model is the ultimate firewall — surface its reason.
                row.message = (err && err.message) || String(err);
            }
            render();
        }

        async function acceptAllValid() {
            return acceptAllOf(PROPOSAL_ORDER);
        }

        /**
         * Accept every acceptable row of the given kinds — the whole
         * panel (footer button) or one section ("Accept all entities").
         * Kinds process in dependency order regardless of input order.
         */
        async function acceptAllOf(kinds) {
            if (batchBusy) return;
            batchBusy = true;
            const wanted = PROPOSAL_ORDER.filter((k) => kinds.includes(k));
            const statusEl = host.querySelector('.xr-llm__status');
            let aborted = false;
            let processed = 0;
            try {
                for (const kind of wanted) {
                    if (aborted) break;
                    for (const row of rows.filter((r) => r.kind === kind && r.status === 'pending')) {
                        if (!validityOf(row).ok) continue;
                        if (blockedReason(row)) continue;
                        row.messageKind = '';
                        try {
                            const note = await createFor(row, { batch: true });
                            row.status = 'accepted';
                            row.message = note || '';
                            row.messageKind = note ? 'info' : '';
                            acceptedCount += 1;
                        } catch (err) {
                            row.message = (err && err.message) || String(err);
                            if (/local primary identity/.test(row.message)) {
                                aborted = true;
                                break;
                            }
                        }
                        processed += 1;
                        // Yield periodically so accepting 400+ proposals never
                        // starves the browser event loop or triggers watchdog kills.
                        if (processed % 10 === 0) {
                            if (statusEl) statusEl.textContent = `Accepting… (${acceptedCount} accepted)`;
                            await new Promise((r) => setTimeout(r, 0));
                        }
                    }
                }
                for (const row of rows) {
                    if (!wanted.includes(row.kind)) continue;
                    if (row.status !== 'pending' || !validityOf(row).ok) continue;
                    const blocked = blockedReason(row);
                    if (blocked) { row.message = blocked; row.messageKind = ''; }
                }
                if (typeof onAccepted === 'function') { try { await onAccepted('all'); } catch (_) { /* best-effort */ } }
            } finally {
                batchBusy = false;
                if (!closed) render();
            }
        }

        // Funnel one accepted proposal through the real model. Returns
        // an optional info note the accept path shows on the row.
        async function createFor(row, { batch = false } = {}) {
            const p = row.prop;
            const sb = row.suggestedBy;
            switch (row.kind) {
                case 'entity': {
                    // Link-or-create: "use existing" maps the ref onto the
                    // registry row instead of minting a near-duplicate.
                    let e = null;
                    let note = '';
                    if (row.entityChoice && row.entityChoice !== 'new') {
                        e = recordsById[row.entityChoice] || await EntityModel.get(row.entityChoice);
                        if (!e) throw new Error('The selected existing entity no longer exists');
                        note = `Linked to existing: ${e.name}`;
                    } else {
                        e = await EntityModel.create(buildEntityInput(p, { suggestedBy: sb }));
                        if (e && e.id) recordsById[e.id] = e;
                    }
                    if (row.ref) entityIdByRef[row.ref] = e.id;
                    if (typeof onEntityTag === 'function') {
                        const mention = String(p.mention || '').trim();
                        const g = mention ? grounding.ground(mention) : null;
                        const context = (g && g.status !== 'missing') ? g.exact : mention;
                        try { onEntityTag({ entity_id: e.id, type: e.type, name: e.name, context }, { batch }); }
                        catch (_) { /* tagging is best-effort; the entity is saved */ }
                    }
                    return note;
                }
                case 'claim': {
                    // The builders duck-type the grounding index in the
                    // articleText slot — same text, memoized lookups.
                    const input = buildClaimInput(p, { entityIdByRef, articleText: grounding, sourceUrl, articleHash, suggestedBy: sb });
                    // PDF captures: page-level provenance as an additive
                    // FragmentSelector on the anchor (Phase 18 C4).
                    if (typeof pageForQuote === 'function' && input.quote && Array.isArray(input.anchor)) {
                        const page = pageForQuote(input.quote);
                        if (page) input.anchor.push(pageFragmentSelector(page));
                    }
                    // Diarized video captures: start–end media offsets as
                    // a Media-Fragments selector, the same additive way.
                    // An ungrounded quote has anchor: null and gets
                    // neither — correct for free.
                    if (typeof timeRangeForQuote === 'function' && input.quote && Array.isArray(input.anchor)) {
                        const tr = timeRangeForQuote(input.quote);
                        if (tr) input.anchor.push(timeFragmentSelector(tr.startSec, tr.endSec));
                    }
                    // The asserter default (editable afterward like any
                    // claim field): on a transcript, the quote's TURN
                    // speaker (22.3 — entity id, or the parsed name as
                    // free text); else the article-author entity when
                    // one exists.
                    if (!input.source) {
                        const perQuote = (typeof sourceForQuote === 'function')
                            ? await sourceForQuote(input.quote || '') : null;
                        const v = perQuote || defaultSourceEntityId;
                        if (v) input.source = v;
                    }
                    const c = await createReviewedClaim(input);
                    if (row.ref) claimIdByRef[row.ref] = c.id;
                    return;
                }
                case 'assessment':
                    await AssessmentModel.create(buildAssessmentInput(p, { claimIdByRef, articleText: grounding, suggestedBy: sb }));
                    return;
                case 'relationship':
                case 'revision':
                    await EvidenceLinker.create(buildLinkInput(p, { claimIdByRef, suggestedBy: sb }));
                    return;
                case 'finding':
                    await ForensicModel.create(buildFindingInput(p, {
                        articleText: grounding, sourceRef, suggestedBy: sb,
                        subjectLabel: subjectLabelOf(p, ctx), entityIdByRef
                    }));
                    return;
                case 'baseline':
                    await ForensicBaseline.create(buildBaselineInput(p, {
                        sourceRef, subjectLabel: subjectLabelOf(p, ctx), entityIdByRef
                    }));
                    return;
                default:
                    throw new Error(`Unknown kind: ${row.kind}`);
            }
        }

        render();

        // Slice J.3: async semantic entity resolution enrichment (non-blocking).
        if (typeof resolveEntitiesWithJev === 'function') {
            const entityRows = rows.filter((r) => r.kind === 'entity' && r.status === 'pending');
            const items = [];
            for (const row of entityRows) {
                const name = String(row.prop.name || '').trim();
                const type = row.prop.entity_type || '';
                if (!name) continue;
                const detIds = (row.entityMatches || []).map((m) => m.id);
                const detEntries = detIds.map((id) => recordsById[id]).filter(Boolean).map((rec) => ({
                    id: rec.id, name: rec.name, type: rec.type, aliases: [], description: rec.description || ''
                }));
                const extra = shortlistRegistryCandidates({ name, type }, recordsById, { limit: 10, excludeIds: detIds });
                const candidates = [...detEntries, ...extra].slice(0, 12);
                if (!candidates.length) continue;
                items.push({
                    key: row.pid,
                    mention: name,
                    proposedType: type,
                    contextSnippet: String(row.prop.mention || '').slice(0, 600),
                    candidates
                });
            }
            if (items.length > 0) {
                Promise.resolve(resolveEntitiesWithJev(items))
                    .then((byKey) => {
                        if (closed || !byKey || typeof byKey !== 'object') return;
                        let changed = false;
                        for (const row of entityRows) {
                            if (row.status !== 'pending') continue;
                            const res = byKey[row.pid];
                            if (!res) continue;
                            if (Array.isArray(res.matchedIds) && res.matchedIds.length) {
                                const merged = mergeSemanticCandidates(row.entityMatches, res.matchedIds, recordsById);
                                if (merged.length !== (row.entityMatches || []).length) {
                                    row.entityMatches = merged;
                                    changed = true;
                                }
                            }
                            if (Array.isArray(res.unlikelyIds) && row.entityChoice && row.entityChoice !== 'new' && res.unlikelyIds.includes(row.entityChoice)) {
                                row.homonymWarning = true;
                                changed = true;
                            }
                            if (res.suggestedType && res.suggestedType !== row.prop.entity_type) {
                                row.jevSuggestedType = res.suggestedType;
                                changed = true;
                            }
                        }
                        if (changed && !closed && !rows.some((r) => r.editing)) render();
                    })
                    .catch(() => { /* best-effort enrichment */ });
            }
        }
    });
}
