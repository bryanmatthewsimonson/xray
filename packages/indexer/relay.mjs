import WebSocket, { WebSocketServer } from 'ws';
import { Bundle, Invalid, TooLarge, KINDS, MAX_BYTES, MAX_EVENTS, MAX_FRAME,
    isKey, validateFilter, matchesLive } from './store.mjs';

export function destination(raw) {
    const u = new URL(raw);
    const local = ['127.0.0.1', '[::1]', 'localhost'].includes(u.hostname);
    if (u.username || u.password || u.search || u.hash ||
        !(u.protocol === 'wss:' || (local && u.protocol === 'ws:'))) throw new Invalid();
    return u.href;
}

function send(socket, ...message) {
    if (socket.readyState !== WebSocket.OPEN) return;
    if (socket.bufferedAmount > MAX_BYTES) return socket.terminate();
    socket.send(JSON.stringify(message));
}

// Serialize verification on each connection so a REQ after EVENT sees the
// committed write. Pause the transport while awaiting a slow consumer.
function receive(socket, handle) {
    let pending = 0, chain = Promise.resolve();
    socket.on('error', () => socket.terminate());
    socket.on('message', (data, binary) => {
        if (binary || ++pending > 64) return socket.terminate();
        socket.pause();
        chain = chain.then(async () => {
            if (socket.readyState !== WebSocket.OPEN) return;
            let msg;
            try { msg = JSON.parse(data.toString()); } catch { /* malformed frame */ }
            await handle(Array.isArray(msg) ? msg : []);
        }).catch(() => socket.terminate()).finally(() => {
            if (--pending === 0) socket.resume();
        });
    });
}

function mirror(url, accept) {
    let stopped = false, socket, retry, delay = 1000;
    // Avoid subscribing to every kind-1 post on general-purpose relays.
    const kinds = KINDS.filter(k => k !== 1);
    function connect() {
        socket = new WebSocket(url, { maxPayload: MAX_FRAME, perMessageDeflate: false, handshakeTimeout: 10000 });
        socket.on('open', () => send(socket, 'REQ', 'mirror', { kinds, limit: MAX_EVENTS }));
        receive(socket, async ([type, id, event]) => {
            if (id !== 'mirror') return;
            if (type === 'EOSE') delay = 1000;
            if (type === 'CLOSED') socket.terminate();
            if (type === 'EVENT' && kinds.includes(event?.kind)) {
                try { await accept(event); } catch (error) {
                    if (!(error instanceof Invalid)) throw error;
                }
            }
        });
        socket.on('close', () => {
            if (stopped) return;
            retry = setTimeout(connect, delay);
            delay = Math.min(delay * 2, 60000);
        });
    }
    connect();
    return () => { stopped = true; clearTimeout(retry); socket.terminate(); };
}

export function attachRelay(server, store, { publish, upstream, allowed }) {
    const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_FRAME });
    const subscriptions = new Map();
    server.on('upgrade', (req, socket, head) => {
        if (req.url !== '/' || !allowed(req) || wss.clients.size >= 64) return socket.destroy();
        wss.handleUpgrade(req, socket, head, ws => wss.emit('connection', ws));
    });
    let closing = false;
    const pending = new Set();
    async function accept(input) {
        if (closing) throw new Invalid();
        const task = store.ingest(input);
        pending.add(task);
        try {
            const { event } = await task;
            if (!event) return 'duplicate: already stored';
            for (const [ws, subs] of subscriptions) {
                for (const [id, filters] of subs) {
                    if (filters.some(f => matchesLive(event, f))) send(ws, 'EVENT', id, event);
                }
            }
            return '';
        } finally { pending.delete(task); }
    }
    wss.on('connection', ws => {
        const subs = new Map();
        subscriptions.set(ws, subs);
        ws.on('close', () => subscriptions.delete(ws));
        receive(ws, async ([type, arg, ...filters]) => {
            if (type === 'EVENT') {
                const id = isKey(arg?.id) ? arg.id : '';
                if (!publish) return send(ws, 'OK', id, false, 'restricted: read-only');
                try {
                    if (filters.length) throw new Invalid();
                    const result = await accept(arg);
                    send(ws, 'OK', id, true, result);
                } catch (error) {
                    send(ws, 'OK', id, false, error instanceof Invalid ? 'invalid: rejected event' : 'error: storage');
                }
                return;
            }
            if (!['REQ', 'CLOSE'].includes(type) || typeof arg !== 'string' || !arg.length || arg.length > 64) {
                return send(ws, 'NOTICE', 'invalid request');
            }
            subs.delete(arg);
            if (type === 'CLOSE') return;
            try {
                if (subs.size >= 16 || filters.length > 8 || !filters.length ||
                    Buffer.byteLength(JSON.stringify(filters)) > 65536) throw new Invalid();
                filters.forEach(validateFilter);
                const result = new Bundle();
                for (const f of filters) result.add(store.select({ ...f, limit: Math.min(f.limit ?? MAX_EVENTS, MAX_EVENTS) }));
                for (const event of result.events) send(ws, 'EVENT', arg, event);
                send(ws, 'EOSE', arg);
                subs.set(arg, filters);
            } catch (error) {
                send(ws, 'CLOSED', arg, error instanceof TooLarge ? 'restricted: narrow filters' : 'invalid: request');
            }
        });
    });
    const stop = upstream.map(url => mirror(url, accept));
    return async () => {
        closing = true;
        for (const cancel of stop) cancel();
        for (const ws of wss.clients) ws.terminate();
        wss.close();
        await Promise.allSettled(pending);
    };
}
