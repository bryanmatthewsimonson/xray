// Export only the signed envelopes. No builder inputs, fixture keys or
// runtime dependencies are needed by a client that copies conformance/v1.
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const source = new URL('../tests/fixtures/wire/', import.meta.url);
const destination = new URL('../conformance/v1/wire-fixtures.json', import.meta.url);

export function wireVectors() {
    const cases = readdirSync(source).filter(name => name.endsWith('.json')).sort().map(name => {
        const { event } = JSON.parse(readFileSync(new URL(name, source), 'utf8'));
        return { id: 'wire.' + name.slice(0, -5), args: [event], expected: true };
    });

    // Repeat a previously valid id to catch trust based on an id alone.
    const [claim] = cases.find(c => c.id === 'wire.30040-claim').args;
    const invalid = {
        'changed-content': { content: claim.content + '!' },
        'reordered-tags': { tags: [...claim.tags].reverse() },
        'wrong-id': { id: '0'.repeat(64) },
        'wrong-signature': { sig: '0'.repeat(128) },
        'short-pubkey': { pubkey: claim.pubkey.slice(2) },
        'non-string-tag': { tags: [['r', 42]] }
    };
    for (const [name, change] of Object.entries(invalid)) {
        cases.push({ id: 'wire.reject-' + name, args: [{ ...claim, ...change }], expected: false });
    }
    return { version: 1, operation: 'verifyEvent', cases };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    const { version, operation, cases } = wireVectors();
    const header = JSON.stringify({ version, operation }, null, 2).slice(0, -2);
    const lines = cases.map(c => '    ' + JSON.stringify(c)).join(',\n');
    writeFileSync(destination, header + ',\n  "cases": [\n' + lines + '\n  ]\n}\n');
}
