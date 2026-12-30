import { readFile, stat } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import {
    dedupeReplaceableDeterministic, exact, matches, parseFollowPack, publicSource,
    readAddress, reader, verifyBundle, verifyEvent
} from './dist/protocol.js';

const MAX_BYTES = 8 * 1024 * 1024;
const MAX_EVENTS = 256;
const EMPTY = { events: [] };

export function options(args, cli = false) {
    return parseArgs({
        args, allowPositionals: cli, options: {
            relay: { type: 'string', multiple: true, default: [] },
            bundle: { type: 'string' },
            pack: { type: 'string' },
            npub: { type: 'string', multiple: true },
            help: { type: 'boolean', short: 'h' }
        }
    });
}

async function readJson(path) {
    const info = await stat(path);
    if (!info.isFile() || info.size > MAX_BYTES) throw new Error('Expected a JSON file up to 8 MiB.');
    return JSON.parse(await readFile(path, 'utf8'));
}

function destination(raw) {
    const u = new URL(raw);
    const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);
    if (u.username || u.password || u.search || u.hash ||
        !(u.protocol === 'wss:' || (loopback && u.protocol === 'ws:'))) {
        throw new Error('Use wss:// relays without credentials, parameters or fragments. Local tests can use ws:// on loopback.');
    }
    return u.href;
}

export async function verifyInput(events) {
    if (!Array.isArray(events) || !events.length || events.length > MAX_EVENTS ||
        Buffer.byteLength(JSON.stringify(events)) > MAX_BYTES) {
        throw new Error('Supply 1–256 signed events, at most 8 MiB in total.');
    }
    return verifyBundle(events);
}

async function authorsFor(npubs, pack) {
    if (npubs !== undefined && pack !== undefined) throw new Error('Choose a follow pack or an author list.');
    if (npubs === undefined && pack === undefined) return null;
    if (pack !== undefined) {
        if (pack?.kind !== 30000 || !await verifyEvent(pack) ||
            pack.tags.filter(t => t[0] === 'd').length !== 1) {
            throw new Error('Expected a signed NIP-51 follow set (kind 30000).');
        }
    } else if (!Array.isArray(npubs) || npubs.length > 200 ||
        npubs.some(p => typeof p !== 'string' || !/^(?:npub1[a-z0-9]{58}|[a-f0-9]{64})$/i.test(p))) {
        throw new Error('Expected at most 200 npubs or public keys in hex.');
    }
    const { entries, invalid } = parseFollowPack(pack ?? npubs);
    if (!entries.length || invalid.length) throw new Error('The Circle is empty or contains an invalid author.');
    return entries.map(e => e.pubkey);
}

// Local files and relay destinations are operator settings only. Neither
// MCP arguments, NIP-19 hints nor NIP-51 p tags can supply endpoints.
export async function configure({ relay = [], bundle, pack, npub }) {
    if (pack !== undefined && npub !== undefined) throw new Error('Choose a follow pack or an author list.');
    const relays = [...new Set(relay.map(destination))];
    if (relays.length > 4 || (relays.length && bundle !== undefined)) {
        throw new Error('Choose one local bundle or up to four relays.');
    }
    let local, rejected = 0;
    if (bundle !== undefined) {
        const data = await readJson(bundle);
        const checked = await verifyInput(Array.isArray(data) ? data : data?.events);
        local = dedupeReplaceableDeterministic(checked.events);
        rejected = checked.rejected;
    }
    let followPack;
    if (pack !== undefined) {
        if (pack.startsWith('naddr1')) {
            const ref = readAddress(pack);
            if (ref?.kind !== 30000) throw new Error('Invalid follow set address.');
            const transport = reader(relays, AbortSignal.timeout(10000));
            followPack = await exact(local
                ? async filter => ({ events: local.filter(e => matches(e, filter)) })
                : transport.query, ref);
            if (!followPack) throw new Error('Follow set unavailable.');
        } else {
            followPack = await readJson(pack);
        }
    }
    return { relays, local, rejected, authors: await authorsFor(npub, followPack) };
}

export async function session(config, args, signal) {
    const { local, relays } = config;
    if (!local && !relays.length) throw new Error('Configure --bundle or --relay at startup to use discovery.');
    const requested = await authorsFor(args.npubs, args.followPack);
    const authors = config.authors && requested
        ? requested.filter(pk => config.authors.includes(pk)) : config.authors ?? requested;
    if (authors && !authors.length) throw new Error('No requested authors are in the configured Circle.');

    const deadline = AbortSignal.timeout(20000);
    const stop = signal ? AbortSignal.any([signal, deadline]) : deadline;
    const transport = reader(relays, stop);
    const stats = transport.stats;
    const allowed = pk => !authors || authors.includes(pk);
    async function query(filter) {
        stop.throwIfAborted();
        const keys = filter.authors?.filter(allowed) ?? authors;
        if (keys && !keys.length) return EMPTY;
        const scoped = keys ? { ...filter, authors: keys } : filter;
        if (local) {
            const hits = local.filter(e => matches(e, scoped));
            if (hits.length > filter.limit) stats.incomplete = true;
            return { events: hits.slice(0, filter.limit) };
        }
        // Check expanded mirror candidates too, before sending any URL.
        for (const value of [...(filter['#r'] || []), ...(filter['#i'] || [])]) {
            if (/^https?:/i.test(value) && !publicSource(value)) throw new Error('Unsafe source URL.');
        }
        const response = await transport.query(scoped);
        stop.throwIfAborted();
        return response;
    }
    return { query, authors, allowed, stats, stop };
}
