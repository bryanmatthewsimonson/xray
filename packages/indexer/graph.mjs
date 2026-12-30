import { Bundle, Invalid, TooLarge, isKey } from './store.mjs';
import {
    HOP1_URL_KINDS, HOP2_CLAIM_KINDS, HOP2_HASH_KINDS, discoveryUrlKey, eventMatchesPageUrls,
    isSyntheticArticleEvent, normalizeExternalId, parseRelationshipEvent, publicSource, recordForSubject,
    replaceableKey, resolveEventWebIdentity, safeLiveDiscoveryCandidates, wikidataId
} from './dist/protocol.js';

export function scope(authors) {
    if (authors === undefined) return undefined;
    if (!Array.isArray(authors) || !authors.length || authors.length > 256 || !authors.every(isKey)) {
        throw new Invalid();
    }
    return [...new Set(authors)];
}

function unique(values) {
    const keys = [...new Set(values.filter(Boolean))];
    if (keys.length > 1024) throw new TooLarge();
    return keys;
}
const refs = (e, roles) => e.tags.filter(t => t[0] === 'p' && isKey(t[1]) && roles.includes(t[3])).map(t => t[1]);
const topics = e => refs(e, ['source', 'about', 'speaker', 'entity', 'account', 'linked-entity']);
const hash = e => e.tags.find(t => t[0] === 'x')?.[1];
const urls = e => resolveEventWebIdentity(e).ownUrls.map(discoveryUrlKey);
const article = e => e.kind === 30023 && !isSyntheticArticleEvent(e);

function subjects(e) {
    if (e.kind === 30071) {
        const [key] = refs(e, ['entity']);
        return key && recordForSubject(e, key) ? [key] : [];
    }
    const accounts = refs(e, ['account']), links = refs(e, ['linked-entity']);
    return accounts.length === 1 && links.length <= 1 ? [...accounts, ...links] : [];
}

// Expand only from an actual signed endpoint. A URL tag, an unconnected
// edge or another author's matching d tag cannot promote a claim to a root.
function adjacent(events, roots, relation) {
    const found = [];
    for (const event of events) {
        const edge = parseRelationshipEvent(event);
        if (!edge || (relation && edge.relationship !== relation)) continue;
        const a = edge.source.coord, b = edge.target.coord;
        if (roots.has(a)) found.push(b);
        if (roots.has(b)) found.push(a);
    }
    return unique(found.filter(c => /^30040:[0-9a-f]{64}:.+/.test(c) && !roots.has(c)));
}

function expand(select, bundle, roots) {
    const hashes = unique(roots.filter(e => [30023, 30040, 30072, 30073].includes(e.kind))
        .map(hash).filter(isKey));
    bundle.add(select({ kinds: HOP2_HASH_KINDS, '#x': hashes }));
    const coords = new Set(roots.filter(e => e.kind === 30040).map(replaceableKey));
    const edges = bundle.add(select({ kinds: HOP2_CLAIM_KINDS, '#a': [...coords] }));
    const claims = keys => bundle.add(select({ kinds: [30040] }, { coords: keys }));
    const others = claims(adjacent(edges, coords));
    const direct = adjacent(edges, coords, 'duplicates');
    const duplicates = new Set(others.map(replaceableKey).filter(c => direct.includes(c)));
    // Direct duplicates inherit a lookup, never transitive equivalence. Fetch
    // a contradictory source for context without inheriting its verdicts.
    const related = bundle.add(select({ kinds: [30054, 30055, 30063], '#a': [...duplicates] }));
    claims(adjacent(related, duplicates, 'contradicts'));

    const people = unique(bundle.events.flatMap(topics));
    const accounts = bundle.add(select({ kinds: [32126], '#p': people })
        .filter(e => subjects(e).some(key => people.includes(key))));
    const entityKeys = unique([...people, ...accounts.flatMap(subjects)]);
    bundle.add(select({ kinds: [30071], '#p': entityKeys }).filter(e => entityKeys.includes(subjects(e)[0])));
    const keys = unique([...entityKeys, ...bundle.events.map(e => e.pubkey)]);
    bundle.add(select({ kinds: [0] }, { coords: keys.map(key => '0:' + key) }));
    return { events: bundle.events };
}

export function urlBundle(store, url, authors) {
    const source = publicSource(url);
    if (!source) throw new Invalid();
    const candidates = new Set(safeLiveDiscoveryCandidates(source));
    const select = (filter, opts) => store.select({ ...filter, authors }, opts);
    const bundle = new Bundle();
    const roots = select({ kinds: HOP1_URL_KINDS, '#@url': unique([...candidates].map(discoveryUrlKey)) })
        .filter(e => (e.kind !== 30023 || article(e)) && eventMatchesPageUrls(e, candidates));
    return expand(select, bundle, bundle.add(roots));
}

export function entityBundle(store, id, authors) {
    const external = normalizeExternalId(id);
    if (!external && !isKey(id)) throw new Invalid();
    const select = (filter, opts) => store.select({ ...filter, authors }, opts);
    const bundle = new Bundle();
    const records = select({ kinds: [30071, 32126], ...(external ? { '#i': [external] } : { '#p': [id] }) });
    const matches = bundle.add(records.filter(e => {
        const keys = subjects(e);
        if (!external) return keys.includes(id);
        const ids = e.tags.filter(t => t[0] === 'i').map(t => t[1]);
        return keys.length && (!external.startsWith('wikidata:') || wikidataId(ids) === external.slice(9));
    }));
    const people = unique(external ? matches.flatMap(subjects) : [id]);
    const accounts = bundle.add(select({ kinds: [32126], '#p': people })
        .filter(e => subjects(e).some(k => people.includes(k))));
    const keys = unique([...people, ...accounts.flatMap(subjects)]);
    const roots = bundle.add(select({ kinds: [30040, 32125, 30023], '#p': keys })
        .filter(e => (e.kind !== 30023 || article(e)) && topics(e).some(k => keys.includes(k))));
    bundle.add(select({ kinds: [30023], '#x': unique(roots.map(hash).filter(isKey)) }).filter(article));
    bundle.add(select({ kinds: [30023], '#@url': unique(roots.flatMap(urls)) }).filter(article));
    return expand(select, bundle, roots);
}

export function similar(store, body) {
    if (!body || typeof body.text !== 'string' || body.text.length > 1024 ||
        Object.keys(body).some(k => !['text', 'limit', 'authors'].includes(k))) throw new Invalid();
    const { text, limit = 10, authors } = body;
    const words = unique(text.match(/[\p{L}\p{N}]+/gu) || []);
    if (!words.length || words.length > 64 || !Number.isInteger(limit) || limit < 1 || limit > 50) throw new Invalid();
    // Only literal terms reach MATCH. No query language, ranks or scores on the wire.
    const search = words.map(w => '"' + w + '"').join(' OR ');
    return { events: store.select({ kinds: [30040], authors: scope(authors), limit }, { search }) };
}
