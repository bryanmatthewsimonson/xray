// Offline recovery. Text can corroborate an existing tag or claim. It can
// never supply a public key, change an alias, or choose between identities.
import { Crypto } from './crypto.js';
import { Utils } from './utils.js';
import { canonicalIdOf, ENTITY_KEY_DOMAIN, entityTypeToTag, generateEntityId } from './entity-id.js';
import { stripMetadataHeader } from './audit/article-hash.js';
import { reviewClaimConflicts } from './claim-reference-review.js';

const validKey = p => typeof p === 'string' && /^[a-f0-9]{64}$/.test(p);
const first = (e, k) => e.tags.find(t => t[0] === k)?.[1];
const words = s => typeof s === 'string' ?
    s.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim() : '';

// Don't join words across different versions, titles, or transcript tracks.
function textIndex(a) {
    const parts = new Set([a.markdown, a.textContent, a.transcript,
        typeof a.content === 'string' ? a.content.replace(/<[^>]*>/g, ' ') : '']);
    for (const track of a.youtube?.transcripts || []) {
        if (Array.isArray(track.events)) parts.add(track.events.map(e =>
            e.text || e.segs?.map(s => s.utf8).join('') || '').join(' '));
    }
    const fields = [...parts].map(words).filter(Boolean);
    return { length: Math.max(0, ...fields.map(s => s.length)), text: ' ' + fields.join(' | ') + ' ' };
}

function contains(text, value, minimum = 3) {
    const phrase = words(value);
    return phrase.length >= minimum && text.includes(' ' + phrase + ' ');
}

function group(map, key, item) {
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(item);
}

// Validate journal metadata before using the article as evidence. Only
// exact, adjacent p + typed-name pairs from a verified event qualify.
function indexJournal(rows, expectedKind) {
    const events = new Map();
    for (const { kind, event, eventId, pubkey } of rows) {
        if (kind !== expectedKind || event?.kind !== kind || eventId !== event.id || pubkey !== event.pubkey ||
            !validKey(eventId) || events.has(eventId)) throw new Error('Inconsistent archived event history.');
        events.set(eventId, event);
    }
    return events;
}

export const indexSignedArticles = rows => indexJournal(rows, 30023);
export const indexSignedClaims = rows => indexJournal(rows, 30040);

export function signedArticlePairs(event, ref) {
    const keys = [];
    for (let i = 1; i < event.tags.length; i++) {
        const p = event.tags[i - 1], tag = event.tags[i];
        if (tag[0] !== entityTypeToTag(ref.type) || tag[1] !== ref.name) continue;
        if (p[0] !== 'p' || !validKey(p[1]) || (p[3] || '') !== (tag[2] || '')) return null;
        keys.push({ key: p[1], context: tag[2] || '' });
    }
    return keys;
}

// Available only for a missing public reference explicitly stamped by
// this local root. Reuse the existing legacy derivation in memory. Never
// install, export or sign with the child.
export async function originalSubject(primary, active, id) {
    if (!primary?.privateKey || primary.pubkey !== active || Crypto.getPublicKey(primary.privateKey) !== active) {
        throw new Error('The original local signing identity is unavailable.');
    }
    return Crypto.getPublicKey(await Crypto.deriveChildKey(primary.privateKey, ENTITY_KEY_DOMAIN, id));
}

export async function reprocessArchive({ plan, publicKeys, active, primary, articles, readArticle,
    claims, signedArticles, signedClaims, history, dismissals, progress = () => {} }) {
    const entities = { ...plan.entities };
    const installed = new Set([active, ...publicKeys.values()]);
    const foreign = new Map(), blocked = new Set(), tagged = new Map(), byUrl = new Map();
    const eligible = new Set(plan.held.filter(h => h.reason === 'no evidence').map(h => h.id));
    const disputed = new Set(plan.held.filter(h => h.reason === 'conflict').map(h => h.id));
    const tagsById = new Map();
    const subject = id => {
        const row = entities[id];
        return row?.keyName ? publicKeys.get(row.keyName) : row?.subject_pubkey || row?.foreign_pubkey;
    };
    for (const row of Object.values(entities)) {
        if (row.subject_pubkey) installed.add(row.subject_pubkey);
        if (row.foreign_pubkey && !row.keyName && !row.referenceRecovery?.sourceId) {
            group(foreign, row.foreign_pubkey, row);
        }
    }
    const critical = new Set(), pending = new Set();
    for (const c of Object.values(claims)) {
        const roots = [...(c.about || []), c.source].filter(id => /^entity_/.test(id))
            .map(id => canonicalIdOf(id, entities)).filter(id => !subject(id));
        if (!roots.length) continue;
        const url = Utils.normalizeUrl(c.source_url);
        critical.add(url);
        for (const root of roots) pending.add(root);
        group(byUrl, url, { claim: c, roots });
    }

    const ordered = [...articles].sort((a, b) =>
        Number(critical.has(Utils.normalizeUrl(b.url))) - Number(critical.has(Utils.normalizeUrl(a.url))));
    const sources = [], verified = new Set(), grounded = new Set(), checks = new Map();
    const verify = async e => {
        if (!verified.has(e.id)) {
            if (!await Crypto.verifySignature(e)) throw new Error('Invalid archived article signature.');
            verified.add(e.id);
        }
    };
    // Keep one full archive row at a time. Reading by hash never advances
    // lastAccessed or replaces the current version with an older one.
    for (const meta of ordered) {
        const row = await readArticle(meta.urlHash);
        if (!row?.article || row.urlHash !== meta.urlHash || row.url !== meta.url ||
            (row.articleHash || null) !== (meta.articleHash || null) ||
            (row.publishedEventId || null) !== (meta.publishedEventId || null) ||
            JSON.stringify(row.article.entities || []) !== JSON.stringify(meta.article.entities || [])) {
            throw new Error('The saved article changed. Restart archive review.');
        }
        const a = row.article, url = Utils.normalizeUrl(row.url), refs = a.entities || [];
        const versions = [row, ...(row.priorVersions || [])].filter(v => v?.article)
            .map(v => ({ hash: v.articleHash, ...textIndex(v.article) }));
        const matches = [];
        for (const { claim, roots } of byUrl.get(url) || []) {
            const q = claim.quote || claim.anchor?.find?.(x => x.type === 'TextQuoteSelector')?.exact;
            const quote = versions.findIndex(v => contains(v.text, q, 12));
            const hash = claim.article_hash ? versions.findIndex(v => v.hash === claim.article_hash) : -1;
            matches.push({ id: claim.id, hash, quote });
            if (quote >= 0 && row.source === 'capture') for (const id of roots) grounded.add(id);
        }
        for (const ref of refs) {
            const id = ref.entity_id;
            if (disputed.has(id)) group(tagsById, id, ref);
            if (!eligible.has(id)) continue;
            if (!['person', 'organization', 'place', 'thing'].includes(ref.type) ||
                typeof ref.name !== 'string' || !ref.name.trim() || ref.name.length > 200 ||
                await generateEntityId(ref.type, ref.name) !== id) {
                blocked.add(id);
                continue;
            }
            const record = entities[id];
            if (record && (record.name !== ref.name || record.type !== ref.type)) blocked.add(id);
            if (row.source === 'capture' && versions.some(v => contains(v.text, ref.name) ||
                contains(v.text, ref.context, 6))) grounded.add(id);
            group(tagged, id, { ref, url, source: row.source, eventId: row.publishedEventId,
                author: a._nostrPubkey, original: a._nostrEventId });
        }
        for (const v of row.priorVersions || []) for (const ref of v?.article?.entities || []) {
            if (eligible.has(ref.entity_id)) group(checks, ref.entity_id, ref);
            if (disputed.has(ref.entity_id)) group(tagsById, ref.entity_id, ref);
        }
        sources.push({ slot: row.urlHash, critical: critical.has(url), matches, lengths: versions.map(v => v.length) });
        progress(sources.length, articles.length);
    }

    // A signed article can supply a missing quote even when the current
    // version is an error page. It cannot override a conflicting binding.
    const gaps = new Map();
    for (const s of sources) for (const m of s.matches) if (m.quote < 0) group(gaps, m.id, m);
    const observations = new Map();
    for (const event of signedArticles.values()) {
        const url = Utils.normalizeUrl(first(event, 'r') || '');
        const candidates = (byUrl.get(url) || []).filter(({ claim }) => gaps.has(claim.id) && claim.quote);
        if (candidates.length) {
            const text = ' ' + words(stripMetadataHeader(event.content)) + ' ';
            for (const { claim } of candidates) if (contains(text, claim.quote, 12)) {
                await verify(event);
                for (const m of gaps.get(claim.id)) m.signed = event.id;
                gaps.delete(claim.id);
            }
        }
        for (let i = 1; i < event.tags.length; i++) {
            const p = event.tags[i - 1], n = event.tags[i];
            if (p[0] === 'p' && ['person', 'org', 'place', 'thing'].includes(n[0])) {
                group(observations, JSON.stringify([n[0], n[1]]), p[1]);
            }
        }
    }

    const changes = [], repaired = new Set();
    const work = [...tagged].sort(([a], [b]) => Number(pending.has(b)) - Number(pending.has(a)) || a.localeCompare(b));
    for (const [id, links] of work) {
        if (blocked.has(id) || publicKeys.has('entity:' + id)) continue;
        const record = entities[id], { type, name } = links[0].ref;
        if ([...links.map(l => l.ref), ...(checks.get(id) || [])].some(t => t.name !== name || t.type !== type)) continue;
        const observed = new Set(observations.get(JSON.stringify([entityTypeToTag(type), name])));
        if (record) {
            if (record.keyName !== 'entity:' + id || record.derived_from !== active || record.origin === 'foreign' ||
                record.subject_pubkey || record.foreign_pubkey || record.publishedProfileEventId || record.publishedEventId ||
                !grounded.has(id) || !links.some(l => l.source === 'capture') || observed.size) continue;
            const reference = await originalSubject(primary, active, id);
            if (installed.has(reference) || foreign.has(reference)) continue;
            installed.add(reference);
            entities[id] = { ...record, origin: 'local', keyName: null, subject_pubkey: reference,
                referenceRecovery: { keyName: record.keyName, method: 'archive-derived', root: active } };
            changes.push({ id, kind: 'derived' });
        } else {
            // Only restore the original imported id when *every* occurrence
            // is pinned to a signed relay capture and one known read-only row.
            if (observed.size !== 1) continue;
            const [reference] = observed, owners = foreign.get(reference);
            if (installed.has(reference) || owners?.length !== 1 || owners[0].type !== type ||
                owners[0].name !== name || owners[0].canonical_id) continue;
            let proof = null;
            for (const link of links) {
                const e = signedArticles.get(link.eventId);
                if (!e || link.source !== 'relay' || link.original !== e.id || link.author !== e.pubkey ||
                    !link.url || Utils.normalizeUrl(first(e, 'r') || '') !== link.url ||
                    !signedArticlePairs(e, link.ref)?.some(p => p.key === reference && p.context === (link.ref.context || ''))) {
                    proof = null;
                    break;
                }
                await verify(e);
                if (!proof || proof.id > e.id) proof = e;
            }
            if (!proof) continue;
            entities[id] = { id, type, name, keyName: null, origin: 'foreign', foreign_pubkey: reference,
                canonical_id: null, created: proof.created_at, updated: proof.created_at,
                suggested_by: 'nostr:' + proof.pubkey,
                referenceRecovery: { method: 'archive-import', sourceId: owners[0].id, eventId: proof.id } };
            changes.push({ id, kind: 'imported' });
        }
        repaired.add(id);
    }
    const result = { entities, changes: [...plan.changes, ...changes], held: plan.held.filter(h => !repaired.has(h.id)),
        scan: { sources, verified: verified.size } };
    if (!signedClaims) return result;
    return reviewClaimConflicts({ plan: result, publicKeys, active, claims, history, pending, signedClaims,
        tagsById, observations, dismissals, derive: id => originalSubject(primary, active, id) });
}

// A claim can have multiple missing subjects and copies of the same URL.
// Count it once using the closest available text, not once per subject.
export function archiveEvidence(scan) {
    const kinds = ['current', 'prior', 'journal', 'unconfirmed'];
    const best = new Map();
    for (const source of scan.sources) for (const m of source.matches) {
        const rank = m.quote === 0 ? 0 : m.quote > 0 ? 1 : m.signed ? 2 : 3;
        best.set(m.id, Math.min(rank, best.get(m.id) ?? 3));
    }
    const quoteEvidence = { current: 0, prior: 0, journal: 0, unconfirmed: 0 };
    for (const rank of best.values()) quoteEvidence[kinds[rank]]++;
    return { records: scan.sources.length, verifiedArticles: scan.verified, checkedClaims: best.size, quoteEvidence };
}
