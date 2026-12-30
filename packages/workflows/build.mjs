import { build } from 'esbuild';
import Zip from 'adm-zip';
import { copyFile, mkdir, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const root = new URL('./', import.meta.url);
const out = new URL('dist/', root);
const base = { id: 'xray-workflows', name: 'X-Ray Workflows', version: '0.1.0',
    description: 'Exchange selected passages and signed citations with X-Ray Workflows.', author: 'X-Ray' };
const manifest = (file, data) => writeFile(new URL(file, out), JSON.stringify(data, null, 2));
const bundle = (entry, dest, extra = {}) => build({
    absWorkingDir: fileURLToPath(root), entryPoints: [entry + '.mjs'], outfile: 'dist/' + dest,
    bundle: true, target: 'es2022', minify: true, legalComments: 'inline', ...extra
});

await mkdir(new URL('web/', out), { recursive: true });
await copyFile(new URL('../../src/library/reply.css', root), new URL('web/reply.css', out));
for (const file of ['index.html', 'embed.html', 'style.css']) {
    await copyFile(new URL(file, root), new URL('web/' + file, out));
}
await bundle('publisher', 'web/publisher.js');
await bundle('embed', 'web/embed.js');
await bundle('obsidian', 'obsidian/xray-workflows/main.js', { format: 'cjs', external: ['obsidian'] });
await manifest('obsidian/xray-workflows/manifest.json', { ...base, minAppVersion: '1.5.0', isDesktopOnly: true });
await bundle('logseq', 'logseq/main.js');
await manifest('logseq/package.json', {
    ...base, name: base.id, main: 'index.html', logseq: { id: base.id, title: base.name }
});
await copyFile(new URL('logseq.html', root), new URL('logseq/index.html', out));
const notice = 'lsplugin.user.js.LICENSE.txt';
await copyFile(new URL('../../node_modules/@logseq/libs/dist/' + notice, root), new URL('logseq/' + notice, out));

const result = await bundle('zotero', 'bootstrap.js', {
    globalName: 'XRayPlugin', write: false, footer: { js: [
        'function install() {}', 'function uninstall() {}',
        ...['startup', 'shutdown', 'onMainWindowLoad'].map(hook =>
            `function ${hook}(data) { return XRayPlugin.${hook}(data); }`)
    ].join('\n') }
});
const zip = new Zip();
zip.addFile('manifest.json', Buffer.from(JSON.stringify({
    manifest_version: 2, name: base.name, version: base.version, description: base.description,
    applications: { zotero: { id: 'workflows@xray-protocol.org', strict_min_version: '8.0', strict_max_version: '8.*' } }
})));
zip.addFile('locale/en-US/xray-workflows.ftl', Buffer.from(`xray-workflows-copy =
    .label = X-Ray • Copy note for public review
xray-workflows-import =
    .label = X-Ray • Import signed citation
`));
zip.addFile('bootstrap.js', Buffer.from(result.outputFiles[0].contents));
zip.writeZip(fileURLToPath(new URL('zotero.xpi', out)));
