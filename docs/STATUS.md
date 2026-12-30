# X-Ray status

Reviewed 2026-12-30 against X-Ray 0.9.0 (`6f8a88f`, #552) and this
documentation and branding refresh. See the [changelog](../CHANGELOG.md)
for release scope and the [smoke ledger](SMOKE_TEST.md#walk-ledger) for
observed behavior.

## Current build

| Area | What changed | Where to verify |
|---|---|---|
| Archive | One local archive across profiles and cases. Legacy workspaces can be consolidated. The public transfer tool previews pull, push and historical replay. | [Storage inventory](../src/shared/workspace-keys.js), [transfer UI](../src/portal/relay-sync-view.js) |
| Identity and sharing | Setup offers reading or research profiles. New publications use the selected signer. Subject records preserve earlier public references and history. | [Signing and recovery](USER_GUIDE.md#22-signing-identity), [sharing](USER_GUIDE.md#6-publishing) |
| Research Library | Separate reading, claim comparison, investigation and project briefs. My Archive remains the home of imports, retrieval, analysis and reconciliation. | [Library](../src/library/), [browser walk](../tools/smoke/library-walk.mjs) |
| Reader | Word-level change detection, typed dependencies, media archiving, classification, assisted review, quotes and questions. | [Reader](../src/reader/), [guide](USER_GUIDE.md#4-the-reader) |
| Analysis | Claude, OpenAI and Gemini text models, TypeSafe Jev, optional LM Studio, hybrid retrieval, cited synthesis and derived data points and definitions. | [Retrieval](../src/shared/rag/), [job registry](../src/shared/llm-jobs.js) |
| Context | Passage and YouTube notes, Circle Sync and additional opt-in URL discovery. | [Overlay](../src/overlay/), [privacy boundaries](THREAT_MODEL.md) |
| Recovery | Full and shareable exports have different exclusions. Cloud Vault encrypts records to the local primary and can store encrypted source documents on Blossom. | [Backups](../src/shared/backup.js), [Vault](../src/shared/vault-sync.js) |
| Interoperability | Web Lens, Core SDK, conformance tests, graph indexer, read-only MCP and CLI, bridges and desktop workflows ship separately. | [Tools and integrations](../README.md#tools-and-integrations), [modular drafts](nips/README.md) |
| Verification | CI runs all three browser scenarios (`pages`, `library`, `ma6`). The MA.6 advisory period ended in #401. The build produces twelve bundles. | [CI](../.github/workflows/ci.yml), [runner](../tools/smoke/run.mjs), [build](../esbuild.config.mjs) |

## Release readiness

Use the [original nineteen blockers](ROAD_TO_1_0.md) and [September
snapshot](STATUS-2026-09-26.md) for the original evidence and review
dates. The following updates describe the implementation, without making
new release or governance decisions.

- **B1–B4, B6, B18 and B19** were closed at the September review. The
  moral lens remains parked. Version 2 case bundles omit secret keys.
  Keep historical bundles and full backups private.
- **B5, B7 and B8** have progressed. Legacy YouTube header rules are
  disabled and the package guard allows zero known leaks. Store delivery,
  testing the extracted ZIP and a live YouTube transcript check remain
  useful next steps.
- **B9–B11 and B13** have progressed. New installs open Setup with
  Read & Verify selected. Settings links to the guide. Its
  [switch table](USER_GUIDE.md#25-feature-flags) is checked against the
  registry. Custom sharing exposes extraction analysis. Review coordination
  and store-first publication still have no Settings controls.
- **B12, B14 and B15** need live verification. Reader and case briefs
  preview the signer, relays and release scope. Counts for later batches
  can depend on earlier results. The [two-profile test](../web-lens/group-walk.mjs)
  uses a local relay. A [two-person field walk](TWO_RESEARCHER_WALK.md)
  can check attribution, transfers and incomplete results across machines.
- **B16 and B17** need ongoing compatibility checks. Review the
  [production kind schedule](../wire/kinds.json) and [conformance kit](../conformance/README.md)
  as readers evolve. Feed omissions and competing replaceable profile or
  relay-list writes remain worth testing.

See [Contributing](../CONTRIBUTING.md) for branch rules and the
four-open-PR limit.

## Recommended cleanup

These suggestions are in priority order. They do not change defaults.

| Priority | Work and reason | Completion check |
|---|---|---|
| 1 | Verify YouTube transcript capture with the [legacy header rules](../rules/csp-strip.json) disabled. Retire unused rules and permissions if the verification supports it. | Record real captures in both browsers with page policies intact. |
| 2 | Make automatic small-file uploads a separate decision. With archiving enabled, [assets can upload when Reader opens](../src/reader/blossom-flow.js), before the release sheet appears. | Test opening and cancelling a private draft with no unexpected upload or publish. |
| 3 | Extend recovery coverage across profiles and devices. Verify the distinction between full backups, version 2 collaboration bundles, encrypted Vault and public relay replay. | Restore original files and notes, check that keys stay out of shared files, and confirm attribution under different signers. |
| 4 | Run the core browser checks from the extracted release ZIP. The [package guard](../scripts/check-package.mjs) checks file inventory, while browser tests run from source. | Verify page startup, capture, a Library comparison and publication review using the packaged assets. |
| 5 | Separate publish planning and result reporting from [Reader](../src/reader/index.js). Retire manual checks that assume per-entity signing. | Keep signed fixtures stable and cover partial relay confirmations and dependent batches. |
| 6 | Triage web-ext warnings by source and generated bundle. The [browser smoke job](../.github/workflows/ci.yml) also selects Node 20 while other build jobs use 22+. | Document justified exceptions, check new warnings and align the smoke job with the supported runtime. |
