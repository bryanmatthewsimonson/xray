// Constitution guards (docs/CONSTITUTION.md Art. 12 — machine
// enforcement). Mirrors the Phase-16 lens-guards idiom: a positive
// sanity assertion proving each scanner sees, then the negative
// assertion that enforces. A red guard here is, by Art. 12, either a
// bug or an unratified amendment — never a test to "fix".
//
//   - The 14 articles exist, in order, under the pinned version header.
//   - The Art. 3 reconciliation sentence is pinned verbatim; the Art. 5.1
//     spine is pinned two-sided in the Concord test.
//   - Every P<n> cited from src/ comments resolves to a live P-heading
//     in PHILOSOPHY.md (the first guard that reads a governing doc).
//   - The Concord Schedule's cross-references resolve, two-sided.
//   - Version stamps agree (constitution log, PHILOSOPHY v1.1.0+,
//     CLAUDE.md pointer).
//   - The Art. 10 wire-kind schedule matches the code: retired/reserved
//     kinds unemitted, 30065 constant-reserved but never emitted.
//   - No operator identity is special-cased in src/ (Art. 8.6).
//   - The CASE_SYNTHESIS P5→P8 citation drift stays fixed.
//
// Provenance: INTERPRETATION (2026-09-26) — expires 2026-12-25
// A test with its own Provenance line below is pinned by that line instead.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkDocs, registry } from '../tools/gen-wire-docs.mjs';
import { checkSites, scanSites } from './tools/wire-sites.mjs';

// truth-model touches chrome.storage at import time — stub first.
globalThis.chrome = globalThis.chrome || {
    storage: { local: { get(_k, cb) { cb({}); }, set(_o, cb) { cb && cb(); }, remove(_k, cb) { cb && cb(); } } }
};

const constitution = await readFile(new URL('../docs/CONSTITUTION.md', import.meta.url), 'utf8');
const philosophy = await readFile(new URL('../docs/PHILOSOPHY.md', import.meta.url), 'utf8');

// Markdown-tolerant normalization: strip blockquote markers and
// emphasis, collapse whitespace — so a re-wrap never breaks a pin but
// a reworded clause always does.
const normalize = (s) => s.replace(/[>*`]/g, '').replace(/\s+/g, ' ').trim();
const normConstitution = normalize(constitution);

const SPINE = 'Verdicts are descriptive states. Quantities are measurements, never '
    + 'estimations. Every number shows its derivation from evidence, or it does not appear.';
const RECONCILIATION = 'The only lawful remedy for a lie is a durable, evidence-bound '
    + 'record beside it — never its removal.';

async function* walkJs(dir) {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
        const p = join(dir, entry.name);
        if (entry.isDirectory()) yield* walkJs(p);
        else if (entry.name.endsWith('.js')) yield p;
    }
}

// ------------------------------------------------------------------
// Structure: articles + version header (Art. 12)
// ------------------------------------------------------------------

test('guard: the constitution carries the pinned version header', () => {
    assert.match(constitution, /^\*\*Document version:\*\* \d+\.\d+\.\d+$/m);
    assert.match(constitution, /^\*\*Status:\*\* Normative — supreme$/m);
});

test('guard: all fourteen articles exist, in order (Art. 12)', () => {
    const headings = [
        '## Preamble — mandate and honest limits',
        '## Article 1 — Definitions and scope',
        '## Article 2 — Supremacy and the organic statutes',
        '## Article 3 — The two missions and their mutual constraint',
        '## Article 4 — Universal principles',
        '## Article 5 — The form of judgment and the license of estimation',
        '## Article 6 — The never-merge firewall',
        '## Article 7 — Targets of criticism',
        '## Article 8 — Operator accountability',
        '## Article 9 — Discipline standards',
        '## Article 10 — The wire covenant',
        '## Article 11 — Governance',
        '## Article 12 — Red lines and enforcement',
        '## Article 13 — Amendment',
        '## Article 14 — Ratification and the Concord Schedule',
        '## Amendment log'
    ];
    let cursor = -1;
    for (const h of headings) {
        const at = constitution.indexOf(h);
        assert.ok(at > -1, `heading present: "${h}"`);
        assert.ok(at > cursor, `heading in order: "${h}"`);
        cursor = at;
    }
});

// ------------------------------------------------------------------
// The load-bearing clauses, pinned verbatim (Art. 12)
// ------------------------------------------------------------------

test('guard: the Art. 3 reconciliation clause is pinned verbatim', () => {
    assert.ok(normConstitution.includes(RECONCILIATION));
});

// ------------------------------------------------------------------
// Citation integrity: every P<n> in src/ comments resolves (Art. 14)
// ------------------------------------------------------------------

test('guard: every P<n> cited from src/ exists as a PHILOSOPHY.md principle', async () => {
    const principles = new Set(
        [...philosophy.matchAll(/^### P(\d+) —/gm)].map((m) => Number(m[1]))
    );
    assert.equal(principles.size, 12, 'sanity: PHILOSOPHY.md carries exactly twelve principles');

    const srcRoot = fileURLToPath(new URL('../src', import.meta.url));
    const cited = new Map(); // n -> first "file:line" seen
    for await (const file of walkJs(srcRoot)) {
        const lines = (await readFile(file, 'utf8')).split('\n');
        lines.forEach((line, i) => {
            // Comment context only: full-line comments, block-comment
            // bodies, or the trailing part of a line after `//`.
            const at = line.indexOf('//');
            const comment = /^\s*(\/\*+|\*)/.test(line) ? line
                : at > -1 ? line.slice(at)
                : null;
            if (!comment) return;
            for (const m of comment.matchAll(/\bP(1[0-2]|[1-9])\b/g)) {
                const n = Number(m[1]);
                if (!cited.has(n)) cited.set(n, `${file}:${i + 1}`);
            }
        });
    }
    assert.ok(cited.has(8), 'sanity: the scan sees P8 (portal/inspector.js cites it)');
    assert.ok(cited.has(4), 'sanity: the scan sees P4 (shared/dossier-time.js cites it)');
    for (const [n, where] of cited) {
        assert.ok(principles.has(n),
            `P${n} cited at ${where} has no matching PHILOSOPHY.md heading`);
    }
});

// ------------------------------------------------------------------
// Concord Schedule cross-references (Art. 14)
// ------------------------------------------------------------------

test('guard: the Concord Schedule cross-references resolve, two-sided', async () => {
    const truth = await readFile(new URL('../docs/TRUTH_ADJUDICATION_DESIGN.md', import.meta.url), 'utf8');
    const dossier = await readFile(new URL('../docs/CASE_DOSSIER_DESIGN.md', import.meta.url), 'utf8');
    const lens = await readFile(new URL('../docs/MORAL_LENS_JURISDICTION_DESIGN.md', import.meta.url), 'utf8');

    assert.ok(truth.includes('## §1.'), 'TRUTH_ADJUDICATION §1 heading');
    assert.ok(truth.includes('## §5.'), 'TRUTH_ADJUDICATION §5 heading');
    // The spine quote pinned on BOTH sides — an edit to either doc
    // fails CI and forces a conscious concord amendment.
    assert.ok(normalize(truth).includes(SPINE), 'spine in TRUTH_ADJUDICATION §1');
    assert.ok(normConstitution.includes(SPINE), 'spine in CONSTITUTION Art. 5');

    assert.ok(dossier.includes('No case-level score, ever'), 'CASE_DOSSIER §2 principle');
    assert.ok(lens.includes('### 5.1'), 'MORAL_LENS §5.1 heading');
});

// ------------------------------------------------------------------
// Version stamps (Art. 13/14)
// ------------------------------------------------------------------

test('guard: version stamps are consistent across the concord', async () => {
    const headerVersion = constitution.match(/^\*\*Document version:\*\* (\d+\.\d+\.\d+)$/m)[1];
    assert.ok(constitution.includes(`**v${headerVersion} —`),
        'the header version has a matching Amendment log entry');

    const philVersion = philosophy.match(/^\*\*Document version:\*\* (\d+\.\d+\.\d+)$/m)[1];
    const [maj, min] = philVersion.split('.').map(Number);
    assert.ok(maj > 1 || (maj === 1 && min >= 1),
        `PHILOSOPHY.md is v1.1.0+ (concord amendment applied), got ${philVersion}`);
    assert.ok(philosophy.includes('organic statute of the X-Ray Epistemic Auditor'),
        'PHILOSOPHY.md self-describes as the audit-family organic statute');
    assert.ok(philosophy.includes('docs/CONSTITUTION.md'),
        'PHILOSOPHY.md names the constitution');

    const claudeMd = await readFile(new URL('../CLAUDE.md', import.meta.url), 'utf8');
    assert.ok(claudeMd.includes('docs/CONSTITUTION.md'),
        'CLAUDE.md points contributors at the constitution');
});

// ------------------------------------------------------------------
// The wire covenant (Art. 10): retired/reserved kinds vs code
// ------------------------------------------------------------------

// Provenance: R-018 (never emitted), R-014 (seed row, pending).
test('guard: the Art. 10 kind schedule matches the code — retired and reserved kinds unemitted', () => {
    checkDocs();
    const inventory = scanSites();
    checkSites(registry, inventory);
    // Independent historical pins. Editing the registry alone must not
    // reassign a number that a deployed client may have seen.
    for (const kind of [0, 30043, 30067, 30069]) {
        assert.equal(registry.find(row => row.kind === kind)?.status, 'retired');
    }
    for (const kind of [9803, 30050, 30051, 30052, 30053, 30060, 30065, 30066]) {
        assert.equal(registry.find(row => row.kind === kind)?.status, 'reserved');
    }
    assert.deepEqual(registry.filter(r => r.drafts).map(r => r.kind), [30060]);
    const dispute = registry.find(r => r.kind === 30061);
    assert.equal(dispute.status, 'gated');
    assert.equal(dispute.flag, 'epistemicAuditing');
    assert.deepEqual(dispute.emitters, { 'audit-dispute': 'src/shared/audit/builders.js#buildAuditDisputeEvent' });
    const constants = [...inventory.constants].filter(([key]) => /#(?:[A-Z0-9_]+_)?KIND(?:_[A-Z0-9_]+)?$/.test(key));
    assert.ok(constants.some(([key, k]) => key.endsWith('#KIND_PRECEDENT_RESERVED') && k === 30065));
    for (const [, k] of constants) assert.ok(![30066, 30067, 30043].includes(k), 'forbidden constant ' + k);
});

// ------------------------------------------------------------------
// No operator special-casing in code (Art. 8.6)
// ------------------------------------------------------------------

test('guard: no operator identity is hard-coded in src/ (Art. 8.6)', async () => {
    const NPUB = /npub1[023456789acdefghjklmnpqrstuvwxyz]{58}/;
    const HEX_IDENTITY = /\b[A-Za-z_$]*(?:PUBKEY|NPUB|OPERATOR|MAINTAINER)[A-Za-z_$]*\s*=\s*['"][0-9a-fA-F]{64}['"]/;
    // Sanity: both patterns actually match what they claim to.
    assert.match('npub1' + 'q'.repeat(58), NPUB);
    assert.match(`const OPERATOR_PUBKEY = '${'a'.repeat(64)}'`, HEX_IDENTITY);

    const srcRoot = fileURLToPath(new URL('../src', import.meta.url));
    for await (const file of walkJs(srcRoot)) {
        const text = await readFile(file, 'utf8');
        assert.doesNotMatch(text, NPUB, `${file}: a full npub literal in source`);
        assert.doesNotMatch(text, HEX_IDENTITY, `${file}: a hard-coded identity constant`);
    }
});

// ------------------------------------------------------------------
// Regression pin: the CASE_SYNTHESIS citation drift stays fixed
// ------------------------------------------------------------------

test('guard: CASE_SYNTHESIS cites P8 for disagreement-is-data (drift fixed 2026-07-22)', async () => {
    const doc = await readFile(new URL('../docs/CASE_SYNTHESIS_DESIGN.md', import.meta.url), 'utf8');
    assert.ok(doc.includes('**Disagreement is data** (P8'), 'the corrected citation');
    assert.equal(doc.includes('(P5): positions'), false, 'the drifted citation is gone');
});

// ------------------------------------------------------------------
// The TRUTH_SYSTEMS annex resolves the constitution's references
// (Preamble H-clauses; Art. 5.5 → §3.3)
// ------------------------------------------------------------------

test('guard: the TRUTH_SYSTEMS annex carries what the constitution cites', async () => {
    const annex = await readFile(new URL('../docs/TRUTH_SYSTEMS.md', import.meta.url), 'utf8');
    assert.ok(annex.includes('### 3.3 The bridging license'),
        'Art. 5.5 cites §3.3 — the heading exists');
    for (const label of ['Distribution-not-number', 'Annotate-never-adjudicate',
        'Labeled as what it is', 'Method-disclosed and re-derivable',
        'Roster-scoped or history-costly inputs only',
        'Never crossing the never-merge firewall',
        'Published as a signed, disputable measurement']) {
        assert.ok(annex.includes(`**${label}.**`), `bridging constraint "${label}"`);
    }
    for (let n = 1; n <= 7; n++) assert.ok(annex.includes(`**H-${n}.`), `honest-limit clause H-${n}`);
    for (let n = 1; n <= 18; n++) assert.ok(annex.includes(`**I-${n}.`), `invariant I-${n}`);
    for (let n = 1; n <= 9; n++) assert.ok(annex.includes(`**S-${n}.`), `subversion mode S-${n}`);
});

// Deferred guard (recorded per the lens-guards idiom): when the first
// Art. 5 estimation surface ships, add a functional guard asserting its
// stored/wire record carries the machine-readable estimate label and
// method-disclosure fields (Art. 5.2 conditions 1–2).
