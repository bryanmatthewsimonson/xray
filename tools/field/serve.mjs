import { createServer } from 'node:http';
import { once } from 'node:events';
import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { Store } from '../../packages/indexer/store.mjs';
import { attachRelay } from '../../packages/indexer/relay.mjs';
import { fixtures } from './fixtures.mjs';

const files = {
    '/': ['index.html', 'text/html'],
    '/field.css': ['field.css', 'text/css'],
    '/style.css': ['../../packages/workflows/style.css', 'text/css'],
    '/client.mjs': ['client.mjs', 'text/javascript'],
    '/report.mjs': ['report.mjs', 'text/javascript']
};

export async function listen(port = 0) {
    const kit = await fixtures();
    kit.revision = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: new URL('.', import.meta.url), encoding: 'utf8' }).trim();
    const db = new Store(':memory:');
    const host = () => '127.0.0.1:' + server.address().port;
    const allowed = req => req.headers.host === host() &&
        (!req.headers.origin || req.headers.origin === 'http://' + host());
    const server = createServer((req, res) => {
        if (!allowed(req) || req.method !== 'GET') return res.writeHead(403).end();
        const asset = assets.get(req.url);
        if (!asset) return res.writeHead(404).end();
        res.writeHead(200, {
            'Content-Type': asset.type + '; charset=utf-8', 'Cache-Control': 'no-store',
            'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
            'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; " +
                "frame-ancestors 'none'; base-uri 'none'; form-action 'none'; connect-src 'self' ws://" + host()
        });
        res.end(asset.data);
    });
    const assets = new Map([['/fixtures.json', { data: JSON.stringify(kit), type: 'application/json' }]]);
    const stop = attachRelay(server, db, { publish: false, upstream: [], allowed });
    try {
        for (const [path, [file, type]] of Object.entries(files)) {
            assets.set(path, { type, data: await readFile(new URL(file, import.meta.url)) });
        }
        for (const { event } of kit.records) await db.ingest(event);
        server.listen(port, '127.0.0.1');
        await once(server, 'listening');
    } catch (error) {
        await stop();
        db.close();
        throw error;
    }
    return {
        origin: 'http://' + host(),
        async close() {
            await stop();
            server.closeAllConnections();
            await new Promise(resolve => server.close(resolve));
            db.close();
        }
    };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    const app = await listen(4787);
    console.log('X-Ray • Workflow field tests   ' + app.origin + '/   (Ctrl+C to stop)');
    process.once('SIGINT', () => app.close());
}
