// Only public events cross the worker boundary. No keystore, storage
// adapters, signers or relay clients are needed for verification.
import { availableParallelism } from 'node:os';
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';
import { indexEntityHistory, verifyHistoryBatch } from '../src/shared/entity-reconciliation.js';

if (!isMainThread) {
    parentPort.postMessage(await verifyHistoryBatch(workerData));
}

export async function verifyEntityHistory(rows) {
    const events = indexEntityHistory(rows);
    const jobs = Array.from({ length: Math.min(5, availableParallelism(), events.size) }, () => []);
    let i = 0;
    for (const event of events.values()) jobs[i++ % jobs.length].push(event);
    const results = await Promise.all(jobs.map(batch => new Promise((resolve, reject) => {
        const worker = new Worker(new URL(import.meta.url), { workerData: batch, execArgv: [] });
        worker.once('message', resolve);
        worker.once('error', reject);
        worker.once('exit', () => reject(new Error('Verification ended early')));
    })));
    return { events, delegated: new Map(results.flat()) };
}
