// Read-only NIP-01 transport. The deployment supplies the relay list. Links,
// profiles, addresses and signed events never get to choose a destination.
import { Crypto } from '../src/shared/crypto.js';
import { dedupeReplaceableDeterministic } from '../src/shared/context/relay-pull.js';

const hex = /^[0-9a-f]{64}$/;
export function matches(event, filter) {
    if (!event || typeof event.id !== 'string' || typeof event.pubkey !== 'string'
        || typeof event.sig !== 'string' || !hex.test(event.id) || !hex.test(event.pubkey) || !/^[0-9a-f]{128}$/.test(event.sig)
        || typeof event.content !== 'string' || !Number.isSafeInteger(event.created_at)
        || event.created_at < 0 || !Array.isArray(event.tags) || event.tags.length > 1024
        || !event.tags.every(t => Array.isArray(t) && t.length && t.every(v => typeof v === 'string'))
        || !filter.kinds.includes(event.kind) || (filter.authors && !filter.authors.includes(event.pubkey))) return false;
    if (event.kind >= 30000 && event.kind < 40000 && event.tags.filter(t => t[0] === 'd').length !== 1) return false;
    return Object.entries(filter).every(([key, values]) =>
        !key.startsWith('#') || event.tags.some(t => t[0] === key.slice(1) && values.includes(t[1])));
}

function fetchEvents(url, filter, timeout, signal) {
    return new Promise(resolve => {
        const id = crypto.randomUUID();
        const candidates = [];
        let socket, done = false, size = 0, frames = 0;
        function finish(complete = false) {
            if (done) return;
            done = true;
            clearTimeout(timer);
            signal?.removeEventListener('abort', stop);
            socket?.close();
            resolve({ complete, candidates });
        }
        const stop = () => finish();
        const timer = setTimeout(stop, timeout);
        if (signal?.aborted) return stop();
        signal?.addEventListener('abort', stop);
        try {
            socket = new WebSocket(url);
            socket.onopen = () => socket.send(JSON.stringify(['REQ', id, filter]));
            socket.onerror = socket.onclose = stop;
            socket.onmessage = ({ data }) => {
                if (done) return;
                if (typeof data !== 'string' || ++frames > 160 || data.length > 524288
                    || (size += data.length) > 2500000) return stop();
                let frame;
                try { frame = JSON.parse(data); } catch { return; }
                if (!Array.isArray(frame) || frame[1] !== id) return;
                if (frame[0] === 'EOSE') return finish(true);
                if (frame[0] === 'CLOSED') return stop();
                if (frame[0] !== 'EVENT' || !matches(frame[2], filter)) return;
                const { id: hash, pubkey, kind, created_at, tags, content, sig } = frame[2];
                candidates.push({ id: hash, pubkey, kind, created_at, tags, content, sig });
                if (candidates.length >= filter.limit) stop();
            };
        } catch { stop(); }
    });
}

export function reader(relays, signal) {
    const stats = { answered: new Set(), incomplete: false, invalid: 0 };
    const verified = new Map();
    async function query(filter, _relays, timeout = 5500) {
        signal?.throwIfAborted();
        const bounded = { ...filter, limit: Math.min(filter.limit || 40, 40) };
        const chunks = await Promise.all(relays.map(r => fetchEvents(r, bounded, timeout, signal)));
        const events = [];
        for (const [index, { complete, candidates }] of chunks.entries()) {
            if (complete || candidates.length) stats.answered.add(relays[index]);
            if (!complete) stats.incomplete = true;
            for (const ev of candidates) {
                signal?.throwIfAborted();
                // Reuse only the exact object we already verified. A forged copy
                // with the same ID can neither replace nor suppress that object.
                let accepted = verified.get(ev.id);
                if (!accepted) {
                    if (verified.size + stats.invalid >= 160) { stats.incomplete = true; break; }
                    if (!await Crypto.verifySignature(ev)) { stats.invalid++; continue; }
                    accepted = ev;
                    verified.set(ev.id, accepted);
                }
                if (matches(accepted, bounded) && !events.includes(accepted)) events.push(accepted);
            }
        }
        return { events: dedupeReplaceableDeterministic(events), relaysAnswered: stats.answered.size };
    }
    return { query, stats };
}
