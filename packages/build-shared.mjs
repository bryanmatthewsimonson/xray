import { copyFile, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const root = fileURLToPath(new URL('../', import.meta.url));
const shared = path.join(root, 'src/shared') + path.sep;

export async function bundleProtocol(entry, filename, allowed) {
    const dist = path.join(root, path.dirname(entry), 'dist');
    const result = await build({
        absWorkingDir: root,
        entryPoints: [entry],
        bundle: true,
        format: 'esm',
        platform: 'neutral',
        mainFields: ['module', 'main'],
        target: 'es2022',
        treeShaking: true,
        minifySyntax: true,
        write: false,
        metafile: true,
        plugins: [{
            // Only keep shared exports reached by the SDK. Some modules also
            // import extension adapters to initialize their default instance.
            name: 'shared-exports',
            setup(builder) {
                builder.onResolve({ filter: /^\.\.?\// }, ({ resolveDir, path: specifier }) => {
                    const file = path.resolve(resolveDir, specifier);
                    if (file.startsWith(shared)) return { path: file, sideEffects: false };
                });
            }
        }]
    });
    const output = Object.values(result.metafile.outputs)[0];
    if (output.imports.length) throw new Error('Protocol bundle must be self-contained');
    for (const [file, { bytesInOutput }] of Object.entries(output.inputs)) {
        if (!bytesInOutput) continue;
        if (!allowed.test(file)
            || /\/(?:storage|content-extractor|config|utils|nostr-client|diagnostics)\.js$/.test(file)) {
            throw new Error('Unexpected protocol dependency: ' + file);
        }
    }
    await mkdir(dist, { recursive: true });
    await writeFile(path.join(dist, filename), result.outputFiles[0].contents);
    await copyFile(path.join(root, 'LICENSE'), path.join(dist, 'LICENSE'));
}
