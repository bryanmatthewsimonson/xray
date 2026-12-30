import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { FLAGS_DEFAULTS } from '../src/shared/metadata/feature-flags.js';

const read = (path) => readFileSync(new URL('../' + path, import.meta.url), 'utf8');

test('the user guide lists each feature switch and its shipped default exactly once', () => {
    const rows = [...read('docs/USER_GUIDE.md').matchAll(/^\| `(\w+)` \| (on|off) \|/gm)]
        .map(([, key, state]) => [key, state === 'on']);
    assert.deepEqual(rows.sort(), Object.entries(FLAGS_DEFAULTS).sort());
});

test('extension shells use the toolbar artwork for tab icons and page headings', () => {
    const manifest = JSON.parse(read('manifest.json'));
    const icon = manifest.icons['48'];
    assert.deepEqual(manifest.action.default_icon, manifest.icons);
    for (const [size, path] of Object.entries(manifest.sidebar_action.default_icon)) {
        assert.equal(path, manifest.icons[size]);
    }
    for (const file of ['README.md', 'docs/README.md', 'docs/USER_GUIDE.md']) {
        const prefix = file.startsWith('docs/') ? '../' : '';
        assert.ok(read(file).includes(`<img src="${prefix}${icon}"`), file);
    }
    assert.ok(read('web-lens/index.html').includes('@@MARK@@'));
    assert.ok(read('web-lens/build.mjs').includes('../icons/source.svg'));
    assert.ok(read('src/shared/brand.css').includes(`url("../../${icon}")`));

    const files = readdirSync(new URL('../src/', import.meta.url), { recursive: true });
    for (const path of files.filter(f => f.endsWith('.html'))) {
        const html = read('src/' + path);
        assert.ok(html.includes('href="../shared/brand.css"'), path);
        assert.ok(html.includes(`rel="icon" type="image/png" href="../../${icon}"`), path);
        if (!path.endsWith('overlay-card.html')) assert.match(html, /\bxr-brand\b/, path);
    }
    // Context cards are created dynamically in the frame and its side panel fallback.
    for (const file of ['overlay/index.js', 'overlay/render.js', 'sidepanel/overlay-focus.js']) {
        const src = read('src/' + file);
        assert.match(src, /\bxr-brand\b/, file);
        assert.doesNotMatch(src, /class="xr-ov-title"/, file);
    }
    assert.match(read('src/options/options.html'), /docs\/USER_GUIDE\.md"/);
});
