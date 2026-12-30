# Judgments and attributed speech

`draft` `optional` · Tier 2 · [Status and shared rules](README.md)

A reader can display what a particular signer concluded and why, or what
a source reported, without implementing an audit engine. Follow
[NIP-01](https://github.com/nostr-protocol/nips/blob/master/01.md) for
signatures and replacement. Use [the shared hash notation](README.md#shared-conventions).
Where this proposal cites a [claim](web-evidence.md#30040--source-grounded-claim),
`C` means its complete `30040:<signer>:<d>` coordinate. An event ID in
`e` pins one version. Show unresolved references as such.

Query by the entire coordinate, then check the role on each result.
For example, replace the placeholder with a verified claim address.

```json
["REQ","judgments",{"kinds":[30054,30063,30064,1985],"#a":["30040:<signer>:<d>"]}]
```

A `p` reference can name a subject, speaker or target author. It never
makes that person the signer. Keep disagreements side by side, including
standards, provenance (`suggested-by`), evidence on both sides and caveats.
Do not average states or treat a missing response as agreement.

## 30054 · Assessment of a claim

Use `d=assess:` followed by `H(C)`, an `a` for `C`, the claim's `r` and
optional version `e`. Preserve the claim's normalized web `i`/`k` when
available. Content is the rationale. Require one or both of the following.

- `stance` is a decimal integer from `-2` through `2`, from strong
  disagreement through uncertainty (`0`) to strong agreement. Absence
  expresses no stance.
- `["L","xray/assessment"]` plus one or more
  `["l",value,"xray/assessment"]` tags. `label-anchor` and `label-note`
  associate a value with a selector JSON string or explanation.

These labels describe the referenced claim. Preserve this local convention
when mapping to general-purpose label clients.

[Signed assessment](../../tests/fixtures/wire/30054-assessment.json)

## 30062 · Behavioral finding

Identify a `p` with role `subject`, an `r` source and a maneuver using
`L` and `l` in `xray/forensic`. `basis` distinguishes `quoted`,
`paraphrased`, `behavioral-cue` and `structural-inference`. Preserve each
`["maneuver-step",index,quote,selectorJSON,timestamp]` in order.
Use an empty string for an absent selector or timestamp. Content must
include a plausible alternative under its final `### Counter-read` heading.

For each step take the last three fields as strings. Hash the compact UTF-8
JSON array of those triples with SHA-256 to lowercase hex `A`. Use
`d=find:` followed by `H(subject|maneuver|A)`. Display the reported conduct,
source and alternative together. Never infer a diagnosis or intention.

[Signed finding](../../tests/fixtures/wire/30062-forensic-finding.json)

## 30063 · Proposition verdict

**Collision.** [NIP-82](https://github.com/nostr-protocol/nips/blob/master/82.md)
also uses this kind for software releases. Skip release records. Require
`["a",C,"","proposition-claim"]`, `proposition-class` and the namespace
`xray/adjudication` with the verdict in `l`. Use `d=verdict:` followed
by `H(C|proposition-class)`. No `p` tag is allowed. Only `event-fact`,
`state-fact`, `prediction` and `stated-commitment` are adjudicable here.

Include a `standard` of proof, at least one `caveat` and the reasoning in
content. Each `evidence-for` or `evidence-against` carries quote, evidence
tier and optional URL and claim coordinate. An `established-true` verdict
requires supporting evidence, `established-false` requires contrary
evidence, and `contested` requires both. Preserve `unresolved` and
`insufficient-evidence` as distinct outcomes. A later ruling can mark an
`e` pin `supersedes`. Keep the author's stated time precision on `occurred`.

[Signed verdict](../../tests/fixtures/wire/30063-verdict.json)

## 30064 · Word and deed comparison

Include `p` with role `subject`, one `word` and one or more `deed` tags.
Each carries a claim coordinate and class, optionally occurrence time and
precision. Mirror each as an `a` with role `word` or `deed`. Sort each
`deedCoord|deedClass` pair lexically and join the results with commas as
`D`. Use `d=integrity:` followed by `H(wordCoord|wordClass|D)`.

The `xray/adjudication` label compares a stated commitment (`fulfilled`
or `broken`) or stated value (`consistent` or `contradicted`) with actions.
Either allows `unrelated`, `contested` or `insufficient`. Preserve the
standard, evidence, rationale and caveats. Substantive matches require
support and contested comparisons require both sides. A `gap-cause` needs
a documented explanation of a broken or contradicted commitment or value.
Show dated comparisons with their limits. Never publish a person grade.

[Signed comparison](../../tests/fixtures/wire/30064-integrity-finding.json)

## 1985 · Optional mirrors

[NIP-32](https://github.com/nostr-protocol/nips/blob/master/32.md) clients
can discover a label through `#L` and look up the corresponding signed
record. Keep each regular event by ID. Require matching namespaces on
`L` and `l` and the correct target. Do not count a mirror as independent
corroboration. Never mirror `30064` as a label on a person.

| Namespace | Target and example |
| --- | --- |
| `xray/assessment` | [Claim `a` and source `r`](../../tests/fixtures/wire/1985-assessment-mirror.json) |
| `xray/forensic` | [Subject `p` and source `r`](../../tests/fixtures/wire/1985-forensic-mirror.json) |
| `xray/adjudication` | [Proposition claim `a` and source `r`](../../tests/fixtures/wire/1985-verdict-mirror.json) |

## 30072 and 30073 · What was asked or said

These records can stand alone. Use normalized source `r`, web `i`/`k`
and the existing `I`/`K` root tags. The JSON content retains `verbatim`.
An optional `x` pins the body. An `anchor` can identify a passage or time.
Use `H(normalized URL|norm(verbatim))` with the prefix below.

- [Question](../../tests/fixtures/wire/30072-question.json), `question_`.
  Keep `canonical_question` separate from the original. Preserve
  `question-type`, `specificity`, `asker-role`, `answer-status` and any
  named `asked-by` or `directed-to` party. An optional `in_source_answer`
  reports what the source said.
- [Quote](../../tests/fixtures/wire/30073-quote.json), `quote_`.
  Retain `speaker`, intermediary `cited-by`, `attribution-chain`,
  `quote-function` and `verified-primary` status. Display `context_note`
  when present. Never substitute a `normalized_summary` for the words
  quoted or infer primary verification from secondary reporting.

## Privacy and compatibility

Queries disclose whom or what the reader is checking. Prefer local lookup,
obtain consent for relay queries, and never import a judgment as the reader's
own. Unsupported labels, classes or incomplete evidence must remain unresolved.
