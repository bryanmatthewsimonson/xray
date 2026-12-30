import { readFile, writeFile, realpath, stat } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Crypto, BRIDGES, readDirectory, addressPath, eventCoord } from './dist/protocol.js';
import { buildBundle, checkBundle } from './publisher.mjs';
import { publish, review } from './release.mjs';

async function read(path) {
    const info = await stat(path);
    if (!info.isFile() || info.size > 8 * 1024 * 1024) throw new Error('Expected a local file up to 8 MiB');
    const bytes = await readFile(path, 'utf8');
    try { return JSON.parse(bytes); } catch { throw new Error('Expected JSON'); }
}

async function keyPath(path) {
    const root = fileURLToPath(new URL('../../', import.meta.url));
    const file = join(await realpath(dirname(path)), basename(path));
    if (file.startsWith(root) || !file.endsWith('.bridge-keys')) throw new Error('Choose a new .bridge-keys file outside the project');
    return file;
}

const write = (path, data) => writeFile(path, JSON.stringify(data, null, 2) + '\n', { flag: 'wx', mode: 0o600 });

async function main(command, ...args) {
    const [a, b, c] = args;
    if (command === 'init' && args.length === 1) {
        const keys = Object.fromEntries(Object.keys(BRIDGES).map(f => [f, Crypto.generatePrivateKey()]));
        await write(await keyPath(a), keys);
        for (const [family, secret] of Object.entries(keys)) console.log(family, Crypto.hexToNpub(Crypto.getPublicKey(secret)));
    } else if (command === 'build' && args.length === 3) {
        const path = await keyPath(a);
        if ((await stat(path)).mode & 0o077) throw new Error('Keys must be owner-only');
        const bundle = await buildBundle(await read(b), await read(path));
        await checkBundle(bundle);
        await write(c, bundle);
        console.log('Web Lens pack path after publication:', addressPath(eventCoord(bundle.events[0])));
    } else if (command === 'directory' && args.length >= 2 && args.length <= 33) {
        const packs = [];
        for (const path of args.slice(1)) packs.push((await checkBundle(await read(path)))[0]);
        const directory = { version: 1, packs };
        await readDirectory(directory);
        await write(a, directory);
    } else if (command === 'review' && args.length === 2) {
        const plan = await review(await read(a), b);
        console.log(JSON.stringify(plan, null, 2));
        console.log('Public release of', plan.events.length, 'signed events by', Crypto.hexToNpub(plan.events[0].pubkey), 'to', plan.relay);
        console.log('Copies may persist indefinitely. To publish this exact release use digest', plan.digest);
    } else if (command === 'publish' && args.length === 3) {
        console.log('Relay accepted', await publish(await read(a), b, c), 'events');
    } else {
        throw new Error('See packages/bridges/README.md for init, build, directory, review and publish');
    }
}

main(...process.argv.slice(2)).catch(err => {
    console.error(err.message);
    process.exitCode = 1;
});
