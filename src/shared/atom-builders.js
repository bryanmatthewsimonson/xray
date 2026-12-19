// Wire builders and tolerant parsers for X-Ray research atom kinds:
//   - Kind 30073 — Attributed Quote Record (chain-of-custody verbatim quote)
//
// PURE module: zero DOM, zero chrome.*, zero network.
// Listed in `BUILDER_MODULES` (tests/wire-fixtures.test.mjs) and the
// `wire` lane (scripts/lanes.mjs). Every event emitted here carries a
// deterministic NIP-33 `d` tag, NIP-73/22 URL anchoring, strict write
// validation, and tolerant read parsing.

import { normalize as normalizeUrl } from './metadata/url-normalizer.js';
import {
    QUOTE_ATTRIBUTION_CHAINS,
    QUOTE_FUNCTIONS,
    QUOTE_PRIMARY_STATUSES,
    isValidAttributionChain,
    isValidQuoteFunction,
    isValidPrimaryStatus
} from './quote-model.js';

export const KIND_QUOTE = 30073;

const HEX64_RE = /^[0-9a-f]{64}$/i;

function nowSeconds() {
    return Math.floor(Date.now() / 1000);
}

function cleanTag(name, ...values) {
    const out = [name, ...values];
    while (out.length > 1 && (out[out.length - 1] === '' || out[out.length - 1] == null)) out.pop();
    return out.map((v) => (v == null ? '' : String(v)));
}

function firstTag(tags, name) {
    const t = (tags || []).find((x) => Array.isArray(x) && x[0] === name);
    return t ? String(t[1] || '') : '';
}

function entityPubkey(entityId, entitiesById) {
    const ent = entityId && entitiesById && entitiesById[entityId];
    const pk = ent && ((ent.keypair && ent.keypair.pubkey) || ent.pubkey);
    return pk && HEX64_RE.test(pk) ? pk.toLowerCase() : '';
}

function entityName(entityId, entitiesById) {
    const ent = entityId && entitiesById && entitiesById[entityId];
    return (ent && ent.name) ? String(ent.name).trim() : '';
}

/**
 * Build an unsigned NIP-33 `kind 30073` Attributed Quote event.
 * Strict write: throws on missing id, verbatim text, source_url, or
 * invalid taxonomy values.
 *
 * @param {object} quote - record from `QuoteModel`
 * @param {object} [opts]
 * @param {string} [opts.userPubkey]
 * @param {Record<string, object>} [opts.entitiesById]
 * @param {number} [opts.createdAt]
 * @returns {{ kind: number, pubkey?: string, created_at: number, tags: string[][], content: string }}
 */
export function buildQuoteEvent(quote, { userPubkey = '', entitiesById = {}, createdAt = null } = {}) {
    if (!quote || typeof quote !== 'object') throw new Error('buildQuoteEvent: quote record required');
    const id = String(quote.id || '').trim();
    if (!id) throw new Error('buildQuoteEvent: quote.id (d tag) required');
    const verbatim = String(quote.verbatim || '').trim();
    if (!verbatim) throw new Error('buildQuoteEvent: verbatim text required');
    const url = normalizeUrl(quote.source_url || '');
    if (!url) throw new Error('buildQuoteEvent: source_url required');

    const chain = quote.attribution_chain || 'firsthand_direct';
    if (!isValidAttributionChain(chain)) {
        throw new Error(`buildQuoteEvent: invalid attribution_chain '${chain}' (expected ${QUOTE_ATTRIBUTION_CHAINS.join(', ')})`);
    }
    const fn = quote.quote_function || 'aphorism';
    if (!isValidQuoteFunction(fn)) {
        throw new Error(`buildQuoteEvent: invalid quote_function '${fn}' (expected ${QUOTE_FUNCTIONS.join(', ')})`);
    }
    const primaryStatus = quote.verified_against_primary
        || (chain === 'firsthand_direct' ? (quote.blossom_sha256 ? 'direct_recording' : 'direct_text') : 'unverified_secondary');
    if (!isValidPrimaryStatus(primaryStatus)) {
        throw new Error(`buildQuoteEvent: invalid verified_against_primary '${primaryStatus}' (expected ${QUOTE_PRIMARY_STATUSES.join(', ')})`);
    }

    const tags = [
        cleanTag('d', id),
        cleanTag('r', url),
        cleanTag('i', url),
        cleanTag('k', 'web'),
        cleanTag('I', url),
        cleanTag('K', 'web'),
        cleanTag('attribution-chain', chain),
        cleanTag('quote-function', fn),
        cleanTag('verified-primary', primaryStatus)
    ];

    if (quote.source_title) tags.push(cleanTag('title', String(quote.source_title).trim()));
    if (quote.article_hash && HEX64_RE.test(quote.article_hash)) {
        tags.push(cleanTag('x', quote.article_hash.toLowerCase()));
    }
    if (quote.blossom_sha256 && HEX64_RE.test(quote.blossom_sha256)) {
        tags.push(cleanTag('blossom-x', quote.blossom_sha256.toLowerCase()));
    }

    const speakerName = String(quote.speaker || '').trim() || entityName(quote.speaker_entity_id, entitiesById);
    if (speakerName) tags.push(cleanTag('speaker', speakerName));
    const speakerPk = entityPubkey(quote.speaker_entity_id, entitiesById);
    if (speakerPk) tags.push(cleanTag('p', speakerPk, '', 'speaker'));

    const citedByName = String(quote.cited_by || '').trim() || entityName(quote.cited_by_entity_id, entitiesById);
    if (citedByName) tags.push(cleanTag('cited-by', citedByName));
    const citedByPk = entityPubkey(quote.cited_by_entity_id, entitiesById);
    if (citedByPk) tags.push(cleanTag('p', citedByPk, '', 'cited-by'));

    if (quote.original_source_url) {
        const origUrl = normalizeUrl(quote.original_source_url);
        if (origUrl) tags.push(cleanTag('original-source', origUrl));
    }
    if (quote.spoken_at) tags.push(cleanTag('spoken-at', String(quote.spoken_at).trim()));
    if (quote.requires_context) tags.push(cleanTag('requires-context', 'true'));

    const seenAboutPk = new Set();
    const seenAboutName = new Set();
    for (const eid of Array.isArray(quote.about) ? quote.about : []) {
        const name = entityName(eid, entitiesById);
        if (name && !seenAboutName.has(name.toLowerCase())) {
            seenAboutName.add(name.toLowerCase());
            tags.push(cleanTag('entity', name, 'about'));
        }
        const pk = entityPubkey(eid, entitiesById);
        if (pk && !seenAboutPk.has(pk)) {
            seenAboutPk.add(pk);
            tags.push(cleanTag('p', pk, '', 'about'));
        }
    }

    const suggestedBy = String(quote.suggested_by || 'user').trim() || 'user';
    tags.push(cleanTag('suggested-by', suggestedBy));
    tags.push(cleanTag('client', 'xray'));

    const body = {
        verbatim,
        ...(quote.normalized_summary ? { normalized_summary: String(quote.normalized_summary).trim() } : {}),
        ...(quote.context_note ? { context_note: String(quote.context_note).trim() } : {}),
        ...(quote.anchor ? { anchor: quote.anchor } : {})
    };

    const event = {
        kind: KIND_QUOTE,
        created_at: Number.isFinite(createdAt) ? Math.floor(createdAt) : nowSeconds(),
        tags,
        content: JSON.stringify(body)
    };
    if (userPubkey && HEX64_RE.test(userPubkey)) {
        event.pubkey = userPubkey.toLowerCase();
    }
    return event;
}

/**
 * Tolerant parser for a wire `kind 30073` Attributed Quote event.
 * Returns null if the event is wrong kind or lacks verbatim text / URL.
 *
 * @param {object} event
 * @returns {object|null}
 */
export function parseQuoteEvent(event) {
    if (!event || event.kind !== KIND_QUOTE) return null;
    const tags = Array.isArray(event.tags) ? event.tags : [];
    const url = normalizeUrl(firstTag(tags, 'r') || firstTag(tags, 'i'));
    if (!url) return null;

    let payload = {};
    const rawContent = String(event.content || '').trim();
    if (rawContent.startsWith('{')) {
        try {
            const parsed = JSON.parse(rawContent);
            if (parsed && typeof parsed === 'object') payload = parsed;
        } catch (_) {
            payload = { verbatim: rawContent };
        }
    } else if (rawContent) {
        payload = { verbatim: rawContent };
    }

    const verbatim = String(payload.verbatim || firstTag(tags, 'quote') || '').trim();
    if (!verbatim) return null;

    const rawChain = firstTag(tags, 'attribution-chain');
    const attributionChain = isValidAttributionChain(rawChain) ? rawChain : 'firsthand_direct';
    const rawFn = firstTag(tags, 'quote-function');
    const quoteFunction = isValidQuoteFunction(rawFn) ? rawFn : 'aphorism';
    const rawPrimary = firstTag(tags, 'verified-primary');
    const verifiedAgainstPrimary = isValidPrimaryStatus(rawPrimary) ? rawPrimary : 'unverified_secondary';

    const pByRole = (role) => {
        const hit = tags.find((t) => Array.isArray(t) && t[0] === 'p' && t[3] === role && HEX64_RE.test(t[1] || ''));
        return hit ? hit[1].toLowerCase() : '';
    };
    const aboutPubkeys = tags
        .filter((t) => Array.isArray(t) && t[0] === 'p' && t[3] === 'about' && HEX64_RE.test(t[1] || ''))
        .map((t) => t[1].toLowerCase());
    const aboutNames = tags
        .filter((t) => Array.isArray(t) && t[0] === 'entity' && t[2] === 'about' && t[1])
        .map((t) => String(t[1]));

    const xTag = firstTag(tags, 'x');
    const blossomX = firstTag(tags, 'blossom-x');

    return {
        id: firstTag(tags, 'd') || String(event.id || ''),
        verbatim,
        normalized_summary: String(payload.normalized_summary || '').trim(),
        context_note: String(payload.context_note || '').trim(),
        anchor: payload.anchor || null,
        speaker: firstTag(tags, 'speaker'),
        speakerPubkey: pByRole('speaker'),
        cited_by: firstTag(tags, 'cited-by'),
        citedByPubkey: pByRole('cited-by'),
        attribution_chain: attributionChain,
        quote_function: quoteFunction,
        verified_against_primary: verifiedAgainstPrimary,
        original_source_url: normalizeUrl(firstTag(tags, 'original-source')),
        spoken_at: firstTag(tags, 'spoken-at'),
        requires_context: firstTag(tags, 'requires-context') === 'true',
        aboutPubkeys,
        aboutNames,
        source_url: url,
        source_title: firstTag(tags, 'title'),
        article_hash: HEX64_RE.test(xTag) ? xTag.toLowerCase() : '',
        blossom_sha256: HEX64_RE.test(blossomX) ? blossomX.toLowerCase() : '',
        suggested_by: firstTag(tags, 'suggested-by') || 'user',
        pubkey: String(event.pubkey || '').toLowerCase(),
        created_at: Number(event.created_at) || 0,
        eventId: event.id || null
    };
}
