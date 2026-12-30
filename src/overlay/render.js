import { authorChip, researcher } from '../shared/researcher.js';
// Cross-origin overlay card, full context drawer, and YouTube watch-page dock
// — PURE HTML renderers (no DOM, no chrome.*).
//
// Every string arriving from storage or NOSTR relays passes through `esc()`,
// and every external link passes through `safeHref()` (http/https only).
//
// Constitutional invariants preserved in every template:
//   - Art. 4.4 / R-026: verdicts & assessments render side-by-side per
//     author + standard, never averaged into consensus.
//   - Art. 5 / Art. 6: per-family templates only; zero cross-family fused
//     scores; Epistemic Audits render strictly inside `.xr-ov-audit-fence`
//     (never interleaved with claim/assessment cards).
//   - Art. 7: forensic findings always render their Counter-read; entity
//     context displays attributed records/deeds, never person-grades.
//   - R-017: absence copy honestly uses the word "relay".

export const REVIEW_LABELS = Object.freeze({
    unreviewed: 'unreviewed model proposal',
    accepted: 'accepted',
    rejected: 'rejected'
});

export const UNLOCATED_REASONS = Object.freeze({
    'not-found': 'Could not be located on this page',
    ambiguous: 'Appears multiple times on this page (not guessed)',
    oversize: 'Page exceeds anchoring size limit',
    duration: 'Timestamp beyond video duration',
    'page-level': 'About the whole page'
});

export const NOTE_MAXLENGTH = 10000;

const REL_LABELS = Object.freeze({
    contradicts: '⚔ Contradicts',
    'walks-back': '↩ Walks back',
    'narrative-patch': '▥ Narrative patch',
    recharacterizes: '✎ Recharacterizes',
    'depends-on': '⤵ Depends on',
    supports: '↗ Supports',
    updates: '↻ Updates',
    duplicates: '≡ Duplicates',
    contextualizes: '◇ Contextualizes'
});

const KIND_LABELS = Object.freeze({
    claim: 'Claim',
    finding: 'Forensic maneuver',
    question: 'Question',
    quote: 'Attributed quote',
    audit: 'Audit evidence',
    'brief-quote': 'Case brief quote',
    extraction: 'Extraction',
    note: 'Your note'
});

const RING_LABELS = Object.freeze({
    mine: 'Mine',
    circle: 'Circle',
    network: 'Network',
    everyone: 'Everyone'
});

const own = (obj, key) => typeof key === 'string' && Object.prototype.hasOwnProperty.call(obj, key);
const MAX_RENDER_CHARS = 20000;

export function esc(value) {
    return String(value == null ? '' : value)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function str(v) {
    if (typeof v === 'string') return v.length > MAX_RENDER_CHARS ? v.slice(0, MAX_RENDER_CHARS) + '…' : v;
    if (typeof v === 'number' && Number.isFinite(v)) return String(v);
    return '';
}

function list(v) {
    return Array.isArray(v) ? v : [];
}

/** Allow only http/https destinations in rendered links. */
export function safeHref(raw) {
    const s = String(raw || '').trim();
    if (!s) return '';
    try {
        const u = new URL(s);
        if (u.protocol === 'http:' || u.protocol === 'https:') return u.href;
    } catch (_) { /* invalid url */ }
    return '';
}

export function formatSeconds(s) {
    if (typeof s !== 'number' || !Number.isFinite(s) || s < 0) return '';
    const t = Math.floor(s);
    const h = Math.floor(t / 3600);
    const m = Math.floor((t % 3600) / 60);
    const sec = String(t % 60).padStart(2, '0');
    return h ? `${h}:${String(m).padStart(2, '0')}:${sec}` : `${m}:${sec}`;
}

function row(label, value) {
    const v = str(value);
    if (!v) return '';
    return `<div class="xr-ov-row"><span class="xr-ov-row-label">${esc(label)}:</span>`
        + `<span class="xr-ov-row-value">${esc(v)}</span></div>`;
}

function authorTag(author, ring) {
    const a = author && typeof author === 'object' ? author : null;
    const ringText = own(RING_LABELS, ring) ? RING_LABELS[ring] : 'Mine';
    if (!a || a.isMine) {
        return `<span class="xr-ov-author">You</span> <span class="xr-ov-ring-tag">${esc(ringText)}</span>`;
    }
    const chip = authorChip({
        name: a.label !== a.shortKey ? str(a.label) : '', claimed: a.claimed,
        shortKey: str(a.shortKey || 'Unknown'), title: str(a.title || a.pubkey)
    });
    return `<span class="xr-ov-author">${chip}</span> <span class="xr-ov-ring-tag">${esc(ringText)}</span>`;
}

function renderEvidenceList(label, entries) {
    const arr = list(entries).filter((e) => e && e.quote);
    if (!arr.length) return '';
    const rows = arr.map((e) => {
        const href = safeHref(e.url);
        const link = href ? ` <a class="xr-ov-link" href="${esc(href)}" target="_blank" rel="noopener">Source ↗</a>` : '';
        const tier = e.tier ? ` <span class="xr-ov-muted">[${esc(e.tier)}]</span>` : '';
        return `<blockquote class="xr-ov-quote">“${esc(str(e.quote))}”${tier}${link}</blockquote>`;
    }).join('');
    return `<div class="xr-ov-muted"><strong>${esc(label)}</strong></div>${rows}`;
}

// An inner author may belong to a wider ring than the page claim.
export function scopeClaim(item, allows) {
    if (item.kind !== 'claim' || !item.detail) return item;
    const visible = entry => allows(entry.ring || 'mine') && (!entry.counterpart || allows(entry.counterpart.ring || 'mine'));
    const d = item.detail;
    const links = list(d.links).filter(visible).map(link => {
        const e = link.evidence;
        if (!e || !allows(e.ring)) return { ...link, evidence: null };
        return { ...link, evidence: { verdicts: e.verdicts.filter(visible),
            assessments: e.assessments.filter(visible), conflicts: e.conflicts.filter(visible) } };
    });
    return { ...item, detail: { ...d, links, assessments: list(d.assessments).filter(visible),
        verdicts: list(d.verdicts).filter(visible) } };
}

function renderLinkBlock(lk) {
    if (!lk || typeof lk !== 'object') return '';
    const relText = own(REL_LABELS, lk.relationship) ? REL_LABELS[lk.relationship] : str(lk.relationship);
    const cls = lk.isContradiction ? 'xr-ov-subblock xr-ov-subblock--contra' : 'xr-ov-subblock';
    const cp = lk.counterpart;
    let cpHtml = '';
    if (cp) {
        const href = safeHref(cp.url);
        const title = str(cp.title || cp.url || 'Linked source');
        const linkHtml = href
            ? `<a class="xr-ov-link" href="${esc(href)}" target="_blank" rel="noopener">${esc(title)} ↗</a>`
            : `<span>${esc(title)}</span>`;
        const quoteHtml = cp.quote ? `<blockquote class="xr-ov-quote">“${esc(str(cp.quote))}”</blockquote>` : '';
        const textHtml = cp.text && cp.text !== cp.quote ? `<p class="xr-ov-text">${esc(str(cp.text))}</p>` : '';
        cpHtml = `<div>${linkHtml}</div>${quoteHtml}${textHtml}`;
    }
    const e = lk.evidence;
    const inherited = e ? [...e.verdicts.map(renderVerdictBlock), ...e.assessments.map(renderAssessmentBlock),
        ...e.conflicts.map(renderLinkBlock)].join('') : '';
    const origin = inherited ? '<div class="xr-ov-badge">From linked claim · linked by '
        + authorTag(lk.author, lk.ring) + '</div>' : '';
    const noteHtml = lk.note ? row('Note', lk.note) : '';
    return `<div class="${cls}">`
        + `<div class="xr-ov-subhead"><span>${esc(relText)}</span><span>${inherited ? '' : authorTag(lk.author, lk.ring)}</span></div>`
        + origin + cpHtml + noteHtml + inherited
        + '</div>';
}

function renderVerdictBlock(v) {
    if (!v || typeof v !== 'object') return '';
    const caveats = list(v.caveats).map(str).filter(Boolean);
    const standard = str(v.standard_of_proof || v.standardOfProof || '');
    return '<div class="xr-ov-subblock xr-ov-subblock--verdict">'
        + `<div class="xr-ov-subhead"><span>Truth Verdict</span><span>${authorTag(v.author, v.ring)}</span></div>`
        + row('State', v.verdict)
        + row('Standard of proof', standard)
        + renderEvidenceList('Evidence for', v.evidence_for || v.evidenceFor)
        + renderEvidenceList('Evidence against', v.evidence_against || v.evidenceAgainst)
        + row('Caveats', caveats.join('; '))
        + row('Rationale', v.rationale)
        + '</div>';
}

function renderIntegrityBlock(ig) {
    if (!ig || typeof ig !== 'object') return '';
    const caveats = list(ig.caveats).map(str).filter(Boolean);
    const gap = ig.gap || ig.gap_decomposition;
    const gapText = gap && gap.cause ? `${gap.cause}: ${gap.note || ''}` : '';
    return '<div class="xr-ov-subblock xr-ov-subblock--integrity">'
        + `<div class="xr-ov-subhead"><span>Words vs. Deeds</span><span>${authorTag(ig.author, ig.ring)}</span></div>`
        + row('Match', ig.match)
        + row('Standard', ig.standard_of_proof || ig.standardOfProof)
        + row('Gap', gapText)
        + row('Caveats', caveats.join('; '))
        + row('Rationale', ig.rationale)
        + '</div>';
}

function renderAssessmentBlock(a) {
    if (!a || typeof a !== 'object') return '';
    const stance = typeof a.stance === 'number' && Number.isInteger(a.stance)
        ? ((a.stance > 0 ? '+' : '') + a.stance) : str(a.stance);
    const labels = list(a.labels)
        .map((l) => (l && typeof l === 'object' ? str(l.label) : str(l)))
        .filter(Boolean);
    return '<div class="xr-ov-subblock xr-ov-subblock--assessment">'
        + `<div class="xr-ov-subhead"><span>Assessment</span><span>${authorTag(a.author, a.ring)}</span></div>`
        + row('Stance', stance)
        + row('Labels', labels.join(', '))
        + row('Rationale', a.rationale)
        + '</div>';
}

function renderItemBody(item) {
    const d = item.detail && typeof item.detail === 'object' ? item.detail : {};
    switch (item.kind) {
        case 'claim': {
            const parts = [];
            if (d.text) parts.push(`<p class="xr-ov-text">${esc(str(d.text))}</p>`);
            if (d.is_key) parts.push('<span class="xr-ov-badge">Key claim</span>');
            for (const pa of list(d.premiseAlerts)) {
                parts.push(`<div class="xr-ov-badge xr-ov-badge--warn" title="${esc(str(pa.tooltip || ''))}">${esc(str(pa.label))}</div>`);
            }
            for (const lk of list(d.links)) parts.push(renderLinkBlock(lk));
            for (const v of list(d.verdicts)) parts.push(renderVerdictBlock(v));
            for (const ig of list(d.integrityFindings)) parts.push(renderIntegrityBlock(ig));
            for (const a of list(d.assessments)) parts.push(renderAssessmentBlock(a));
            return parts.join('');
        }
        case 'finding': {
            const parts = [
                row('Maneuver', d.maneuver),
                row('Role', d.role),
                row('Basis', d.basis),
                d.note ? `<p class="xr-ov-text">${esc(str(d.note))}</p>` : ''
            ];
            // CONSTITUTION Art. 7: mandatory Counter-read always travels with a forensic finding.
            parts.push('<div class="xr-ov-subblock xr-ov-subblock--counter">'
                + '<div class="xr-ov-subhead"><span>Counter-read</span></div>'
                + `<p class="xr-ov-text">${esc(str(d.counter_note || 'No counter-read recorded'))}</p>`
                + '</div>');
            return parts.join('');
        }
        case 'brief-quote': {
            return row('Case brief', d.caseName)
                + row('Scope question', d.scopeQuestion)
                + (d.quote ? `<blockquote class="xr-ov-quote">“${esc(str(d.quote))}”</blockquote>` : '')
                + row('Why it matters', d.why);
        }
        case 'extraction': {
            const key = own(REVIEW_LABELS, item.reviewState) ? item.reviewState : 'unreviewed';
            const state = REVIEW_LABELS[key];
            const parts = [
                `<p class="xr-ov-text">${esc(str(d.text))}</p>`,
                `<span class="xr-ov-badge xr-ov-badge--warn">Review state: ${esc(state)}</span>`
            ];
            if (d.accepted_why) parts.push(row('Human note', d.accepted_why));
            if (d.model_note) {
                parts.push('<div class="xr-ov-subblock xr-ov-subblock--model">'
                    + '<div class="xr-ov-subhead"><span>Model note (unendorsed)</span></div>'
                    + `<p class="xr-ov-text">${esc(str(d.model_note))}</p></div>`);
            }
            return parts.join('');
        }
        case 'question': {
            const parts = [];
            if (d.canonical_question && d.canonical_question !== d.verbatim) {
                parts.push(`<p class="xr-ov-text">${esc(str(d.canonical_question))}</p>`);
            }
            if (d.question_type) parts.push(row('Type', d.question_type));
            if (d.answer_status) parts.push(row('Status', d.answer_status));
            if (d.asked_by) parts.push(row('Asked by', d.asked_by));
            if (d.directed_to) parts.push(row('Directed to', d.directed_to));
            if (d.in_source_answer) parts.push(row('In-source answer', d.in_source_answer));
            return parts.join('');
        }
        case 'quote': {
            const parts = [];
            if (d.speaker) parts.push(row('Speaker', d.speaker));
            if (d.cited_by) parts.push(row('Cited by', d.cited_by));
            if (d.attribution_chain) parts.push(row('Attribution', d.attribution_chain));
            if (d.verified_against_primary) parts.push(row('Primary check', d.verified_against_primary));
            if (d.normalized_summary) parts.push(`<p class="xr-ov-text">${esc(str(d.normalized_summary))}</p>`);
            if (d.context_note) parts.push(row('Context', d.context_note));
            const origHref = safeHref(d.original_source_url);
            if (origHref) {
                parts.push(`<div class="xr-ov-row"><span class="xr-ov-row-label">Primary source:</span>`
                    + `<a class="xr-ov-link" href="${esc(origHref)}" target="_blank" rel="noopener">${esc(origHref)} ↗</a></div>`);
            }
            return parts.join('');
        }
        case 'note':
            return `<p class="xr-ov-text">${esc(str(d.text))}</p>`;
        default:
            return '';
    }
}

function shareAction(coord, label = 'Copy share link') {
    return '<button type="button" class="xr-ov-btn" data-xr-ov-action="share" data-ref="' + esc(coord || '') + '">' + label + '</button>';
}

function renderCardActions(item, opts) {
    if (!opts || opts.actions === false) return '';
    const btns = [];
    if (item.kind === 'note' && item.detail && item.detail.id) {
        const nid = esc(item.detail.id);
        btns.push(`<button type="button" class="xr-ov-btn" data-xr-ov-action="edit-note" data-id="${nid}">Edit</button>`);
        btns.push(`<button type="button" class="xr-ov-btn xr-ov-btn--danger" data-xr-ov-action="delete-note" data-id="${nid}">Delete</button>`);
    }
    if (item.ring !== 'mine' && item.coord && item.kind === 'claim' && item.membraneState === 'pending') {
        btns.push(`<button type="button" class="xr-ov-btn xr-ov-btn--primary" data-xr-ov-action="accept" data-ref="${esc(item.coord)}" data-class="claim">Accept into Library</button>`);
        btns.push(`<button type="button" class="xr-ov-btn xr-ov-btn--quiet" data-xr-ov-action="dismiss" data-ref="${esc(item.coord)}">Dismiss</button>`);
    } else if (item.ring !== 'mine' && item.membraneState === 'incorporated') {
        btns.push('<span class="xr-ov-muted">✓ In your Library</span>');
    }
    if (item.ring === 'everyone' && item.author && item.author.pubkey) {
        btns.push(`<button type="button" class="xr-ov-btn" data-xr-ov-action="follow" data-pubkey="${esc(item.author.pubkey)}">Follow author</button>`);
    }
    if (typeof item.seconds === 'number' && Number.isFinite(item.seconds)) {
        const ts = item.endSeconds != null
            ? `${formatSeconds(item.seconds)}–${formatSeconds(item.endSeconds)}`
            : formatSeconds(item.seconds);
        btns.push(`<button type="button" class="xr-ov-btn" data-xr-ov-action="seek" data-sec="${esc(item.seconds)}">Jump to ${esc(ts)}</button>`);
    }
    if (['claim', 'quote', 'question', 'brief-quote'].includes(item.kind)) btns.push(shareAction(item.coord));
    for (const v of list(item.detail?.verdicts)) if (v.coord) btns.push(shareAction(v.coord, 'Copy verdict link'));
    for (const l of list(item.detail?.links)) if (l.coord) btns.push(shareAction(l.coord, 'Copy relationship link'));
    if (!btns.length) return '';
    return `<div class="xr-ov-card-actions">${btns.join('')}</div>`;
}

/**
 * Render one non-audit item card. Audit items MUST render exclusively through
 * `renderAuditFence()` so the audit visual firewall holds structurally.
 */
export function renderCard(item, opts = {}) {
    if (!item || item.family === 'audit' || item.kind === 'audit') return '';
    const kindLabel = own(KIND_LABELS, item.kind) ? KIND_LABELS[item.kind] : str(item.kind);
    const mod = item.hasContradiction ? ' xr-ov-card--contra'
        : (item.kind === 'finding' ? ' xr-ov-card--forensic'
            : (item.kind === 'brief-quote' ? ' xr-ov-card--brief' : ''));
    const unlocatedTag = item.unlocated
        ? `<div class="xr-ov-badge xr-ov-badge--unlocated">${esc(UNLOCATED_REASONS[item.unlocatedReason] || UNLOCATED_REASONS['not-found'])}</div>`
        : '';
    const tsBadge = typeof item.seconds === 'number' && Number.isFinite(item.seconds)
        ? `<span class="xr-ov-ts">${esc(formatSeconds(item.seconds))}${item.endSeconds != null ? `–${esc(formatSeconds(item.endSeconds))}` : ''}</span>`
        : '';
    const quoteSnippet = item.quote && item.kind !== 'brief-quote'
        ? `<blockquote class="xr-ov-quote">“${esc(str(item.quote).slice(0, 260))}${item.quote.length > 260 ? '…' : ''}”</blockquote>`
        : '';

    return `<article class="xr-ov-card${mod}" data-item-id="${esc(item.id)}">`
        + '<div class="xr-ov-card-meta">'
        + `<span><span class="xr-ov-kind">${esc(kindLabel)}</span> · ${authorTag(item.author, item.ring)}</span>`
        + tsBadge
        + '</div>'
        + unlocatedTag
        + quoteSnippet
        + renderItemBody(item)
        + renderCardActions(item, opts)
        + '</article>';
}

/**
 * Render ALL Epistemic Audit items & document-level audits strictly inside
 * their hard-fenced Audit container (CONSTITUTION Art. 6 / MARGIN_DESIGN §5.3).
 */
export function renderAuditFence(auditItems = [], pageAudits = []) {
    const quotes = list(auditItems).filter((i) => i && (i.family === 'audit' || i.kind === 'audit'));
    const runs = list(pageAudits);
    if (!quotes.length && !runs.length) return '';

    const parts = [];
    for (const run of runs) {
        const scorePart = typeof run.score === 'number'
            ? `Estimate: ${run.score}/100`
                + (typeof run.ceiling === 'number' ? ` (ceiling ${run.ceiling}, ${run.ceilingKind || 'knowability'})` : '')
            : '';
        const mods = list(run.modules).map((m) => {
            const fRows = list(m.findings).slice(0, 4).map((f) => {
                const txt = typeof f === 'string' ? f : (f && (f.description || f.finding || f.summary || f.text)) || '';
                return txt ? `<li>${esc(str(txt))}</li>` : '';
            }).filter(Boolean).join('');
            return `<div class="xr-ov-subblock">`
                + `<div class="xr-ov-subhead"><span>${esc(str(m.name || 'Module'))}</span>${typeof m.score === 'number' ? `<span>${esc(m.score)}</span>` : ''}</div>`
                + (m.summary ? `<p class="xr-ov-text">${esc(str(m.summary))}</p>` : '')
                + (fRows ? `<ul>${fRows}</ul>` : '')
                + '</div>';
        }).join('');
        parts.push('<div class="xr-ov-card">'
            + `<div class="xr-ov-card-meta"><span>Epistemic Audit · ${authorTag(run.author, run.ring)}</span></div>`
            + (scorePart ? row('Licensed estimate', scorePart) : '')
            + (run.method ? row('Method', run.method) : '')
            + (run.module ? row('Module', run.module) : '')
            + (run.summary ? `<p class="xr-ov-text">${esc(str(run.summary))}</p>` : '')
            + mods
            + '</div>');
    }
    for (const q of quotes) {
        const d = q.detail || {};
        parts.push('<div class="xr-ov-card">'
            + `<div class="xr-ov-card-meta"><span>□ Audit Evidence (${esc(str(d.module || 'audit'))}) · ${authorTag(q.author, q.ring)}</span></div>`
            + (q.quote ? `<blockquote class="xr-ov-quote">“${esc(str(q.quote))}”</blockquote>` : '')
            + (d.note ? `<p class="xr-ov-text">${esc(str(d.note))}</p>` : '')
            + '</div>');
    }

    return '<section class="xr-ov-audit-fence" aria-label="Epistemic Audits (separated from claims and verdicts)">'
        + '<div class="xr-ov-audit-fence-head"><span>□ Epistemic Audit Family</span><span>Separate from verdicts</span></div>'
        + parts.join('')
        + '</section>';
}

/**
 * Render the Scope Ring segmented control (`Mine · Circle · Network · Everyone`)
 * under MARGIN_DESIGN §2's progressive rule (full 4-ring bar once wider rings exist).
 */
export function renderScopeRings(state) {
    const abs = state.absence || {};
    const show = !!(state.networkEnabled || abs.hasFollows || abs.circleCount > 0 || abs.networkChecked || abs.everyoneChecked);
    if (!show) return '';
    const active = state.ring || 'circle';
    const netLabel = abs.networkChecked ? 'Network' : 'Check network';
    const evLabel = abs.everyoneChecked ? 'Everyone' : 'Check everyone';
    const btn = (id, label) => `<button type="button" class="xr-ov-ring${active === id ? ' xr-ov-ring--active' : ''}" data-xr-ov-action="ring" data-ring="${id}">${esc(label)}</button>`;
    return `<div class="xr-ov-rings" role="tablist" aria-label="Visibility scope">`
        + btn('mine', 'Mine')
        + btn('circle', 'Circle')
        + btn('network', netLabel)
        + btn('everyone', evLabel)
        + '</div>';
}

/**
 * Three-way honest absence banner (MARGIN_DESIGN §6 / R-017: uses "relay").
 */
export function renderAbsenceBanner(state) {
    const abs = state.absence || {};
    const ring = state.ring || 'circle';
    if (ring === 'mine' && abs.mineCount === 0) {
        return '<div class="xr-ov-banner">You have not added any local notes or claims for this page yet.</div>';
    }
    if ((ring === 'network' && !abs.networkChecked) || (ring === 'everyone' && !abs.everyoneChecked)) {
        return '<div class="xr-ov-banner xr-ov-banner--info">'
            + `Relays have not been checked for this page’s URL yet. `
            + `<button type="button" class="xr-ov-btn xr-ov-btn--primary" data-xr-ov-action="pull" data-ring="${esc(ring)}">Check relays now</button>`
            + '</div>';
    }
    if ((ring === 'network' && abs.networkChecked) || (ring === 'everyone' && abs.everyoneChecked)) {
        const failedPart = abs.relaysFailed > 0
            ? ` (${abs.relaysFailed} of ${abs.relaysAnswered + abs.relaysFailed} relays didn’t answer)`
            : '';
        return `<div class="xr-ov-banner">Checked relays — showing reachable records${esc(failedPart)}.</div>`;
    }
    return '';
}

/**
 * Stealth-edit drift check + Blossom archived media banner (Art. 4.2).
 */
export function renderStealthEditBanner(stealthEdit, liveTextSample) {
    if (!stealthEdit) return '';
    let drifted = false;
    if (liveTextSample && stealthEdit.archivedBody) {
        const snapNorm = stealthEdit.archivedBody.toLowerCase().replace(/\s+/g, ' ').trim();
        const liveNorm = liveTextSample.toLowerCase().replace(/\s+/g, ' ').trim();
        if (snapNorm.length > 120 && liveNorm.length > 120) {
            // Check 64-char anchor chunks from the archived body against live page text
            const probe1 = snapNorm.slice(Math.floor(snapNorm.length * 0.25), Math.floor(snapNorm.length * 0.25) + 64);
            const probe2 = snapNorm.slice(Math.floor(snapNorm.length * 0.6), Math.floor(snapNorm.length * 0.6) + 64);
            if (probe1.length >= 40 && probe2.length >= 40 && !liveNorm.includes(probe1) && !liveNorm.includes(probe2)) {
                drifted = true;
            }
        }
    }
    const parts = [];
    if (drifted) {
        parts.push('<div class="xr-ov-banner xr-ov-banner--warn">'
            + '<strong>Page text differs from analyzed snapshot.</strong> '
            + 'Wording on this page may have been edited since capture. '
            + '<button type="button" class="xr-ov-btn" data-xr-ov-action="open-reader">Open archived copy in Reader</button>'
            + '</div>');
    }
    if (stealthEdit.hasBlossomMedia) {
        parts.push('<div class="xr-ov-banner xr-ov-banner--info">'
            + '<strong>Archived media available via Blossom.</strong> '
            + '<button type="button" class="xr-ov-btn xr-ov-btn--primary" data-xr-ov-action="open-reader">Play archived copy in Reader</button>'
            + '</div>');
    }
    return parts.join('');
}

/**
 * Render Page & Corpus Context (glaring omissions, cross-document contradictions,
 * Case Briefs, Rebuttals, Open Questions, and Art. 7 Entity Context).
 */
export function renderCorpusSection(pageContext, sharing = false) {
    const pc = pageContext || {};
    const parts = [];

    // 1. Cross-Document Contradictions & Revisions Spotlight (the press-release / perjury case!)
    if (list(pc.contradictions).length) {
        parts.push('<div class="xr-ov-subhead"><span>⚔ Cross-Document Contradictions &amp; Revisions</span></div>');
        for (const c of pc.contradictions) {
            const relText = own(REL_LABELS, c.relationship) ? REL_LABELS[c.relationship] : str(c.relationship);
            const cp = c.counterpart;
            const href = cp ? safeHref(cp.url) : '';
            const cpLink = cp
                ? (href
                    ? `<a class="xr-ov-link" href="${esc(href)}" target="_blank" rel="noopener">${esc(str(cp.title || cp.url))} ↗</a>`
                    : `<span>${esc(str(cp.title || 'Linked record'))}</span>`)
                : '';
            parts.push('<article class="xr-ov-card xr-ov-card--contra">'
                + `<div class="xr-ov-card-meta"><span class="xr-ov-badge xr-ov-badge--contra">${esc(relText)}</span><span>${authorTag(c.author, c.ring)}</span></div>`
                + row('On this page', c.pageClaim && (c.pageClaim.text || c.pageClaim.quote))
                + (cp ? `<div class="xr-ov-subblock xr-ov-subblock--contra"><div><strong>Counterpart record:</strong> ${cpLink}</div>`
                    + (cp.quote ? `<blockquote class="xr-ov-quote">“${esc(str(cp.quote))}”</blockquote>` : '')
                    + (cp.text && cp.text !== cp.quote ? `<p class="xr-ov-text">${esc(str(cp.text))}</p>` : '')
                    + '</div>' : '')
                + (c.note ? row('Explanation', c.note) : '')
                + (sharing && c.coord ? shareAction(c.coord) : '')
                + '</article>');
        }
    }

    // 2. Case Briefs (30068) — Coverage Gaps (Omissions!), Cruxes & Opposing Positions
    for (const b of list(pc.caseBriefs)) {
        const gaps = list(b.coverage_gaps).map((g) => `<li>${esc(str(g))}</li>`).join('');
        const cruxes = list(b.cruxes).slice(0, 3).map((cx) =>
            `<li><strong>${esc(str(cx.question || 'Crux'))}</strong>`
            + (cx.what_would_resolve ? ` — <span class="xr-ov-muted">Resolves via: ${esc(str(cx.what_would_resolve))}</span>` : '')
            + '</li>'
        ).join('');
        const positions = list(b.positions).slice(0, 4).map((pos) =>
            `<li><strong>${esc(str(pos.label || 'Position'))}:</strong> ${esc(str(pos.core_argument || ''))}</li>`
        ).join('');
        parts.push('<article class="xr-ov-card xr-ov-card--brief">'
            + `<div class="xr-ov-card-meta"><span class="xr-ov-kind">Case Brief</span><span>${authorTag(b.author, b.ring)}</span></div>`
            + `<div style="font-weight:700">${esc(str(b.caseName))}</div>`
            + (b.scopeQuestion ? row('Scope', b.scopeQuestion) : '')
            + (b.summary ? `<p class="xr-ov-text">${esc(str(b.summary))}</p>` : '')
            + (gaps ? `<div class="xr-ov-subblock xr-ov-subblock--integrity"><div class="xr-ov-subhead"><span>Omissions &amp; Coverage Gaps</span></div><ul>${gaps}</ul></div>` : '')
            + (cruxes ? `<details class="xr-ov-details"><summary>Cruxes of disagreement (${list(b.cruxes).length})</summary><ul>${cruxes}</ul></details>` : '')
            + (positions ? `<details class="xr-ov-details"><summary>Positions (${list(b.positions).length})</summary><ul>${positions}</ul></details>` : '')
            + '</article>');
    }

    if (list(pc.bridgeNotices).length) {
        parts.push('<div class="xr-ov-subhead"><span>Automated notices</span></div>');
        for (const notice of pc.bridgeNotices) {
            const href = safeHref(notice.url);
            if (!href) continue;
            parts.push('<div class="xr-ov-card"><div class="xr-ov-card-meta"><span class="xr-ov-badge">'
                + esc(notice.label) + '</span>' + authorTag(notice.author, notice.ring) + '</div>'
                + '<a class="xr-ov-link" target="_blank" rel="noopener noreferrer" href="' + esc(href) + '">'
                + esc(notice.title || href) + ' ↗</a></div>');
        }
    }

    // 3. Rebuttals & Responses (30023 responds-to)
    if (list(pc.responses).length) {
        parts.push('<div class="xr-ov-subhead"><span>Responses &amp; Rebuttals to This Page</span></div>');
        for (const r of pc.responses) {
            const href = safeHref(r.url);
            const titleHtml = href
                ? `<a class="xr-ov-link" href="${esc(href)}" target="_blank" rel="noopener">${esc(str(r.title || r.url))} ↗</a>`
                : `<span>${esc(str(r.title || 'Response'))}</span>`;
            const rels = list(r.relationships).map((x) => `<span class="xr-ov-badge">${esc(str(x))}</span>`).join(' ');
            parts.push(`<div class="xr-ov-card"><div class="xr-ov-card-meta"><span>${rels}</span><span>${authorTag(r.author, r.ring)}</span></div><div>${titleHtml}</div></div>`);
        }
    }

    // 4. Hard-fenced Epistemic Audits (document-level)
    const auditHtml = renderAuditFence([], pc.audits);
    if (auditHtml) parts.push(auditHtml);

    if (list(pc.disputes).length) {
        parts.push('<div class="xr-ov-subhead"><span>Right of reply · filer statements</span></div>');
        for (const d of pc.disputes) {
            parts.push('<article class="xr-ov-card"><div class="xr-ov-card-meta">'
                + (d.status === 'withdrawn' ? 'Withdrawn by filer' : 'Open challenge')
                + ' · ' + authorTag(d.author, d.ring) + '</div>'
                + row('Target', d.targetCoord)
                + row('Contested', list(d.contested).join(' · '))
                + row('Reply', d.disputeSummary)
                + list(d.evidence).map(e => row('Evidence', [e.value, e.description].filter(Boolean).join(' · '))).join('')
                + '</article>');
        }
    }

    // 5. Extraction Open Questions
    if (list(pc.openQuestions).length) {
        const qs = pc.openQuestions.map((q) => `<li>${esc(str(q.text))} <span class="xr-ov-muted">(${esc(str(q.status))})</span></li>`).join('');
        parts.push(`<div class="xr-ov-card"><div class="xr-ov-subhead"><span>Open Questions (from extraction)</span></div><ul>${qs}</ul></div>`);
    }

    // 6. Art. 7-Compliant Entity Context (attributed records/deeds, never person-grades)
    if (list(pc.entityContext).length) {
        const eRows = pc.entityContext.map((ec) => {
            if (ec.type === 'entity-page') {
                return `<div class="xr-ov-subblock"><div class="xr-ov-subhead"><span>Entity Page: ${esc(str(ec.title))}</span><span>${authorTag(ec.author, ec.ring)}</span></div>`
                    + `<p class="xr-ov-text">${esc(str(ec.preview))}</p></div>`;
            }
            return renderIntegrityBlock(ec);
        }).join('');
        parts.push(`<details class="xr-ov-details"><summary>Related Entity Records &amp; Words-vs-Deeds (${pc.entityContext.length})</summary>${eRows}</details>`);
    }

    return parts.join('');
}

/**
 * Render collapsed unfollowed authors (`Everyone` ring evil-relay defense).
 */
export function renderUnfollowedCollapsed(listAuthors) {
    const arr = list(listAuthors);
    if (!arr.length) return '';
    const rows = arr.map((u) => {
        const trustNote = u.followedByCount > 0 ? ` · followed by ${u.followedByCount} you follow` : '';
        return '<div class="xr-ov-unfollowed-row">'
            + `<div>${authorTag({ ...u, label: u.label || u.displayName }, 'everyone')} <span class="xr-ov-muted"> · ${u.count} record${u.count === 1 ? '' : 's'}${esc(trustNote)}</span></div>`
            + '<div style="display:flex;gap:4px">'
            + (!u.expanded ? `<button type="button" class="xr-ov-btn" data-xr-ov-action="expand-author" data-pubkey="${esc(u.pubkey)}">Preview</button>` : '<span class="xr-ov-muted">Expanded</span>')
            + `<button type="button" class="xr-ov-btn" data-xr-ov-action="follow" data-pubkey="${esc(u.pubkey)}">Follow</button>`
            + '</div></div>';
    }).join('');
    return `<div class="xr-ov-subblock"><div class="xr-ov-subhead"><span>Unfollowed Authors (collapsed by default)</span></div>${rows}</div>`;
}

/**
 * Render a cards view (clicked highlight/tick/auto-pop), separating audit
 * items strictly into the fenced Audit container (Art. 6).
 */
export function renderCardsView(items, opts = {}) {
    const arr = list(items);
    const nonAudit = arr.filter((i) => i && i.family !== 'audit' && i.kind !== 'audit');
    const auditOnly = arr.filter((i) => i && (i.family === 'audit' || i.kind === 'audit'));
    const body = nonAudit.map((it) => renderCard(it, opts)).join('')
        + renderAuditFence(auditOnly, []);
    return body || '<div class="xr-ov-banner">No matching notes found.</div>';
}

// Matching identifiers do not attach another edition's notes to this text.
function renderEditions(opts) {
    if (!opts.networkEnabled || opts.ring === 'mine') return '';
    return list(opts.pageContext?.editionGroups).map((group, index) => renderEditionGroup(opts, group, index)).join('');
}

function renderEditionGroup(opts, group, index) {
    const search = group.search?.ring === opts.ring ? group.search : null;
    const button = (ring, label) => '<button type="button" class="xr-ov-btn" data-xr-ov-action="check-edition" data-group="' + index + '"'
        + ' data-ring="' + ring + '"' + (group.search?.busy ? ' disabled' : '') + '>' + label + '</button>';
    const rows = (entries, scope) => list(entries).map(e => {
        const href = safeHref(e.url);
        if (!href) return '';
        return '<li>' + (e.bridge ? '<span class="xr-ov-badge">' + esc(e.bridge) + '</span> ' : '')
            + '<a class="xr-ov-link" target="_blank" rel="noopener noreferrer" href="' + esc(href) + '">'
            + esc(e.title || href) + ' ↗</a><br><span class="xr-ov-muted">' + esc(new URL(href).host)
            + ' · ' + scope + ' · ' + authorChip(researcher(e.pubkey))
            + (e.version ? ' · arXiv v' + esc(e.version) : '')
            + (e.hash ? ' · <span title="' + esc(e.hash) + '">Text ' + esc(e.hash.slice(0, 10)) + '…</span>' : '')
            + '</span></li>';
    }).join('');
    const local = rows(group.editions, 'Circle');
    const seen = new Set(group.editions.map(e => e.id).filter(Boolean));
    const additional = list(search?.editions).filter(e => !seen.has(e.id));
    const remote = rows(additional, RING_LABELS[opts.ring]);
    const status = search?.busy ? 'Checking ' + group.label + '…' : search?.error ? search.error
        : search && !remote ? 'No other editions returned by responding relays.' : '';
    return '<section class="xr-ov-banner" style="overflow-wrap:anywhere"><strong>Related editions · ' + esc(group.label) + '</strong>'
        + '<div style="white-space:pre-wrap"><bdi>' + esc(group.key) + '</bdi></div>'
        + (group.version ? '<div>This page · arXiv v' + esc(group.version) + '</div>' : '')
        + '<p>Text and annotations may differ between sources.</p>'
        + (local ? '<ul>' + local + '</ul>' : '')
        + '<p>Relays will see the full ' + esc(group.label) + ' shown above when you search.</p>'
        + (opts.absence?.hasFollows ? button('network', 'Check people I follow') + ' ' : '')
        + button('everyone', 'Check all authors')
        + '<div role="status">' + esc(status) + (search?.failed ? ' Some relays didn’t answer.' : '') + '</div>'
        + (remote ? '<details' + (opts.ring === 'network' ? ' open' : '') + '><summary>Relay results ('
            + additional.length + ')</summary><ul>' + remote + '</ul></details>' : '')
        + '</section>';
}

/**
 * Render the full Context Drawer (`mode === 'list'`) with Scope Rings,
 * family filter toggles, Omissions & Corpus Context, and all anchored/unlocated notes.
 */
export function renderList(items, opts = {}) {
    const all = list(items);
    const showRejected = !!opts.showRejected;
    const hiddenFamilies = new Set(opts.hiddenFamilies || []);
    const activeTab = opts.tab || 'all';
    const rejectedCount = all.filter((i) => i && i.kind === 'extraction' && i.reviewState === 'rejected').length;

    // Populated-family toggle chips (MARGIN_DESIGN §4 D1/D2: only populated families show)
    const familyCounts = new Map();
    for (const it of all) {
        if (!it || (!showRejected && it.kind === 'extraction' && it.reviewState === 'rejected')) continue;
        const f = it.family || it.kind;
        familyCounts.set(f, (familyCounts.get(f) || 0) + 1);
    }
    const chipHtml = familyCounts.size > 1
        ? '<div class="xr-ov-chips">'
            + [...familyCounts.entries()].map(([fam, cnt]) => {
                const off = hiddenFamilies.has(fam) ? ' xr-ov-chip-pill--off' : '';
                return `<button type="button" class="xr-ov-chip-pill${off}" data-xr-ov-action="toggle-family" data-family="${esc(fam)}">${esc(fam)}: ${cnt}</button>`;
            }).join('')
            + '</div>'
        : '';

    const visible = all.filter((it) => {
        if (!it) return false;
        if (!showRejected && it.kind === 'extraction' && it.reviewState === 'rejected') return false;
        if (hiddenFamilies.has(it.family || it.kind)) return false;
        return true;
    });

    const corpusHtml = renderCorpusSection(opts.pageContext, true);
    const cardsHtml = renderCardsView(visible, opts);

    const tabsHtml = corpusHtml
        ? '<div class="xr-ov-tabs">'
            + `<button type="button" class="xr-ov-btn${activeTab === 'all' ? ' xr-ov-btn--active' : ''}" data-xr-ov-action="tab" data-tab="all">All</button>`
            + `<button type="button" class="xr-ov-btn${activeTab === 'corpus' ? ' xr-ov-btn--active' : ''}" data-xr-ov-action="tab" data-tab="corpus">Omissions &amp; Corpus</button>`
            + `<button type="button" class="xr-ov-btn${activeTab === 'notes' ? ' xr-ov-btn--active' : ''}" data-xr-ov-action="tab" data-tab="notes">Passage Notes (${visible.length})</button>`
            + '</div>'
        : '';

    const rejectedBtn = rejectedCount > 0
        ? `<button type="button" class="xr-ov-btn xr-ov-btn--quiet" data-xr-ov-action="toggle-rejected">${showRejected ? 'Hide' : 'Show'} rejected (${rejectedCount})</button>`
        : '';

    let main = '';
    if (activeTab === 'corpus') main = corpusHtml || '<div class="xr-ov-banner">No corpus-level briefs, contradictions, or audits yet.</div>';
    else if (activeTab === 'notes') main = chipHtml + cardsHtml;
    else main = corpusHtml + chipHtml + cardsHtml;

    return renderScopeRings(opts)
        + renderEditions(opts)
        + renderStealthEditBanner(opts.stealthEdit, opts.liveTextSample)
        + renderAbsenceBanner(opts)
        + tabsHtml
        + main
        + renderUnfollowedCollapsed(opts.unfollowedCollapsed)
        + rejectedBtn;
}

/**
 * Render the docked YouTube Watch-Page Context Strip (`mode === 'yt-dock'`).
 */
export function renderYouTubeDock(items, opts = {}) {
    const all = list(items).filter((i) => i && !(i.kind === 'extraction' && i.reviewState === 'rejected'));
    const timed = all.filter((i) => typeof i.seconds === 'number' && Number.isFinite(i.seconds))
        .sort((a, b) => a.seconds - b.seconds);
    const curSec = typeof opts.currentSeconds === 'number' ? opts.currentSeconds : -1;

    const jumpRows = timed.map((it) => {
        const end = it.endSeconds != null ? it.endSeconds : it.seconds + 8;
        const active = curSec >= it.seconds - 1 && curSec <= end + 1 ? ' xr-ov-yt-row--active' : '';
        const contra = it.hasContradiction ? ' xr-ov-yt-row--contra' : '';
        const preview = str((it.detail && (it.detail.text || it.detail.maneuver || it.detail.caseName)) || it.quote || KIND_LABELS[it.kind] || '');
        const ts = it.endSeconds != null
            ? `${formatSeconds(it.seconds)}–${formatSeconds(it.endSeconds)}`
            : formatSeconds(it.seconds);
        return `<button type="button" class="xr-ov-yt-row${active}${contra}" data-xr-ov-action="seek" data-sec="${esc(it.seconds)}" data-end-sec="${esc(end)}" data-item-id="${esc(it.id)}">`
            + `<span class="xr-ov-ts">${esc(ts)}</span>`
            + `<span style="flex:1;min-width:0"><strong style="font-size:11.5px">${esc(KIND_LABELS[it.kind] || it.kind)}</strong>`
            + (it.hasContradiction ? ' <span class="xr-ov-badge xr-ov-badge--contra">Contradicted</span>' : '')
            + `<div style="font-size:12px;color:#334155;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(preview.slice(0, 140))}</div></span>`
            + '</button>';
    }).join('');

    const corpusSummary = renderCorpusSection(opts.pageContext, true);

    return '<div class="xr-ov-head">'
        + '<span class="xr-ov-title xr-brand">X-Ray Video Context</span>'
        + '<div class="xr-ov-head-actions">'
        + '<button type="button" class="xr-ov-btn" data-xr-ov-action="open-reader">Reader</button>'
        + '</div></div>'
        + renderScopeRings(opts)
        + renderStealthEditBanner(opts.stealthEdit, '')
        + renderAbsenceBanner(opts)
        + (corpusSummary ? `<details class="xr-ov-details" open><summary>Omissions, Contradictions &amp; Corpus Context</summary>${corpusSummary}</details>` : '')
        + (jumpRows
            ? `<div class="xr-ov-subhead"><span>Timestamped Notes (${timed.length})</span></div><div class="xr-ov-yt-list">${jumpRows}</div>`
            : '<div class="xr-ov-muted">No timestamped notes yet for this video.</div>')
        + renderUnfollowedCollapsed(opts.unfollowedCollapsed);
}

/**
 * Render the personal note editor (`mode === 'new-note'`).
 */
export function renderNoteEditor(draft = {}, existing = null) {
    const quote = str((existing && existing.quote) || draft.quote || '');
    const sec = typeof (existing && existing.seconds) === 'number' ? existing.seconds
        : (typeof draft.seconds === 'number' ? draft.seconds : null);
    const text = str((existing && existing.text) || '');
    const title = existing ? 'Edit personal note' : 'Add personal note (local)';
    return '<div class="xr-ov-head">'
        + `<span class="xr-ov-title xr-brand">${esc(title)}</span>`
        + '<button type="button" class="xr-ov-btn xr-ov-btn--quiet" data-xr-ov-action="close">✕</button>'
        + '</div>'
        + (quote ? `<blockquote class="xr-ov-quote">“${esc(quote.slice(0, 260))}”</blockquote>` : '')
        + (sec !== null ? `<div class="xr-ov-muted">Timestamp: <span class="xr-ov-ts">${esc(formatSeconds(sec))}</span></div>` : '')
        + `<textarea class="xr-ov-textarea" id="xr-ov-note-input" maxlength="${NOTE_MAXLENGTH}" placeholder="Write your note (included in backups, shareable copies and enabled Vault sync)…">${esc(text)}</textarea>`
        + '<div class="xr-ov-card-actions">'
        + '<button type="button" class="xr-ov-btn xr-ov-btn--primary" data-xr-ov-action="save-note">Save note</button>'
        + '<button type="button" class="xr-ov-btn" data-xr-ov-action="cancel-note">Cancel</button>'
        + '</div>';
}
