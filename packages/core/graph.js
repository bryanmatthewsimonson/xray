import { Crypto } from '../../src/shared/crypto.js';
import { isSignedEventShape, matches } from '../../src/shared/nostr-events.js';
import { pullPageFromRelays, safeLiveDiscoveryCandidates } from '../../src/shared/context/relay-pull.js';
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

export async function pullUrlGraph({
    url, authors = [], ring = 'network', relays = [], queryRelays, queryIndex, timeoutMs
}) {
    if (ring !== 'network' && ring !== 'everyone') throw new TypeError('Invalid discovery ring');
    if (typeof queryIndex !== 'function' && typeof queryRelays !== 'function') {
        throw new TypeError('Supply queryRelays or queryIndex');
    }
    const keys = authorKeys(authors);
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
        url, urlCandidates: safeLiveDiscoveryCandidates(url), ring, followEntries: keys,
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
