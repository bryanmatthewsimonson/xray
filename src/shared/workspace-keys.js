// Content-store boundary lists — split out of identity-profiles.js so
// storage.js / backup.js can consult the boundary without an import
// cycle (identity-profiles → storage). identity-profiles re-exports
// all three names — every existing import and pin test keeps working.
//
// THE RULE: a key/database on these lists is ARCHIVE CONTENT — cleared
// by archive reset and (for WORKSPACE_DATABASES) covered by backups.
// Everything else is per-install configuration or identity.
//
// Case-bound multi-workspace partitioning (Phase 28.1) was retired on
// 2026-12-14 in favor of one unified archive; legacy `ws:<id>:*` keys
// and `<db>::<id>` databases are handled solely by
// `workspace-consolidation.js`.

// chrome.storage.local keys holding captured or authored CONTENT (and
// its publish stamps), plus the per-entity key registry and the
// portal's pasted viewer npubs. Extend when a new content store ships.
export const WORKSPACE_CONTENT_KEYS = /* @__PURE__ */ Object.freeze([
    'entities',                 // entity records (archived public references joined from local_keys)
    'local_keys',               // per-entity keys + the xray:user sync key
    'article_claims',           // claims + their publish stamps
    'claim_corrections',       // private annotations, never part of the signed claims
    'article_quotes',           // standalone attributed quotes (kind 30073)
    'article_questions',        // captured & normalized questions (kind 30072)
    'evidence_links',           // 30055 edges + attestation metadata
    'claim_assessments',        // 30054 assessments
    'behavioral_findings',      // 30062 forensic findings
    'adjudicable_propositions', // Phase 15 propositions
    'adjudicated_verdicts',     // Phase 15 verdict chains
    'integrity_findings',       // Phase 15 words-vs-deeds findings
    'platform_accounts',        // Phase 9 account registry
    'portal_identities',        // portal viewer npubs (pasted, read-only)
    'lens_jurisdictions',       // Phase 16 jurisdiction registry + corpora
    'url_aliases',              // URL alias map (url-aliases.js) — derived
                                // from captured content, so archive data
    'entity_fact_dismissals',   // RETIRED (2026-07-20, with the fact
                                // layer) — kept listed so archive
                                // clears still purge legacy data
    'entity_dedupe_dismissals', // Phase 17A "Not duplicates" record
    'follow_sets',              // Phase 25 follow registry
    'incorporated_artifacts',   // Phase 25.3 reviewed-in foreign artifacts
    'incorporation_dismissals', // Phase 25.3 declined proposals
    'case_hypotheses',          // Phase 26 hypothesis records
    'hypothesis_edges',         // Phase 26 claim→hypothesis edges
    'page_notes',               // Inline overlay local personal notes
    'archive_bookmarks',        // Retain legacy Library bookmarks for private restore
    'library_entries',          // Private project membership, crux history and retained Library entries
    'library_comparisons',      // Private pins and cross-source comparison drafts
    'source_references',       // Private references between archived editions
    'published_mentions'        // E4 mention-note idempotence ledger —
                                // publish stamps for the archive's corpus
]);

// IndexedDB databases holding archive content. Doubles as the BACKUP
// coverage list (backup.js) — derived caches stay off it.
export const WORKSPACE_DATABASES = Object.freeze([
    'xray-archive',             // captured article cache (archive-cache.js)
    'xray-audits',              // audit records — PRECIOUS
    'xray-events'               // signed-event journal (event-journal.js)
]);

// Derived, rebuildable relay caches: never backed up, but cleared by
// archive reset (2026-07-19 incident — an unscoped cache resurfaced
// the previous project's entire corpus).
export const DERIVED_CACHE_DATABASES = /* @__PURE__ */ Object.freeze([
    'xray-portal',              // portal event cache (portal-cache.js)
    'xray-library',             // Research Library publications and cover thumbnails
    'xray-network',             // Phase 25 network cache
    'xray-context-index',       // Circle Sync URL/hash/coord context index
    'xray-rag-index'            // Local Hybrid RAG chunk + embedding index
]);

/** A STORE-level refusal (nothing written): an importer stops on it by `name`; row-level errors stay plain. */
export class StoreRefusedError extends Error {
    constructor(message) { super(message); this.name = 'StoreRefusedError'; }
}
