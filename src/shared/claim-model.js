// Claim model — thin, entity-centric claim (Phase 10.1).
//
// See docs/CLAIMS_REDESIGN.md. A claim is now just:
//
//   - text       — the assertion (required; immutable after creation)
//   - about[]    — the entity ids the claim concerns (the queryable core)
//   - source     — who asserts it: null = "the article/author", else an
//                  entity id or free-text name (absorbs the old
//                  attribution + claimant)
//   - is_key     — a single ⭐ flag (replaces crux + the 0–100 confidence)
//   - anchor     — optional W3C text-range selector (wired in slice 10.3)
//   - source_url + context — unchanged
//
// The old structured fields (type / confidence / attribution / predicate /
// subject / object / claimant / quote_date) are gone from the capture UX.
//
// `normalizeClaim` backfills the thin fields for records written before the
// redesign (which carried subject/object/claimant/crux), so old claims still
// render and publish under the new model.
//
// Storage: Storage.get('article_claims', {}) keyed by claim id (unchanged).

import { Storage } from './storage.js';
import { Crypto } from './crypto.js';
import { Utils } from './utils.js';
import { loadAliasMap, resolveWithMap } from './url-aliases.js';
import { isValidSuggestedBy } from './assessment-taxonomy.js';
import { resolveEventWebIdentity } from './context/anchor-resolve.js';

// ------------------------------------------------------------------
// Enums — retained for rendering legacy + foreign (others') claims that
// still carry a type/attribution. The thin model does not require them.
// ------------------------------------------------------------------

export const CLAIM_TYPES = ['factual', 'causal', 'evaluative', 'predictive'];

export const CLAIM_TYPE_LABELS = {
    factual:    'Factual',
    causal:     'Causal',
    evaluative: 'Evaluative',
    predictive: 'Predictive'
};

export const CLAIM_TYPE_ICONS = {
    factual:    '📋',
    causal:     '➡️',
    evaluative: '⚖️',
    predictive: '🔮'
};

export const CLAIM_ATTRIBUTIONS = ['direct_quote', 'paraphrase', 'editorial', 'thesis'];

export const CLAIM_ATTRIBUTION_LABELS = {
    direct_quote: 'Direct quote',
    paraphrase:   'Paraphrase',
    editorial:    'Editorial',
    thesis:       'Thesis'
};

// ------------------------------------------------------------------
// ID derivation (unchanged — keeps published-event ids stable)
// ------------------------------------------------------------------

function normalizeClaimText(text) {
    return String(text || '').trim().replace(/\s+/g, ' ').toLowerCase();
}

export async function generateClaimId(sourceUrl, text) {
    const key = `${String(sourceUrl || '').trim()}|${normalizeClaimText(text)}`;
    const hash = await Crypto.sha256(key);
    return `claim_${hash.slice(0, 16)}`;
}

/**
 * Parse a foreign kind-30040 event into a display-ready object. Dual-read:
 * understands both the thin vocabulary (Phase 10.2 — content=text,
 * `entity …about`, `source`, `key`) and the legacy one (`claim-text`,
 * `subject`/`object`, `claimant`, `crux`). Pure; no DOM, no storage.
 *
 * Text provenance (Phase 14.5 hardening) reads back everything the
 * builder emits — `quote` (verbatim article span), `anchor` (W3C
 * selector JSON), `x` (canonical article hash), `captured_at` — so a
 * claim that round-trips through a relay keeps its provenance chain.
 *
 * @param {{tags?: Array, content?: string, pubkey?: string, created_at?: number, id?: string}} event
 * @returns {{id, text, about: string[], source: string, isKey: boolean, url, title,
 *            quote: string, anchor: Array|null, articleHash: string, capturedAt: number,
 *            pubkey, created_at}}
 */
export function parseClaimEvent(event) {
    const tags = (event && event.tags) || [];
    const first = (name) => { const t = tags.find((x) => x[0] === name); return t ? t[1] : ''; };
    const valsOf = (name) => tags.filter((x) => x[0] === name).map((x) => x[1]);
    // `entity` name tags carry their role in slot 2 ('about'); fall back to
    // the legacy subject/object tags.
    let about = tags.filter((x) => x[0] === 'entity' && x[2] === 'about').map((x) => x[1]);
    if (about.length === 0) about = [...valsOf('subject'), ...valsOf('object')];
    let anchor = null;
    const anchorJson = first('anchor');
    if (anchorJson) {
        try {
            const parsed = JSON.parse(anchorJson);
            if (Array.isArray(parsed) && parsed.length) anchor = parsed;
        } catch (_) { /* malformed foreign anchor — display without one */ }
    }
    // NOTE (2026-07-20): the Phase 19 fact layer is RETIRED. Foreign
    // 30040s may still carry ['fact', …] tags — they are ignored here,
    // exactly as any reader that never knew the tag would ignore them.
    return {
        id:          first('d') || (event && event.id) || '',
        text:        first('claim-text') || (event && event.content) || '',
        about,
        source:      first('source') || first('claimant') || '',
        isKey:       first('key') === 'true' || first('crux') === 'true',
        url:         resolveEventWebIdentity(event).primaryUrl || first('r') || '',
        title:       first('title') || '',
        quote:       first('quote') || '',
        anchor,
        articleHash: first('x') || '',
        capturedAt:  Number(first('captured_at')) || 0,
        pubkey:      (event && event.pubkey) || '',
        created_at:  (event && event.created_at) || 0
    };
}

// ------------------------------------------------------------------
// Anchor readers (pure) — display helpers over the selector array
// ------------------------------------------------------------------

/** The TextQuoteSelector exact from an anchor array, or ''. */
export function exactFromAnchor(anchor) {
    if (!Array.isArray(anchor)) return '';
    const tqs = anchor.find((s) => s && s.type === 'TextQuoteSelector');
    return (tqs && tqs.exact) || '';
}

/** The PDF page number from an anchor's FragmentSelector, or null. */
export function pageFromAnchor(anchor) {
    if (!Array.isArray(anchor)) return null;
    const fs = anchor.find((s) => s && s.type === 'FragmentSelector'
        && /^page=\d+$/.test(String(s.value || '')));
    return fs ? Number(String(fs.value).slice(5)) : null;
}

/**
 * The media time range from an anchor's Media-Fragments
 * FragmentSelector (`t=<start>,<end>`, seconds — the video/audio
 * analog of the PDF `page=N` selector above), or null. Strict-form:
 * anything but the two-number comma shape is treated as unknown and
 * skipped, per the additive-selector contract.
 *
 * @returns {{startSec: number, endSec: number}|null}
 */
export function timeRangeFromAnchor(anchor) {
    if (!Array.isArray(anchor)) return null;
    const fs = anchor.find((s) => s && s.type === 'FragmentSelector'
        && /^t=\d+(\.\d+)?,\d+(\.\d+)?$/.test(String(s.value || '')));
    if (!fs) return null;
    const [startSec, endSec] = String(fs.value).slice(2).split(',').map(Number);
    return { startSec, endSec };
}

// ------------------------------------------------------------------
// Validation
// ------------------------------------------------------------------

function assertValidText(text) {
    const trimmed = String(text || '').trim();
    if (!trimmed) throw new Error('Claim text is required');
    if (trimmed.length > 2000) throw new Error('Claim text too long (max 2000 chars)');
    return trimmed;
}

function assertValidUrl(url) {
    const trimmed = String(url || '').trim();
    if (!trimmed) throw new Error('source_url is required');
    return trimmed;
}

function isEntityId(s) {
    return typeof s === 'string' && /^entity_/.test(s);
}

function cleanAbout(about) {
    if (!Array.isArray(about)) return [];
    // Keep unique, non-empty entity ids only.
    return [...new Set(about.filter((id) => typeof id === 'string' && id))];
}

// Provenance seam ('user' | 'llm:<model>'). Phase 14.5 LLM-assist stamps
// 'llm:<model>' on suggested claims; this is a LOCAL record field only —
// the kind-30040 claim wire format is unchanged.
function cleanSuggestedBy(value) {
    const v = value === undefined || value === null ? 'user' : value;
    return isValidSuggestedBy(v) ? v : 'user';
}

// Text provenance (Phase 14.5 provenance hardening): the thin claim
// stays thin for DISPLAY, but the record carries the full provenance
// chain — `quote` is the verbatim article span the claim is drawn from
// (first-class, untruncated; the anchor's TextQuoteSelector caps its
// copy at 500 chars), and `article_hash` is the canonical article hash
// (Phase 13.4 `x` value) of the text the quote was located in, binding
// the claim to the exact version it came from. Both are auto-populated
// by the capture paths, never typed by the user.
const QUOTE_MAX = 4000;

function cleanQuote(value) {
    const q = String(value || '').trim();
    if (!q) return null;
    return q.length > QUOTE_MAX ? q.slice(0, QUOTE_MAX) : q;
}

function cleanArticleHash(value) {
    const h = String(value || '').trim().toLowerCase();
    return /^[0-9a-f]{64}$/.test(h) ? h : null;
}

// Anchor provenance (Phase 14.5 provenance hardening): HOW the anchor's
// span was located in the article — { method: 'exact'|'normalized'|
// 'fuzzy'|'manual', score, proposed_quote? }, where proposed_quote
// preserves the quote text the span was located FROM whenever it was
// repaired (the artifact-level suggested_by records whose text that
// was). LOCAL record field only; the kind-30040 `anchor` tag carries
// just the selector array.
function cleanAnchorProvenance(value) {
    if (!value || typeof value !== 'object') return null;
    const method = String(value.method || '').trim();
    if (!method) return null;
    const out = { method };
    if (Number.isFinite(value.score)) out.score = value.score;
    if (typeof value.proposed_quote === 'string' && value.proposed_quote.trim()) {
        out.proposed_quote = value.proposed_quote.trim();
    }
    return out;
}

// Backfill thin fields for records written before slice 10.1, so old
// claims render in the thin UI. Non-destructive (read-time only).
function normalizeClaim(record) {
    if (!record) return record;
    if ('about' in record && 'is_key' in record && 'source' in record) return record;
    const about = cleanAbout(
        Array.isArray(record.about)
            ? record.about
            : [...(record.subject_entity_ids || []), ...(record.object_entity_ids || [])]
    );
    const source = ('source' in record)
        ? record.source
        : (record.claimant_entity_id || null);
    const isKey = ('is_key' in record) ? record.is_key === true : record.is_crux === true;
    return { ...record, about, source, is_key: isKey };
}

// ------------------------------------------------------------------
// CRUD
// ------------------------------------------------------------------

export const ClaimModel = {
    get: async (id) => {
        if (!id) return null;
        const all = await Storage.get('article_claims', {});
        return all[id] ? normalizeClaim(all[id]) : null;
    },

    getAll: async () => {
        const all = await Storage.get('article_claims', {});
        const out = {};
        for (const [id, rec] of Object.entries(all)) out[id] = normalizeClaim(rec);
        return out;
    },

    /**
     * All claims for a URL, key claims first then by creation time.
     */
    getBySourceUrl: async (url) => {
        if (!url) return [];
        const all = await Storage.get('article_claims', {});
        // Normalize BOTH sides of the join: claims saved before the
        // 2026-07 normalizer unification carry the OLD canonical form
        // of the same URL (unsorted params, kept anchors) — an exact
        // match would make those saved claims silently vanish after a
        // re-capture. Both forms converge under the unified
        // normalizer, so the read-time join heals them.
        //
        // Then resolve BOTH sides through the URL alias map: claims
        // made on a mirror/archive address before its original was
        // learned (or vice versa) converge on the same terminal URL.
        const wanted = Utils.normalizeUrl(url);
        const aliasMap = await loadAliasMap();
        const wantedResolved = resolveWithMap(aliasMap, wanted);
        const out = [];
        for (const claim of Object.values(all)) {
            const claimNorm = Utils.normalizeUrl(claim.source_url || '');
            if (claim.source_url === url
                || claimNorm === wanted
                || resolveWithMap(aliasMap, claimNorm) === wantedResolved) {
                out.push(normalizeClaim(claim));
            }
        }
        out.sort((a, b) => (b.is_key ? 1 : 0) - (a.is_key ? 1 : 0)   // key claims first
                          || (a.created || 0) - (b.created || 0));   // then by creation
        return out;
    },

    /**
     * Create a thin claim. Required: `text`, `source_url`.
     * Optional: `about` (entity id[]), `source` (entity id | free text |
     * null), `is_key` (bool), `anchor`, `context`. Idempotent on
     * (source_url, normalized text).
     */
    create: async (fields) => {
        const text = assertValidText(fields.text);
        const sourceUrl = assertValidUrl(fields.source_url);

        const id = await generateClaimId(sourceUrl, text);
        const all = await Storage.get('article_claims', {});
        if (all[id]) return normalizeClaim(all[id]);   // idempotent

        const about = cleanAbout(fields.about);
        const source = fields.source != null && String(fields.source).trim() !== ''
            ? (isEntityId(fields.source) ? fields.source : String(fields.source).trim())
            : null;
        const isKey = fields.is_key === true;

        const now = Math.floor(Date.now() / 1000);
        const record = {
            id,
            text,
            about,
            source,
            is_key:           isKey,
            anchor:           fields.anchor || null,
            anchor_provenance: cleanAnchorProvenance(fields.anchor_provenance),
            quote:            cleanQuote(fields.quote),
            article_hash:     cleanArticleHash(fields.article_hash),
            source_url:       sourceUrl,
            context:          fields.context || '',
            suggested_by:     cleanSuggestedBy(fields.suggested_by),
            created:          now,
            updated:          now,
            publishedAt:      null,
            publishedEventId: null
        };

        all[id] = record;
        await Storage.set('article_claims', all);
        Utils.log('Created claim:', id, text.slice(0, 60));
        return record;
    },

    /**
     * Patch a claim. id / source_url / text are IMMUTABLE (they derive
     * the id). Patchable: about, source, is_key, anchor, context.
     */
    update: async (id, updates) => {
        const all = await Storage.get('article_claims', {});
        const record = all[id];
        if (!record) throw new Error(`Claim not found: ${id}`);

        const patched = normalizeClaim({ ...record });
        if ('about' in updates)   patched.about   = cleanAbout(updates.about);
        if ('source' in updates) {
            patched.source = updates.source != null && String(updates.source).trim() !== ''
                ? (isEntityId(updates.source) ? updates.source : String(updates.source).trim())
                : null;
        }
        if ('is_key' in updates)  patched.is_key  = updates.is_key === true;
        if ('anchor' in updates)  patched.anchor  = updates.anchor || null;
        if ('anchor_provenance' in updates) patched.anchor_provenance = cleanAnchorProvenance(updates.anchor_provenance);
        if ('quote' in updates)   patched.quote   = cleanQuote(updates.quote);
        if ('article_hash' in updates) patched.article_hash = cleanArticleHash(updates.article_hash);
        if ('context' in updates) patched.context = updates.context || '';

        patched.updated = Math.floor(Date.now() / 1000);
        all[id] = patched;
        await Storage.set('article_claims', all);
        return patched;
    },

    delete: async (id) => {
        const all = await Storage.get('article_claims', {});
        if (!all[id]) return false;
        delete all[id];
        await Storage.set('article_claims', all);
        return true;
    },

    /**
     * Record a successful kind-30040 publish. Does NOT bump `updated`,
     * so edits after a publish correctly re-emit next time.
     *
     * `publishedPubkey` (Phase 11.1) records WHO signed: the claim's
     * addressable coordinate is `30040:<publishedPubkey>:<id>`, and
     * without it the coordinate is unrecoverable if the signing
     * identity later changes. claim-ref.js needs it to collapse
     * coordinates of our own claims to their local ids. The full
     * history is kept append-only in `publishedPubkeys` — coordinates
     * minted under an OLD identity are live addressable events on
     * relays and must keep collapsing after a re-keyed republish.
     */
    markPublished: async (id, eventId, publishedPubkey) => {
        const all = await Storage.get('article_claims', {});
        const record = all[id];
        if (!record) return null;
        record.publishedAt = Math.floor(Date.now() / 1000);
        if (eventId) record.publishedEventId = eventId;
        if (publishedPubkey) {
            record.publishedPubkey = publishedPubkey;
            const seen = Array.isArray(record.publishedPubkeys) ? record.publishedPubkeys : [];
            if (!seen.includes(publishedPubkey)) seen.push(publishedPubkey);
            record.publishedPubkeys = seen;
        }
        all[id] = record;
        await Storage.set('article_claims', all);
        return normalizeClaim(record);
    }
};
