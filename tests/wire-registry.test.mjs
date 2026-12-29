import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registry, renderDocs, validate } from '../tools/gen-wire-docs.mjs';
import { FLAGS_DEFAULTS } from '../src/shared/metadata/feature-flags.js';
import { checkSites, scanSites } from './tools/wire-sites.mjs';

const read = path => readFileSync(new URL('../docs/' + path, import.meta.url), 'utf8');
const constitution = read('CONSTITUTION.md');
const nip = read('NIP_DRAFT.md');

test('registry rejects duplicate numbers, missing emitters, undeclared states and promotion by accident', () => {
    const article = registry.find(r => r.kind === 30023);
    const draft = registry.find(r => r.kind === 30060);
    assert.throws(() => validate([article, article]), /duplicate/);
    assert.throws(() => validate([{ ...article, emitters: {} }]), /missing shapes/);
    assert.throws(() => validate([{ ...article, status: 'maybe' }]), /unknown status/);
    assert.throws(() => validate([{ ...draft, emitters: article.emitters }]), /only live/);
    assert.throws(() => validate([{ ...article, drafts: draft.drafts }]), /only reservations/);
    for (const row of registry.filter(r => r.flag)) {
        assert.equal(Object.hasOwn(FLAGS_DEFAULTS, row.flag), true, row.flag);
    }
    assert.deepEqual(registry.filter(r => r.transport?.endsWith('-auth')).map(r => r.kind), [22242, 24242]);
});

test('both indexes regenerate deterministically without rewriting hand-authored sections', () => {
    const generated = renderDocs(registry, constitution, nip);
    assert.equal(generated['docs/CONSTITUTION.md'], constitution);
    assert.equal(generated['docs/NIP_DRAFT.md'], nip);
    const changed = registry.map(r => r.kind === 30023 ? { ...r, name: 'ChangedArticle' } : r);
    const next = renderDocs(changed, constitution, nip);
    for (const text of Object.values(next)) assert.match(text, /ChangedArticle/);
    assert.deepEqual(renderDocs(registry, next['docs/CONSTITUTION.md'], next['docs/NIP_DRAFT.md']), generated);
    assert.throws(() => renderDocs(registry, constitution, nip.replace('## Kind 30041 ', '## Missing ')), /section/);
    assert.throws(() => renderDocs(registry, constitution, nip.replace('id="kind-30078"', 'id="kind-30041"')), /section/);
    assert.throws(() => renderDocs(registry, constitution, nip + '\n## Kind 33333 — Surprise'), /section/);
    assert.throws(() => renderDocs(registry, constitution.replace('END wire-schedule', ''), nip), /markers/);
});

test('active query examples omit reservations and retirements', () => {
    const queries = nip.slice(nip.indexOf('## Querying'), nip.indexOf('## Privacy and trust'));
    const requested = [...queries.matchAll(/"kinds": (\[[\d, ]+\])/g)].flatMap(m => JSON.parse(m[1]));
    assert.ok(requested.includes(30023));
    for (const row of registry.filter(r => !r.emitters)) assert.ok(!requested.includes(row.kind), row.name);
});

const model = [
    { kind: 30040, emitters: { claim: 'src/build.js#buildClaim' } },
    { kind: 30061, drafts: { dispute: 'src/build.js#buildDispute' } }
];
const builder = `
    // kind: 30067
    const CLAIM_KIND = 30040, KIND_DRAFT = 30061;
    export function buildClaim() { return { 'kind': CLAIM_KIND }; }
    export function buildDispute() { return { kind: KIND_DRAFT }; }
`;
const run = (other, code = builder) => checkSites(model, scanSites([
    ['src/build.js', code],
    ['src/use.js', "import { buildClaim as claim } from './build.js'; " + other]
]), []);

test('production calls, draft references and unexpected kind construction fail independently', () => {
    run('claim(); const example = "kind: 30066";');
    assert.throws(() => run(''), /missing production call/);
    assert.throws(() => run('function buildClaim() {} buildClaim();'), /missing production call/);
    assert.throws(() => run('claim(); issue({ kind: selectKind(), tags: [], content: "" });'), /construction sites/);
    assert.throws(() => run('claim()', builder.replace('30040', '30043')), /construction sites/);
    assert.throws(() => run('claim(); event.kind = 30065;'), /construction sites/);
    assert.throws(() => run('claim(); const NEW_KIND = 30080; issue({ kind: NEW_KIND });'), /construction sites/);
    assert.throws(() => run('claim(); issue({ kind: 30040 });'), /construction sites/);
    assert.throws(() => run("claim(); import { buildDispute as draft } from './build.js'; draft();"), /reserved builder/);
    assert.throws(() => run("claim(); import * as mod from './build.js'; mod['buildDispute']();"), /reserved builder/);
});
