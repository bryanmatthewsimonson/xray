# Audit runs and prediction ledgers

`draft` `optional` · Tier 3 · [Status and shared rules](README.md)

Compare runs over a known artifact or track how predictions turned out.
A reader can index a run using its hash without adopting any assessment,
publisher's model, aggregation algorithm or other proposal's writer.

Verify [NIP-01](https://github.com/nostr-protocol/nips/blob/master/01.md)
signatures and replacement rules. Use [the shared hash notation](README.md#shared-conventions).
`X` is the full lowercase SHA-256 of the [normalized Markdown body](web-evidence.md#30023--captures-and-responses).
For a URL-based record preserve `r` and independent `i`/`k` discovery tags.
Different text at the same URL must not inherit an audit.

## Read by artifact, then by reference

Replace the placeholders with a verified hash or complete prediction address.

```json
["REQ","runs",{"kinds":[30056,30057,30058],"#x":["<X>"]}]
```

```json
["REQ","resolutions",{"kinds":[30059],"#a":["30058:<signer>:<d>"]}]
```

Use `["auditor",kind,id]` on each record. Kinds are `human`, `model`,
`pipeline` and `consensus`. Human IDs are public keys with a corresponding
`p` tagged `auditor`. Keep `auditor-constituent` details if present. Display
the Nostr signer separately from any attributed auditor. A pipeline's name
or signature cannot validate a score.

## 30056 · Module result

Required inputs to the address are `x`, the module name in the JSON body,
`module-version` and the literal `run-at` timestamp. Set `d=mod:` followed
by `H(X|module|module-version|run-at)`. Mirror the module name in `t`.
Topic tags can occur before or after it. Check agreement with the body.
An optional `a` identifies the article. Use ISO 8601 timestamps and preserve
their original spelling when checking an address.

Content is a JSON object with module name, version, findings and available
evidence quotes. Keep the quoted passage and confidence notes. Numeric
`score` uses 0–100 and `confidence` uses 0–1 when present. Absence and
zero are different. Preserve unknown module data without inventing a
meaning for it. Cite the exact module and version for comparisons.

[Signed module result](../../tests/fixtures/wire/30056-module-result.json)

## 30057 · Aggregate run

Use `d=agg:` followed by `H(X|auditor-id|run-at)` with the third element
of the `auditor` tag as the ID. Include `x`, `run-at` and the auditor.
A repeated `a` points to a module result with the module name in position
four. An `e` with the same role can pin that version. Recheck the module's
hash. Mark missing or mismatched components explicitly.

Keep `raw-score`, `ceiling`, `ceiling-source`, `score` and optional
`confidence` separate. The final score must not exceed either the ceiling
or the raw score. Preserve the JSON body's `module_contributions`,
`knowability_notes`, strengths, concerns and any model-estimated ceiling.
Do not average across signers, auditors or standards. Distinct run times
produce distinct addresses. A newer run may cite a prior event using
`e` with role `supersedes`. Never infer that missing history was retracted.

[Signed aggregate](../../tests/fixtures/wire/30057-aggregate-audit.json)

## 30058 · Prediction entry

Keep the stated prediction alone in `content`. Set `d=pred:` followed
by `H(X|norm(content))`. Time of extraction stays out of this key so a
repeat extraction can keep the original address. Retain `x`, the source
and auditor. Preserve the following information as supplied.

| Tag | Interpretation |
| --- | --- |
| `prediction-type` | `explicit`, `implicit`, `conditional`, `negative` or `counterfactual` |
| `hedge` | `confident`, `hedged` or `speculative` |
| `attribution` | `article_voice`, `named_source` or `vague_attribution`. Preserve `attributed-name` when present. |
| `horizon` and `horizon-iso` | Original time window and its optional normalized representation |
| `tractability` | `publicly_resolvable`, `requires_private_info` or `ambiguous` |
| `quote` and `criteria` | Original words and the test for resolution |

Do not silently attribute a quoted forecast to the journalist. Missing
criteria or private evidence may make a prediction unresolvable.

[Signed prediction](../../tests/fixtures/wire/30058-prediction-entry.json)

## 30059 · Prediction resolution

Provide `["a",P,"","prediction"]` for the exact prediction address `P`.
Set `d=res:` followed by `H(P)`. Keep `outcome` (`true`, `false`,
`partial` or `unresolvable`), `resolved-at`, auditor and the explanation
in content. Check the prediction's hash against any supplied `x`.
Preserve confidence separately from the outcome.

Require one or more `["evidence",type,value,description]` tags. Recognized
types are `url`, `nostr_event`, `document_hash` and `quote`. Nostr evidence
may also have its own `a` or `e` reference. Do not confuse an evidence
address with the role-marked prediction. If the prediction is missing,
show the reference without assigning a result to another forecast.

[Signed resolution](../../tests/fixtures/wire/30059-prediction-resolution.json)

## 30061 · Right of reply

Query `{"kinds":[30061],"#a":["<target address>"]}`. Inspect the `target`
role on `a` since evidence may reference other addresses. Check
`d=dispute:H(target address)`, the human auditor and auditor `p` against
the signer, the contested passage or field, a nonempty summary and typed
evidence. When present, the `target` role on `e` pins the exact event and
`x` binds the article. An older filing without an event ID identifies
only an address. Check the [target type and signed record](../NIP_DRAFT.md#kind-30061)
before attaching the reply. An index entry alone cannot establish a match.

The newest valid replacement per signer and address can amend the filing or
mark it `withdrawn`. Otherwise the only permitted status is `open`.
Keep withdrawn records visible and never treat a filing as adjudication.

[Signed challenge](../../tests/fixtures/wire/30061-audit-dispute.json)

## Privacy and compatibility

Queries by hash can identify a known article. Check local data before asking
a relay. Never automatically fetch evidence URLs or execute embedded content.
Keep prediction outcomes distinct from proposition verdicts and assessments.
Dossier snapshots and precedent citations remain reserved.
