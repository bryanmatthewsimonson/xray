import { coordinate, eventCoord, readAddress } from '../src/shared/context/lens-links.js';
import { publicSource } from '../src/shared/context/lens-source.js';
import { pullPageFromRelays, safeLiveDiscoveryCandidates } from '../src/shared/context/relay-pull.js';
import { buildPageContext } from '../src/shared/context/projection.js';
import { bridgeMarker, bridgeNotice } from '../src/shared/context/bridges.js';
import { readDirectory } from '../src/shared/context/bridge-directory.js';
import { parseNip51FollowSetEvent } from '../src/shared/context/follow-packs.js';
import { wikidataMatches } from '../src/shared/entity-equivalence.js';
import { parseEntityRecordEvent } from '../src/shared/identity-builders.js';
import { parseRelationshipEvent } from '../src/shared/evidence-linker.js';
import { parseAdjudicatedVerdictEvent } from '../src/shared/truth-builders.js';
import { isQid } from '../src/shared/identity/wikidata.js';
import { Crypto } from '../src/shared/crypto.js';

export function route(address, base) {
    const u = new URL(address);
    if (!u.href.startsWith(base)) return null;
    const path = u.pathname.slice(new URL(base).pathname.length);
    const args = u.searchParams;
    if (!path || path === 'index.html') {
        if (!u.search) return { type: 'home' };
        const url = publicSource(args.get('url'));
        const author = args.has('npub') && Crypto.npubToHex(args.get('npub'));
        const pack = args.has('pack') && readAddress(args.get('pack'));
        if (!url || args.getAll('url').length !== 1 || args.getAll('npub').length + args.getAll('pack').length > 1
            || (args.has('pack') && pack?.kind !== 30000)
            || (args.has('npub') && (!author || Crypto.hexToNpub(author) !== args.get('npub')))) return null;
        return { type: 'source', url, author, pack };
    }
    const [type, value, ...extra] = path.split('/');
    if (extra.length || u.search) return null;
    if (type === 'e' && (isQid(value) || /^[0-9a-f]{64}$/.test(value))) return { type: 'entity', value };
    const c = readAddress(value);
    if (!c || (c.kind === 30000 ? type !== 'pack' : type !== 'a')) return null;
    return { type: type === 'pack' ? 'pack' : 'record', ...c };
}

export async function exact(query, c, coordOf = eventCoord) {
    const { events } = await query({ kinds: [c.kind], authors: [c.pubkey], '#d': [c.d], limit: 5 });
    return events.find(e => coordOf(e) === [c.kind, c.pubkey, c.d].join(':'));
}

export async function dossier(query, value) {
    let keys = [value], records = [];
    if (isQid(value)) {
        const id = 'wikidata:' + value;
        const { events } = await query({ kinds: [30071], '#i': [id], limit: 40 });
        const matches = ['person', 'place', 'organization', 'thing'].flatMap(type =>
            wikidataMatches({ type, external_ids: [id] }, events)).slice(0, 10);
        keys = [...new Set(matches.map(m => m.key))];
        records = matches.map(m => m.event);
    } else {
        const { events } = await query({ kinds: [30071], '#p': keys, limit: 10 });
        records = events.filter(ev => {
            const refs = ev.tags.filter(t => t[0] === 'p' && t[3] === 'entity');
            if (refs.length !== 1 || refs[0][1] !== value) return false;
            try {
                const body = JSON.parse(ev.content);
                return (!body.entity_pubkey || body.entity_pubkey === value)
                    && parseEntityRecordEvent(ev)?.entityPubkey === value;
            } catch { return false; }
        });
    }
    if (!keys.length) return { records, events: [] };
    const { events } = await query({ kinds: [30040], '#p': keys, limit: 40 });
    return { records, events: events.filter(e => e.tags.some(t =>
        t[0] === 'p' && keys.includes(t[1]) && ['source', 'about'].includes(t[3]))) };
}

export async function lookup(target, query, relays) {
    if (target.type === 'source') {
        const { url, author, pack } = target;
        let authors = author ? [author] : null;
        const followSet = [];
        if (pack) {
            const event = await exact(query, pack);
            if (bridgeMarker(event)) {
                const [selected] = await readDirectory({ version: 1, packs: [event] });
                followSet.push({ pubkey: selected.pubkey, bridge: selected.family });
            }
            const entries = parseNip51FollowSetEvent(event)?.entries;
            if (!entries?.length) return { events: [], missingPack: true };
            authors = entries.map(p => p.pubkey);
        }
        const urlCandidates = safeLiveDiscoveryCandidates(url).filter(u => publicSource(u) === u);
        const { events, profiles } = await pullPageFromRelays({
            url, urlCandidates, ring: authors ? 'network' : 'everyone', configuredRelays: relays,
            followEntries: authors || [], timeoutMs: 5500,
            queryRelays: filter => {
                if (!authors) return query(filter);
                const allowed = authors.filter(pk => !filter.authors || filter.authors.includes(pk));
                return allowed.length ? query({ ...filter, authors: allowed }) : { events: [] };
            }
        });
        const scoped = events.filter(e => (!authors || authors.includes(e.pubkey)) && !bridgeNotice(e, followSet[0]?.bridge)?.hidden);
        const projection = buildPageContext(url, { foreign: {
            everyoneEvents: scoped, expandedUnfollowed: scoped.map(e => e.pubkey), profiles, followSet
        } });
        return { events: scoped, projection, authors, profiles };
    }
    if (target.type === 'entity') return dossier(query, target.value);
    const event = await exact(query, target);
    if (!event) return { events: [] };
    if (target.type === 'pack') {
        if (bridgeMarker(event)) await readDirectory({ version: 1, packs: [event] });
        return { events: [event], pack: parseNip51FollowSetEvent(event) };
    }
    const relation = parseRelationshipEvent(event);
    const refs = relation ? [relation.source.coord, relation.target.coord]
        : event.kind === 30063 ? [parseAdjudicatedVerdictEvent(event)?.claimCoord] : [];
    const claims = await Promise.all(refs.map(ref => {
        const c = coordinate(ref);
        return c?.kind === 30040 ? exact(query, c) : null;
    }));
    return { events: [event], claims };
}
