# <img src="../icons/icon-48.png" width="36" height="36" alt=""> X-Ray documentation

Start with the [user guide](USER_GUIDE.md) for the current source build.
For a packaged release, use the documentation at the corresponding Git tag.
[Release notes](../CHANGELOG.md) explain differences between builds.

## Find a task

| I want to… | Start here |
|---|---|
| Install and save my first source | [Install](../README.md#install) · [First investigation](USER_GUIDE.md#your-first-investigation) |
| Capture a difficult site, PDF, book or transcript | [Platform recipes](CAPTURE_GUIDE.md) · [Transcription routes](USER_GUIDE.md#27-transcription) · [Companion setup and API](../companion/transcriber/README.md) |
| Tag, quote, assess or adjudicate | [Reader](USER_GUIDE.md#4-the-reader) · [Judgment vocabulary](USER_GUIDE.md#5-the-judgment-vocabulary) |
| Compare authors and track open questions | [Research Library](USER_GUIDE.md#research-library) · [Compare claims](USER_GUIDE.md#compare-claims) · [Projects](USER_GUIDE.md#projects) |
| Search and assemble evidence | [Ask / Retrieve](USER_GUIDE.md#ask--retrieve) · [Cases](USER_GUIDE.md#9-cases-the-investigation-workspace) · [Example briefs](../EXAMPLE-case-briefs/) |
| Annotate a passage, video or timestamp | [Overlay and Circle Sync](USER_GUIDE.md#in-page-and-youtube-notes) |
| Work with others | [Network](USER_GUIDE.md#10-the-network-following-other-researchers) · [Case exports](USER_GUIDE.md#96-sharing-a-case) · [Publish](USER_GUIDE.md#6-publishing) · [Right of reply](USER_GUIDE.md#right-of-reply) · [Two-researcher walk](TWO_RESEARCHER_WALK.md) |
| Protect or move data | [Backups](USER_GUIDE.md#26-backups) · [Cloud Vault and public sync](USER_GUIDE.md#sync-and-recovery) · [Blossom](USER_GUIDE.md#archive-media-on-blossom) · [Model privacy](USER_GUIDE.md#24-models-and-data-sharing) |
| Diagnose a problem | [Troubleshooting](USER_GUIDE.md#12-troubleshooting) · [Security reports](../SECURITY.md) |

## Maintain X-Ray

- [Status and cleanup priorities](STATUS.md) records the current implementation
  and open verification questions. [Contributing](../CONTRIBUTING.md)
  covers the build, tests, pull requests and releases.
- [Smoke tests](SMOKE_TEST.md) separate manual checks from observed walks.
  [The journal](JOURNAL.md) indexes decisions and incident history.
- [Tools and integrations](../README.md#tools-and-integrations) covers
  the SDK, conformance vectors, indexer, CLI, MCP, bridges and desktop
  workflows. For a public viewer see [Web Lens](../web-lens/README.md).
- [Modular Nostr drafts](nips/README.md) document individual record families.
  The [protocol draft](NIP_DRAFT.md) describes event formats. Check shipped
  examples in [wire fixtures](../tests/fixtures/wire/) and review the
  [threat model](THREAT_MODEL.md) for data crossing boundaries.
- [Constitution](CONSTITUTION.md), [rulings](RULINGS.md),
  [discipline standards](DISCIPLINES.md) and [audit philosophy](PHILOSOPHY.md)
  document governance. The [engineering handbook](discipline-standards.html)
  opens locally in a browser. The [vision](VISION.md) describes direction.
- [Agent guidance](../CLAUDE.md) links implementation conventions and
  [issue tracking](agents/issue-tracker.md).

## Read historical records in context

The [migration roadmap](ROADMAP.md), [readiness audit](ROAD_TO_1_0.md),
[reset plan](RESET_PLAN.md), dated reviews, kickoffs, designs, product
briefs and implementation plans describe decisions or proposals at the
time they were written. For example, [case-bound workspaces](CASE_BOUND_WORKSPACES_KICKOFF.md)
were retired. Use the guide for current controls and the status page for
remaining work. The [Epistack materials](epistack/README.md) and
[auditor prototype](auditor-prototype/README.md) have their own scope.
