import { execFileSync } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { bundleProtocol } from '../build-shared.mjs';

await bundleProtocol('packages/indexer/protocol.js', 'protocol.js',
    /^(?:src\/shared\/|packages\/(?:core|indexer)\/)/);

const cwd = fileURLToPath(new URL('.', import.meta.url));
await build({
    absWorkingDir: cwd, entryPoints: ['cli.mjs'], outfile: 'dist/indexer.cjs',
    bundle: true, platform: 'node', target: 'node22', format: 'cjs',
    // Keep ws on its portable path. A single executable cannot load addons.
    define: { 'process.env.WS_NO_BUFFER_UTIL': 'true', 'process.env.WS_NO_UTF_8_VALIDATE': 'true' }
});

if (process.argv.includes('--binary')) {
    if (process.config.variables.single_executable_application === false) {
        throw new Error('Use an official Node 26 build with single executable support, or run npm run indexer.');
    }
    const output = 'dist/xray-indexer' + (process.platform === 'win32' ? '.exe' : '');
    await writeFile(cwd + 'dist/sea.json', JSON.stringify({
        main: 'dist/indexer.cjs', output, disableExperimentalSEAWarning: true
    }));
    execFileSync(process.execPath, ['--build-sea', 'dist/sea.json'], { cwd, stdio: 'inherit' });
    if (process.platform === 'darwin') {
        execFileSync('codesign', ['--force', '--sign', '-', output], { cwd, stdio: 'inherit' });
    }
}
