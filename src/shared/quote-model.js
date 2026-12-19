// Attributed Quote model — standalone chain-of-custody verbatim quotes
// (NOSTR wire kind 30073, storage key `article_quotes`).
//
// Unlike a `kind 30040` Claim (a testable proposition), a Quote preserves
// a notable, revealing, or load-bearing verbatim utterance together with
// its full attribution chain:
//   - `speaker`           — who originated the words
//   - `cited_by`          — who relayed/published the quote in this capture
//   - `attribution_chain` — firsthand_direct | reported_secondary |
//                           nested_citation | anonymous_attributed
//   - `quote_function`    — admission | commitment_promise | definition |
//                           thesis_framing | eyewitness | rebuttal | aphorism
//   - `verified_against_primary` — direct_recording | direct_text |
//                                  unverified_secondary | corroborated_primary
//   - `anchor`            — W3C TextQuoteSelector + TextPositionSelector +
//                           FragmentSelector (t=start,end or page=N)
//
// Storage: `Storage.get('article_quotes', {})` keyed by deterministic id.

import { Storage } from './storage.js';
import { Crypto } from './crypto.js';
import { Utils } from './utils.js';

export const QUOTES_STORAGE_KEY = 'article_quotes';

export const QUOTE_ATTRIBUTION_CHAINS = Object.freeze([
    'firsthand_direct',
    'reported_secondary',
    'nested_citation',
    'anonymous_attributed'
]);

export const QUOTE_ATTRIBUTION_LABELS = Object.freeze({
    firsthand_direct:     'Firsthand direct',
    reported_secondary:   'Reported secondary',
    nested_citation:      'Nested citation',
    anonymous_attributed: 'Anonymous / unnamed'
});

export const QUOTE_FUNCTIONS = Object.freeze([
    'admission',
    'commitment_promise',
    'definition',
    'thesis_framing',
    'eyewitness',
    'rebuttal',
    'aphorism'
]);

export const QUOTE_FUNCTION_LABELS = Object.freeze({
    admission:          'Admission',
    commitment_promise: 'Commitment / promise',
    definition:         'Definition',
    thesis_framing:     'Thesis / framing',
    eyewitness:         'Eyewitness account',
    rebuttal:           'Rebuttal',
    aphorism:           'Notable / aphorism'
});

export const QUOTE_PRIMARY_STATUSES = Object.freeze([
    'direct_recording',
    'direct_text',
    'unverified_secondary',
    'corroborated_primary'
]);

export const QUOTE_PRIMARY_STATUS_LABELS = Object.freeze({
    direct_recording:     'Direct recording',
    direct_text:          'Direct primary text',
    unverified_secondary: 'Unverified secondary',
    corroborated_primary: 'Corroborated primary'
});

export function isValidAttributionChain(v) {
    return QUOTE_ATTRIBUTION_CHAINS.includes(v);
}

export function isValidQuoteFunction(v) {
    return QUOTE_FUNCTIONS.includes(v);
}

export function isValidPrimaryStatus(v) {
    return QUOTE_PRIMARY_STATUSES.includes(v);
}

function normalizeVerbatimKey(text) {
    return String(text || '').trim().replace(/\s+/g, ' ').toLowerCase();
}

export async function generateQuoteId(sourceUrl, verbatim) {
    const url = Utils.normalizeUrl(sourceUrl || '');
    const key = `${url}|${normalizeVerbatimKey(verbatim)}`;
    const hash = await Crypto.sha256(key);
    return `quote_${hash.slice(0, 16)}`;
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

function defaultPrimaryStatus(chain, hasMedia) {
    if (chain === 'firsthand_direct') return hasMedia ? 'direct_recording' : 'direct_text';
    return 'unverified_secondary';
}

export function normalizeQuoteRecord(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const verbatim = String(raw.verbatim || '').trim();
    if (!verbatim) return null;
    const chain = isValidAttributionChain(raw.attribution_chain)
        ? raw.attribution_chain
        : 'firsthand_direct';
    const fn = isValidQuoteFunction(raw.quote_function)
        ? raw.quote_function
        : 'aphorism';
    const primary = isValidPrimaryStatus(raw.verified_against_primary)
        ? raw.verified_against_primary
        : defaultPrimaryStatus(chain, !!raw.blossom_sha256);

    return {
        id: String(raw.id || ''),
        verbatim: verbatim.slice(0, 4000),
        speaker: String(raw.speaker || '').trim().slice(0, 200),
        speaker_entity_id: raw.speaker_entity_id ? String(raw.speaker_entity_id).trim() : null,
        cited_by: String(raw.cited_by || '').trim().slice(0, 200),
        cited_by_entity_id: raw.cited_by_entity_id ? String(raw.cited_by_entity_id).trim() : null,
        attribution_chain: chain,
        quote_function: fn,
        context_note: String(raw.context_note || '').trim().slice(0, 1000),
        normalized_summary: String(raw.normalized_summary || '').trim().slice(0, 600),
        original_source_url: raw.original_source_url ? Utils.normalizeUrl(raw.original_source_url) : '',
        verified_against_primary: primary,
        spoken_at: String(raw.spoken_at || '').trim().slice(0, 40),
        requires_context: !!raw.requires_context,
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

export const QuoteModel = {
    get: async (id) => {
        if (!id) return null;
        const all = await Storage.get(QUOTES_STORAGE_KEY, {});
        return all[id] ? normalizeQuoteRecord(all[id]) : null;
    },

    getAll: async () => {
        const all = await Storage.get(QUOTES_STORAGE_KEY, {});
        const out = {};
        for (const [id, rec] of Object.entries(all || {})) {
            const norm = normalizeQuoteRecord(rec);
            if (norm) out[id] = norm;
        }
        return out;
    },

    list: async () => {
        const all = await QuoteModel.getAll();
        return Object.values(all).sort((a, b) => (b.created || 0) - (a.created || 0));
    },

    getForUrl: async (url) => {
        const norm = Utils.normalizeUrl(url || '');
        if (!norm) return [];
        const list = await QuoteModel.list();
        return list.filter((q) => q.source_url === norm);
    },

    /**
     * Create (or idempotently return existing) standalone attributed quote.
     */
    create: async (fields) => {
        const given = fields || {};
        const verbatim = String(given.verbatim || '').trim();
        if (!verbatim) throw new Error('Quote requires non-empty verbatim text.');
        const sourceUrl = Utils.normalizeUrl(given.source_url || '');
        if (!sourceUrl) throw new Error('Quote requires a normalized source_url.');

        const id = await generateQuoteId(sourceUrl, verbatim);
        const all = await Storage.get(QUOTES_STORAGE_KEY, {});
        if (all[id]) return normalizeQuoteRecord(all[id]);

        const now = Math.floor(Date.now() / 1000);
        const record = normalizeQuoteRecord({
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
        await Storage.set(QUOTES_STORAGE_KEY, all);
        Utils.log('Saved attributed quote:', id, record.attribution_chain);
        return record;
    },

    update: async (id, patch = {}) => {
        const all = await Storage.get(QUOTES_STORAGE_KEY, {});
        if (!all[id]) throw new Error(`Quote not found: ${id}`);
        const prev = normalizeQuoteRecord(all[id]);
        // `id`, `verbatim`, and `source_url` derive identity and stay immutable
        const merged = normalizeQuoteRecord({
            ...prev,
            ...patch,
            id: prev.id,
            verbatim: prev.verbatim,
            source_url: prev.source_url,
            created: prev.created,
            updated: Math.floor(Date.now() / 1000)
        });
        all[id] = merged;
        await Storage.set(QUOTES_STORAGE_KEY, all);
        return merged;
    },

    delete: async (id) => {
        const all = await Storage.get(QUOTES_STORAGE_KEY, {});
        if (!all[id]) return false;
        delete all[id];
        await Storage.set(QUOTES_STORAGE_KEY, all);
        return true;
    },

    markPublished: async (id, eventId, pubkey) => {
        const all = await Storage.get(QUOTES_STORAGE_KEY, {});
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
        await Storage.set(QUOTES_STORAGE_KEY, all);
        return normalizeQuoteRecord(updated);
    }
};
