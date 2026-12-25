// Case-corpus synthesis — Phase 20.4 (docs/CASE_SYNTHESIS_DESIGN.md).
// The pure half of the map/reduce: assemble the member units the map
// stage consumes, hash the corpus input (so a stored brief invalidates
// when membership/text/claims/prompt change), digest the deterministic
// dossier for the reduce stage, validate both tool outputs against
// schema walkers, ground every brief quote against the member texts,
// and filter the proposals to real, resolvable references.
//
// No network, no DOM. It reads Crypto.sha256 and EventBuilder (pure
// body assembly) and quote-grounding — all import-safe. The portal
// runner (synthesis-block.js) drives the actual LLM calls + storage.

import { Crypto } from './crypto.js';
import { Utils } from './utils.js';
import { EventBuilder } from './event-builder.js';
import { createGroundingIndex } from './quote-grounding.js';
import { PROPOSABLE_RELATIONSHIPS, isSymmetricRelationship } from './assessment-taxonomy.js';
import { walk, obj, str, nullableStr, arr, en, bool } from './schema-walker.js';
import { deriveArticleRows } from './case-dossier.js';
import { getArticle, getArticleByHash } from './archive-cache.js';
import { canonicalIdOf } from './entity-model.js';
import { MAX_MEMBER_INPUT_CHARS, MAP_PROMPT_VERSION, CORPUS_PROMPT_VERSION } from './corpus-prompts.js';

// ------------------------------------------------------------------
// Member units — one per archive-backed member row
// ------------------------------------------------------------------

async function sha16(s) { return (await Crypto.sha256(String(s || ''))).slice(0, 16); }

/**
 * The ONE unit-shape builder (UA.1). Every producer of a map-stage
 * unit — buildMemberUnits below, and the reader's article pass
 * (shared/article-pass.js), which runs OUTSIDE any case — assembles
 * text/title/url through THIS function, so the cache key
 * (corpusExtractKey over corpusMapRequest) is byte-identical wherever
 * the extract is first paid for. Never hand-build a lookalike unit: a
 * one-character drift in text, title, or url silently orphans every
 * extract keyed by the other path.
 *
 * `article` is the canonical article object (an archive row's
 * `rec.article`, or the reader's `hashableArticle(state.article)` —
 * the same object the archive stores, so the two assemble the same
 * body). `claims` start empty; buildMemberUnits attaches the member's
 * claim set afterwards (claims never ride the map request or its key).
 */
export function articleMemberUnit({ article, articleHash = null, url = null, title = null }) {
    const full = EventBuilder.assembleArticleBody(article) || '';
    return {
        article_hash: articleHash,
        url,
        title: title || null,
        text: full.slice(0, MAX_MEMBER_INPUT_CHARS),
        truncated: full.length > MAX_MEMBER_INPUT_CHARS,
        total_chars: full.length,
        claims: []
    };
}

/**
 * Build the map-stage units: one per `deriveArticleRows` row that has
 * an archive record. `text` is the SAME canonical body the article
 * hash covers (so quotes ground against exactly what was sent),
 * truncated to the budget with the flag surfaced. `assessmentsByClaim`
 * (claim id → stance) is joined in by the caller from AssessmentModel.
 *
 * A member's `claims` are ALL claims captured from its URL — joined by
 * normalized `source_url` against the full registry (`data.claimsById`),
 * NOT the orbit filter (`about` names the case). Union membership (20.1)
 * makes an article a member by TAG, and its atomized claims must ride
 * along, or a corpus of hundreds of claims collapses to the handful
 * authored directly about the case entity — the map/reduce would then
 * "see" almost none of the corpus. `deriveArticleRows` still supplies
 * the member URL set (its orbit-scoped `row.claims` is intentionally
 * bypassed here); the deterministic dossier keeps its own attachment.
 * The URL join also means a claim's frozen `article_hash` lagging a
 * re-publish never gates inclusion — the unit is keyed to the member's
 * CURRENT hash regardless.
 */
export async function buildMemberUnits(data, { assessmentsByClaim = {} } = {}) {
    const { rows } = deriveArticleRows(data);
    const recByUrl = new Map();
    for (const rec of data.articles || []) {
        if (rec && rec.url) recByUrl.set(rec.url, rec);
    }
    const claimsByUrl = new Map();
    for (const c of Object.values(data.claimsById || {})) {
        if (!c || !c.source_url) continue;
        const u = Utils.normalizeUrl(c.source_url) || c.source_url;
        if (!claimsByUrl.has(u)) claimsByUrl.set(u, []);
        claimsByUrl.get(u).push(c);
    }
    const units = [];
    for (const row of rows) {
        let rec = recByUrl.get(row.url) || null;
        if (!rec || !rec.article) continue;   // only archive-backed members feed the corpus
        // Dossier collectors load lightweight article summaries so non-member
        // articles stay out of RAM; hydrate only this case's member bodies here.
        const a = rec.article;
        const hasBody = (typeof a.content === 'string' && a.content.length > 0)
            || (typeof a.markdown === 'string' && a.markdown.length > 0)
            || (typeof a.textContent === 'string' && a.textContent.length > 0);
        if (!hasBody && (a._bodyLength > 0 || a._transcriptLength > 0)) {
            let full = null;
            try {
                full = rec.urlHash ? await getArticleByHash(rec.urlHash) : null;
                if (!full && row.url) full = await getArticle(row.url);
            } catch (_) { full = null; }
            if (full && full.article) rec = full;
        }
        const id = rec.articleHash || (`url:${await sha16(row.url)}`);
        // Key-first then oldest-first then id (the case-export order),
        // so a truncating consumer keeps the key claims and the set is
        // deterministic regardless of registry iteration order.
        const rowClaims = (claimsByUrl.get(row.url) || []).slice().sort((a, b) =>
            (b.is_key ? 1 : 0) - (a.is_key ? 1 : 0)
            || (a.created || 0) - (b.created || 0)
            || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
        const unit = articleMemberUnit({
            article: rec.article, articleHash: id, url: row.url, title: row.title
        });
        unit.claims = rowClaims.map((c) => ({
            id: c.id, text: c.text, quote: c.quote || null, is_key: !!c.is_key,
            stance: (c.id in assessmentsByClaim) ? assessmentsByClaim[c.id] : null
        }));
        units.push(unit);
    }
    return units;
}

/**
 * Fold same-content captures: member units sharing an `article_hash`
 * (the canonical normalized-text hash — e.g. the view-URL and the
 * download-URL captures of one Drive PDF) collapse to ONE entry — the
 * first capture in unit order (URL-sorted upstream, so deterministic) —
 * with the rest carried as `{url, title}` aliases. Content addressing
 * is the ONLY collapse key (P4/P9): no semantic or near-duplicate
 * dedup, no independence judgment — N captures of one artifact must
 * not read as N sources, and two artifacts must never merge on a guess.
 *
 * @param {Array} members  buildMemberUnits output
 * @returns {Map<string, {member: object, aliases: Array<{url,title}>}>}
 */
export function foldMemberAliases(members) {
    const byHash = new Map();
    for (const m of members || []) {
        if (!m || !m.article_hash) continue;
        const existing = byHash.get(m.article_hash);
        if (existing) existing.aliases.push({ url: m.url || null, title: m.title || null });
        else byHash.set(m.article_hash, { member: m, aliases: [] });
    }
    return byHash;
}

/**
 * The appendix's entity index: the tagged CANONICAL people and
 * organizations, each with the number of claims that concern it and the
 * member sources it appears in.
 *
 * Counting folds the alias family — a claim's `about` id and a source's
 * tagged entity are both resolved to their canonical id via
 * `canonicalIdOf` before bucketing, so an alias and its canonical are one
 * entry. Every bucket key is therefore ALREADY canonical, so the only
 * gate is "a real, typed person/organization record" (`!e` drops ids with
 * no record; cases/things/places are omitted). Deliberately does NOT
 * re-test `e.canonical_id`: a DANGLING alias (canonical_id pointing at a
 * missing entity) resolves to ITSELF as canonical — its raw canonical_id
 * is truthy even though it is the family's resolved root, so testing it
 * would silently drop that entity's already-folded counts.
 *
 * `memberByHash[hash].entities` must already be canonical {id,name,type}
 * (the caller resolves them). Pure over the claim + entity registries.
 *
 * @param {object} data          { claimsById, entitiesById }
 * @param {object} memberByHash  article_hash → { entities:[{id,name,type}] }
 * @returns {{ people: Array<{name,claimCount,sourceHashes}>, orgs: Array }}
 */
export function computeEntitySummary(data, memberByHash) {
    const entitiesById = (data && data.entitiesById) || {};
    const claimsById = (data && data.claimsById) || {};
    const canonOf = (id) => canonicalIdOf(id, entitiesById);

    // claims concerning each canonical entity (dedupe per claim, so a
    // claim about both an alias and its canonical counts once).
    const claimCount = new Map();
    for (const c of Object.values(claimsById)) {
        const seen = new Set();
        for (const id of (c && c.about) || []) {
            const cid = canonOf(id);
            if (seen.has(cid)) continue;
            seen.add(cid);
            claimCount.set(cid, (claimCount.get(cid) || 0) + 1);
        }
    }

    // member sources tagged with each canonical entity. The source ids
    // are canonicalized here too (not just trusted from the caller), so
    // alias folding holds regardless — a source tagged with both an alias
    // and its canonical dedupes to one hash under the canonical.
    const srcHashes = new Map();
    for (const [hash, m] of Object.entries(memberByHash || {})) {
        for (const e of (m && m.entities) || []) {
            if (!e || !e.id) continue;
            const cid = canonOf(e.id);
            if (!srcHashes.has(cid)) srcHashes.set(cid, new Set());
            srcHashes.get(cid).add(hash);
        }
    }

    const people = [];
    const orgs = [];
    for (const id of new Set([...claimCount.keys(), ...srcHashes.keys()])) {
        const e = entitiesById[id];
        if (!e) continue;                                    // no record → can't type it
        const row = {
            name: e.name || '(unnamed)',
            claimCount: claimCount.get(id) || 0,
            sourceHashes: [...(srcHashes.get(id) || [])]
        };
        if (row.claimCount === 0 && row.sourceHashes.length === 0) continue;
        if (e.type === 'person') people.push(row);
        else if (e.type === 'organization') orgs.push(row);  // cases/things/places omitted
    }
    const byWeight = (a, b) => (b.claimCount - a.claimCount)
        || (b.sourceHashes.length - a.sourceHashes.length)
        || a.name.localeCompare(b.name);
    people.sort(byWeight);
    orgs.sort(byWeight);
    return { people, orgs };
}

/**
 * The EXACT map-stage request for one member unit — the ONE builder
 * shared by the Analyze run, the Pre-analyze pass, the Suggest-time
 * prepay, and the entity-page map, so an extract cached ahead of time carries
 * precisely the cache key any later consumer computes (corpusExtractKey
 * fingerprints this shape). A change here is a map-input change: bump
 * MAP_PROMPT_VERSION.
 *
 * DELIBERATELY claims-free (corpus-v4) AND case-free (corpus-v7 /
 * MA.5): the extract depends only on the article text + meta, so its
 * cache key is stable from the moment of capture — extracting claims
 * later never orphans it, and the SAME extract serves every case and
 * entity page that ever includes this article (paid once, ever).
 * Assertion→claim linking is local, at analyze time
 * (linkAssertionsToClaims), against the CURRENT claim set; relating
 * the article to a case's question is the reduce's job.
 */
export function corpusMapRequest(member) {
    return {
        member_id: member.article_hash,
        memberText: member.text,
        memberMeta: { title: member.title, url: member.url }
    };
}

/**
 * Cache key for ONE member's map-stage extract: a SHA-256 over the
 * exact inputs the map call consumes, so a cached extract is reused
 * only when re-running would produce the same output.
 *
 * Keyed on MAP_PROMPT_VERSION, NOT the overall corpus version: a
 * reduce-side change (prompt or digest selection) must not orphan the
 * expensive map cache. Only a change to the MAP prompt bumps this.
 *
 * @param {object} request  { memberText, memberMeta:{title,url} }
 * @param {string} [promptVersion]
 * @returns {Promise<string>} 64-char hex
 */
export async function corpusExtractKey(request, promptVersion = MAP_PROMPT_VERSION) {
    const r = request || {};
    const mm = r.memberMeta || {};
    // No claims field (corpus-v4) and no case frame (corpus-v7) —
    // neither claim changes nor case re-framing may move the key;
    // that independence is the pay-once economics.
    return Crypto.sha256(JSON.stringify({
        v: promptVersion,
        text: r.memberText || '',
        title: mm.title || '',
        url: mm.url || ''
    }));
}

/**
 * The LOAD-BEARING SUBSET of a corpus-v8 extract — what the reduce and
 * the entity page consume (UA.1 guard rail 5: the reduce input stays
 * bounded; parity with the pre-v8 selective key_assertions list, while
 * comprehensiveness lives in the full extract for the Suggest modal
 * and the durable layer).
 *
 * STRICT `load_bearing === true`: every extract reaching a reduce path
 * is v8-shaped (fetched or freshly run under the v8 cache key), so an
 * unflagged atom is simply not load-bearing — never a compat case. The
 * record-derived rows (unionExtractWithRecord / reduceExtractFromRecord)
 * deliberately do NOT pass through this filter: their own cap has
 * always bounded them, and pre-v8 record atoms carry no flag.
 */
export function loadBearingSubset(extract) {
    const atoms = (extract && extract.key_assertions) || [];
    const kept = atoms.filter((a) => a && a.load_bearing === true);
    if (kept.length === atoms.length) return extract;
    return { ...extract, key_assertions: kept };
}

/**
 * Attach `claim_ref` to a map extract's key assertions LOCALLY, by
 * quote-span overlap against the member's CURRENT claims (corpus-v4 —
 * the model no longer sees the claims, so its extract can be cached
 * from capture; the join happens fresh on every analyze, so claims
 * extracted AFTER a pre-analyze still link).
 *
 * The join is deliberately mechanical, not semantic: both the
 * assertion quote and each claim's stored quote are located in the
 * SAME canonical member text (the grounding tiers absorb typographic
 * drift), and an assertion links to the claim whose span overlaps its
 * own the most (ties: smaller claim id). No overlap — including a
 * claim that stored no quote — is claim_ref: null, never a guess. A
 * paraphrased claim the old model-side join might have caught is the
 * accepted cost of the stable cache.
 *
 * Pure. `index` (a reusable grounding index over member.text) is
 * injectable so the analyze run can share the one it already builds
 * for brief grounding.
 *
 * @param {object} extract  validated map-tool output
 * @param {object} member   the buildMemberUnits unit (text + claims)
 * @param {object} [index]  createGroundingIndex(member.text)
 * @returns {object} the extract with claim_ref set on each assertion
 */
export function linkAssertionsToClaims(extract, member, index = null) {
    const assertions = (extract && extract.key_assertions) || [];
    if (assertions.length === 0) return extract;
    const idx = index || createGroundingIndex((member && member.text) || '');

    const claimSpans = [];
    for (const c of (member && member.claims) || []) {
        if (!c || !c.id || !c.quote) continue;
        const g = idx.ground(c.quote);
        if (g.status !== 'missing') claimSpans.push({ id: c.id, start: g.start, end: g.end });
    }

    const linked = assertions.map((a) => {
        const g = idx.ground(a && a.quote);
        if (g.status === 'missing' || claimSpans.length === 0) return { ...a, claim_ref: null };
        let best = null;
        let bestOverlap = 0;
        for (const s of claimSpans) {
            const overlap = Math.min(g.end, s.end) - Math.max(g.start, s.start);
            if (overlap <= 0) continue;
            if (!best || overlap > bestOverlap || (overlap === bestOverlap && s.id < best.id)) {
                best = s;
                bestOverlap = overlap;
            }
        }
        return { ...a, claim_ref: best ? best.id : null };
    });
    return { ...extract, key_assertions: linked };
}

/**
 * Content hash over the corpus INPUT — order-insensitive, so it
 * invalidates a stored brief exactly when membership, member text (the
 * hash changes), the orbit claim set, or the prompt version changes.
 */
export async function corpusInputHash(members, orbitClaimIds, promptVersion = CORPUS_PROMPT_VERSION) {
    const m = [...members.map((u) => u.article_hash)].sort();
    const c = [...(orbitClaimIds || [])].sort();
    return await Crypto.sha256(JSON.stringify({ v: promptVersion, m, c }));
}

// ------------------------------------------------------------------
// Dossier digest — the compact deterministic reduce input
// ------------------------------------------------------------------

/**
 * A compact, deterministic view of the built dossier for the reduce
 * call: the verdict-state distribution + coverage, contradiction knots
 * (claim ids + texts + notes), and — load-bearing for the proposals —
 * a `claims` INDEX the model may reference. `claims` is the SAME set
 * `filterProposals`/`claimsById` accept (passed in by the caller), so
 * an id the model pulls from here always validates. Without it the
 * reduce prompt's "reference claim ids only from the dossier" rule was
 * unfulfillable and every relationship/is_key proposal was rejected
 * (20.6). Size-capped; counts stay on the face so the model (and the
 * reader) see coverage.
 */
// The digest's claim-index cap — exported so callers that must keep
// their validation/grounding set identical to the digest set (the 20.6
// discipline) can cap the SAME list, and so spend-confirms can state
// what is actually sent.
export const DIGEST_CLAIM_CAP = 150;

/**
 * Choose which claims populate the reduce's claim index when the corpus
 * exceeds the cap. Naive first-N clusters in a few claim-dense articles —
 * with all member claims attached, 150 slots fill from ~13 articles and
 * the rest of the corpus never reaches the reduce, starving cross-article
 * proposals and claim-anchored cruxes. Instead: keep EVERY is_key claim,
 * then round-robin one-per-article so every article is represented within
 * the budget. Per-article order is preserved (key-first upstream). Object
 * identity dedups across the two passes.
 */
export function selectDigestClaims(claims, cap = DIGEST_CLAIM_CAP) {
    if (!Array.isArray(claims) || claims.length <= cap) return claims || [];
    const out = [];
    const taken = new Set();
    for (const c of claims) {                 // all key claims first (bounded by cap)
        if (out.length >= cap) break;
        if (c && c.is_key) { out.push(c); taken.add(c); }
    }
    const byArticle = new Map();              // the rest, grouped by article, order kept
    for (const c of claims) {
        if (!c || taken.has(c)) continue;
        const h = c.article_hash || '';
        if (!byArticle.has(h)) byArticle.set(h, []);
        byArticle.get(h).push(c);
    }
    const queues = [...byArticle.values()];
    let i = 0;
    while (out.length < cap && queues.some((q) => q.length)) {
        const q = queues[i % queues.length];
        if (q.length) out.push(q.shift());
        i++;
    }
    return out.slice(0, cap);
}

export function digestDossier(dossier, { claims = [], auditRollup = null } = {}) {
    const shape = dossier.shape_of_knowledge || {};
    const knots = dossier.knots || {};
    // Claims carry a short per-article key (`art: 'A1'`) instead of a
    // 64-hex hash (27 S.1): cross-ARTICLE relationship proposals need
    // the model to see which claims come from different articles, and
    // the short key makes pairs identifiable at a glance (and shrinks
    // the digest). `articles` maps the keys back to hashes. Selection is
    // representative (is_key + round-robin per article), not first-N, so
    // the index spans the whole corpus, not its densest few articles.
    const capped = selectDigestClaims(claims, DIGEST_CLAIM_CAP);
    const artKeyByHash = new Map();
    for (const c of capped) {
        const h = c.article_hash || null;
        if (h && !artKeyByHash.has(h)) artKeyByHash.set(h, `A${artKeyByHash.size + 1}`);
    }
    const claimIndex = capped.map((c) => ({
        id: c.id,
        text: (c.text || '').slice(0, 160),
        art: c.article_hash ? artKeyByHash.get(c.article_hash) : null
    }));
    const articleKeys = {};
    for (const [hash, key] of artKeyByHash) articleKeys[key] = hash;
    return JSON.stringify({
        coverage: dossier.coverage || {},
        distribution: (shape.distribution && {
            by_state: shape.distribution.by_state,
            unadjudicated: shape.distribution.unadjudicated,
            total: shape.distribution.total
        }) || null,
        contradictions: (knots.contradictions || []).slice(0, 30).map((k) => ({
            size: k.size,
            nodes: (k.nodes || []).map((n) => ({ ref: n.ref, text: (n.text || '').slice(0, 200) })),
            notes: (k.edges || []).map((e) => e.note).filter(Boolean)
        })),
        claims: claimIndex,
        articles: articleKeys,
        claim_count: claimIndex.length,
        // CA.4 — the corpus epistemics summary (corpusAuditRollup):
        // process-quality CONTEXT the reduce may cite per position.
        // Distributions only, never a fused number (§10.1/.9); absent
        // when nothing is audited.
        audit_coverage: auditRollup && auditRollup.audited > 0 ? {
            audited: auditRollup.audited,
            unaudited: auditRollup.unaudited,
            score_range: auditRollup.scoreRange
                ? [auditRollup.scoreRange.min, auditRollup.scoreRange.max] : null,
            ceiling_bound: auditRollup.ceilingBound,
            weakest: auditRollup.members.slice(0, 5).map((m) => ({
                title: (m.title || '').slice(0, 80), score: m.score, concerns: m.concerns
            })),
            module_ranges: auditRollup.modules.filter((s) => s.n > 0).slice(0, 8)
                .map((s) => ({ module: s.module, min: s.min, max: s.max, n: s.n }))
        } : null
    });
}

// ------------------------------------------------------------------
// Validators (schema-walker)
// ------------------------------------------------------------------

// corpus-v8: atoms carry `text` (authored paraphrase) and
// `load_bearing` (+ why when flagged). Both stay OPTIONAL here —
// the tool schema requires them, but a model that omits one on one
// atom must not invalidate the whole paid extract; consumers default
// (text falls back to the quote in the review surface, an unflagged
// atom is simply not load-bearing).
// corpus-v9: `entities` (+ per-atom `about` refs) join, equally
// lenient — an extract with no entities is a valid extract whose
// Suggest surface simply proposes none.
const MAP_SCHEMA = obj({
    position: obj({ summary: str(), side_label: nullableStr() }),
    key_assertions: arr(obj({
        quote: str({ minLength: 1 }), text: str(), load_bearing: bool(),
        claim_ref: nullableStr(), why_load_bearing: str(), about: arr(str())
    }, ['quote'])),
    entities: arr(obj({
        ref: str(), name: str({ minLength: 1 }), type: str(), mention: str()
    }, ['name'])),
    source_references: arr(obj({ quote: str({ minLength: 1 }), target_hint: str() }, ['quote'])),
    open_questions: arr(str())
}, ['position']);

const BRIEF_SCHEMA = obj({
    summary: str(),
    positions: arr(obj({ label: str(), core_argument: str(), holders: arr(obj({ article_hash: str() }, ['article_hash'])) }, ['label'])),
    cruxes: arr(obj({
        question: str(),
        sides: arr(obj({ position_label: str(), view: str() }, ['view'])),
        evidence_refs: arr(obj({ article_hash: str(), quote: str({ minLength: 1 }) }, ['article_hash', 'quote'])),
        what_would_resolve: str()
    }, ['question'])),
    load_bearing: arr(obj({ claim_ref: nullableStr(), article_hash: str(), quote: str({ minLength: 1 }), why: str(), depends_on: arr(str()) }, ['article_hash', 'quote'])),
    coverage_gaps: arr(str()),
    proposals: arr(obj({
        kind: en(['relationship', 'is_key', 'claim']),
        source_claim_id: str(), target_claim_id: str(), relationship: en([...PROPOSABLE_RELATIONSHIPS]),
        claim_id: str(), article_hash: str(), text: str(), quote: str(), note: str()
    }, ['kind']))
}, ['summary']);

/**
 * The v9 DECORATIONS (entities, per-atom about refs) are lenient to
 * the point of pruning: consumers already drop a nameless entity row
 * and coerce a wrong-typed about (entityProposalsFromExtract /
 * claimProposalsFromExtract), so ONE malformed decoration must never
 * void a whole paid extract — validation walks this sanitized VIEW of
 * the decorations while the extract's CORE (position, atoms, sources,
 * open questions) keeps its strict contract. The stored extract stays
 * raw; tolerance lives in the consumers, exactly as tested.
 *
 * PER-ROW ONLY (2026-08-13). The tolerance covers malformed ROWS INSIDE
 * a list. It must NOT cover a wrong-typed LIST, and it silently did:
 * a non-array `entities` was coerced to `[]` here, the walk passed, and
 * the RAW wrong-typed extract was then cached and folded into the
 * durable record. The result was an article that is entity-blind
 * FOREVER — the content-keyed cache re-serves it on every later
 * Suggest, and the loss reads as "this article names nobody" rather
 * than "this extract is broken". That is exactly the whole-extract
 * blindness the two refusals below exist to prevent; they just never
 * checked the type. A wrong-typed list is now left RAW so the walk
 * rejects it ("expected array, got object"), which re-runs the pass —
 * and, because the cache-hit path re-validates, retroactively
 * invalidates any poisoned entry already stored.
 *
 * `null` stays tolerated as "none": a model writing `"entities": null`
 * is saying nothing was found, which is a real and benign answer.
 */
/**
 * Losslessly repair a corpus extract whose top-level list fields the
 * model DOUBLE-ENCODED — the JSON text of an array where the array
 * should be. Field-found 2026-08-22: a live Suggest failed with
 * "$.entities expected array, got string" on a payload that was sitting
 * right there inside the string.
 *
 * Tool input schemas are advisory to the model, so this shape arrives
 * occasionally on long outputs. One JSON.parse recovers the exact rows;
 * anything that does not parse to an array is LEFT ALONE for the
 * validator's honest type error — no guessing, no coercion to [].
 *
 * The distinction from the 2026-08-13 reversal (see the test file's
 * history note) is load-bearing: that harm was validation-VIEW leniency
 * over a raw cached value, which poisoned the cache forever. This
 * returns a repaired EXTRACT the caller validates, caches and folds —
 * the string never survives into storage — and every parsed row then
 * faces the same walk, pruning and blindness refusals as a native list.
 *
 * @returns {{extract: object, repaired: string[]}} repaired field names,
 *   for the caller's logging; empty when nothing needed repair.
 */
export function repairCorpusExtract(input) {
    if (!input || typeof input !== 'object') return { extract: input, repaired: [] };
    const extract = { ...input };
    const repaired = [];
    for (const field of ['key_assertions', 'entities', 'source_references', 'open_questions']) {
        const value = extract[field];
        if (typeof value !== 'string' || value.trim()[0] !== '[') continue;
        let parsed;
        try { parsed = JSON.parse(value); } catch (_) { continue; }
        if (!Array.isArray(parsed)) continue;
        extract[field] = parsed;
        repaired.push(field);
    }
    return { extract, repaired };
}

function decorationTolerantView(input) {
    if (!input || typeof input !== 'object') return input;
    const view = { ...input };
    if ('entities' in view) {
        if (view.entities === null || view.entities === undefined) view.entities = [];
        else if (!Array.isArray(view.entities)) { /* leave raw — the walk must reject it */ }
        else {
            view.entities = view.entities
                .filter((e) => e && typeof e === 'object'
                    && typeof e.name === 'string' && e.name.trim())
                .map((e) => ({
                    ref: typeof e.ref === 'string' ? e.ref : '',
                    name: e.name,
                    type: typeof e.type === 'string' ? e.type : '',
                    mention: typeof e.mention === 'string' ? e.mention : ''
                }));
        }
    }
    if (Array.isArray(view.key_assertions)) {
        view.key_assertions = view.key_assertions.map((a) => {
            if (!a || typeof a !== 'object' || !('about' in a)) return a;
            const copy = { ...a };
            if (Array.isArray(a.about)) copy.about = a.about.filter((r) => typeof r === 'string');
            else delete copy.about;
            return copy;
        });
    }
    return view;
}

export function validateCorpusExtract(input) {
    const errors = [];
    walk(decorationTolerantView(input), MAP_SCHEMA, '$', errors);
    // Per-row leniency must not become whole-extract blindness — the
    // two systematic-malformation refusals (an extract that would cache
    // forever with a capability silently missing re-runs instead; the
    // cache hit would mask the loss permanently):
    //
    // 1. A NON-EMPTY assertion list where NO atom carries load_bearing
    //    would be permanently position-only for the reduce and the
    //    entity page (loadBearingSubset strips everything). One missing
    //    flag is tolerated (absent = not load-bearing); all-`false` is
    //    a real model judgment and stays valid.
    const atoms = (input && Array.isArray(input.key_assertions)) ? input.key_assertions : [];
    if (atoms.length > 0 && atoms.every((a) => !a || !('load_bearing' in a))) {
        errors.push('$.key_assertions: no atom carries load_bearing — malformed map output');
    }
    // 2. A NON-EMPTY entities list where NO row carries both a name and
    //    a mention would be permanently entity-blind for Suggest (every
    //    row drops at the converter). One bad row is pruned above; a
    //    wholesale-unusable list means the call malformed — re-run. An
    //    EMPTY list (an article naming nothing) stays valid.
    const ents = (input && Array.isArray(input.entities)) ? input.entities : [];
    if (ents.length > 0 && ents.every((e) => !e
            || typeof e.name !== 'string' || !e.name.trim()
            || typeof e.mention !== 'string' || !e.mention.trim())) {
        errors.push('$.entities: no row carries a name and mention — malformed map output');
    }
    return { ok: errors.length === 0, errors };
}

export function validateCaseBrief(input) {
    const errors = [];
    walk(input, BRIEF_SCHEMA, '$', errors);
    return { ok: errors.length === 0, errors };
}

// ------------------------------------------------------------------
// Grounding — every brief quote must be verbatim in its named member
// ------------------------------------------------------------------

/**
 * Ground every `{article_hash, quote}` pair in the brief against THAT
 * member's text. Ungrounded quotes drop their containing entry
 * (evidence_ref / load_bearing / claim proposal). Returns the pruned
 * brief plus `{checked, dropped}` counts (disclosed in the UI + store).
 * `indexByMember` maps article_hash → grounding index (built by the
 * caller from the same unit texts the map stage used).
 */
export function groundCaseBrief(brief, indexByMember) {
    let checked = 0;
    let dropped = 0;
    const groundOne = (article_hash, quote) => {
        checked++;
        const idx = indexByMember[article_hash];
        if (!idx) { dropped++; return null; }
        const res = idx.ground(quote);
        if (!res || res.status === 'missing') { dropped++; return null; }
        return res.exact;   // the member's own span, not the model's copy
    };

    const out = { ...brief };
    out.cruxes = (brief.cruxes || []).map((crux) => ({
        ...crux,
        evidence_refs: (crux.evidence_refs || []).map((ev) => {
            const exact = groundOne(ev.article_hash, ev.quote);
            return exact === null ? null : { ...ev, quote: exact };
        }).filter(Boolean)
    }));
    out.load_bearing = (brief.load_bearing || []).map((lb) => {
        const exact = groundOne(lb.article_hash, lb.quote);
        return exact === null ? null : { ...lb, quote: exact };
    }).filter(Boolean);
    out.proposals = (brief.proposals || []).map((p) => {
        if (p.kind !== 'claim') return p;
        const exact = groundOne(p.article_hash, p.quote || '');
        return exact === null ? null : { ...p, quote: exact };
    }).filter(Boolean);

    return { brief: out, checked, dropped };
}

// ------------------------------------------------------------------
// Proposal filtering — real, resolvable references only
// ------------------------------------------------------------------

/**
 * Stable identity for one proposal — the dedup key inside
 * filterProposals AND (27 S.3) the key the per-brief triage record
 * (`record.triage[key] = 'accepted' | 'dismissed'`) is stored under,
 * so a reopened brief doesn't resurrect already-triaged rows.
 */
/**
 * Endpoint pair identity: sorted for a SYMMETRIC relationship (one
 * proposal whichever way it was written), kept in order for a
 * directional one (the reverse is a different proposal — a dismissed
 * "A supports B" must never hide "B supports A"; claim dependency D.5
 * made this load-bearing for depends-on).
 */
function pairKey(a, b, relationship) {
    // Directional keys carry their own prefix so no legacy sorted key
    // (`rel:…`, written for either direction before D.5) can equal a
    // new ordered one: legacy directional triage entries are inert.
    if (isSymmetricRelationship(relationship)) return `rel:${[a, b].sort().join('|')}:${relationship}`;
    return `rel-dir:${a}|${b}:${relationship}`;
}

export function proposalKey(p) {
    if (p.kind === 'relationship') return pairKey(p.source_claim_id, p.target_claim_id, p.relationship);
    if (p.kind === 'is_key') return `key:${p.claim_id}`;
    if (p.kind === 'claim') return `claim:${p.article_hash}|${p.text}`;
    return `other:${JSON.stringify(p)}`;
}

/**
 * Split a grounded brief's proposals into `{acceptable, rejected}`.
 * A relationship needs two EXISTING claim ids and a valid enum; is_key
 * needs an existing claim id; claim needs a real member and (already
 * grounded) quote. Rejected rows carry a human reason.
 */
const sameArticle = (a, b) => Boolean(a && b && a.article_hash && b.article_hash && a.article_hash === b.article_hash);

export function filterProposals(brief, { claimsById = {}, memberHashes = new Set() } = {}) {
    const acceptable = [];
    const rejected = [];
    const seen = new Set();   // dedup key across all kinds
    // Claim dependency D.5: a load_bearing entry's `depends_on` is a set
    // of depends-on proposals (source = the load-bearing claim, target =
    // each premise) and rides the SAME validate → accept path. They go
    // first so an explicit duplicate in `proposals` dedups against them.
    const fromRestsOn = [];
    for (const lb of (brief.load_bearing || [])) {
        if (!lb || !Array.isArray(lb.depends_on) || lb.depends_on.length === 0) continue;
        for (const target of lb.depends_on) {
            const row = { kind: 'relationship', source_claim_id: lb.claim_ref || null, target_claim_id: String(target || ''),
                relationship: 'depends-on', note: lb.why || '', from_depends_on: true, quote: lb.quote || '' };
            if (!lb.claim_ref) {
                rejected.push({ ...row, reason: 'depends_on names no source claim (claim_ref is null)' });
            } else if (claimsById[lb.claim_ref] && claimsById[lb.claim_ref].article_hash && lb.article_hash
                    && claimsById[lb.claim_ref].article_hash !== lb.article_hash) {
                // The quote grounds the ARTICLE; the source claim must be from it.
                rejected.push({ ...row, reason: `claim_ref ${lb.claim_ref} is not from the quoted article` });
            } else {
                fromRestsOn.push(row);
            }
        }
    }
    for (const p of [...fromRestsOn, ...(brief.proposals || [])]) {
        const dk = proposalKey(p);
        if (seen.has(dk)) continue;   // silent dedup — a repeat is not a reject
        seen.add(dk);

        let reason = null;
        if (p.kind === 'relationship') {
            if (!claimsById[p.source_claim_id]) reason = `unknown source claim ${p.source_claim_id}`;
            else if (!claimsById[p.target_claim_id]) reason = `unknown target claim ${p.target_claim_id}`;
            else if (p.source_claim_id === p.target_claim_id) reason = 'source and target are the same claim';
            else if (!PROPOSABLE_RELATIONSHIPS.includes(p.relationship)) reason = `invalid relationship "${p.relationship}"`;
            else if (p.relationship === 'depends-on' && sameArticle(claimsById[p.source_claim_id], claimsById[p.target_claim_id])) {
                // Intra-article dependencies are a later, separate decision
                // (docs/CLAIM_DEPENDENCY_DESIGN.md §4 item 3).
                reason = 'a dependency inside one article is deferred (docs/CLAIM_DEPENDENCY_DESIGN.md §4)';
            }
        } else if (p.kind === 'is_key') {
            if (!claimsById[p.claim_id]) reason = `unknown claim ${p.claim_id}`;
        } else if (p.kind === 'claim') {
            if (!p.article_hash || !memberHashes.has(p.article_hash)) reason = `claim not tied to a member article`;
            else if (!p.text || !p.quote) reason = `claim missing text or grounded quote`;
        } else {
            reason = `unknown proposal kind "${p.kind}"`;
        }
        if (reason) rejected.push({ ...p, reason });
        else acceptable.push(p);
    }
    return { acceptable, rejected };
}

// ------------------------------------------------------------------
// Standalone link proposals — Phase 28.3
// ------------------------------------------------------------------

/**
 * Normalize + validate a claim-links pass's raw tool output into
 * `{acceptable, rejected}` relationship proposals. Pure: wraps each
 * row as `kind: 'relationship'`, reuses filterProposals (existing ids,
 * no self-link, valid enum, dedup), then moves proposals whose
 * pair+relationship ALREADY EXISTS (`existingKeys` = proposalKey
 * strings built from the live EvidenceLinker records) into `rejected`
 * with an honest reason — the model was told not to re-propose them,
 * and a silent drop would hide that it did.
 */
export function prepareLinkProposals(linksInput, { claimsById = {}, existingKeys = new Set() } = {}) {
    const raw = (linksInput && Array.isArray(linksInput.proposals)) ? linksInput.proposals : [];
    const wrapped = raw.map((p) => ({
        kind: 'relationship',
        source_claim_id: p && p.source_claim_id,
        target_claim_id: p && p.target_claim_id,
        relationship: p && p.relationship,
        note: (p && p.note) || ''
    }));
    const { acceptable, rejected } = filterProposals({ proposals: wrapped }, { claimsById });
    const fresh = [];
    for (const p of acceptable) {
        if (existingKeys.has(proposalKey(p))) rejected.push({ ...p, reason: 'this relationship already exists' });
        else fresh.push(p);
    }
    return { acceptable: fresh, rejected };
}

/** proposalKey-shaped identity for an EXISTING EvidenceLinker record. */
export function linkRecordKey(link) {
    return pairKey(link.source_claim_id, link.target_claim_id, link.relationship);
}

/**
 * Claim dependency D.5 — the one-line disclosure a surface shows beside
 * its proposals: how many `depends-on` proposals survived the firewall
 * and how many it dropped, with every distinct reason. '' when the run
 * proposed no dependency at all. A count, never a judgment.
 */
export function dependencyProposalSummary(acceptable, rejected) {
    const isDep = (p) => p && p.kind === 'relationship' && p.relationship === 'depends-on';
    const kept = (acceptable || []).filter(isDep);
    const dropped = (rejected || []).filter(isDep);
    if (kept.length === 0 && dropped.length === 0) return '';
    const reasons = [...new Set(dropped.map((r) => r.reason).filter(Boolean))];
    let line = `${kept.length} dependency proposal${kept.length === 1 ? '' : 's'} to review`;
    if (dropped.length > 0) line += ` · ${dropped.length} dropped${reasons.length ? ` (${reasons.join('; ')})` : ''}`;
    return line;
}
