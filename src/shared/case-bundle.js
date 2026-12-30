// Case collaboration shares stable IDs and public subject references.
// Only the reader for older v1 bundles handles a supplied secret.
import { Crypto } from './crypto.js';
import { Storage } from './storage.js';
import { Utils } from './utils.js';
import { ClaimModel } from './claim-model.js';
import { EntityModel, ENTITY_TYPES } from './entity-model.js';
import { memberUrlSets } from './case-membership.js';
import { listArticles } from './archive-cache.js';

export const CASE_BUNDLE_FORMAT = 'xray-case-bundle';
export const CASE_BUNDLE_VERSION = 2;

/**
 * The CLAIM-mediated orbit only: the case itself, every entity a
 * claim about the case is `about`, entity claim sources, and the
 * canonical targets of any of those (aliases must travel with their
 * canonical or the importer's alias graph dangles).
 *
 * Keep the scope limited to subjects referenced by claims.
 */
export async function collectClaimOrbitEntityIds(caseEntityId) {
    const ids = new Set([caseEntityId]);
    const claims = Object.values(await ClaimModel.getAll())
        .filter((c) => (c.about || []).includes(caseEntityId));
    for (const c of claims) {
        for (const id of c.about || []) ids.add(id);
        if (c.source && /^entity_/.test(c.source)) ids.add(c.source);
    }
    // Pull in canonical targets (alias graph is depth ≤ 1 by design).
    const all = await Storage.get('entities', {});
    for (const id of [...ids]) {
        const rec = all[id];
        if (rec && rec.canonical_id) ids.add(rec.canonical_id);
    }
    return [...ids];
}

/**
 * Every entity id in the case's orbit under the Phase-20.1 UNION
 * membership (tag OR claim) — THE definition of case-orbit
 * membership, now finally matching `case-membership.js`'s
 * `memberUrlSets`: the claim walk above, plus every entity TAGGED on
 * a member article (an article is a member if the case's alias family
 * tags it or a claim about the family sources it), plus the alias
 * family itself and the canonical closure.
 *
 * Before this widening a tag-built case (the real COVID workspace: 49
 * member articles, zero claims `about` the case) had an orbit of ONE
 * entity — itself (CASE_WORKSPACE_KICKOFF §1.5). The dossier/graph
 * read this; the bundle deliberately does NOT (see above).
 *
 * `articles` is injectable (archive-record list) so IDB-free callers
 * can pass their own set; absent, the archive cache is read.
 */
export async function collectCaseEntityIds(caseEntityId, { articles } = {}) {
    const ids = new Set(await collectClaimOrbitEntityIds(caseEntityId));
    const arts = articles ?? await listArticles();
    const { familyIds, tagUrls, claimUrls } = await memberUrlSets(caseEntityId, { articles: arts });
    for (const id of familyIds) ids.add(id);
    const memberUrls = new Set([...tagUrls, ...claimUrls]);
    for (const rec of arts) {
        if (!rec || !rec.url) continue;
        if (!memberUrls.has(Utils.normalizeUrl(rec.url))) continue;
        for (const e of (rec.article && rec.article.entities) || []) {
            if (e && e.entity_id) ids.add(e.entity_id);
        }
    }
    // Canonical closure over the widened set (depth ≤ 1 by design).
    const all = await Storage.get('entities', {});
    for (const id of [...ids]) {
        const rec = all[id];
        if (rec && rec.canonical_id) ids.add(rec.canonical_id);
    }
    return [...ids];
}

/**
 * Build the shareable bundle for a case. Returns the plain object;
 * `buildCaseBundleJson` serializes it.
 */
export async function collectCaseBundle(caseEntityId) {
    const ids = await collectClaimOrbitEntityIds(caseEntityId);
    const all = await EntityModel.getAll();   // ONE snapshot: every record joined with its key in one pass
    const caseEntity = all[caseEntityId];
    if (!caseEntity) throw new Error(`Entity not found: ${caseEntityId}`);
    const entities = [];
    for (const id of ids) {
        const e = all[id];
        if (!e) continue;   // dangling about-ref — claim survives, bundle skips it
        entities.push({
            id:           e.id,
            name:         e.name,
            type:         e.type,
            description:  e.description || '',
            nip05:        e.nip05 || '',
            canonical_id: e.canonical_id || null,
            ...(!EntityModel.isForeign(e) && e.keypair?.pubkey ? { subject_pubkey: e.keypair.pubkey } : {}),
            ...(e.external_ids ? { external_ids: e.external_ids } : {}),
            foreign_pubkey: e.foreign_pubkey || null
        });
    }

    return {
        format:   CASE_BUNDLE_FORMAT,
        version:  CASE_BUNDLE_VERSION,
        case_id:  caseEntity.id,
        entities
    };
}

/** Serialize with an injected timestamp (pure; deterministic in tests). */
export function buildCaseBundleJson(bundle, exportedAt) {
    return JSON.stringify({ ...bundle, exported_at: exportedAt }, null, 2);
}

/** Shape check for incoming parsed JSON. */
export function isCaseBundle(parsed) {
    return !!(parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        && parsed.format === CASE_BUNDLE_FORMAT
        && Array.isArray(parsed.entities));
}

// Read historical keys only to recover the matching public reference.
export async function importCaseBundle(parsed) {
    if (!isCaseBundle(parsed)) throw new Error('Not an X-Ray case bundle');
    if (parsed.version > CASE_BUNDLE_VERSION) {
        throw new Error(`Bundle version ${parsed.version} is newer than this X-Ray understands (${CASE_BUNDLE_VERSION})`);
    }

    const existingAll = await EntityModel.readRecordsStrict();   // before any key; a StoreRefusedError stops the import
    let added = 0, updated = 0;
    const conflicts = [];   // a DIFFERENT key already installed under this id
    const invalid = [];     // malformed/unimportable rows (bad type, bad key)
    let skipped = 0;

    for (const row of parsed.entities) {
        if (!row || !/^entity_[0-9a-f]{16}$/.test(String(row.id || '')) || !row.name) {
            skipped++;
            continue;
        }
        if (!ENTITY_TYPES.includes(row.type)) {
            invalid.push(`${row.name}: unknown entity type "${row.type}"`);
            continue;
        }

        try {
            let subject = row.subject_pubkey;
            if (row.privkey) {
                if (parsed.version >= 2 || subject || row.foreign_pubkey ||
                    typeof row.privkey !== 'string' || !/^[0-9a-f]{64}$/i.test(row.privkey)) {
                    invalid.push(row.name + ' — invalid legacy key');
                    continue;
                }
                try { subject = Crypto.getPublicKey(row.privkey.toLowerCase()); }
                catch { invalid.push(row.name + ' — invalid legacy key'); continue; }
            }
            const existed = !!existingAll[row.id];
            const { id, name, type, description, nip05, canonical_id, foreign_pubkey, external_ids } = row;
            await EntityModel.importRecord({ id, name, type, description, nip05, canonical_id,
                foreign_pubkey, external_ids, subject_pubkey: subject });
            if (existed) updated++; else added++;
        } catch (err) {
            if (err && err.name === 'StoreRefusedError') throw err;
            const issues = /conflict|Missing original key/i.test(err.message) ? conflicts : invalid;
            issues.push(`${row.name}: ${err.message || err}`);
        }
    }

    return { caseId: parsed.case_id || null, added, updated, keysInstalled: 0, conflicts, invalid, skipped };
}
