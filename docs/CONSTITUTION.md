# The X-Ray Constitution

**Document version:** 1.4.0
**Status:** Normative — supreme
**Date:** 2026-07-22 (reconciled 2026-08-02, pre-ratification)

This document is the constitution of the X-Ray project and of the
decentralized human-consensus protocol it serves. Every other document in
this repository is subordinate to this one. Where any document, prompt,
schema, or line of code conflicts with this document, this document
governs until it is amended (Art. 13). It is machine-checked: the guards
in `tests/constitution-guards.test.mjs` pin its load-bearing clauses, and
a change that breaks a guard is either a bug or an unratified amendment.

---

## How to use this document

Read this document before any structural, normative, scoring, schema, or
wire-format decision, in any part of the project. Citation convention,
binding project-wide:

- A bare `P<n>` (P1–P12) refers exclusively to `docs/PHILOSOPHY.md`
  §1, the audit family's organic statute.
- Articles of this document are cited `CONSTITUTION Art. <n>`.
- Every other document's numbered principle is cited `<DOC> §<n>` —
  never a bare P-number.

When two provisions appear to conflict, document the tension where the
decision is made (commit message, design note, or JOURNAL entry), cite
both by number, and choose the option that best preserves the reader's
ability to audit the system itself. Changes to this document follow
Art. 13 — the constitution keeps an audit trail, because a system built
on immutable history cannot have a mutable constitution.

---

## Preamble — mandate and honest limits

X-Ray exists to abolish lies by exposure, never by deletion: to make
fraud legible, manipulation nameable, journalism improvable, and every
record of words and deeds durable, verifiable, and symmetric — the
operator's own record first. X-Ray, the extension, is the first client
of an intended decentralized human-consensus protocol; this document
governs both the client and every protocol surface the project defines.

What a protocol CAN do: make the record legible, durable,
content-addressed, signed, and re-derivable by strangers; make the cost
of lying visible; keep the path to correction open; and preserve
disagreement at full fidelity so that consensus, where it emerges, is
real. What a protocol CANNOT do: make anyone believe a true thing,
adjudicate intent or hearts, reach what was never recorded, substitute
for courts, or force repentance. The system says so, on every surface
where the difference matters. (The full statement of limits is
`docs/TRUTH_SYSTEMS.md` H-1–H-7, which is advice; Art. 5.6 keeps
H-2's gate as law.)

The operator's own object-level convictions — about money, about
institutions, about any case this tool is pointed at — are not
constitutional content. They are cases, to be prosecuted under these
rules, exposed to the same adversarial reading as anyone's claims. This
document enshrines method, never its authors' conclusions.

The standing self-check, applied to every amendment and every feature:
**this must remain a document a cult could not have written.** A cult's
founding text demands the frame before the rules, exempts its authors,
and punishes exit. This one states universal obligations with named
debts, binds its operator hardest, and keeps every exit open — forks
are legitimate, the record is portable, and the reader owes the system
nothing but scrutiny.

---

## Article 1 — Definitions and scope

**Operator** — any party running an X-Ray instance and publishing under
its keys. The maintainer is the first operator, not a special one.

**Maintainer** — the holder of merge authority over this repository
(Art. 11).

**Signal families** — the judgment layers this project defines, each
with its own form of judgment and its own wire footprint: assessments
(kind 30054, with 30055 relationships); epistemic audits (kinds
30056–30061); forensic findings (kind 30062); truth adjudication —
verdicts and integrity findings (kinds 30063/30064); the moral lens and
the case-analysis surfaces (hypothesis map, counterfactual, dossier,
synthesis) — derived views with no wire kind; and entity records.

**Measurement / estimation** — as defined by
`TRUTH_ADJUDICATION_DESIGN.md` §1, adopted here project-wide: a
measurement is reproducible and traceable (a count of independent
sources, a Brier score over resolved predictions, a coverage fraction);
an estimation is an approximate evaluative judgment folded into a
number. Measurements are admissible as evidence about a judgment;
estimations are lawful only under the license of Art. 5.

**Fused** — a single number or state computed from more than one
family's judgment, or presented without its inputs, method, spread and
n (n: the count of its inputs). Art. 4.4, Art. 5.4 and Art. 12 red
line 2 use the word in this sense.

**The constitutional corpus**, in rank order: this document; the organic
statutes (Art. 2); the design documents; code. Higher rank governs
lower, except that a document governs code only as Art. 2 provides.

**Scope** — this document binds every surface of the project: prompts,
schemas, UI copy, wire events, documentation, tests, and the operator's
own published conduct.

## Article 2 — Supremacy and the organic statutes

The rank order of Art. 1 is enforced by the doc-governs-code rule,
generalized from the audit family's practice. Below this document, the
rule covers wire formats, stored-data shapes and security only: there,
where behavior contradicts the governing document (as amended), the
document governs. Elsewhere, a conflict between behavior and a document
below this one is a recorded question for the maintainer, not an
automatic win for the document. Deterministic implementation details
are revisable at will; parse-time firewalls and validators are
load-bearing law, not style.

The organic statutes, each supreme within its family and subordinate to
this document:

- **`docs/PHILOSOPHY.md`** (v1.2.0+) — the organic statute of the
  epistemic-audit family (kinds 30056–30061). Its twelve principles
  P1–P12 retain their numbering and their text; this document adopts
  the universal ones as project-wide law (Art. 4) and leaves the
  audit-scoped ones (P1's score mechanics, P6's ceiling, P7's
  multiplier) to their family.

Four documents bind: this document; `docs/PHILOSOPHY.md`, within the
epistemic-audit family; the rulings ledger (`docs/RULINGS.md`); and,
when it exists, `docs/SURFACE_CONSTRAINTS.md`, the one-page index of
what a screen may and may not do, which states no rule of its own and
cites the rule behind each row. `docs/TRUTH_ADJUDICATION_DESIGN.md` is
a design document. `docs/TRUTH_SYSTEMS.md` and `docs/DISCIPLINES.md`
are advice, in the non-normative tier below: kept and cited, but not
law.

Subordinate documents' internal amendment idiom (`Amended <date> — the
amendment governs`) remains valid within its tier (Art. 13).

Below the design documents sits the **non-normative tier**, which can
inspire proposals but never license features or settle conflicts:
`docs/FOUNDING_TRANSCRIPT.md` (the founding conversation's verbatim
source prose — its maintained supersession log records which of its
mechanisms were ruled newsroom-only and dropped, 2026-08-02; the
statutes and the recorded decisions govern wherever it disagrees),
`docs/TRUTH_INFRASTRUCTURE.md` (the expansion map), and
`docs/VISION.md` when it exists (aspirational). A capability exists
when a design document under this constitution specifies it, and not
before.

## Article 3 — The two missions and their mutual constraint

The project pursues two missions that constrain each other. The
anti-lies mission: make deception legible and costly by exposure. The
anti-censorship mission: never silence anyone. Neither mission may be
pursued by means that defeat the other.

**The only lawful remedy for a lie is a durable, evidence-bound record
beside it — never its removal.** No feature of this system may delete,
suppress, or coerce the deletion of another party's speech, and no
protocol-level mechanism may render speech invisible to a reader who
has asked to see it. A reader's own filters are the reader's own
business; the constitutional line is that filtering is never done *for*
the reader silently.

The purpose of exposure is correction and restoration, not humiliation.
Exposure artifacts state what the evidence shows and what would
constitute correction; corrections received are published with at least
the prominence of the original finding; and the record must always
leave a legible road back for the corrected — a system with no road
back teaches its subjects never to concede, which destroys the record's
supply.

*Roots: Brandeis, Whitney v. California (1927) — "the remedy to be
applied is more speech, not enforced silence"; Jeremiah 36 — the burned
scroll answered by re-publication, with words added.*

## Article 4 — Universal principles

The following principles, restated here in canonical form, are
project-wide law in every signal family. Sources are credited in the
Concord Schedule (Art. 14).

**4.1 Evidence-bound** *(from P3; TRUTH_ADJUDICATION §5.5a).* No
finding, verdict, reading, or synthesis in any family without a
followable citation of a captured artifact. Nothing evidentiary is
typed by hand; evidence is citation of the captured record.

**4.2 The artifact as published** *(from P4; PHILOSOPHY §9).* Judgment
attaches to the exact published text, content-addressed: the hash is
the identity, the URL is metadata. A stealth edit creates a new
artifact, a new lineage, and a diff that is itself a finding.

**4.3 Symmetry** *(from P5).* One standard for every camp, blind to
valence, identity, and the operator's sympathies. The practical test:
if the record is not periodically uncomfortable for every camp —
including the operator's — the calibration is broken.

**4.4 Disagreement is data** *(from P8; CASE_DOSSIER_DESIGN §2.2).*
Every judgment renders beside its rivals. Variance is the honest
headline; the shape of the disagreement is the finding. Nothing
averages disagreement into false consensus, and no case, entity, or
corpus ever carries a fused score.

**4.5 History is immutable** *(from P9).* Append-only everywhere.
Judgments update by supersession with visible lineage, never by edit or
erasure. This applies to the project's own governance: kills, reversals,
and amendments are recorded, never scrubbed.

**4.6 Under-claim** *(from P11).* Bounded findings; the system states
what it could not determine, and declines to judge what it cannot judge
honestly. Declining is a first-class, honorable output.

**4.7 Asymmetric transparency** *(from P12).* Method, weights, prompt
versions, coverage, and the known-unknowns are published. Every output
is re-derivable by a stranger from public materials, or it does not
ship.

**4.8 Atomization** *(from P2).* The claim is the atomic unit.
Judgment attaches to atoms — specific words, specific propositions —
never to a vibe, a narrative, or a person as such.

## Article 5 — The form of judgment and the license of estimation

**5.1 The spine.** Adopted verbatim from
`TRUTH_ADJUDICATION_DESIGN.md` §1, now project-wide law:

> **Verdicts are descriptive states. Quantities are measurements, never
> estimations. Every number shows its derivation from evidence, or it
> does not appear.**

A judgment may be expressed as a score only when what it measures is
(a) genuinely graduated and (b) either low-stakes enough to tolerate
approximation, or rigorous enough to defend at the stakes in play.

**5.2 The license.** An estimation — a crude, approximate, or
aggregated quantity that is not a reproducible measurement — is lawful
**as an instrument** if and only if it satisfies all five conditions:

1. **Declared.** It is labeled an estimate at every surface where it
   appears — machine-readably in stored and wire form, visibly in
   rendered form. The label travels with the number; a number separated
   from its label may not be rendered.
2. **Derived in the open.** Its method — inputs, assumptions, weights,
   prompt versions — is disclosed with it, at the precision the method
   actually has and no more.
3. **Spread-shown.** Where it summarizes more than one input, it
   presents the distribution, range, or variance, never only a point;
   disagreement among inputs stays individually visible (Art. 4.4). A
   point estimate carries its uncertainty or does not appear.
4. **Stakes-bounded.** Its purpose is heuristic — triage,
   prioritization, synthesis of utility too fuzzy to measure. An
   estimation may never be the operative content of a verdict-family
   artifact, never automatically triggers a consequence, and never
   caps, gates, or overrides another family's output.
5. **Firewall-respecting.** It never fuses signals across the
   never-merge firewall (Art. 6), and the signals beneath it remain
   independently retrievable.

An estimation failing any condition is withheld, and the surface shows
`estimate withheld: <failed condition>` in its place (Art. 3). An
estimation passing all five is not a lesser output to be apologized
for: crude, labeled, method-shown estimates are how finite minds steer,
and refusing them wholesale was itself a form of false precision.

**5.3 Schedule of precedents.** The epistemic audit's 0–100 score with
its family ceiling — knowability for the news modules,
premise-verifiability for the opinion modules (OQ.2, 2026-08-02) — is
a licensed estimation (limited scope, heuristic purpose — the original
§1 holding); the two module families share the axis and are never
averaged together (`docs/NIP_DRAFT.md`, MUST NOT). The moral lens's high/medium/low
confidence is a licensed estimation (MORAL_LENS_JURISDICTION_DESIGN
§5.1, the first application of this test). Hypothesis-map edge counts
and counterfactual dependency counts are measurements, untouched by
this article. The assessment stance (−2..+2) is neither: it is a
declared datum — the assessor's self-reported position, trivially
reproducible from its author — and remains quarantined by Art. 6.

**5.4 What remains forbidden.** A fused single number standing where a
distribution belongs. Any estimation as the operative content of a
kind-30063/30064 artifact. A case-probability as a case's
headline or verdict — the project's answer to Rootclaim-style scoring
remains no *as a conclusion*; a labeled, method-shown, spread-shown
probability instrument rendered beside (never above) the deterministic
record is a separate feature decision that must pass this article.
Cross-family fusion (Art. 6). Hidden weights (Art. 4.7). Consequences
auto-triggered by estimates.

**5.5 Consensus-adjacent mechanisms.** Aggregation across authors is
lawful as spread-shown distributions with roster and coverage
disclosed. Diversity-weighted convergence (bridging) is admissible in
principle as a *measurement of the disagreement structure* — who ruled
what, and whether raters with divergent prior records converge
(`docs/TRUTH_SYSTEMS.md` §3.3 gives advice on its constraints); it may
gate attention, never set a verdict, and stays dormant below a
disclosed minimum-data threshold. Computed *authority* — a consensus
number presented as the network's judgment — remains forbidden.

**5.6 The adjudicability gate.** Values and interpretations are
outside the verdict's jurisdiction: they are not adjudicable as
true/false, and only the observable gap between a value and an action
is. Lifted 2026-09-26 from `TRUTH_ADJUDICATION_DESIGN.md` §3.1 and
`docs/TRUTH_SYSTEMS.md` H-2.

## Article 6 — The never-merge firewall

No number or state in one signal family (Art. 1) may be computed *from*
another family's judgment such that the reader can no longer tell which
family is speaking, and consumers MUST NOT merge them. Side-by-side
composition is always lawful.

## Article 7 — Targets of criticism

Criticism attaches to **behaviors, claims, and artifacts — never to
identities or groups.** The derivation is the reverse-criticism test:
no criticism is worthwhile if it cannot be withstood in reverse. A
criticism of what someone *is* cannot be answered, corrected, or
repented of — it is not criticism but attack. A criticism of what
someone *said or did* can be answered, and the answer becomes part of
the record.

Accordingly: entities accumulate records through their artifacts, and
are never judged for who they are (PHILOSOPHY §0); verdicts attach to
propositions, not persons (TRUTH_ADJUDICATION §5); intent is never
adjudicated — structure, not intent, in every family; living persons
get published-positions-only reconstruction; and good-faith-wrong is
never treated as bad-faith.

An exposure file (PHILOSOPHY §3.3) is disclosure, not criticism.

## Article 8 — Operator accountability

The operator is held to every standard in this document, at the
strictest applicable degree. This article generalizes P10 project-wide
— and draws one boundary the maintainer has fixed: accountability
attaches to the operator's **published record**, never as a gate on
the pursuit of truth. A pre-publication gate heavy enough to matter
would stop meaningful truth-seeking and become self-censorship
infrastructure; a gate light enough not to matter would be theater.
Neither is this system.

*Roots: Matthew 7:1–5 — the plank comes out of the operator's eye
before anyone's speck is touched. Stated as the standard's derivation
and its order of severity, not as a confessional requirement and not
as a gate.*

1. **Disclosure.** The operator maintains a dated record of conflicts,
   memberships, priors, and history with named subjects, and
   disclosures from it accompany operator-authored judgments about
   filed subjects. Disclosure attaches to the publish; it never blocks
   one.
2. **Corrections at operator grade.** The operator's corrections
   receive at least the prominence of the original claim — the
   strictest correction standard in the system is the one the operator
   bears.
3. **No special cases in code.** No code path may condition on the
   operator's identity. The operator's key never appears in source.
   Guard-tested (Art. 12).
4. **Severity order.** Where any standard in this document admits
   degrees, it binds the operator at the strictest degree. Ties resolve
   against the operator.
5. **Same instruments, on the record.** The operator's published
   corpus is subject to the same audits, forensic passes, disputes, and
   verdicts as anyone's — run by anyone, on the operator's artifacts as
   published, with the results as visible as any other subject's.
   Self-scrutiny is exercised *on the record*, not demanded *before*
   it.
6. **Self-examination by instrument, not gate.** The designated
   direction for identifying the operator's own hypocrisies is the
   moral lens applied to the operator's own corpus — reading one's
   record under the jurisdictions one claims (the Phase 16 lineage),
   plus the words-vs-deeds machinery every subject faces. Any
   operator-facing safeguard (tone advisories, disclosure prompts,
   self-audit reminders) is advisory, never blocking, with declines
   recorded: a safeguard that blocks becomes a censor; a safeguard that
   records becomes a conscience.

## Article 9 — Discipline standards

The project's judgment surfaces answer to per-discipline **standards
derived from first principles** — the method that produced
`docs/PHILOSOPHY.md`: ask how the best practitioner of the discipline,
across all time, actually worked (the idealized-practitioner question
is elicitation scaffolding, never the deliverable); extract what must
be true for the practice to reliably produce trustworthy output;
codify it as numbered, checkable standards with red lines and decision
heuristics; and machine-enforce what can be enforced.
`docs/DISCIPLINES.md` indexes these derivations as advice. Constraints
on any discipline standard:

- **Derived, not decreed.** Every standard shows the first principles
  it follows from; a rule that cannot state its derivation is a
  preference, not a standard.
- **Form of judgment obeys Art. 5 and Art. 6.** Each discipline's
  outputs take the form its subject matter honestly bears, and never
  fuse across the firewall.
- **Failure modes named.** Every discipline's characteristic failure
  is stated beside its standards, with the countervailing standard
  that checks it. No discipline exempts itself or its practitioners.
- **Perspectives stay named.** Where a surface reconstructs how a
  perspective would read something, the perspective is a named
  jurisdiction with a cited corpus, speaking on its own authority,
  never the tool's voice — and its output is never a verdict (the
  Phase-16 pattern; living persons get published-positions-only).

## Article 10 — The wire covenant

The project's obligations to strangers consuming its events:

- Every published event is third-party verifiable — signed and
  content-addressed — with no trust in the operator required. The
  system's claims must remain checkable if its operators disappear or
  defect.
- Tolerant read, strict write. Wire-format changes are called out
  explicitly in every PR that makes them.
- Kind numbers are never reused after retirement, and reservations are
  honored. The [kind registry](../wire/kinds.json) supplies this
  schedule and the [protocol index](NIP_DRAFT.md). Changes to the
  schedule follow Art. 13, including changes made through the registry.

<!-- BEGIN wire-schedule (npm run docs:wire) -->
| Kind | Record | Status | Scope |
|---|---|---|---|
| [1](NIP_DRAFT.md#kind-1) | MentionNote | gated by `entityCorpusPublishing` | Optional researcher-signed article note |
| [3](NIP_DRAFT.md#kind-3) | ContactList | gated by `followListPublishing` | Opt-in mirror of global follows |
| [5](NIP_DRAFT.md#kind-5) | DeletionRequest | active | Best-effort removal of the signer’s own entity-sync records |
| [1985](NIP_DRAFT.md#kind-1985) | Label | active | Assessment, forensic and verdict mirrors, review requests and attributed identity links |
| [10002](NIP_DRAFT.md#kind-10002) | RelayList | active | Preferred relays |
| [10063](NIP_DRAFT.md#kind-10063) | BlossomServerList | active | Public media servers |
| [22242](NIP_DRAFT.md#kind-22242) | RelayAuth | active | NIP-42 relay handshake only |
| [24242](NIP_DRAFT.md#kind-24242) | BlossomAuth | active | Blossom HTTP authorization only |
| [30023](NIP_DRAFT.md#kind-30023) | Article | active | Captured articles, case briefs and entity pages |
| [30040](NIP_DRAFT.md#kind-30040) | Claim | active | Source-anchored claim |
| [30041](NIP_DRAFT.md#kind-30041) | Comment | active | Captured platform comment |
| [30054](NIP_DRAFT.md#kind-30054) | Assessment | gated by `assessmentPublishing` | Personal assessment |
| [30055](NIP_DRAFT.md#kind-30055) | ClaimRelationship | gated by `assessmentPublishing` | Cross-claim relationships and dependencies |
| [30056](NIP_DRAFT.md#kind-30056) | AuditModuleResult | gated by `epistemicAuditing` | Epistemic audit module |
| [30057](NIP_DRAFT.md#kind-30057) | AggregateAudit | gated by `epistemicAuditing` | Whole-article audit |
| [30058](NIP_DRAFT.md#kind-30058) | PredictionEntry | gated by `epistemicAuditing` | Prediction ledger entry |
| [30059](NIP_DRAFT.md#kind-30059) | PredictionResolution | gated by `epistemicAuditing` | Prediction outcome |
| [30062](NIP_DRAFT.md#kind-30062) | BehavioralFinding | gated by `forensicPublishing` | Evidence-anchored forensic finding |
| [30063](NIP_DRAFT.md#kind-30063) | AdjudicatedVerdict | gated by `truthAdjudicationPublishing` | Verdict on a proposition |
| [30064](NIP_DRAFT.md#kind-30064) | IntegrityFinding | gated by `truthAdjudicationPublishing` | Documented words and actions |
| [30068](NIP_DRAFT.md#kind-30068) | CaseBrief | active | Structured case brief |
| [30070](NIP_DRAFT.md#kind-30070) | ExtractionAnalysis | gated by `extractionAnalysisPublishing` | User-signed whole-unit disclosure |
| [30071](NIP_DRAFT.md#kind-30071) | EntityRecord | active | Primary-signed addressable entity record, including on single-pubkey private relays |
| [30072](NIP_DRAFT.md#kind-30072) | CapturedQuestion | active | Verbatim question and canonical FAQ form with asker provenance |
| [30073](NIP_DRAFT.md#kind-30073) | AttributedQuote | active | Verbatim quote with speaker and cited-by provenance |
| [30078](NIP_DRAFT.md#kind-30078) | ApplicationData | active | Encrypted entity sync and personal vault |
| [32125](NIP_DRAFT.md#kind-32125) | EntityArticleRelationship | active | Entity and article link |
| [32126](NIP_DRAFT.md#kind-32126) | PlatformAccount | gated by `platformAccountPublishing` | Captured account and optional entity link |
| [0](NIP_DRAFT.md#kind-0) | Profile | retired | Historical entity metadata and creator binding |
| [30069](NIP_DRAFT.md#kind-30069) | OwnedKeys | retired | Historical creator-binding manifest |
| [9803](NIP_DRAFT.md#kind-9803) | HelpfulnessVote | reserved | Phase 9a scaffold, never emitted |
| [30050](NIP_DRAFT.md#kind-30050) | Annotation | reserved | Phase 9a scaffold, never emitted |
| [30051](NIP_DRAFT.md#kind-30051) | FactCheck | reserved | Phase 9a scaffold, never emitted |
| [30052](NIP_DRAFT.md#kind-30052) | Rating | reserved | Phase 9a scaffold, never emitted |
| [30053](NIP_DRAFT.md#kind-30053) | TopicTrust | reserved | Phase 9a scaffold, never emitted |
| [30060](NIP_DRAFT.md#kind-30060) | DossierSnapshot | reserved | Derived audit rollup, no publishing path |
| [30061](NIP_DRAFT.md#kind-30061) | AuditDispute | retired | Historical audit disputes, read-only |
| [30065](NIP_DRAFT.md#kind-30065) | PrecedentCitation | reserved | Precedent, unimplemented |
| [30066](NIP_DRAFT.md#kind-30066) | Lens | reserved | Lens, if ever ratified |
| [30043](NIP_DRAFT.md#kind-30043) | Evidence | retired | Historical evidence, never reuse |
| [30067](NIP_DRAFT.md#kind-30067) | EntityFactSheet | retired | Historical fact sheets, never reuse |
<!-- END wire-schedule -->

Active and gated kinds have a production path. Gated rows identify
the relevant publishing option. The schedule includes authentication
messages because clients sign them, even though they are never posted
as relay records. Kinds read only from other clients follow their own
specifications.

**Reserved vs retired.** The distinction is load-bearing for anyone
implementing against this wire. *Retired* (including 30061) means events
of that kind exist in the wild and a consumer must still be able to
read them; X-Ray keeps its parsers. *Reserved* means the number was
defined but **no event was ever emitted** — there is nothing in the
wild, so a second client needs no read path at all. Kinds 30050–30053
and 9803 were scaffolded in Phase 9a and their builders were retired
unused on 2026-08-09 (ratified; `docs/JOURNAL.md`). They moved from
`active` to `reserved` rather than `retired` because the table
previously over-claimed them: `docs/NIP_DRAFT.md` described a shipping
family that nothing had ever published. Never-reuse applies to both
states — a number that strangers may have scaffolded against does not
come back with a new meaning.

Kind 30060 has a draft builder, parser and signed test vector and remains
reserved. Kind 30061 is retired. People can respond through ordinary
publications, claims and comments.

- Supersession semantics hold on every addressable kind (Art. 4.5).
- Durability is multi-relay redundancy plus the bundled signed-event
  JSON — the relays are the artifact; no central archive is the
  authority.
- Machine suggestions carry model-identity provenance
  (`suggested_by`), permanently.

## Article 11 — Governance

**Merge authority.** The maintainer's explicit, recorded instruction
approves every change to `main` and is the ratifying act for any
normative change. Who presses the merge button is mechanical. Agents
author PRs. The instruction is recorded in the maintainer's own words,
on the PR or in the rulings ledger (`docs/RULINGS.md`), before the
merge. A standing instruction counts only as a ledger row, in the
maintainer's own words, that names the class of change it covers. A
"maintainer merge" (Art. 13, Art. 14) is a merge made on such an
instruction.

**Decision recording.** Every decision that accepts a design, kills a
feature, or resolves an open question is recorded in the monthly
journal files (`docs/journal/YYYY-MM.md`) with date and rationale. A
maintainer ruling is also a row in the rulings ledger that quotes the
maintainer's own words; journal entries cite its ruling ID instead of
restating it. Agent–maintainer disagreement is recorded, not silently
resolved — disagreement is data internally too (Art. 4.4 applied to
governance).

**Kill-and-revisit.** A kill is recorded with rationale and left
git-recoverable. A killed plan is not frozen doctrine: every inherited
decision may be re-argued on merits (the 2026-07-08 precedent,
JOURNAL). Only an explicit red line requires a Tier-1 amendment to
reverse.

**The JOURNAL discipline** is Art. 4.5 applied to the project itself:
the append-only history of how the rules were made, kept with the same
care as the records the rules govern.

## Article 12 — Red lines and enforcement

The system must never:

1. Delete, suppress, or coerce the deletion of another party's speech,
   or silently filter speech for a reader who asked to see it (Art. 3).
2. Average away disagreement into false consensus, or let a fused
   number stand where a distribution belongs (Art. 4.4).
3. Launder an estimation into a verdict — any estimation as the
   operative content of a verdict-family artifact (Art. 5).
4. Fuse signals across the never-merge firewall (Art. 6).
5. Attach criticism to an identity or group, or adjudicate intent
   (Art. 7).
6. Exempt the operator from any standard, in code or in practice
   (Art. 8).
7. Erase, overwrite, or silently mutate published history (Art. 4.5).
8. Apply different standards by political valence, or tune any method
   toward a desired outcome for any target (Art. 4.3).
9. Claim or imply verification that was not performed (Art. 4.6).
10. Hide method — weights, versions, prompts, coverage, or the
    known-unknowns log (Art. 4.7).

The enforcement formula, adopted verbatim from PHILOSOPHY §10: a
proposed feature that requires crossing a red line **is not a feature;
it is a different, worse system.**

Machine enforcement: the normative documents are guard-tested
(`tests/constitution-guards.test.mjs`, and each family's own guards). A
PR that breaks a constitutional guard is, by definition, either a bug
or an unratified amendment; CI treats both the same way. Guards follow
the house idiom: a positive sanity assertion proving the scanner sees,
then the negative assertion that enforces.

## Article 13 — Amendment

Three tiers:

- **Tier 1 — constitutional.** Articles of this document, and red
  lines anywhere in the corpus. Requires: a version bump, a dated entry
  in the Amendment log, a written rationale, **an explicit statement of
  the failure mode the change accepts** (for any removal or weakening
  of a norm), a JOURNAL entry, and a maintainer merge. Silent edits are
  void (Art. 4.5).
- **Tier 2 — prescriptive.** Normative sections of organic statutes
  and design documents. Amended through each document's own
  established organ — `PHILOSOPHY.md`'s §13 logged amendments; the
  inline idiom (`Amended <date> … the amendment governs`) in design
  documents — with the failure-mode statement required when weakening
  a norm.
- **Tier 3 — implementation.** Deterministic implementation details:
  ordinary PR under Art. 2. No ceremony.

## Article 14 — Ratification and the Concord Schedule

This constitution is ratified by maintainer merge to `main`; the merge
commit is the ratification signature. All pre-existing documents
continue in force except at the concord points enumerated here.

**Concord Schedule** — the article-to-source map, machine-checked by
the guards:

| Provision | Source | Concord |
|---|---|---|
| Art. 4.1–4.8 | PHILOSOPHY.md P3, P4/§9, P5, P8, P9, P11, P12, P2 | P-headings pinned |
| Art. 4.4 | CASE_DOSSIER_DESIGN.md §2 "No case-level score, ever" | text pinned |
| Art. 5.1 | TRUTH_ADJUDICATION_DESIGN.md §1 (the spine, quoted verbatim) | two-sided quote pin |
| Art. 5.3 | MORAL_LENS_JURISDICTION_DESIGN.md §5.1 | heading pinned |
| Art. 6 | EPISTEMIC_AUDIT_DESIGN.md firewall | not pinned (amended 2026-09-26) |
| Art. 12 | PHILOSOPHY.md §10 (enforcement formula, quoted verbatim) | not pinned (amended 2026-09-26) |
| Organic statute | PHILOSOPHY.md v1.2.0 (audit family) | version + concord sentence pinned |
| Design document | TRUTH_ADJUDICATION_DESIGN.md §1/§5 | not a statute (amended 2026-09-26) |
| Advice | docs/DISCIPLINES.md (Art. 9) | advice, not a statute (amended 2026-09-26) |
| Advice | docs/TRUTH_SYSTEMS.md (Preamble, Art. 5.5) | advice, not a statute (amended 2026-09-26) |

Concord points enacted with this document's ratification:

1. `docs/PHILOSOPHY.md` is amended (its own §13, to v1.2.0 — the
   concord composes with its 2026-08-02 v1.1.0 narrowings, which
   stand) from "the constitution of the X-Ray Epistemic Auditor" to
   the organic statute of the audit family under this document. No
   principle or red line is altered; P-numbering is canonical
   project-wide.
2. The breadth of the 2026-07-03 aggregation kill is superseded per
   Art. 5, under the kill-and-revisit rule (Art. 11); the kill's entry
   remains visible, and its two operative same-day decisions stand as
   ordinary history.
3. `docs/TRUTH_ADJUDICATION_DESIGN.md` gains a status line recording
   its role as an organic statute; its non-derivation header stands.

---

## Amendment log

Amendments follow Art. 13, Tier 1. Silent edits are void.

**v1.0.0 — 2026-07-22.** Initial ratification. Fourteen articles:
definitions; supremacy and the organic statutes; the two missions'
mutual constraint; eight universal principles; the form of judgment and
the license of estimation (enacting the aggregation reopening); the
never-merge firewall; targets of criticism; operator accountability;
discipline standards; the wire covenant; governance; red lines and
enforcement; three-tier amendment; ratification and the Concord
Schedule. Register: universal operative text, roots credited by name
(maintainer decision, 2026-07-22). Revised pre-ratification on
maintainer review (2026-07-22): Art. 8 carries no publication gates —
accountability attaches to the published record, with the moral lens
designated as the self-examination instrument; Art. 9 charters
discipline standards derived from first principles, not a college of
personas — the idealized-practitioner question is elicitation
scaffolding, never the deliverable. Failure modes accepted and named:
Art. 5 accepts that licensed estimates can be misread as authority
despite labels (mitigated by the five conditions and Art. 6); Art. 2
accepts that audit-family law can be overridden by a document written
later than it (mitigated by verbatim adoption of its universal
principles and the two-sided guard pins); Art. 8 accepts that a
gateless standard depends on the record catching the operator after
the fact rather than stopping them before it (mitigated by obligations
2 and 5 — corrections at operator grade, same instruments on the
record). Reconciled 2026-08-02, pre-ratification and still v1.0.0,
against the main that had moved since drafting (the
founding-transcript vendoring, the PHILOSOPHY v1.1.0 narrowings, the
opinion module family, MA.6's kind 30070): the PHILOSOPHY concord
renumbered to v1.2.0 (its v1.1.0 was taken by the same-day
narrowings, which stand); Art. 10 gains the kind-30070 row; Art. 5.3
restates the audit-score precedent two-family (knowability /
premise-verifiability ceilings, shared axis, never averaged); Art. 2
names the non-normative tier (`FOUNDING_TRANSCRIPT.md` and its
supersession log, `TRUTH_INFRASTRUCTURE.md`); Art. 13 Tier 2 names
the statutes' own amendment organs. No article's operative content
changed in reconciliation. Ratified by maintainer merge (Art. 14).

**v1.1.0 — 2026-09-26.** First amendment. On 2026-09-26 the maintainer
answered the six decisions of the governance reconciliation
(`docs/RESET_PLAN.md` §4.3, D1–D6), each with its default option, and
D6's lens question with "Yes: allow a lasting cache". Each answer is a
row of `docs/RULINGS.md` (R-018 to R-025; R-018 to R-023 quote the
maintainer's own words); that ruling is the rationale for each change
below. One PR carries every edit. For each weakening, the paragraph
names the failure mode it accepts.

D1, the never-merge rule (R-018). Art. 6 keeps its core sentence, plus
"Side-by-side composition is always lawful." Its word arm becomes naming
guidance ("verdict" stays the name of the truth kind); the lens's own
list stays in `MORAL_LENS_JURISDICTION_DESIGN.md` §5.2 as guidance. Its
wire arm leaves Art. 6: Art. 10 already holds never-reuse, and its 30066
row now reads "reserved — lens, if ever ratified". Red line 4 keeps its
words and now reaches only the core sentence. The visual rule becomes
one guidance line in `EPISTEMIC_AUDIT_DESIGN.md` display rule 6: scores
and stances never share a color scale. The Concord Schedule's Art. 6 row
matches. Failure modes accepted: a reader may see a stance and a score
on one surface and confuse them (mitigated by per-family cards and the
color-scale line); guidance can be ignored where law could not, so a
screen could call a non-truth judgment a "ruling" or "verdict", and a
word that lands in a published event cannot be recalled; the export-name
guard (C2) is deleted, and the `isLicensedEstimate()` check named as its
replacement checks an estimate's shape, not cross-family computation; a
later amendment can assign 30066 to the lens, and a lens reading
published under it could not be recalled.

D2, which summary numbers X-Ray may show (R-019). Art. 1 defines
"fused". Art. 4.4, Art. 5.4's first sentence and red line 2 now reach
only fused numbers. Art. 5.2's five conditions stay the license; an
estimation that fails one is withheld with a visible note,
`estimate withheld: <failed condition>` (Art. 3), where before it did
not appear. Art. 5.4's case-headline sentence loses the word "fused",
so the definition does not narrow that ban. R-019 names the first
licensed instruments. Failure modes accepted: a labeled, spread-shown
instrument beside the record can still be read as the verdict by a
hurried reader (mitigated by the five conditions and by never
rendering it above the record); a case number, the evidence balance,
is named before anyone has said what it measures (mitigated by a short
design before any code).

D3, the two rules that protect people (R-020). Both rules are kept:
X-Ray never rules a value or an interpretation true or false, and it
never puts an automatic label on a person. Art. 7 gains one sentence:
an exposure file (PHILOSOPHY §3.3) is disclosure, not criticism.
`docs/TRUTH_SYSTEMS.md` H-2 loses the word "permanently"; the rest of
H-2 stands. It is logged here as well as in that document's own log,
because the Preamble cites H-1–H-7. Failure modes accepted: the Art. 7
sentence narrows what red line 5 reaches, and "disclosure" could
become cover for listing identity facts about a living person; the
adjudicability gate could later be softened by ordinary amendment
instead of being blocked by the word.

D4, which written rules overrule the working product (R-021). Below
this document, Art. 2's doc-governs-code rule now covers only wire
formats, stored-data shapes and security; elsewhere a conflict between
behavior and a document is a recorded question for the maintainer, not
an automatic win for the document. Art. 1's rank sentence and Art. 13's
Tier-3 line match; Art. 2's capability sentence is unchanged. Art. 9
and the Concord Schedule make `docs/DISCIPLINES.md` advice; its
prompt-header check stays, as a lint. DISCIPLINES §15 standard 3 is
reversed and TRUTH_SYSTEMS H-7 gains a scope line, each logged in its
own document. Failure modes accepted: a design document can fall behind
the product without forcing a fix (mitigated by the recorded-question
rule); a standard written only in DISCIPLINES stops binding anywhere,
for example its §7 standard 3 and §11 standard 5; a case brief can cite
a grounded quote nobody read, and grounding checks only that the quote
exists, not that the model's paraphrase is fair; an onboarding screen
could be tuned to win sign-ups rather than understanding.

D5, how decisions are recorded and ratified (R-022). Art. 11: the
maintainer's explicit, recorded instruction approves every change to
`main` and is the ratifying act; who presses the merge button is
mechanical; the instruction is recorded in the maintainer's own words,
on the PR or in the rulings ledger, before the merge; a standing
instruction counts only as a ledger row that names its class; and
"maintainer merge" is defined once, in Art. 11, so Art. 13 and Art. 14
keep their words. Decisions are recorded in the monthly journal files,
and maintainer rulings also as ledger rows. Failure modes accepted: an
agent could misread a maintainer message as a ruling or an instruction
(mitigated by the requirement that the record quotes the maintainer's
own words); a change inside a class that a standing instruction names
can merge without anyone reading it (mitigated only by the row naming
that class in the maintainer's own words).

D6, which documents bind (R-023). Art. 2 now says four documents
bind: this document; `docs/PHILOSOPHY.md`, within the audit family; the
rulings ledger; and, once it exists, a one-page index of what a screen
may and may not do, which states no rule of its own.
`docs/TRUTH_SYSTEMS.md` and `docs/DISCIPLINES.md` become advice, in the
non-normative tier. First, the gate that values and interpretations
are not adjudicable as true/false is lifted into this document as
Art. 5.6; Art. 5.5 keeps its bridging line, and only its pointer to
TRUTH_SYSTEMS §3.3 changes. The Preamble and the Concord Schedule
match. `TRUTH_ADJUDICATION_DESIGN.md` §1 and §5 stop being an organic
statute; their red lines stay law where this document states them
(Art. 5.4, Art. 5.6, Art. 7, Art. 12). Failure modes accepted: a
guidance document can be ignored where a statute could not (mitigated
by keeping the gate and the bridging line in this document); the
honest-limits clauses H-1 and H-3–H-7 become advice; so do the bridging
constraints Art. 5 does not repeat — roster-scoped or history-costly
inputs only (the defence against fake-account flooding) and
publication as a signed, disputable measurement; a truth-family rule
written only in TRUTH_ADJUDICATION stops binding code outside wire
formats, stored data and security.

Guards (`docs/RESET_PLAN.md` §7 R1, with D1 and D2 taken; C19 of the
2026-09-05 governance audit). The guards that pinned the Art. 5.2
condition labels, "refusing them wholesale" and the enforcement formula
word for word are deleted, so the Concord Schedule's Art. 12 row reads
"not pinned". Failure mode accepted: rewording one of those clauses no
longer fails a test.

Ratified by maintainer merge, under Art. 11 and Art. 14 as v1.0.0 wrote
them: the amended Art. 11 does not ratify its own adoption.

**v1.2.0 — 2026-12-28.** Art. 10 now distinguishes production
publishing, authentication, reserved drafts and retired formats.
The former table omitted mention notes (1), deletion requests (5),
Blossom server lists (10063) and authentication (22242 and 24242).
It also counted two draft-only audit kinds (30060 and 30061) as live.
That led implementers to expect events X-Ray cannot publish. A single
registry now drives the schedule, the protocol index and checks against
production builders and test vectors.

Failure mode accepted for the correction to 30060 and 30061 —
a client following this schedule may omit their read paths and miss
experimental records produced elsewhere. X-Ray retains its readers and
test vectors. Neither number can be repurposed. No publishing authority
or exception to the never-reuse rule is granted.

**v1.3.0 — 2026-12-30.** Art. 10 opens the 30061 reservation for its
original purpose. Any reader should be able to answer a specific
finding beside the signed record (Art. 3, Art. 7 and PHILOSOPHY §7).
The extension gates individual publication on `epistemicAuditing` and
public sharing. A filer identifies the finding, provides evidence and
signs the challenge. Filer statuses are `open` and `withdrawn` only.
Adjudication remains separate.

Failure mode accepted — a signed objection can still mislead or
harass. Relays can omit challenges, keep public copies or show different
versions. One address per signer and target means relays may discard
earlier filings. Amendments and withdrawals reference the earlier
signed event (Art. 4.5). A reference cannot guarantee its retrieval.
Readers retain their own filters and see attribution.

**v1.4.0 — 2027-01-01.** Art. 10 retires kind 30061. Ordinary articles,
claims and comments let anyone answer a published finding. A separate
filing process duplicates those tools. Existing signatures remain valid
and the kind number cannot be reused.

Accepted tradeoff — readers may need to follow citations to find a
response. X-Ray no longer files, amends or withdraws dedicated disputes.
Copies that were already published may remain on relays.

---

## Credo

Truth is not a weapon the strong may aim; it is the ground the weak may
stand on. This system wins nothing by silencing, everything by
recording. An outsider with full transparency, modest claims, and a
published method beats an insider with privileged access and unstated
priors — over the body of work, on every timescale that matters. The
constitution's promise is narrower than its ambition and stronger for
it: within these forms, a lie must expose its evidence to be
well-formed at all; outside them, it is visibly formless; and in either
case, the liar signs.
