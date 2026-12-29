// Claim linker — Phase 5 C4, repurposed cross-source in Phase 11.1
// (docs/ASSESSMENTS_DESIGN.md).
//
// A link connects two claims with a typed relationship:
//
//   - contradicts   (SYMMETRIC — the Phase 11 core: ⚠ on both claims)
//   - supports      (directional: source supports target)
//   - updates       (directional: source updates/replaces target)
//   - duplicates    (SYMMETRIC — same assertion, different capture)
//
// The legacy `contextualizes` is read-only: pre-11.1 records still
// load and render, but new links can't use it.
//
// Endpoints take CANONICAL claim refs (see claim-ref.js): a local
// claim id for claims we authored, a `30040:<pubkey>:<d>` coordinate
// for foreign ones — so links work against claims we didn't author.
// Refs are canonicalized before hashing, and symmetric relationships
// sort their endpoints first, so one logical link always derives one
// id (A↔B contradicts === B↔A contradicts). Directional links remain
// distinct per direction, and multiple relationship types between the
// same pair coexist (the id includes the relationship).
//
// Each endpoint may carry a `{ url, text, author_pubkey }` snapshot so
// links against foreign claims render and export without a relay
// round-trip; for local endpoints the snapshot auto-fills from the
// claim registry.
//
// Wire: the legacy kind-30043 publish path is RETIRED as of 11.1; the
// cross-source kind-30055 builder lands in 11.2 and publishes behind
// the `assessmentPublishing` flag in a later slice.

import { Storage } from './storage.js';
import { Crypto } from './crypto.js';
import { Utils } from './utils.js';
import { ClaimModel } from './claim-model.js';
import { normalize as normalizeUrl } from './metadata/url-normalizer.js';
import {
    CLAIM_RELATIONSHIPS, REVISION_RELATIONSHIPS, DEPENDENCY_RELATIONSHIPS,
    DEPENDENCY_AUTHORING_TEST, isSymmetricRelationship, isValidSuggestedBy
} from './assessment-taxonomy.js';
import {
    isLocalClaimId, parseClaimCoord, assertValidClaimRef,
    canonicalizeClaimRef, makeClaimRefCanonicalizer
} from './claim-ref.js';
import { EVIDENCE_TIERS, isValidEvidenceTier } from './truth-taxonomy.js';

// ------------------------------------------------------------------
// Enums
// ------------------------------------------------------------------

// The reader's link picker. The Phase-11 four, then `depends-on` LAST
// (claim dependency D.3 — docs/CLAIM_DEPENDENCY_DESIGN.md §2.1, §4):
// the rare, strict choice, offered behind its authoring test below.
export const EVIDENCE_RELATIONSHIPS = Object.freeze([
    ...CLAIM_RELATIONSHIPS, ...DEPENDENCY_RELATIONSHIPS
]);

// The §2.1 authoring test, verbatim — the one question that keeps a
// `supports` from being drawn as a `depends-on` (a dependency drawn
// where support was meant makes the cascade lie). Defined in the
// taxonomy (pure) since D.5 writes it into the LLM prompts too.
export { DEPENDENCY_AUTHORING_TEST };

// The same question in the picker's own words (the buttons read
// "Supports" / "Depends on"; textContent would show backticks).
export const DEPENDENCY_AUTHORING_HELP =
    'Could the source still be true if the target turned out to be false? '
    + 'If yes, pick Supports, not Depends on.';

// Per-relationship help line shown under the picker; only the value
// whose misuse has a structural cost carries one.
export const RELATIONSHIP_HELP = Object.freeze({
    'depends-on': DEPENDENCY_AUTHORING_HELP
});

// Every relationship the linker will STORE: the Phase-11 four, the
// Phase-14 diachronic `revision/*` values, and the claim-dependency
// `depends-on` (docs/CLAIM_DEPENDENCY_DESIGN.md §2.1 — source depends
// on target; directional, never sorted; a reverse edge is a second
// record, so a cycle is stored and surfaced, never refused, §2.3).
// `EVIDENCE_RELATIONSHIPS` (above) is the picker's subset — the
// `revision/*` values are drawn by the forensic flow, never here;
// create() validates against this wider union.
const ALL_LINK_RELATIONSHIPS = Object.freeze([
    ...CLAIM_RELATIONSHIPS, ...REVISION_RELATIONSHIPS, ...DEPENDENCY_RELATIONSHIPS
]);

// Legacy `contextualizes` keeps label/icon entries so pre-11.1
// records render; it is not offered for new links. The `revision/*`
// values get entries too so diachronic edges render.
export const EVIDENCE_RELATIONSHIP_LABELS = {
    contradicts:       'Contradicts',
    supports:          'Supports',
    updates:           'Updates',
    duplicates:        'Duplicates',
    contextualizes:    'Contextualizes',
    'narrative-patch': 'Patches',
    recharacterizes:   'Recharacterizes',
    'walks-back':      'Walks back',
    'depends-on':      'Depends on'
};

export const EVIDENCE_RELATIONSHIP_ICONS = {
    contradicts:       '⚔',
    supports:          '↗',
    updates:           '↻',
    duplicates:        '≡',
    contextualizes:    '◇',
    'narrative-patch': '▥',
    recharacterizes:   '✎',
    'walks-back':      '↩',
    'depends-on':      '⤵'
};

// ------------------------------------------------------------------
// Wire parse — kind 30055 (Phase 11.2)
// ------------------------------------------------------------------

/**
 * Parse a foreign kind-30055 ClaimRelationship event into a
 * display-ready object (the parseClaimEvent sibling — pure; no DOM,
 * no storage). Endpoints come from the `a` tags' `source`/`target`
 * markers, falling back to tag order; for symmetric relationships the
 * markers carry no meaning. Returns null for anything that isn't a
 * kind-30055 event.
 *
 * @param {{kind?: number, tags?: Array, content?: string, pubkey?: string, created_at?: number, id?: string}} event
 * @returns {{id, relationship, source: {coord, eventId}, target: {coord, eventId}, note, suggestedBy, urls: string[], pubkey, created_at} | null}
 */
export function parseRelationshipEvent(event) {
    if (!event || event.kind !== 30055) return null;
    const tags = event.tags || [];
    if (!Array.isArray(tags) || !tags.every(Array.isArray)) return null;
    const first = (name) => { const t = tags.find((x) => x[0] === name); return t ? t[1] : ''; };
    // Positional fallback applies only to UNMARKED tags — a lone tag
    // carrying the opposite marker must not be misattributed (e.g. a
    // link with only a target event id).
    const marked = (name, marker, fallbackIndex) => {
        const list = tags.filter((x) => x[0] === name);
        const hit = list.find((x) => x[3] === marker);
        if (hit) return hit;
        const fallback = list[fallbackIndex];
        return (fallback && !fallback[3]) ? fallback : null;
    };
    const srcA = marked('a', 'source', 0);
    const tgtA = marked('a', 'target', 1);
    // Ambiguous or self-referential duplicates cannot establish equivalence.
    if (first('relationship') === 'duplicates' && (
        tags.filter(t => t[0] === 'relationship').length !== 1 ||
        tags.filter(t => t[0] === 'a').length !== 2 || !parseClaimCoord(srcA?.[1]) ||
        !parseClaimCoord(tgtA?.[1]) || srcA[1] === tgtA[1])) return null;
    const srcE = marked('e', 'source', 0);
    const tgtE = marked('e', 'target', 1);
    return {
        id:           first('d') || (event.id || ''),
        relationship: first('relationship'),
        source:       { coord: (srcA && srcA[1]) || '', eventId: (srcE && srcE[1]) || null },
        target:       { coord: (tgtA && tgtA[1]) || '', eventId: (tgtE && tgtE[1]) || null },
        note:         event.content || '',
        suggestedBy:  first('suggested-by') || 'user',
        urls:         tags.filter((x) => x[0] === 'r').map((x) => x[1]),
        pubkey:       event.pubkey || '',
        created_at:   event.created_at || 0
    };
}

// ------------------------------------------------------------------
// ID derivation
// ------------------------------------------------------------------

/**
 * Deterministic id from (source, target, relationship). Expects
 * already-canonical refs (create() canonicalizes first). Symmetric
 * relationships sort the endpoints so both directions derive the same
 * id; the relationship is in the hash so different types between the
 * same pair don't collide. NOTE: this is the LOCAL id; the kind-30055
 * wire d-tag hashes coordinates only and is derived at publish time.
 */
export async function generateEvidenceLinkId(sourceRef, targetRef, relationship) {
    let a = String(sourceRef || '');
    let b = String(targetRef || '');
    if (isSymmetricRelationship(relationship) && b < a) [a, b] = [b, a];
    const key = `${a}|${b}|${String(relationship || '')}`;
    const hash = await Crypto.sha256(key);
    return `link_${hash.slice(0, 16)}`;
}

// ------------------------------------------------------------------
// Validation + normalization
// ------------------------------------------------------------------

function assertValidRelationship(relationship) {
    if (!ALL_LINK_RELATIONSHIPS.includes(relationship)) {
        throw new Error(`Invalid relationship: ${relationship} (expected one of ${ALL_LINK_RELATIONSHIPS.join(', ')})`);
    }
}

function assertValidSuggestedBy(value) {
    const v = value === undefined || value === null ? 'user' : value;
    if (!isValidSuggestedBy(v)) {
        throw new Error(`Invalid suggested_by: ${v} (expected 'user' or 'llm:<model>')`);
    }
    return v;
}

/**
 * Attestation metadata — Phase 15.2 (docs/TRUTH_ADJUDICATION_DESIGN.md
 * §3.2). Optional, and only meaningful on a `supports` link: it marks
 * the source claim as an ATTESTING ARTIFACT for the target, carrying
 *
 *   - tier              — declared evidence tier (tier-1/2/3)
 *   - origin_key        — the upstream origin the artifact traces to
 *                         (e.g. 'ap-wire', 'court-record-4:19-cv-01234').
 *                         Two outlets on one wire share an origin_key
 *                         and count as ONE source.
 *   - independence_note — WHY this origin is independent of the
 *                         proposition's other origins. Independence is
 *                         demonstrated, not assumed: the convergence
 *                         measurement (truth-attestation.js) does not
 *                         count an undemonstrated origin as independent.
 *
 * Purely additive: links without it are untouched, and no wire change
 * happens here (the 30055 event is unchanged until 15.6 decides).
 */
function cleanAttestation(input, relationship) {
    if (input === undefined || input === null) return null;
    if (relationship !== 'supports') {
        throw new Error(`attestation metadata is only valid on a supports link (got ${relationship})`);
    }
    const given = input;
    if (!isValidEvidenceTier(given.tier)) {
        throw new Error(`Invalid attestation tier: ${given.tier} (expected one of ${EVIDENCE_TIERS.join(', ')})`);
    }
    const originKey = String(given.origin_key || '').trim().toLowerCase();
    if (!originKey) {
        throw new Error('attestation.origin_key is required — two outlets on one wire are one source');
    }
    return {
        tier:              given.tier,
        origin_key:        originKey,
        independence_note: String(given.independence_note || '').trim()
    };
}

/**
 * Endpoint snapshot: caller-supplied for foreign refs, auto-filled
 * from the claim registry for local ones. Null when neither source
 * has it (e.g. tests with fake ids) — renderers must tolerate that.
 * A coordinate ref carries its author pubkey, so that backfills when
 * the caller didn't supply one.
 */
async function resolveSnapshot(ref, given) {
    if (given && (given.url || given.text)) {
        const coord = parseClaimCoord(ref);
        const rawUrl = given.url ? String(given.url) : '';
        return {
            url:           rawUrl ? normalizeUrl(rawUrl) : '',
            url_raw:       given.url_raw || rawUrl,   // verbatim, for the wire `r`
            text:          String(given.text || ''),
            author_pubkey: given.author_pubkey || (coord ? coord.pubkey : null)
        };
    }
    if (isLocalClaimId(ref)) {
        const claim = await ClaimModel.get(ref);
        if (claim) {
            return {
                url:           normalizeUrl(claim.source_url),
                url_raw:       claim.source_url || '',
                text:          claim.text,
                author_pubkey: claim.publishedPubkey || null
            };
        }
    }
    return null;
}

// Backfill fields for records written before 11.x, read-time only.
function normalizeLink(record) {
    if (!record) return record;
    let out = record;
    if (!('suggested_by' in out)) {
        out = {
            ...out,
            suggested_by:    'user',
            source_snapshot: out.source_snapshot || null,
            target_snapshot: out.target_snapshot || null
        };
    }
    // 30043→30055 republish migration (Phase 11.7): a link whose only
    // prior publish was the RETIRED kind 30043 carries a publishedAt
    // but no publishedKind. Clear its publish marker so the first
    // kind-30055 batch re-emits it; markPublished stamps
    // publishedKind=30055 going forward, so this runs once.
    if (out.publishedAt && !out.publishedKind) {
        out = { ...out, publishedAt: null, publishedEventId: null };
    }
    return out;
}

// ------------------------------------------------------------------
// CRUD
// ------------------------------------------------------------------

export const EvidenceLinker = {
    get: async (id) => {
        if (!id) return null;
        const all = await Storage.get('evidence_links', {});
        return all[id] ? normalizeLink(all[id]) : null;
    },

    getAll: async () => {
        const all = await Storage.get('evidence_links', {});
        const out = {};
        for (const [id, rec] of Object.entries(all)) out[id] = normalizeLink(rec);
        return out;
    },

    /**
     * Every link where `ref` is either endpoint. BOTH the query ref
     * and the stored endpoints are canonicalized before matching —
     * canonicality is time-dependent (a stored coordinate becomes
     * collapsible once its claim records a publishedPubkey), so a
     * drifted endpoint must still match. Used by the reader's claim
     * card and the ⚠ badge logic.
     */
    getForClaim: async (ref) => {
        if (!ref) return [];
        const canonical = await canonicalizeClaimRef(ref);
        const canon = await makeClaimRefCanonicalizer();
        const all = await Storage.get('evidence_links', {});
        const out = [];
        for (const link of Object.values(all)) {
            if (canon(link.source_claim_id) === canonical || canon(link.target_claim_id) === canonical) {
                out.push(normalizeLink(link));
            }
        }
        out.sort((a, b) => (a.created || 0) - (b.created || 0));
        return out;
    },

    /**
     * Create a link. Endpoints accept local claim ids or 30040
     * coordinates; idempotent on the canonical (source, target,
     * relationship) triple — for symmetric relationships, on the
     * unordered pair.
     */
    create: async ({ source_claim_id, target_claim_id, relationship, note, suggested_by,
                     source_snapshot, target_snapshot, attestation }) => {
        assertValidClaimRef(source_claim_id, 'source_claim_id');
        assertValidClaimRef(target_claim_id, 'target_claim_id');
        assertValidRelationship(relationship);
        const attestationMeta = cleanAttestation(attestation, relationship);

        let source = await canonicalizeClaimRef(source_claim_id, 'source_claim_id');
        let target = await canonicalizeClaimRef(target_claim_id, 'target_claim_id');
        let sourceSnap = source_snapshot || null;
        let targetSnap = target_snapshot || null;

        if (source === target) {
            throw new Error('Cannot link a claim to itself');
        }

        // Symmetric relationships store endpoints in sorted order so
        // both creation directions land on the same record.
        if (isSymmetricRelationship(relationship) && target < source) {
            [source, target] = [target, source];
            [sourceSnap, targetSnap] = [targetSnap, sourceSnap];
        }

        const id = await generateEvidenceLinkId(source, target, relationship);
        const all = await Storage.get('evidence_links', {});
        if (all[id]) return normalizeLink(all[id]);
        // Match-based dedupe too: an endpoint stored under a ref whose
        // canonicality has since drifted derives a different id for the
        // same logical pair — it must still win.
        {
            const canon = await makeClaimRefCanonicalizer();
            let qa = canon(source), qb = canon(target);
            if (isSymmetricRelationship(relationship) && qb < qa) [qa, qb] = [qb, qa];
            for (const link of Object.values(all)) {
                if (link.relationship !== relationship) continue;
                let sa = canon(link.source_claim_id), sb = canon(link.target_claim_id);
                if (isSymmetricRelationship(relationship) && sb < sa) [sa, sb] = [sb, sa];
                if (sa === qa && sb === qb) return normalizeLink(link);
            }
        }

        const now = Math.floor(Date.now() / 1000);
        const record = {
            id,
            source_claim_id: source,
            target_claim_id: target,
            relationship,
            note:            note || '',
            suggested_by:    assertValidSuggestedBy(suggested_by),
            attestation:     attestationMeta,
            source_snapshot: await resolveSnapshot(source, sourceSnap),
            target_snapshot: await resolveSnapshot(target, targetSnap),
            created:         now,
            updated:         now,
            publishedAt:     null,
            publishedEventId: null
        };
        all[id] = record;
        await Storage.set('evidence_links', all);
        Utils.log('Created claim link:', id, relationship);
        return record;
    },

    /**
     * Patch a link. Source / target / relationship are IMMUTABLE —
     * they derive the id. Editable in place: `note`, and (on supports
     * links) the `attestation` metadata — a re-assessed tier or a
     * sharpened independence note is an edit, not a new edge. To
     * change anything structural, delete + recreate.
     */
    update: async (id, updates) => {
        const all = await Storage.get('evidence_links', {});
        const record = all[id];
        if (!record) throw new Error(`Evidence link not found: ${id}`);
        const patched = normalizeLink({ ...record });
        if ('note' in updates) patched.note = updates.note || '';
        if ('attestation' in updates) {
            patched.attestation = cleanAttestation(updates.attestation, record.relationship);
        }
        patched.updated = Math.floor(Date.now() / 1000);
        all[id] = patched;
        await Storage.set('evidence_links', all);
        return patched;
    },

    delete: async (id) => {
        const all = await Storage.get('evidence_links', {});
        if (!all[id]) return false;
        delete all[id];
        await Storage.set('evidence_links', all);
        return true;
    },

    /**
     * Delete every link that references the claim (by either
     * representation — stored endpoints are canonicalized too, so
     * drifted refs still match). Called by the reader's claim-delete
     * flow so links aren't orphaned. Returns the number removed.
     */
    deleteForClaim: async (ref) => {
        if (!ref) return 0;
        const canonical = await canonicalizeClaimRef(ref);
        const canon = await makeClaimRefCanonicalizer();
        const all = await Storage.get('evidence_links', {});
        let removed = 0;
        for (const [id, link] of Object.entries(all)) {
            if (canon(link.source_claim_id) === canonical || canon(link.target_claim_id) === canonical) {
                delete all[id];
                removed++;
            }
        }
        if (removed > 0) await Storage.set('evidence_links', all);
        return removed;
    },

    markPublished: async (id, eventId) => {
        const all = await Storage.get('evidence_links', {});
        const record = all[id];
        if (!record) return null;
        record.publishedAt = Math.floor(Date.now() / 1000);
        if (eventId) record.publishedEventId = eventId;
        // Stamp the kind so the 30043→30055 read-time migration knows
        // this was published under the current vocabulary.
        record.publishedKind = 30055;
        all[id] = record;
        await Storage.set('evidence_links', all);
        return normalizeLink(record);
    }
};
