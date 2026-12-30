// Read-only full-backup dry run. Never persist a second copy of the keystore.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { parseBackupBytes } from '../src/shared/backup-file.js';
import { archiveEvidence, indexSignedArticles, indexSignedClaims, reprocessArchive } from '../src/shared/archive-reprocess.js';
import { Crypto } from '../src/shared/crypto.js';
import { reviewDecisions } from '../src/shared/entity-decisions.js';
import { matchHistoryReview } from '../src/shared/history-review.js';
import { reconcileEntityReferences, repairFingerprint } from '../src/shared/entity-reconciliation.js';
import { verifyEntityHistory } from './verify-entity-history.mjs';
import { planOffline } from './offline-publication-plan.mjs';

const sha = () => createHash('sha256');
const count = (items, key) => Object.fromEntries(Object.entries(Object.groupBy(items, key))
    .map(([k, v]) => [k, v.length]));
const decode = raw => typeof raw === 'string' ? JSON.parse(raw) : raw;

async function main() {
    const { values: { input, article, active, sha256, reprocess, decisions, 'history-review': review } } = parseArgs({ options: {
        input: { type: 'string' }, article: { type: 'string' },
        decisions: { type: 'string', multiple: true }, 'history-review': { type: 'string' },
        active: { type: 'string' }, sha256: { type: 'string' }, reprocess: { type: 'boolean' }
    } });
    if (!input || !active) throw new Error('Supply --input FILE --active FULL_PUBLIC_KEY [--sha256 HASH] [--article URL] [--reprocess [--decisions FILE] [--history-review FILE]]');
    const deny = () => { throw new Error('Disabled during offline review'); };
    globalThis.fetch = globalThis.WebSocket = Crypto.signEvent = Crypto.generatePrivateKey = deny;
    const bytes = readFileSync(input);
    const inputHash = sha().update(bytes).digest('hex');
    if (sha256 && sha256 !== inputHash) throw new Error('Backup checksum changed');
    const { backup } = parseBackupBytes(bytes);
    const { storage, databases } = backup;
    if (backup.format !== 'xray-backup/1' || backup.shareable ||
        decode(storage.preferences).signing_method !== 'local' ||
        decode(storage.local_primary_identity).pubkey !== active) throw new Error('Expected a full backup with the selected local identity');
    const publicKeys = new Map(Object.entries(decode(storage.local_keys)).map(([name, k]) => [name, k.pubkey]));
    const entities = decode(storage.entities);
    const articles = databases['xray-archive'].articles;
    const rows = databases['xray-events'].published_events;
    // Compare the protected inputs in memory. Never print or save key digests.
    const protectedState = () => {
        const h = sha();
        for (const key of ['local_keys', 'local_primary_identity', 'identity_profiles', 'article_claims', 'claim_corrections', 'entities', 'entity_dedupe_dismissals', 'evidence_links']) {
            h.update(JSON.stringify(storage[key] ?? null));
        }
        for (const row of rows) h.update(JSON.stringify(row));
        return h.digest('hex');
    };
    const before = protectedState();
    console.error('Checking signed history offline…');
    const history = await verifyEntityHistory(rows);
    const inputs = { entities, publicKeys, articles, active, history };
    const bySlot = new Map(articles.map(a => [a.urlHash, a]));
    if ((decisions || review) && !reprocess) throw new Error('Use --reprocess with a review file');
    const files = (decisions || []).map(path => JSON.parse(readFileSync(path, 'utf8')));
    const historical = review && JSON.parse(readFileSync(review, 'utf8'));
    const run = async (snapshot, corrections) => {
        const plan = reconcileEntityReferences({ ...inputs, entities: snapshot });
        if (!reprocess) return plan;
        if (bySlot.size !== articles.length) throw new Error('Duplicate archive records');
        const args = { ...inputs, plan, readArticle: key => bySlot.get(key),
            signedArticles: indexSignedArticles(rows.filter(r => r.kind === 30023)),
            signedClaims: indexSignedClaims(rows.filter(r => r.kind === 30040)),
            dismissals: decode(storage.entity_dedupe_dismissals) || {},
            primary: decode(storage.local_primary_identity), claims: decode(storage.article_claims) || {} };
        const automatic = await reprocessArchive(args);
        let decided = automatic;
        const reviews = [];
        for (const saved of files) {
            decided = await reviewDecisions({ ...args, current: decided.entities, saved, plan: decided,
                includePrevious: true, corrections: decided.corrections ?? corrections });
            const d = decided.decisions;
            reviews.push({ selected: d.details.length, claims: d.claims, urls: d.urls,
                claimLinks: d.details.reduce((n, x) => n + x.claimLinks, 0),
                articleTags: d.details.reduce((n, x) => n + x.articleTags, 0),
                exceptions: d.details.reduce((n, x) => n + x.exceptions, 0),
                dormant: d.dormant.length, correctionsAdded: Number(!!d.correction), fingerprint: d.fingerprint });
        }
        decided.reviews = reviews;
        if (!historical) return decided;
        return matchHistoryReview({ ...args, current: snapshot, saved: historical, plan: decided, includePrevious: true,
            readEvent: id => rows.find(r => r.eventId === id),
            readProfile: pk => Object.values(decode(storage.identity_profiles) || {}).find(p => p.pubkey === pk) });
    };
    const result = await run(entities, decode(storage.claim_corrections) || {});
    const after = typeof storage.entities === 'string' ? JSON.stringify(result.entities) : result.entities;
    const again = await run(decode(after), result.corrections);
    if (again.changes.length || JSON.stringify(again.corrections) !== JSON.stringify(result.corrections) ||
        JSON.stringify(again.entities) !== JSON.stringify(result.entities)) throw new Error('Reconciliation was not idempotent');
    const plan = await planOffline({ backup, active, article, publicKeys, entities: decode(after) });
    for (const h of result.held) {
        if (h.reason === 'dormant' && JSON.stringify(entities[h.id]) !== JSON.stringify(result.entities[h.id])) {
            throw new Error('A dormant record changed during the dry run');
        }
    }
    if (protectedState() !== before) throw new Error('The original archive inputs changed during the dry run');
    const report = {
        inputHash, active, keys: publicKeys.size, journal: rows.length, verified: history.events.size, protectedInputsUnchanged: true,
        existingRepairs: Object.values(entities).filter(e => e.referenceRecovery).length,
        existingCorrections: Object.keys(decode(storage.claim_corrections) || {}).length,
        repairFingerprint: await repairFingerprint(active, result), changes: count(result.changes, x => x.kind),
        held: count(result.held, x => (x.absent ? 'absent ' : '') + x.reason),
        ...(historical && { historical: { repairs: result.historical.pending, relationships: result.historical.relationships,
            fingerprint: result.historical.fingerprint } }),
        ...(files.length && { reviewed: result.reviews[0] }),
        ...(files.length > 1 && { additionalReviews: result.reviews.slice(1) }),
        ...(reprocess && { archive: {
            ...archiveEvidence(result.scan), prior: articles.reduce((n, a) => n + (a.priorVersions?.length || 0), 0)
        } }),
        secondPassChanges: again.changes.length, ...plan
    };
    console.log(JSON.stringify(report, null, 2));
}

main().catch(error => {
    // JSON errors can include source fragments from a full, private export.
    console.error(error instanceof SyntaxError ? 'Invalid backup JSON' : error.message);
    process.exitCode = 1;
});
