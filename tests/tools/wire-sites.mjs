// Inspect construction sites, not words in comments, filter arrays, or
// read-side switch cases. Production calls distinguish the two historical
// audit draft builders from shipped event kinds.
import assert from 'node:assert/strict';
import { parse, VisitorKeys } from 'espree';
import { readdirSync, readFileSync } from 'node:fs';
import { posix } from 'node:path';

const root = new URL('../../', import.meta.url);
const key = node => node?.type === 'Identifier' ? node.name : node?.value;
const literal = node => node?.type === 'Literal' && Number.isInteger(node.value);
const name = node => node?.type === 'MemberExpression' ? key(node.property) : key(node);

function* sources(dir = 'src') {
    for (const entry of readdirSync(new URL(dir, root), { withFileTypes: true })) {
        const file = dir + '/' + entry.name;
        if (entry.isDirectory()) yield* sources(file);
        else if (/\.m?js$/.test(file)) yield [file, readFileSync(new URL(file, root), 'utf8')];
    }
}

export function scanSites(files = sources()) {
    const sites = [], calls = new Set(), constants = new Map(), references = new Set();
    const pending = [];
    for (const [file, source] of files) {
        const imports = new Map();
        const qualify = symbol => imports.get(symbol) || file + '#' + symbol;
        // Resolve both direct imports (including aliases) and methods on
        // an imported namespace or EventBuilder object.
        function resolve(node) {
            if (node.type !== 'MemberExpression') return qualify(key(node));
            const module = imports.get(key(node.object))?.split('#')[0];
            return (module || file) + '#' + key(node.property);
        }
        function visit(node, parent, owner) {
            if (node.type === 'ImportDeclaration') {
                const path = posix.join(posix.dirname(file), node.source.value);
                for (const spec of node.specifiers) {
                    imports.set(spec.local.name, path + '#' + (key(spec.imported) || '*'));
                }
            }
            if (node.type === 'FunctionDeclaration') owner = node.id?.name;
            if (node.type === 'ArrowFunctionExpression' || node.type === 'FunctionExpression') {
                owner = key(parent.key) || parent.id?.name || owner;
            }
            if (node.type === 'VariableDeclarator' && node.id.name && literal(node.init)) {
                constants.set(file + '#' + node.id.name, node.init.value);
            }
            if (node.type === 'CallExpression') {
                const fn = name(node.callee);
                if (fn) calls.add(resolve(node.callee));
            }
            // Even taking a reference (an aliased import, or passing the
            // function as a callback) must not activate a draft builder.
            if (node.type === 'Identifier' && !(parent.type === 'FunctionDeclaration' && parent.id === node)) {
                references.add(node.name);
            }
            const property = node.type === 'Property' && parent.type === 'ObjectExpression' && key(node.key) === 'kind';
            const assignment = node.type === 'AssignmentExpression' && name(node.left) === 'kind';
            if (property || assignment) {
                const value = property ? node.value : node.right;
                const site = file + '#' + owner;
                const eventShape = property && ['tags', 'content'].every(k => parent.properties.some(p => key(p.key) === k));
                if (literal(value)) sites.push([value.value, site]);
                else if (value.type === 'Identifier') pending.push([qualify(value.name), site, eventShape]);
                else if (eventShape) {
                    // A dynamic expression in a new event must be reviewed.
                    // Only the existing pass-through copies below are known.
                    const from = value.type === 'MemberExpression' && key(value.property) === 'kind'
                        ? key(value.object) + '.kind' : 'unknown';
                    sites.push([from, site]);
                }
            }
            for (const field of VisitorKeys[node.type]) {
                const children = node[field];
                if (Array.isArray(children)) {
                    for (const child of children) if (child) visit(child, node, owner);
                } else if (children) visit(children, node, owner);
            }
        }
        visit(parse(source, { ecmaVersion: 'latest', sourceType: 'module' }));
    }
    for (const [symbol, site, eventShape] of pending) {
        if (constants.has(symbol)) sites.push([constants.get(symbol), site]);
        else if (eventShape) sites.push([symbol.split('#').at(-1), site]);
        else if (/\bKIND_|_KIND$/.test(symbol)) throw new Error('Unresolved kind constant ' + symbol);
    }
    return { sites, calls, references, constants };
}

// The first two objects are local views. The others copy a kind from
// an existing event. Pin the exact sites so a new builder still fails.
export const localObjects = [
    [3, 'src/shared/network-trust.js#synthesizeContactList'],
    [30040, 'src/shared/claim-ref.js#parseClaimCoord'],
    ['kind', 'src/background/compare-handlers.js#publishReviewed'],
    ['kind', 'src/shared/context/verified-bundle.js#verified'],
    ['event.kind', 'src/content/nip07-client.js#signEvent']
];

export function checkSites(rows, { sites, calls, references }, local = localObjects) {
    const expected = [...local];
    for (const row of rows) {
        // Multiple fixture shapes can use the same builder (30055).
        for (const site of new Set(Object.values(row.emitters || row.drafts || row.historical || {}))) {
            const symbol = site.split('#')[1];
            if (row.historical) {
                assert.ok(!references.has(symbol) && !calls.has(site), 'retired builder used in src/ — ' + site);
                continue; // Any production construction of these kinds must fail the exact inventory below.
            }
            expected.push([row.kind, site]);
            if (row.drafts) {
                assert.ok(!references.has(symbol) && !calls.has(site), 'reserved builder used in src/ — ' + site);
            } else {
                assert.ok(calls.has(site), 'missing production call for ' + site);
            }
        }
    }
    assert.deepEqual([...sites].sort(), expected.sort(), 'kind construction sites must match wire/kinds.json');
}
