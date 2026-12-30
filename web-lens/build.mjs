import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';
import { readFile, writeFile, mkdir, copyFile } from 'node:fs/promises';
import { CONFIG } from '../src/shared/config.js';

const base = process.env.LENS_PATH || '/';
if (!/^\/(?:[\w-]+\/)*$/.test(base)) throw new Error('Use a mounting path such as / or /xray/.');
const defaults = CONFIG.relays.filter(r => r.enabled && r.read).map(r => r.url);
const relays = process.env.LENS_RELAYS?.split(',') || defaults;
if (relays.length > 4 || relays.some(r => !/^wss:\/\/[a-z0-9.-]+(?::\d+)?(?:\/[\w./-]*)?$/i.test(r))) {
    throw new Error('Supply one to four comma-separated public wss:// relay URLs.');
}
const hosts = [...new Set(relays.map(r => new URL(r).origin))].join(' ');
const root = new URL('./', import.meta.url);
const out = new URL('dist/', root);
await mkdir(out, { recursive: true });
// Inline the canonical mark so the static viewer needs no external image requests.
const mark = (await readFile(new URL('../icons/source.svg', root), 'utf8')).trim()
    .replace('<svg ', '<svg width="36" height="36" aria-hidden="true" ');
const html = (await readFile(new URL('index.html', root), 'utf8'))
    .replace('@@MARK@@', mark).replace('@@BASE@@', base).replace('@@RELAYS@@', hosts);
await build({
    entryPoints: [fileURLToPath(new URL('index.js', root))], bundle: true, minify: true, target: 'es2022',
    define: { LENS_RELAYS: JSON.stringify(relays) }, outfile: fileURLToPath(new URL('lens.js', out)),
    legalComments: 'inline', logLevel: 'info'
});
await Promise.all([
    writeFile(new URL('index.html', out), html),
    writeFile(new URL('404.html', out), html),
    writeFile(new URL('_redirects', out), base + '* ' + base + 'index.html 200\n'),
    copyFile(new URL('lens.css', root), new URL('lens.css', out))
]);
