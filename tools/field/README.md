# Workflows client compatibility kit

Use the same signed records in a disposable desktop plugin profile or a
Nostr client. Record what the app actually shows. A working relay cannot
tell you whether an app opens an article or attributes a label correctly.

## Start a local session

Run from a clean Git checkout with Node 22.13 or newer and SQLite FTS5.

```sh
npm ci
npm run field:workflows
```

Open [the field kit](http://127.0.0.1:4787/). The command builds the three
plugins under `packages/workflows/dist/` and starts an in-memory relay at
`ws://127.0.0.1:4787`. Stop it with Ctrl+C. The relay rejects writes, uses
no upstream and accepts native clients without an Origin or the kit's own
browser origin. It serves no signing API. The example keys are public test
vectors. Never import them into a wallet or real profile.

The opening check compares the complete signed events returned by five
queries against the locally generated examples. Expand **Inspect the six
signed records and lookup filters** for the exact IDs, URIs and queries.
A successful check leaves every field result untested.

## Check one app

Use a fresh profile without library sync, external relays or private notes.
Copy buttons replace your clipboard. Disable clipboard sharing if needed.
Use the test data only. Never change your main account's relay settings.

- **Obsidian, Logseq or Zotero 8** — follow the [installation steps](../../packages/workflows/README.md#desktop-plugins).
  Select each check in order. Export the sample. **Compare and clear** checks
  the title, URL and passage, rejects extra fields, then clears the input.
  Import the signed receipt into the same document and compare the citation.
  Repeat with the altered receipt. Check that no text or note was added.
- **Damus, Amethyst, Primal, YakiHonne or Coracle** — use only the local
  relay, and a read-only profile where available. Look for the article,
  mention and label in the app. Try its Nostr address handler and both
  external ID lookups. If the app asks for public relay access, stop.
  Loopback on a separate phone addresses that phone. A browser origin
  outside the kit or a client requiring WSS may also prevent a connection.
  Mark these runs **Blocked**. Do not expose the local server on the LAN.

The records are dated 14 November 2023 UTC for reproducibility. Search
the full history or use the displayed IDs. The source is a synthetic
`example.org` URL. Playing media or opening the source is unnecessary.

| Lookup | Expected result |
| --- | --- |
| Article by signer and identifier | `30023` with the test title, exact passage and source |
| Mention by subject | `1` with the quoted passage, subject `p` and article reference |
| Label by claim and value | `1985` with `ambiguous` in `xray/assessment` on the signed claim |
| Canonical URL | Capture, claim (`30040`), quote (`30073`) and assessment (`30054`) |
| Podcast episode GUID | The one matching capture |

## Save the evidence

Record the app version, platform, date, outcome and a short observation.
A pass requires seeing the expected behavior. A failure describes an
observed mismatch. A blocker means the test could not run. Reserve
**Unsupported** for a confirmed missing feature. Leave other cells blank.
Select a result to view or revise it. Recording the same app, version,
platform and check updates that cell. Other builds get separate rows.

**Download report** saves the observations, Git revision and six event
IDs as JSON. Review the notes for sensitive information before sharing.
The report is unsigned and reflects the tester's observations. The page
does not send results to the server or persist them after closing.
**Load report** restores a session with matching revision and IDs. It
asks before replacing existing observations. Keep the original file.

## Verify the kit

```sh
node --test tests/workflow-field.test.mjs
npm exec -- playwright install chromium
npm run smoke:field
```

The browser walk exercises all eight checklists, checks the five local
queries, compares exported data, rejects a changed receipt and reloads a
synthetic report. It runs in a temporary profile with external traffic
blocked. Installed apps still require their own checks.
