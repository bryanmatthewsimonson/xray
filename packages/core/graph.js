/* global TextEncoder */
import { Crypto } from '../../src/shared/crypto.js';
import { isSignedEventShape, matches } from '../../src/shared/nostr-events.js';
import { pullPageFromRelays, safeLiveDiscoveryCandidates } from '../../src/shared/context/relay-pull.js';
import { publicSource } from '../../src/shared/context/lens-source.js';
import { buildPageContext } from '../../src/shared/context/projection.js';
import { resolveItemMediaTime } from '../../src/shared/context/media-time.js';

// Retain only signed fields, including a snapshot of the tags. Never trust
// adapter-added properties or cache verification by a claimed id.
async function verified(input, filter) {
    if (!isSignedEventShape(input)) return null;
    const { id, sig, kind, pubkey, content, created_at, tags } = input;
    const event = { id, sig, kind, pubkey, content, created_at, tags: tags.map(tag => [...tag]) };
    if (filter && !matches(event, filter)) return null;
    return await Crypto.verifySignature(event) ? event : null;
}

export async function verifyEvent(input) {
    return !!await verified(input);
}

export async function verifyBundle(inputs) {
    const events = [];
    let rejected = 0;
    for (const input of inputs) {
        const event = await verified(input);
        if (event) events.push(event);
        else rejected++;
    }
    return { events, rejected };
}

// A follow pack supplies keys and display labels, never network destinations.
function authorKeys(authors) {
    return [...new Set(authors.map(a => typeof a === 'string' ? a : a?.pubkey)
        .filter(pk => typeof pk === 'string' && /^[0-9a-f]{64}$/i.test(pk))
        .map(pk => pk.toLowerCase()))];
}

// An indexer's reply is an untrusted candidate pool. Verify the entire batch
// and repeat the scoped graph joins locally before accepting a hit.
async function indexedGraph(queryBundle, { url, urlCandidates, ring, followEntries, timeoutMs }) {
    const request = { url, ...(ring === 'network' && { authors: [...followEntries] }) };
    const batch = await queryBundle(request, timeoutMs ?? 8000);
    if (!Array.isArray(batch?.events) || batch.events.length > 256 ||
        new TextEncoder().encode(JSON.stringify(batch.events)).length > 8 * 1024 * 1024) return null;
    const { events, rejected } = await verifyBundle(batch.events);
    if (rejected || !events.length || (ring === 'network' && events.some(e => !followEntries.includes(e.pubkey)))) return null;
    const graph = await pullPageFromRelays({
        url, urlCandidates, ring, followEntries,
        queryIndex: f => ({ events: events.filter(e => matches(e, f)).slice(0, f.limit) })
    });
    return graph.events.length && !graph.filterFailures ? graph : null;
}

export async function pullUrlGraph({
    url, authors = [], ring = 'network', relays = [], queryRelays, queryIndex, queryBundle, timeoutMs
}) {
    if (ring !== 'network' && ring !== 'everyone') throw new TypeError('Invalid discovery ring');
    if (typeof queryIndex !== 'function' && typeof queryRelays !== 'function') {
        throw new TypeError('Supply queryRelays or queryIndex');
    }
    const keys = authorKeys(authors);
    const useBundle = typeof queryBundle === 'function' && !queryIndex;
    const source = useBundle ? publicSource(url) : url;
    const urlCandidates = source ? safeLiveDiscoveryCandidates(source) : [];
    if (useBundle && urlCandidates.length && (ring === 'everyone' || keys.length)) {
        try {
            const graph = await indexedGraph(queryBundle, { url: source, urlCandidates, ring, followEntries: keys, timeoutMs });
            if (graph) return graph;
        } catch { /* Continue with the caller's configured relays. */ }
    }
    async function query(filter, destinations, timeout) {
        // Graph joins can request individual counterpart authors. Intersect
        // every request with the original scope before disclosing the filter.
        if (ring === 'network') {
            const allowed = keys.filter(pk => !filter.authors || filter.authors.includes(pk));
            if (!allowed.length) return { events: [] };
            filter = { ...filter, authors: allowed };
        }
        const request = structuredClone(filter);
        const response = typeof queryIndex === 'function'
            ? await queryIndex(request, timeout)
            : await queryRelays(request, [...destinations], timeout);
        const batch = Array.isArray(response) ? { events: response } : response;
        const events = [];
        for (const input of batch.events.slice(0, filter.limit)) {
            const event = await verified(input, filter);
            if (event) events.push(event);
        }
        return { events, relaysAnswered: batch.relaysAnswered, relaysFailed: batch.relaysFailed };
    }
    return pullPageFromRelays({
        url, urlCandidates, ring, followEntries: keys,
        configuredRelays: relays, timeoutMs,
        queryRelays: query,
        queryIndex: typeof queryIndex === 'function' ? (filter, ms) => query(filter, [], ms) : undefined
    });
}

export async function projectUrlContext(url, inputs, { authors = [], expandedUnfollowed = [] } = {}) {
    const { events } = await verifyBundle(inputs);
    const followed = new Set(authorKeys(authors));
    return buildPageContext(url, {
        foreign: {
            followSet: authors,
            networkEvents: events.filter(e => followed.has(e.pubkey)),
            everyoneEvents: events.filter(e => !followed.has(e.pubkey)),
            expandedUnfollowed
        },
        resolveTime: resolveItemMediaTime
    });
}
