// Explicit local decisions for references the automatic passes must leave
// unresolved. A file selects IDs and proofs. It cannot replace a key,
// rewrite a claim, import a registry row, or supply an arbitrary URL.
import { Crypto } from './crypto.js';
import { generateEntityId } from './entity-id.js';
import { normalize } from './metadata/url-normalizer.js';
import { originalSubject, signedArticlePairs } from './archive-reprocess.js';
import { OWNED_KEYS_D } from './identity-builders.js';

export const DECISIONS_FORMAT = 'xray-entity-decisions/1';
const first = (event, tag) => event.tags.find(t => t[0] === tag)?.[1];
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
function requireMatch(ok, what) {
    if (!ok) throw new Error('Saved decisions do not match ' + what + '. No changes made.');
}

// For subjects without claim witnesses, pin the exact local record and
// article tag contexts. Do not put the excerpts themselves into the file.
export async function unlinkedFingerprint(row, articles) {
    const tags = [];
    for (const article of articles) {
        for (const ref of article.article?.entities || []) {
            if (ref.entity_id !== row.id) continue;
            requireMatch(article.urlHash && article.articleHash && article.publishedEventId, 'an archived article tag');
            tags.push([article.urlHash, article.articleHash, article.publishedEventId, ref.context || '']);
        }
    }
    return Crypto.sha256(JSON.stringify([row.id, row.type, row.name, row.created, row.updated, tags.sort()]));
}

async function samplingCorrection(spec, items, claims, signedClaims, articles) {
    if (!spec) return null;
    const { entityId, claimId, eventId, field, value, text } = spec;
    const claim = claims.find(c => c.id === claimId);
    const event = signedClaims.get(eventId);
    requireMatch(items.some(i => i.id === entityId && i.claimIds.includes(claimId)) &&
        claim?.about?.includes(entityId) && claim.publishedEventId === eventId && event?.kind === 30040 &&
        first(event, 'd') === claimId && first(event, 'r') === claim.source_url &&
        claim.text === event.content && claim.text === 'created_date: ' + value &&
        claim.fact?.field === 'created_date' && claim.fact.value === value &&
        field === 'sampling_date' && /^\d{4}-\d{2}-\d{2}$/.test(value) &&
        typeof text === 'string' && text.length > 0 && text.length <= 300 && !/[\x00-\x1f]/.test(text) &&
        claim.quote && first(event, 'quote') === claim.quote && /\bsampled\b/i.test(claim.quote) &&
        first(event, 'anchor') === JSON.stringify(claim.anchor) &&
        claim.anchor?.some(a => a.type === 'TextQuoteSelector' && a.exact === claim.quote) &&
        claim.article_hash && first(event, 'x') === claim.article_hash &&
        articles.some(a => a.articleHash === claim.article_hash && a.url === claim.source_url) &&
        await Crypto.verifySignature(event), 'the original date claim and passage');
    return { correctsClaimId: claimId, correctsEventId: eventId, entityId, field, value, text,
        quote: claim.quote, source_url: claim.source_url, article_hash: claim.article_hash };
}

export async function reviewDecisions({ saved, current, plan, history, active, primary, publicKeys,
    articles, claims, signedArticles, signedClaims, corrections = {}, dismissals = {}, includePrevious = false }) {
    const { items, correction, fingerprint } = saved;
    requireMatch(saved.format === DECISIONS_FORMAT && saved.active === active && Array.isArray(items) && items.length &&
        fingerprint === await Crypto.sha256(JSON.stringify([active, items, correction])), 'this identity or review fingerprint');

    const entities = { ...(includePrevious ? plan.entities : current) };
    const changes = includePrevious ? [...plan.changes] : [];
    const held = new Map(plan.held.map(h => [h.id, h.reason]));
    const used = new Set([active, ...publicKeys.values()]);
    const subjects = Object.values(plan.entities);
    for (const row of subjects) used.add(row.subject_pubkey || row.foreign_pubkey);
    const byClaim = new Map();
    for (const list of [history.events, signedArticles, signedClaims]) {
        for (const e of list.values()) {
            used.add(e.pubkey);
            for (const t of e.tags) if (t[0] === 'p' || t[0] === 'owned') used.add(t[1]);
            if (e.kind !== 30040 || e.pubkey !== active) continue;
            const id = first(e, 'd');
            if (!byClaim.has(id)) byClaim.set(id, []);
            byClaim.get(id).push(e);
        }
    }

    const allClaims = Object.values(claims), selected = new Set(), details = [];
    const checkedClaims = new Set(), checkedUrls = new Set(), dormant = new Set();
    for (const item of items) {
        const { id, mode, reference, profileEventId, overrides } = item;
        const row = current[id], keyName = 'entity:' + id, leave = mode === 'dormant';
        requireMatch(/^entity_[0-9a-f]{16}$/.test(id) && !selected.has(id) && row?.id === id &&
            !row.canonical_id && row.name && await generateEntityId(row.type, row.name) === id &&
            !publicKeys.has(keyName) && (leave ? reference === null : typeof reference === 'string' && /^[0-9a-f]{64}$/.test(reference)) &&
            ['fresh', 'local', 'foreign', 'dormant'].includes(mode) && Array.isArray(overrides), 'the original entity');
        selected.add(id);
        const foreign = mode === 'foreign', fresh = mode === 'fresh';
        const previous = row.referenceRecovery;
        if (previous && !leave) {
            requireMatch(previous.method === 'reviewed-decision' && previous.fingerprint === fingerprint &&
                !row.keyName && (foreign ? row.foreign_pubkey : row.subject_pubkey) === reference, 'an existing repair');
            continue;
        }
        requireMatch(row.keyName === keyName && !row.subject_pubkey && !row.foreign_pubkey &&
            held.get(id) === (fresh || leave ? 'no evidence' : 'conflict'), 'a still unresolved subject');
        const affected = allClaims.filter(c => c.about?.includes(id) || c.source === id);
        if (leave || !affected.length) {
            requireMatch((fresh || leave) && !previous && !affected.length && same(item.claimIds, []) &&
                !row.publishedAt && !row.publishedProfileEventId && !row.publishedEventId && !row.derived_from &&
                row.origin !== 'foreign' && !subjects.some(r => r.canonical_id === id) &&
                item.unlinkedHash === await unlinkedFingerprint(row, articles), 'the reviewed unlinked subject');
            if (leave) {
                // A hold is a reviewed non-action. Keep the entire registry
                // row, including the old missing-key pointer, untouched.
                requireMatch(profileEventId === null && !overrides.length && same(item.articles, []) &&
                    !articles.some(a => a.article?.entities?.some(t => t.entity_id === id)), 'a dormant subject');
                dormant.add(id);
                continue;
            }
        }
        const sourceFor = pk => {
            const matches = subjects.filter(r => r.foreign_pubkey === pk && !r.keyName && !r.referenceRecovery);
            const src = matches[0];
            requireMatch(matches.length === 1 && !src.canonical_id && src.name === row.name && src.type === row.type &&
                !dismissals[[id, src.id].sort().join('|')], 'a unique imported subject');
            return src.id;
        };
        const stamps = new Set([row.publishedProfileEventId, row.publishedEventId].filter(Boolean));
        const proof = { method: 'reviewed-decision', fingerprint, keyName, eventId: profileEventId, sources: [] };
        if (fresh) {
            requireMatch(!stamps.size && profileEventId === null && !row.derived_from && !used.has(reference) &&
                !overrides.length && row.origin !== 'foreign', 'an unused public reference');
            used.add(reference);
        } else {
            const profile = history.events.get(profileEventId);
            requireMatch(stamps.size === 1 && stamps.has(profileEventId) && profile?.kind === 0 &&
                profile.pubkey === reference && JSON.parse(profile.content)?.name === row.name, 'the verified profile');
            const owned = [...history.events.values()].some(e => e.kind === 30069 && e.pubkey === active &&
                first(e, 'd') === OWNED_KEYS_D && e.tags.some(t => t[0] === 'owned' && t[1] === reference && t[2] === id));
            if (foreign) {
                requireMatch(!row.derived_from && !owned && history.delegated.get(profileEventId) !== active, 'profile provenance');
                proof.sourceId = sourceFor(reference);
            } else {
                requireMatch(row.derived_from === active && owned && history.delegated.get(profileEventId) === active &&
                    await originalSubject(primary, active, id) === reference, 'the original local profile');
            }
        }

        // Reconstruct each exception from an exact signed article pair.
        // Never use a same-name hit on a different entity ID or URL.
        const stampsSeen = [], exceptions = [], links = new Map();
        for (const article of articles) {
            for (const ref of article.article?.entities || []) {
                if (ref.entity_id !== id) continue;
                const event = signedArticles.get(article.publishedEventId);
                requireMatch(ref.type === row.type && ref.name === row.name && event?.kind === 30023 &&
                    article.url && normalize(first(event, 'r')) === normalize(article.url) &&
                    await Crypto.verifySignature(event), 'the archived article');
                stampsSeen.push(event.id);
                const signed = signedArticlePairs(event, ref);
                requireMatch(signed && (!signed.length || (!fresh && signed.length === 1 &&
                    signed[0].context === (ref.context || ''))), 'the signed article tag');
                const pk = signed[0]?.key || reference, url = normalize(article.url);
                requireMatch(!links.has(url) || links.get(url) === pk, 'a unique reference at this URL');
                links.set(url, pk);
                if (pk === reference) continue;
                exceptions.push({ eventId: event.id, reference: pk });
                proof.sources.push({ url, reference: pk, eventId: event.id, sourceId: sourceFor(pk) });
            }
        }
        const byEvent = (a, b) => a.eventId.localeCompare(b.eventId);
        proof.sources.sort(byEvent);
        requireMatch(stampsSeen.length && same(stampsSeen.sort(), item.articles) &&
            same(exceptions.sort(byEvent), overrides), 'the reviewed article list');

        requireMatch(same(affected.map(c => c.id).sort(), item.claimIds), 'the reviewed claim list');
        for (const c of affected) {
            const url = normalize(c.source_url);
            const events = (byClaim.get(c.id) || []).filter(e => e.content === c.text && normalize(first(e, 'r')) === url);
            requireMatch(url && events.length, 'a signed claim on the reviewed article');
            // A signed claim can name the subject even if the containing
            // article has no tag for it. Only the approved default is valid
            // in this case. An untagged claim cannot supply this evidence.
            let bound = false;
            for (const event of events) {
                requireMatch(await Crypto.verifySignature(event), 'the signed claim');
                for (let i = 1; i < event.tags.length; i++) {
                    const t = event.tags[i], p = event.tags[i - 1];
                    if (t[1] !== row.name || p[0] !== 'p') continue;
                    if ((t[0] === 'entity' && t[2] === 'about' && c.about?.includes(id)) ||
                        (t[0] === 'source' && c.source === id)) {
                        requireMatch(p[3] === (t[0] === 'entity' ? 'about' : 'source') &&
                            p[1] === (links.get(url) || reference), 'the signed claim reference');
                        bound = true;
                    }
                }
            }
            requireMatch(links.has(url) || bound, 'a signed subject on the reviewed source');
            checkedClaims.add(c.id);
            checkedUrls.add(url);
        }
        entities[id] = { ...row, keyName: null, referenceRecovery: proof,
            ...(foreign ? { origin: 'foreign', foreign_pubkey: reference } : { origin: 'local', subject_pubkey: reference }) };
        changes.push({ id, kind: fresh ? 'fresh' : foreign ? 'reviewedForeign' : 'reviewedLocal' });
        details.push({ name: row.name, mode, exceptions: proof.sources.length, articleTags: stampsSeen.length,
            claimLinks: affected.length });
    }
    const note = await samplingCorrection(correction, items, allClaims, signedClaims, articles);
    if (note && Object.hasOwn(corrections, note.correctsClaimId)) {
        requireMatch(same(corrections[note.correctsClaimId], note), 'the existing correction');
    }
    const add = note && !Object.hasOwn(corrections, note.correctsClaimId);
    requireMatch(!add || details.length, 'the original correction record');
    const remaining = plan.held.filter(h => !selected.has(h.id) || dormant.has(h.id))
        .map(h => dormant.has(h.id) ? { ...h, reason: 'dormant' } : h);
    return { ...plan, entities, changes, held: remaining,
        skipped: includePrevious ? 0 : plan.changes.length,
        decisions: { details, fingerprint, correction: add ? note : null, dormant: [...dormant].map(id => current[id].name),
            claims: checkedClaims.size, urls: checkedUrls.size },
        corrections: add ? { ...corrections, [note.correctsClaimId]: note } : corrections };
}
