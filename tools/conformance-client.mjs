// Reference adapter. Only the request ids, operation names and positional
// arguments cross stdin. Expectations stay with the runner.
import { readFileSync } from 'node:fs';
import * as core from '../packages/core/dist/index.js';

const results = [];
for (const { id, operation, args } of JSON.parse(readFileSync(0, 'utf8'))) {
    const method = core[operation];
    if (typeof method !== 'function') throw new Error('Unsupported operation ' + operation);
    results.push({ id, result: await method(...args) });
}
process.stdout.write(JSON.stringify(results) + '\n');
