// Privacy boundary allow-list for the inline overlay (THREAT_MODEL B14/G11).
//
// Everything the content script on a third-party web page is allowed to see
// MUST pass through `toLookupItems` and `toLookupSummary`. All private or
// authored text — claim text, note text, verdicts, assessments, rationales,
// caveats, author pubkeys, case brief prose, counter-notes — stays strictly
// inside the background worker and the cross-origin extension iframe.
//
// Pure module: zero DOM, zero storage, zero network.

export const LOOKUP_ALLOWED_KEYS = Object.freeze([
    'id',
    'kind',
    'family',
    'ring',
    'anchor',
    'quote',
    'seconds',
    'endSeconds',
    'railOnly',
    'allowFuzzy',
    'judgmentKinds',
    'hasContradiction',
    'hasPremiseAlert',
    'reviewState'
]);

/** Keys that MUST NEVER appear anywhere in a lookup response to a content script. */
export const LOOKUP_FORBIDDEN_KEYS = Object.freeze([
    'text',
    'content',
    'body',
    'note',
    'verdict',
    'verdicts',
    'assessment',
    'assessments',
    'stance',
    'labels',
    'rationale',
    'caveats',
    'pubkey',
    'author',
    'counter_note',
    'counterNote',
    'summary',
    'positions',
    'cruxes',
    'coverage_gaps',
    'why',
    'detail',
    'links',
    'evidence_for',
    'evidence_against'
]);

const SELECTOR_STRING_FIELDS = ['type', 'exact', 'prefix', 'suffix', 'conformsTo', 'value'];
const SELECTOR_NUMBER_FIELDS = ['start', 'end'];
const MAX_SELECTORS = 8;

function sanitizeSelector(sel) {
    if (!sel || typeof sel !== 'object' || Array.isArray(sel)) return null;
    const out = {};
    for (const k of SELECTOR_STRING_FIELDS) {
        if (typeof sel[k] === 'string') out[k] = sel[k];
    }
    for (const k of SELECTOR_NUMBER_FIELDS) {
        if (typeof sel[k] === 'number' && Number.isFinite(sel[k])) out[k] = sel[k];
    }
    return Object.keys(out).length ? out : null;
}

/**
 * Strip a W3C anchor (array or single selector) down to locating fields only.
 */
export function sanitizeAnchor(anchor) {
    if (Array.isArray(anchor)) {
        const list = anchor.slice(0, MAX_SELECTORS).map(sanitizeSelector).filter(Boolean);
        return list.length ? list : null;
    }
    return sanitizeSelector(anchor);
}

const VALID_JUDGMENT_KINDS = new Set(['assessment', 'verdict', 'integrity']);
const VALID_REVIEW_STATES = new Set(['unreviewed', 'accepted', 'rejected']);
const VALID_RINGS = new Set(['mine', 'circle', 'network', 'everyone']);

/**
 * Project full ContextItems down to the strict locating-only allow-list
 * safe to hand to a content script running in a third-party tab.
 *
 * Unfollowed `everyone`-ring items that have NOT been explicitly expanded
 * are never emitted here (evil-relay defense: strangers never auto-paint
 * highlights onto a web page).
 */
export function toLookupItems(items) {
    const out = [];
    for (const it of items || []) {
        if (!it || typeof it.id !== 'string' || !it.id) continue;
        if (it.collapsedUnfollowed) continue;
        if (it.pageLevelOnly) continue;
        const jKinds = Array.isArray(it.judgmentKinds)
            ? it.judgmentKinds.filter((k) => VALID_JUDGMENT_KINDS.has(k))
            : [];
        const reviewState = VALID_REVIEW_STATES.has(it.reviewState) ? it.reviewState : null;
        const ring = VALID_RINGS.has(it.ring) ? it.ring : 'mine';
        const seconds = typeof it.seconds === 'number' && Number.isFinite(it.seconds) && it.seconds >= 0
            ? it.seconds : null;
        const endSeconds = typeof it.endSeconds === 'number' && Number.isFinite(it.endSeconds)
            && seconds !== null && it.endSeconds > seconds
            ? it.endSeconds : null;
        out.push({
            id: it.id,
            kind: String(it.kind || ''),
            family: String(it.family || it.kind || ''),
            ring,
            anchor: sanitizeAnchor(it.anchor),
            quote: typeof it.quote === 'string' ? it.quote : '',
            seconds,
            endSeconds,
            railOnly: it.railOnly === true,
            allowFuzzy: it.allowFuzzy !== false,
            judgmentKinds: jKinds,
            hasContradiction: it.hasContradiction === true,
            hasPremiseAlert: it.hasPremiseAlert === true,
            reviewState
        });
    }
    return out;
}

/**
 * Project page-level context summary down to strictly numeric per-family
 * counts and booleans (zero prose, zero pubkeys, zero verdict states) so
 * the corner chip and YouTube dock know whether to mount.
 *
 * Honors CONSTITUTION Art. 5/6 (no fused cross-family judgment score):
 * every count is strictly per-family or a labeled coverage figure.
 */
export function toLookupSummary(projection) {
    const p = projection || {};
    const c = p.counts || {};
    const abs = p.absence || {};
    return {
        claims: Number(c.claims) || 0,
        contradictions: Number(c.contradictions) || 0,
        findings: Number(c.findings) || 0,
        questions: Number(c.questions) || 0,
        quotes: Number(c.quotes) || 0,
        audits: Number(c.audits) || 0,
        briefs: Number(c.briefs) || 0,
        responses: Number(c.responses) || 0,
        ...(c.bridgeNotices && { bridgeNotices: Number(c.bridgeNotices) || 0 }),
        extractions: Number(c.extractions) || 0,
        notes: Number(c.notes) || 0,
        pageContextCount: Number(c.pageContextCount) || 0,
        canCheckEditions: !!p.pageContext?.editionGroups?.length,
        hasRelatedEditions: !!p.pageContext?.editionGroups?.some(g => g.editions.length),
        unfollowedAuthors: Array.isArray(p.unfollowedCollapsed) ? p.unfollowedCollapsed.length : 0,
        hasStealthEditCandidate: !!(p.stealthEdit && p.stealthEdit.snapshotHash),
        hasBlossomArchive: !!(p.stealthEdit && p.stealthEdit.hasBlossomMedia),
        hasAnyRingBeyondMine: !!(abs.hasFollows || abs.circleCount > 0 || abs.networkChecked || abs.everyoneChecked),
        networkChecked: !!abs.networkChecked,
        everyoneChecked: !!abs.everyoneChecked
    };
}
