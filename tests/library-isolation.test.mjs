import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { build } from 'esbuild';
import { configs } from '../esbuild.config.mjs';

test('Research Library builds independently and cannot route into My Archive', async () => {
    const config = configs.find(c => c.outfile.endsWith('library.bundle.js'));
    assert.ok(config);
    const { metafile, outputFiles } = await build({
        ...config, write: false, metafile: true, sourcemap: false, logLevel: 'silent'
    });
    const paths = Object.keys(metafile.inputs).map(p => p.replaceAll('\\', '/'));
    assert.ok(paths.some(path => path.endsWith('src/library/index.js')));
    assert.deepEqual(paths.filter(path => path.includes('src/portal/')), []);
    const html = await readFile(new URL('../src/library/index.html', import.meta.url), 'utf8');
    const css = await readFile(new URL('../src/library/browse.css', import.meta.url), 'utf8');
    assert.match(html, /dist\/library\.bundle\.js/);
    for (const source of [html, css, ...outputFiles.map(f => f.text)]) {
        const forbidden = source.match(/(?:^|\/)portal\/|portal\.bundle\.js|xray-portal|xray:openPortal|portal_identities|My Archive/i);
        assert.equal(forbidden?.[0], undefined, 'Found a dependency on My Archive');
    }
});
