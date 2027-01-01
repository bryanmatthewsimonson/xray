// TypeSafe Jev entity resolution, manual-tag classification, and registry
// hygiene helpers — Slices J.3 & J.4.
//
// PURE module: no chrome.*, no network, no DOM.
// Keeps `corpus-v9` article extracts 100% registry-free by running semantic
// entity matching strictly at ACCEPT time (or manual selection time) over a
// compact local shortlist of existing canonical registry records.
//
// CONSTITUTION Art. 6 compliance:
//   - Numeric Jev probabilities are used strictly inside this module for
//     thresholding and ordering; returned resolution candidates carry ONLY
//     canonical IDs so `entity-resolution.js` emits zero numeric fields and
//     never auto-merges.

import { canonicalIdOf } from './entity-model.js';

export const JEV_ENTITY_VERSION = 'jev-entity-v1';
export const ENTITY_MATCH_THRESHOLD = 0.78;
export const ENTITY_HOMONYM_FLOOR = 0.25;
export const MAX_SHORTLIST_CANDIDATES = 12;

export const CLASSIFIABLE_ENTITY_TYPES = Object.freeze(['person', 'organization', 'place', 'thing']);

export const ENTITY_TYPE_CRITERIA = Object.freeze({
    person:
        'A named individual human being (living or historical), speaker, author, official, or public figure.',
    organization:
        'An institution, company, government agency, court, legislature, NGO, university, news outlet, political party, or institutional metonym acting as an organization (e.g. "the White House announced").',
    place:
        'A geographical location, country, state, city, region, address, landmark, or physical building referred to as a location.',
    thing:
        'A named non-person/non-org/non-place subject: scientific study/paper, book, lawsuit/court case, statute/bill, product, drug/vaccine, policy program, historical event, or concept.'
});

export const ENTITY_SUBTYPE_CRITERIA = Object.freeze({
    individual:      'A person or public figure',
    'media-outlet':  'A newspaper, magazine, broadcast network, newsletter, or podcast publication',
    'gov-agency':    'A government department, agency, regulator, military branch, central bank, or court',
    company:         'A commercial business, corporation, or startup',
    'ngo-org':       'A nonprofit, university, think tank, international body, or advocacy group',
    location:        'A city, region, nation, geographic feature, or physical venue',
    'study-paper':   'A scientific study, academic paper, preprint, report, or dataset',
    'law-lawsuit':   'A statute, bill, regulation, treaty, or court case',
    'product-tech':  'A commercial product, software system, drug, medical intervention, or technology',
    'event-concept': 'A named historical event, operation, doctrine, theory, or policy concept',
    other:           'None of the specific subtypes above'
});

function normWords(text) {
    return String(text || '')
        .toLowerCase()
        .replace(/['’.]/g, '')
        .split(/[^a-z0-9]+/i)
        .filter(Boolean);
}

function acronymOf(name) {
    const words = normWords(name).filter((w) => !['the', 'of', 'for', 'and', 'in', 'on', 'to', 'at'].includes(w));
    if (words.length < 2) return '';
    return words.map((w) => w[0]).join('');
}

function trigrams(text) {
    const s = `  ${String(text || '').toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim()}  `;
    const out = new Set();
    for (let i = 0; i <= s.length - 3; i++) out.add(s.slice(i, i + 3));
    return out;
}

function trigramOverlap(a, b) {
    const ta = trigrams(a);
    const tb = trigrams(b);
    if (ta.size === 0 || tb.size === 0) return 0;
    let inter = 0;
    for (const t of ta) if (tb.has(t)) inter++;
    return inter / (ta.size + tb.size - inter);
}

function acronymMatches(a, b) {
    const ca = String(a || '').toLowerCase().replace(/[^a-z0-9]/g, '');
    const cb = String(b || '').toLowerCase().replace(/[^a-z0-9]/g, '');
    if (!ca || !cb) return false;
    const acA = acronymOf(a);
    const acB = acronymOf(b);
    if (ca.length >= 2 && ca.length <= 8 && acB && (ca === acB || acB.startsWith(ca))) return true;
    if (cb.length >= 2 && cb.length <= 8 && acA && (cb === acA || acA.startsWith(cb))) return true;
    return false;
}

function tokenOverlapScore(a, b) {
    const wa = normWords(a);
    const wb = normWords(b);
    if (wa.length === 0 || wb.length === 0) return 0;
    let hits = 0;
    for (const x of wa) {
        if (wb.some((y) => y === x || (x.length >= 3 && y.startsWith(x)) || (y.length >= 3 && x.startsWith(y)))) {
            hits++;
        }
    }
    return hits / Math.max(wa.length, wb.length);
}

/**
 * Group registry records into canonical root summaries (including alias names).
 */
export function canonicalRegistryEntries(recordsById = {}) {
    const all = recordsById || {};
    const byRoot = new Map();
    for (const rec of Object.values(all)) {
        if (!rec || !rec.id || !rec.name) continue;
        const rootId = canonicalIdOf(rec.id, all);
        const root = all[rootId] || rec;
        if (!root || !root.id || !root.name || root.type === 'case') continue;
        let entry = byRoot.get(root.id);
        if (!entry) {
            entry = {
                id: root.id,
                name: String(root.name),
                type: String(root.type || 'thing'),
                description: String(root.description || '').slice(0, 180),
                aliases: []
            };
            byRoot.set(root.id, entry);
        }
        if (rec.id !== root.id && !entry.aliases.includes(rec.name)) {
            entry.aliases.push(String(rec.name));
        }
    }
    return [...byRoot.values()];
}

function candidateRecallSignal(name, type, entry) {
    const allNames = [entry.name, ...entry.aliases];
    let best = 0;
    for (const n of allNames) {
        if (n.toLowerCase().trim() === String(name || '').toLowerCase().trim()) {
            best = Math.max(best, 1.0);
            continue;
        }
        if (acronymMatches(name, n)) best = Math.max(best, 0.85);
        best = Math.max(best, tokenOverlapScore(name, n) * 0.8);
        best = Math.max(best, trigramOverlap(name, n) * 0.75);
    }
    if (best <= 0) return 0;
    // Slight preference for same-type records while keeping strong cross-type matches reachable.
    return type && entry.type === type ? best + 0.08 : best;
}

/**
 * Local zero-network shortlist of existing canonical entities that might
 * semantically match a proposed `{ name, type }`.
 */
export function shortlistRegistryCandidates(proposal = {}, recordsById = {}, { limit = MAX_SHORTLIST_CANDIDATES, excludeIds = [] } = {}) {
    const name = String(proposal.name || '').trim();
    const type = proposal.type || '';
    if (!name) return [];
    const excluded = new Set(excludeIds);
    const entries = canonicalRegistryEntries(recordsById);
    const scored = [];
    for (const e of entries) {
        if (excluded.has(e.id)) continue;
        const sig = candidateRecallSignal(name, type, e);
        if (sig >= 0.16) scored.push({ entry: e, sig });
    }
    scored.sort((a, b) => b.sig - a.sig || a.entry.name.localeCompare(b.entry.name));
    return scored.slice(0, Math.max(1, limit)).map((s) => s.entry);
}

/**
 * Build one Jev request to resolve a proposed entity mention against a
 * shortlisted set of existing registry candidates.
 */
export function buildEntityResolutionRequest({ mention, proposedType = '', contextSnippet = '', candidates = [] } = {}) {
    const cleanMention = String(mention || '').trim().slice(0, 160);
    const cleanContext = String(contextSnippet || '').replace(/\s+/g, ' ').trim().slice(0, 900);
    const compactCandidates = (Array.isArray(candidates) ? candidates : []).slice(0, MAX_SHORTLIST_CANDIDATES).map((c, idx) => ({
        index: idx,
        name: String(c.name || ''),
        type: String(c.type || ''),
        aliases: Array.isArray(c.aliases) ? c.aliases.slice(0, 6) : [],
        description: String(c.description || '').slice(0, 160)
    }));

    const state = {
        mention: cleanMention,
        proposed_type: String(proposedType || ''),
        context_excerpt: cleanContext,
        candidates: compactCandidates
    };

    const questions = {
        entity_type: {
            type: 'choice',
            instructions: `Based on the context excerpt, which X-Ray entity type best fits "${cleanMention}"?`,
            criteria: { ...ENTITY_TYPE_CRITERIA }
        }
    };

    compactCandidates.forEach((c, idx) => {
        questions[`match_${idx}`] = {
            type: 'noul',
            instructions: `In this context excerpt, does "${cleanMention}" refer to the exact same real-world entity as candidate ${idx} ("${c.name}", ${c.type})? Answer false for distinct people/places/orgs that merely share a similar name.`
        };
    });

    return { state, questions, candidates: (Array.isArray(candidates) ? candidates : []).slice(0, MAX_SHORTLIST_CANDIDATES) };
}

function clampProb(v) {
    const n = Number(v);
    if (!Number.isFinite(n)) return null;
    return Math.max(0, Math.min(1, n));
}

/**
 * Interpret Jev resolution answers into ordered matchedIds + homonym warnings.
 * Probabilities stay internal — callers pass `matchedIds` into
 * `mergeSemanticCandidates` so candidate objects stay score-free (Art. 6).
 */
export function interpretEntityResolution(answers = {}, candidates = [], {
    threshold = ENTITY_MATCH_THRESHOLD,
    homonymFloor = ENTITY_HOMONYM_FLOOR
} = {}) {
    const matched = [];
    const unlikelyIds = [];
    const list = Array.isArray(candidates) ? candidates : [];

    list.forEach((c, idx) => {
        const entry = answers && answers[`match_${idx}`];
        const prob = entry && typeof entry === 'object' ? clampProb(entry.noul) : null;
        if (prob === null) return;
        if (prob >= threshold) matched.push({ id: c.id, prob });
        else if (prob <= homonymFloor) unlikelyIds.push(c.id);
    });
    matched.sort((a, b) => b.prob - a.prob || a.id.localeCompare(b.id));

    const typeAns = answers && answers.entity_type && typeof answers.entity_type === 'object'
        ? answers.entity_type : {};
    const suggestedType = CLASSIFIABLE_ENTITY_TYPES.includes(typeAns.choice) ? typeAns.choice : null;
    const typeProb = suggestedType && typeAns.probabilities
        ? clampProb(typeAns.probabilities[suggestedType]) : null;

    return {
        version: JEV_ENTITY_VERSION,
        matchedIds: matched.map((m) => m.id),
        unlikelyIds,
        suggestedType,
        typeProb
    };
}

/**
 * Build one Jev request for manual text-selection classification in the
 * Reader entity tagger (type + subtype + optional semantic registry matches).
 */
export function buildEntityClassifyRequest({ selectedText, contextSnippet = '', candidates = [] } = {}) {
    const text = String(selectedText || '').trim().slice(0, 160);
    const context = String(contextSnippet || '').replace(/\s+/g, ' ').trim().slice(0, 900);
    const compactCandidates = (Array.isArray(candidates) ? candidates : []).slice(0, 8).map((c, idx) => ({
        index: idx,
        name: String(c.name || ''),
        type: String(c.type || ''),
        aliases: Array.isArray(c.aliases) ? c.aliases.slice(0, 4) : [],
        description: String(c.description || '').slice(0, 140)
    }));

    const state = {
        selected_text: text,
        context_excerpt: context,
        ...(compactCandidates.length ? { existing_candidates: compactCandidates } : {})
    };

    const questions = {
        entity_type: {
            type: 'choice',
            instructions: `Classify "${text}" in this context into its X-Ray entity type.`,
            criteria: { ...ENTITY_TYPE_CRITERIA }
        },
        subtype: {
            type: 'choice',
            instructions: `Pick the most specific subtype for "${text}" in this context.`,
            criteria: { ...ENTITY_SUBTYPE_CRITERIA }
        },
        is_institutional_metonym: {
            type: 'noul',
            instructions: `Is "${text}" used here as a metonym for an institution or government acting (e.g. "Washington warned", "the White House announced") rather than a physical geographical place?`
        }
    };

    compactCandidates.forEach((c, idx) => {
        questions[`match_${idx}`] = {
            type: 'noul',
            instructions: `In this context, does "${text}" refer to the exact same real-world entity as existing_candidates[${idx}] ("${c.name}", ${c.type})?`
        };
    });

    return { state, questions, candidates: (Array.isArray(candidates) ? candidates : []).slice(0, 8) };
}

export function interpretEntityClassification(answers = {}, candidates = []) {
    const typeAns = answers && answers.entity_type && typeof answers.entity_type === 'object'
        ? answers.entity_type : {};
    const subtypeAns = answers && answers.subtype && typeof answers.subtype === 'object'
        ? answers.subtype : {};
    const metonymEntry = answers && answers.is_institutional_metonym;
    const isMetonym = !!(metonymEntry && clampProb(metonymEntry.noul) >= 0.70);

    let suggestedType = CLASSIFIABLE_ENTITY_TYPES.includes(typeAns.choice) ? typeAns.choice : null;
    if (suggestedType === 'place' && isMetonym) {
        suggestedType = 'organization';
    }

    const typeProb = suggestedType && typeAns.probabilities
        ? clampProb(typeAns.probabilities[suggestedType]) : null;
    const subtype = (typeof subtypeAns.choice === 'string' && Object.prototype.hasOwnProperty.call(ENTITY_SUBTYPE_CRITERIA, subtypeAns.choice))
        ? subtypeAns.choice : null;

    const matched = [];
    (Array.isArray(candidates) ? candidates : []).forEach((c, idx) => {
        const entry = answers && answers[`match_${idx}`];
        const prob = entry && typeof entry === 'object' ? clampProb(entry.noul) : null;
        if (prob !== null && prob >= ENTITY_MATCH_THRESHOLD) matched.push({ id: c.id, prob });
    });
    matched.sort((a, b) => b.prob - a.prob || a.id.localeCompare(b.id));

    return {
        version: JEV_ENTITY_VERSION,
        suggestedType,
        typeProb,
        subtype,
        isMetonym,
        matchedIds: matched.map((m) => m.id)
    };
}

function hygienePairKey(a, b) {
    return [a.id, b.id].sort().join('|');
}

const MAX_HYGIENE_PAIRS = 24;

// Keep just the evidence needed to resume a scan. Never copy descriptions,
// alias lists or whole registry records into the saved review.
export function compactHygienePairs(flagged) {
    if (!Array.isArray(flagged)) return [];
    const valid = e => typeof e?.id === 'string' && e.id && typeof e.name === 'string' && e.name
        && CLASSIFIABLE_ENTITY_TYPES.includes(e.type);
    const side = ({ id, name, type }) => ({ id, name, type });
    return flagged.slice(0, MAX_HYGIENE_PAIRS)
        .filter(f => valid(f?.a) && valid(f.b) && Number.isFinite(f.prob) && f.prob >= 0 && f.prob <= 1)
        .map(({ a, b, prob }) => ({ a: side(a), b: side(b), prob }));
}

/**
 * Find top candidate pairs across an entity registry for Slice J.4 batch
 * hygiene scanning (acronyms, nicknames, near-trigram names, cross-type dupes).
 */
export function buildRegistryHygienePairs(recordsById = {}, { maxPairs = MAX_HYGIENE_PAIRS, dismissedKeys = new Set() } = {}) {
    const entries = canonicalRegistryEntries(recordsById);
    const pairs = [];
    for (let i = 0; i < entries.length; i++) {
        for (let j = i + 1; j < entries.length; j++) {
            const a = entries[i];
            const b = entries[j];
            if (dismissedKeys.has(hygienePairKey(a, b))) continue;
            const sig = Math.max(
                candidateRecallSignal(a.name, a.type, b),
                candidateRecallSignal(b.name, b.type, a)
            );
            if (sig >= 0.24) {
                pairs.push({ a, b, sig });
            }
        }
    }
    pairs.sort((x, y) => y.sig - x.sig || x.a.name.localeCompare(y.a.name));
    return pairs.slice(0, maxPairs).map(({ a, b }) => ({ a, b }));
}

// Reconcile the original ranked scan with the current registry. After
// A → B, an A/C suggestion must act on B/C or it could undo the first
// link. Keep the scored names for display and the original scan for undo.
export function pendingHygienePairs(flagged, entities, dismissedKeys = new Set()) {
    const pending = [];
    const seen = new Set();
    // A rename or type correction keeps the ID, but invalidates the old estimate.
    const unchanged = e => entities[e.id]?.name === e.name && entities[e.id]?.type === e.type;
    for (const suggestion of flagged) {
        if (!unchanged(suggestion.a) || !unchanged(suggestion.b)) continue;
        const a = entities[canonicalIdOf(suggestion.a.id, entities)];
        const b = entities[canonicalIdOf(suggestion.b.id, entities)];
        if (!a || !b || a.id === b.id) continue;
        const key = hygienePairKey(a, b);
        if (seen.has(key) || dismissedKeys.has(key)
            || dismissedKeys.has(hygienePairKey(suggestion.a, suggestion.b))) continue;
        seen.add(key);
        pending.push({ a, b, suggestion });
    }
    return pending;
}

export function buildHygieneBatchRequest(pairs = []) {
    const cleanPairs = (Array.isArray(pairs) ? pairs : []).slice(0, MAX_HYGIENE_PAIRS).map((p, idx) => ({
        index: idx,
        a: { id: p.a.id, name: p.a.name, type: p.a.type, aliases: p.a.aliases || [], description: p.a.description || '' },
        b: { id: p.b.id, name: p.b.name, type: p.b.type, aliases: p.b.aliases || [], description: p.b.description || '' }
    }));
    const state = { candidate_pairs: cleanPairs };
    const questions = {};
    cleanPairs.forEach((p, idx) => {
        questions[`same_${idx}`] = {
            type: 'noul',
            instructions: `Do pair ${idx} entities A ("${p.a.name}", ${p.a.type}) and B ("${p.b.name}", ${p.b.type}) clearly refer to the exact same real-world entity (duplicate or alias)?`
        };
    });
    return { state, questions, pairs: cleanPairs };
}

export function interpretHygieneBatch(answers = {}, pairs = [], { threshold = 0.78 } = {}) {
    const flagged = [];
    (Array.isArray(pairs) ? pairs : []).forEach((p, idx) => {
        const entry = answers && answers[`same_${idx}`];
        const prob = entry && typeof entry === 'object' ? clampProb(entry.noul) : null;
        if (prob !== null && prob >= threshold) {
            flagged.push({
                a: p.a,
                b: p.b,
                prob: Math.round(prob * 1000) / 1000
            });
        }
    });
    flagged.sort((x, y) => y.prob - x.prob);
    return flagged;
}
