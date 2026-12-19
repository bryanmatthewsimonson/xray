// Captured & Normalized Question model — verbatim questions + generalized
// canonical FAQ forms (NOSTR wire kind 30072, storage key `article_questions`).
//
// Keeps a strict boundary between:
//   - Verbatim provenance (`verbatim`, `anchor`, `asked_by`, `directed_to`,
//     `asker_role`, `source_url`, `article_hash`, `blossom_sha256`), and
//   - Normalized generalization (`canonical_question`, `specificity`,
//     `question_type`, `answer_status`, `in_source_answer`, `beats`,
//     stamped with `suggested_by` model provenance).
//
// Storage: `Storage.get('article_questions', {})` keyed by deterministic id.

import { Storage } from './storage.js';
import { Crypto } from './crypto.js';
import { Utils } from './utils.js';
import { normalizeBeat } from './audit/beats.js';

export const QUESTIONS_STORAGE_KEY = 'article_questions';

export const QUESTION_TYPES = Object.freeze([
    'factual',
    'causal',
    'methodological',
    'normative',
    'objection',
    'clarification'
]);

export const QUESTION_TYPE_LABELS = Object.freeze({
    factual:        'Factual',
    causal:         'Causal / Why',
    methodological: 'Methodological / How',
    normative:      'Normative / Values',
    objection:      'Objection / Challenge',
    clarification:  'Clarification'
});

export const QUESTION_ASKER_ROLES = Object.freeze([
    'author',
    'host_interviewer',
    'guest_speaker',
    'audience',
    'commenter',
    'quoted_third_party'
]);

export const QUESTION_ASKER_ROLE_LABELS = Object.freeze({
    author:             'Author',
    host_interviewer:   'Host / interviewer',
    guest_speaker:      'Guest / speaker',
    audience:           'Audience',
    commenter:          'Commenter',
    quoted_third_party: 'Quoted third party'
});

export const QUESTION_ANSWER_STATUSES = Object.freeze([
    'open',
    'answered_in_source',
    'partially_answered',
    'disputed'
]);

export const QUESTION_ANSWER_STATUS_LABELS = Object.freeze({
    open:               'Open / unanswered',
    answered_in_source: 'Answered in source',
    partially_answered: 'Partially answered',
    disputed:           'Disputed'
});

export const QUESTION_SPECIFICITIES = Object.freeze(['specific', 'general']);

export function isValidQuestionType(v) { return QUESTION_TYPES.includes(v); }
export function isValidAskerRole(v) { return QUESTION_ASKER_ROLES.includes(v); }
export function isValidAnswerStatus(v) { return QUESTION_ANSWER_STATUSES.includes(v); }
export function isValidSpecificity(v) { return QUESTION_SPECIFICITIES.includes(v); }

function normalizeVerbatimKey(text) {
    return String(text || '').trim().replace(/\s+/g, ' ').toLowerCase();
}

export async function generateQuestionId(sourceUrl, verbatim) {
    const url = Utils.normalizeUrl(sourceUrl || '');
    const key = `${url}|${normalizeVerbatimKey(verbatim)}`;
    const hash = await Crypto.sha256(key);
    return `question_${hash.slice(0, 16)}`;
}

function cleanEntityIds(raw) {
    if (!Array.isArray(raw)) return [];
    const seen = new Set();
    const out = [];
    for (const item of raw) {
        const id = typeof item === 'string' ? item.trim() : String((item && item.entity_id) || '').trim();
        if (id && !seen.has(id)) {
            seen.add(id);
            out.push(id);
        }
    }
    return out;
}

function cleanBeats(raw) {
    if (!Array.isArray(raw)) return [];
    const seen = new Set();
    for (const b of raw) {
        const norm = normalizeBeat(b);
        if (norm) seen.add(norm);
    }
    return [...seen];
}

export function normalizeQuestionRecord(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const verbatim = String(raw.verbatim || '').trim();
    if (!verbatim) return null;

    const qType = isValidQuestionType(raw.question_type) ? raw.question_type : 'factual';
    const role = isValidAskerRole(raw.asker_role) ? raw.asker_role : 'author';
    const status = isValidAnswerStatus(raw.answer_status) ? raw.answer_status : 'open';
    const spec = isValidSpecificity(raw.specificity) ? raw.specificity : 'specific';
    const canonical = String(raw.canonical_question || '').trim().slice(0, 600);

    return {
        id: String(raw.id || ''),
        verbatim: verbatim.slice(0, 2000),
        canonical_question: canonical || verbatim.slice(0, 600),
        specificity: spec,
        question_type: qType,
        asked_by: String(raw.asked_by || '').trim().slice(0, 200),
        asked_by_entity_id: raw.asked_by_entity_id ? String(raw.asked_by_entity_id).trim() : null,
        directed_to: String(raw.directed_to || '').trim().slice(0, 200),
        directed_to_entity_id: raw.directed_to_entity_id ? String(raw.directed_to_entity_id).trim() : null,
        asker_role: role,
        answer_status: status,
        in_source_answer: String(raw.in_source_answer || '').trim().slice(0, 2000),
        in_source_answer_anchor: raw.in_source_answer_anchor || null,
        beats: cleanBeats(raw.beats),
        about: cleanEntityIds(raw.about),
        source_url: Utils.normalizeUrl(raw.source_url || ''),
        source_title: String(raw.source_title || '').trim().slice(0, 300),
        article_hash: typeof raw.article_hash === 'string' ? raw.article_hash.trim().toLowerCase() : '',
        blossom_sha256: typeof raw.blossom_sha256 === 'string' ? raw.blossom_sha256.trim().toLowerCase() : '',
        anchor: raw.anchor || null,
        suggested_by: String(raw.suggested_by || 'user').trim().slice(0, 120) || 'user',
        created: Number(raw.created) || Math.floor(Date.now() / 1000),
        updated: Number(raw.updated) || Math.floor(Date.now() / 1000),
        publishedAt: raw.publishedAt || null,
        publishedEventId: raw.publishedEventId || null,
        publishedPubkey: raw.publishedPubkey || null,
        publishedPubkeys: Array.isArray(raw.publishedPubkeys) ? [...raw.publishedPubkeys] : []
    };
}

export const QuestionModel = {
    get: async (id) => {
        if (!id) return null;
        const all = await Storage.get(QUESTIONS_STORAGE_KEY, {});
        return all[id] ? normalizeQuestionRecord(all[id]) : null;
    },

    getAll: async () => {
        const all = await Storage.get(QUESTIONS_STORAGE_KEY, {});
        const out = {};
        for (const [id, rec] of Object.entries(all || {})) {
            const norm = normalizeQuestionRecord(rec);
            if (norm) out[id] = norm;
        }
        return out;
    },

    list: async () => {
        const all = await QuestionModel.getAll();
        return Object.values(all).sort((a, b) => (b.created || 0) - (a.created || 0));
    },

    getForUrl: async (url) => {
        const norm = Utils.normalizeUrl(url || '');
        if (!norm) return [];
        const list = await QuestionModel.list();
        return list.filter((q) => q.source_url === norm);
    },

    create: async (fields) => {
        const given = fields || {};
        const verbatim = String(given.verbatim || '').trim();
        if (!verbatim) throw new Error('Question requires non-empty verbatim text.');
        const sourceUrl = Utils.normalizeUrl(given.source_url || '');
        if (!sourceUrl) throw new Error('Question requires a normalized source_url.');

        const id = await generateQuestionId(sourceUrl, verbatim);
        const all = await Storage.get(QUESTIONS_STORAGE_KEY, {});
        if (all[id]) return normalizeQuestionRecord(all[id]);

        const now = Math.floor(Date.now() / 1000);
        const record = normalizeQuestionRecord({
            ...given,
            id,
            verbatim,
            source_url: sourceUrl,
            created: Number(given.created) || now,
            updated: now,
            publishedAt: given.publishedAt || null,
            publishedEventId: given.publishedEventId || null,
            publishedPubkey: given.publishedPubkey || null,
            publishedPubkeys: Array.isArray(given.publishedPubkeys) ? given.publishedPubkeys : []
        });
        all[id] = record;
        await Storage.set(QUESTIONS_STORAGE_KEY, all);
        Utils.log('Saved captured question:', id, record.question_type);
        return record;
    },

    update: async (id, patch = {}) => {
        const all = await Storage.get(QUESTIONS_STORAGE_KEY, {});
        if (!all[id]) throw new Error(`Question not found: ${id}`);
        const prev = normalizeQuestionRecord(all[id]);
        const merged = normalizeQuestionRecord({
            ...prev,
            ...patch,
            id: prev.id,
            verbatim: prev.verbatim,
            source_url: prev.source_url,
            created: prev.created,
            updated: Math.floor(Date.now() / 1000)
        });
        all[id] = merged;
        await Storage.set(QUESTIONS_STORAGE_KEY, all);
        return merged;
    },

    delete: async (id) => {
        const all = await Storage.get(QUESTIONS_STORAGE_KEY, {});
        if (!all[id]) return false;
        delete all[id];
        await Storage.set(QUESTIONS_STORAGE_KEY, all);
        return true;
    },

    markPublished: async (id, eventId, pubkey) => {
        const all = await Storage.get(QUESTIONS_STORAGE_KEY, {});
        const cur = all[id];
        if (!cur) return null;
        const pks = Array.isArray(cur.publishedPubkeys) ? [...cur.publishedPubkeys] : [];
        if (pubkey && !pks.includes(pubkey)) pks.push(pubkey);
        const updated = {
            ...cur,
            publishedAt: Math.floor(Date.now() / 1000),
            publishedEventId: eventId || cur.publishedEventId || null,
            publishedPubkey: pubkey || cur.publishedPubkey || null,
            publishedPubkeys: pks
        };
        all[id] = updated;
        await Storage.set(QUESTIONS_STORAGE_KEY, all);
        return normalizeQuestionRecord(updated);
    }
};
