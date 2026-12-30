import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

export function listen(port = 4786) {
    const types = { 'index.html': 'text/html', 'embed.html': 'text/html', 'publisher.js': 'text/javascript',
        'embed.js': 'text/javascript', 'style.css': 'text/css', 'reply.css': 'text/css' };
    const server = createServer(async (req, res) => {
        const file = req.url === '/' ? 'index.html' : req.url.slice(1);
        if (req.method !== 'GET' || req.headers.host !== '127.0.0.1:' + server.address().port ||
            !Object.hasOwn(types, file)) return res.writeHead(404).end();
        const policy = file === 'index.html' ? "frame-ancestors 'none'; connect-src wss: ws://127.0.0.1:*"
            : "connect-src 'none'";
        const headers = {
            'Content-Type': types[file] + '; charset=utf-8', 'X-Content-Type-Options': 'nosniff',
            'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer',
            'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; base-uri 'none'; form-action 'none'; " + policy
        };
        try {
            const data = await readFile(new URL('dist/web/' + file, import.meta.url));
            res.writeHead(200, headers).end(data);
        } catch { res.writeHead(500).end(); }
    });
    return server.listen(port, '127.0.0.1');
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
    listen().on('listening', () => console.log('X-Ray Workflows • http://127.0.0.1:4786/'));
}
