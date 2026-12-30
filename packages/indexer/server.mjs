import { createServer } from 'node:http';
import { once } from 'node:events';
import { Invalid, TooLarge } from './store.mjs';
import { attachRelay, destination } from './relay.mjs';
import { entityBundle, scope, similar, urlBundle } from './graph.mjs';

async function jsonBody(req) {
    if (!/^application\/json(?:;|$)/i.test(req.headers['content-type'] || '')) throw new Invalid();
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
        size += chunk.length;
        if (size > 32768) throw new TooLarge();
        chunks.push(chunk);
    }
    try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw new Invalid(); }
}

function lookup(store, url, key, fn) {
    const params = url.searchParams;
    if (params.getAll(key).length !== 1 || params.getAll('authors').length > 1 ||
        [...params.keys()].some(k => k !== key && k !== 'authors')) throw new Invalid();
    return fn(store, params.get(key), scope(params.get('authors')?.split(',')));
}

export async function listen(store, { host = '127.0.0.1', port = 0, publish = false, upstream = [], origins = [] } = {}) {
    const sources = [...new Set(upstream.map(destination))];
    const local = ['127.0.0.1', '::1', 'localhost'].includes(host);
    const allowed = req => {
        if (local && !/^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/.test(req.headers.host || '')) return false;
        return !req.headers.origin || origins.includes(req.headers.origin);
    };
    const server = createServer({ requestTimeout: 15000, headersTimeout: 10000 }, async (req, res) => {
        function reply(status, obj) {
            res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store',
                'X-Content-Type-Options': 'nosniff', 'Vary': 'Origin' });
            res.end(JSON.stringify(obj));
        }
        if (!allowed(req)) return reply(403, { error: 'forbidden' });
        if (req.headers.origin) res.setHeader('Access-Control-Allow-Origin', req.headers.origin);
        try {
            const url = new URL(req.url, 'http://localhost');
            if (req.method === 'OPTIONS') {
                res.setHeader('Access-Control-Allow-Methods', 'GET, POST');
                res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
                return reply(204, {});
            }
            if (req.method === 'GET' && /^\/v1\/prefix\/[0-9a-f]{4}$/.test(req.url)) {
                const bucket = store.coverage.bucket(req.url.slice(-4));
                if (!bucket) throw new TooLarge();
                return reply(200, bucket);
            }
            if (req.method === 'GET' && req.url === '/v1/filter.gcs') {
                const bytes = store.coverage.snapshot();
                if (!bytes) throw new TooLarge();
                res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Cache-Control': 'no-store',
                    'Content-Length': bytes.length, 'X-Content-Type-Options': 'nosniff', 'Vary': 'Origin' });
                return res.end(bytes);
            }
            switch (req.method + ' ' + url.pathname) {
                case 'GET /v1/url-bundle': return reply(200, lookup(store, url, 'url', urlBundle));
                case 'GET /v1/entity-bundle': return reply(200, lookup(store, url, 'id', entityBundle));
                case 'POST /v1/claim-similar':
                    if (url.search) throw new Invalid();
                    return reply(200, similar(store, await jsonBody(req)));
                default: return reply(404, { error: 'unknown route' });
            }
        } catch (error) {
            if (error instanceof Invalid) return reply(400, { error: 'invalid request' });
            if (error instanceof TooLarge) return reply(413, { error: 'too large, narrow the request' });
            reply(500, { error: 'lookup failed' });
        }
    });
    server.listen(port, host);
    await once(server, 'listening');
    const stop = attachRelay(server, store, { publish, upstream: sources, allowed });
    return {
        port: server.address().port,
        async close() {
            const closed = once(server, 'close');
            server.close();
            server.closeAllConnections();
            await stop();
            await closed;
        }
    };
}
