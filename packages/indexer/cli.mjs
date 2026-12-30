import { parseArgs } from 'node:util';
import { readFile, stat } from 'node:fs/promises';
import { listen } from './server.mjs';
import { Invalid, Store, MAX_BYTES, MAX_EVENTS } from './store.mjs';

async function main() {
    const { values } = parseArgs({ options: {
        host: { type: 'string', default: '127.0.0.1' },
        port: { type: 'string', default: '7447' },
        db: { type: 'string', default: 'xray-indexer.sqlite' },
        import: { type: 'string' },
        upstream: { type: 'string', multiple: true },
        origin: { type: 'string', multiple: true },
        publish: { type: 'boolean' },
        help: { type: 'boolean', short: 'h' }
    } });
    if (values.help) {
        console.log('xray-indexer [--host 127.0.0.1] [--port 7447] [--db xray-indexer.sqlite] [--import bundle.json] [--upstream wss://…] [--origin https://…] [--publish]');
        return;
    }
    if (!/^\d{1,5}$/.test(values.port) || +values.port > 65535 || !values.host || !values.db) throw new Invalid();
    // The database also holds this mirror's private coverage signing key.
    process.umask(0o077);
    const store = new Store(values.db);
    try {
        if (values.import) {
            const info = await stat(values.import);
            if (!info.isFile() || info.size > MAX_BYTES) throw new Invalid();
            const { events } = JSON.parse(await readFile(values.import, 'utf8'));
            if (!Array.isArray(events) || events.length > MAX_EVENTS) throw new Invalid();
            let rejected = 0;
            for (const e of events) {
                try { await store.ingest(e); } catch (error) {
                    if (!(error instanceof Invalid)) throw error;
                    rejected++;
                }
            }
            console.log('Import processed %d events, rejected %d.', events.length, rejected);
        }
        const app = await listen(store, { ...values, port: Number(values.port), origins: values.origin });
        console.log('Coverage verification key (Ed25519) %s', store.coverage.publicKey);
        console.log('X-Ray indexer listening on %s port %d (%s)', values.host, app.port,
            values.publish ? 'direct publishes enabled' : 'read-only');
        const stop = async () => {
            process.off('SIGINT', stop);
            process.off('SIGTERM', stop);
            await app.close();
            store.close();
        };
        process.on('SIGINT', stop);
        process.on('SIGTERM', stop);
    } catch (error) {
        store.close();
        throw error;
    }
}

main().catch(error => {
    console.error('Indexer startup failed (%s). Check the database, input and --help.', error.code || error.name);
    process.exitCode = 1;
});
