import { isLocalClaimId, makeClaimRefCanonicalizer } from '../shared/claim-ref.js';
import { EvidenceLinker, EVIDENCE_RELATIONSHIP_LABELS, parseRelationshipEvent } from '../shared/evidence-linker.js';
import { claimChunkText, countTokens, tokenize } from '../shared/rag/chunker.js';
import { cachedClaimVectors, RAG_DB_NAME } from '../shared/rag/index-store.js';
import { cosineSimilarity, rankByBm25 } from '../shared/rag/retrieval.js';
import { Utils } from '../shared/utils.js';

const name = s => String(s || '').trim().replace(/\s+/g, ' ').toLowerCase();
const words = item => [...new Set([item.text, item.quote].filter(Boolean))].join('\n');
const unknown = /^(?:(?:unknown|unidentified|anonymous)(?: speaker)?|speaker|voice|host|interviewer|guest|narrator)(?:[\s_#-]*[a-z0-9]+)?$/i;
function sameSpeaker(a, b) {
    if (a.speakerId && b.speakerId) return a.speakerId === b.speakerId;
    const speaker = name(a.speaker);
    return !!speaker && !unknown.test(speaker) && !speaker.startsWith('entity_') && speaker === name(b.speaker);
}

// Observable wording cues only. Neither a difference nor similarity
// establishes a relationship, and none of these labels goes on the wire.
const negated = /\b(?:no|not|never|neither|none|without|cannot|[a-z]+n['’]t)\b/i;
const numerals = 'zero one two three four five six seven eight nine ten eleven twelve'.split(' ');
function quantities(text) {
    const values = new Map();
    for (const [token] of text.toLowerCase().matchAll(/\b(?:\d+(?:[,.]\d+)*|[a-z]+)\b%?/g)) {
        const number = numerals.indexOf(token);
        if (number !== -1) values.set(String(number), token);
        else if (/^\d/.test(token)) values.set(token.replace(/,(?=\d{3}\b)/g, ''), token);
    }
    return values;
}
const changes = [
    [/\b(?:increas(?:e|ed|ing|es)|rose|ris(?:e|ing)|higher)\b/i, /\b(?:decreas(?:e|ed|ing|es)|fell|fall(?:ing)?|lower)\b/i],
    [/\b(?:allow|approve|permit|accept)(?:s|d|ed|ted)?\b/i, /\b(?:ban|banned|prohibit|reject|forbid|denied|deny)(?:s|ed)?\b/i]
];
const categorical = /\b(?:always|certainly|definitely|must|proves?|will|guarantees?)\b/i;
const qualified = /\b(?:sometimes|occasionally|possibly|may|might|could|suggests?|likely)\b/i;
function difference(a, b) {
    if (negated.test(a) !== negated.test(b)) return 'Negation in one claim';
    if (changes.some(([yes, no]) => yes.test(a) !== yes.test(b) && no.test(a) !== no.test(b) && yes.test(a) !== no.test(a))) {
        return 'Contrasting terms';
    }
    if (categorical.test(a) !== categorical.test(b) && qualified.test(a) !== qualified.test(b) &&
        categorical.test(a) !== qualified.test(a)) {
        return 'Different certainty wording';
    }
    const x = quantities(a), y = quantities(b);
    const year = n => /^(?:19|20)\d{2}$/.test(n);
    for (const [n, left] of x) {
        if (y.has(n)) continue;
        for (const [m, right] of y) {
            if (x.has(m) || year(n) !== year(m) || n.endsWith('%') !== m.endsWith('%')) continue;
            return (year(n) ? 'Years differ' : 'Figures differ') + ' · ' + left + ' / ' + right;
        }
    }
    return '';
}

function sharedWords(seed, terms) {
    // Present real words from the selected passage, never stemmer output.
    return [...new Set(terms.map(t => seed.get(t)))].slice(0, 3).join(', ');
}

export function rankSuggestions(other, rows, { links = new Map(), similarities = new Map() } = {}) {
    const text = words(other);
    const seed = new Map();
    for (const word of text.toLowerCase().match(/[a-z][a-z'-]*/g) || []) {
        if (!numerals.includes(word) && !negated.test(word)) {
            for (const term of tokenize(word)) seed.set(term, word);
        }
    }
    const subjects = new Set((other.subjects || []).map(name));
    const chunks = rows.map(row => {
        const body = words(row.item);
        return { row, text: body, kind: 'claim', ...countTokens(tokenize(body)) };
    });
    const hits = new Map(rankByBm25(text, chunks).map(h => [h.chunk.row, h]));
    const results = [];
    for (const row of rows) {
        const { item } = row;
        const hit = hits.get(row);
        const terms = hit?.matchedTerms.filter(t => seed.has(t)) || [];
        const speaker = sameSpeaker(other, item);
        const subject = item.subjects?.find(s => subjects.has(name(s)));
        const linked = links.get(item.claimId);
        const similarity = similarities.get(item.claimId) || 0;
        const semantic = similarity >= 0.72;
        if (!terms.length && !subject && !linked && !semantic && !speaker) continue;
        const change = difference(other.text || other.quote, item.text || item.quote);
        const topical = terms.length >= 2 || semantic || subject || linked ||
            (terms.length === 1 && (speaker || seed.size === 1 || change === 'Contrasting terms'));
        if (!topical && !speaker) continue;
        const cue = topical ? change : '';
        const reason = [cue, speaker && 'Same speaker', subject && 'About ' + subject,
            semantic && 'Similar meaning', terms.length && 'Shared words · ' + sharedWords(seed, terms)].filter(Boolean);
        const score = (hit?.score || 0) + (semantic ? 5 * similarity : 0) + (subject ? 2 : 0) +
            (speaker ? 2 : 0) + (cue ? 3 : 0) + (linked ? 1 : 0);
        results.push({ ...row, score, speaker, cue, reason, linked, topical: !!topical });
    }
    // Give new leads from different sources the first slots. A second
    // statement from the same work remains available further down.
    const seen = new Set();
    results.sort((a, b) => b.score - a.score);
    for (const row of results) {
        const key = Utils.normalizeUrl(row.entry.url);
        row.group = row.linked ? 3 : !row.topical ? 2 : seen.has(key) ? 1 : 0;
        if (!row.group) seen.add(key);
    }
    return results.sort((a, b) => a.group - b.group || b.score - a.score);
}

async function knownLinks(other, rows, events) {
    if (!other.claimId) return new Map();
    const [canonical, records] = await Promise.all([makeClaimRefCanonicalizer(), EvidenceLinker.getAll()]);
    const selected = canonical(other.claimId);
    const linked = new Map();
    function add(source, target, relationship) {
        const a = canonical(source), b = canonical(target);
        const counterpart = a === selected ? b : b === selected ? a : '';
        const label = EVIDENCE_RELATIONSHIP_LABELS[relationship];
        if (counterpart && typeof label === 'string') {
            if (!linked.has(counterpart)) linked.set(counterpart, new Set());
            linked.get(counterpart).add(label);
        }
    }
    for (const r of Object.values(records)) add(r.source_claim_id, r.target_claim_id, r.relationship);
    for (const event of events) {
        if (event.kind !== 30055) continue;
        const r = parseRelationshipEvent(event);
        if (r) add(r.source.coord, r.target.coord, r.relationship);
    }
    const found = new Map();
    for (const { item } of rows) {
        const labels = linked.get(canonical(item.claimId));
        if (labels) found.set(item.claimId, [...labels].join(', '));
    }
    return found;
}

async function similaritiesFor(other, rows) {
    const result = new Map();
    if (!isLocalClaimId(other.claimId) || !globalThis.indexedDB) return result;
    const db = globalThis.indexedDB;
    if (db.databases && !(await db.databases()).some(info => info.name === RAG_DB_NAME)) return result;
    // A not-yet-saved draft has no indexed ID. An identical indexed input
    // from another source can supply its vector without sending any text.
    const input = claimChunkText(other);
    const twin = other.draft && rows.find(r => isLocalClaimId(r.item.claimId) && claimChunkText(r.item) === input);
    const cached = await cachedClaimVectors(twin ? twin.item.claimId : other.claimId);
    if (!cached.length) return result;
    const vectors = new Map(cached.map(v => [v.chunk.claimId, v]));
    function vector(item, url, hash) {
        const entry = vectors.get(item.claimId);
        if (!entry || entry.chunk.text !== claimChunkText(item) || entry.chunk.url !== Utils.normalizeUrl(url) ||
            (hash && entry.chunk.articleHash && hash !== entry.chunk.articleHash)) return null;
        return entry.vector;
    }
    const seed = twin ? vector(twin.item, twin.entry.url, twin.entry.articleHash) : vector(other, other.url, other.hash);
    if (seed) for (const { item, entry } of rows) {
        const candidate = vector(item, entry.url, entry.articleHash);
        if (candidate) result.set(item.claimId, cosineSimilarity(seed, candidate));
    }
    return result;
}

export async function suggestClaims(other, rows, events) {
    // Optional local data must never block ordinary claim search.
    const [links, similarities] = await Promise.all([
        knownLinks(other, rows, events).catch(() => new Map()),
        similaritiesFor(other, rows).catch(() => new Map())
    ]);
    return rankSuggestions(other, rows, { links, similarities });
}
