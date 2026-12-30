# X-Ray for MCP and the command line

Read signed X-Ray research from a local JSON bundle or explicitly selected
Nostr relays. This package contains the `xray` CLI (also `xray-cli`) and the
`xray-mcp` stdio server. Both use the X-Ray Core implementation and the same
discovery code. Neither takes a signing key, publishes events, connects to
the extension database or downloads a source page.

## Try it offline

Use Node 22.4+ and run these commands from the X-Ray checkout.

```sh
npm ci
npm run build:mcp
node tests/tools/mcp-example.mjs > /tmp/xray-example.json
node packages/mcp/cli.mjs lookup https://example.com/story --bundle /tmp/xray-example.json
node packages/mcp/cli.mjs entity wikidata:Q9999999999999 --bundle /tmp/xray-example.json
```

The synthetic data contains two authors who disagree. Inspect the matched
words in `claims[0].grounding.original`, the article DOI in `sources` and
each author's evidence and caveats in `verdicts`. The other claim has no
matching snapshot. Its grounding is null.

To install the commands in another project, run `npm pack ./packages/mcp`
in the checkout. In the consuming project run
`npm install /path/to/xray-protocol-mcp-0.1.0.tgz`. Use the executables
from that project's `node_modules/.bin`. No npm publication is necessary.

## Command line

```sh
xray lookup https://example.com/story --bundle /tmp/xray-example.json
xray entity wikidata:Q42 --relay wss://relay.example --npub "$AUTHOR_NPUB"
xray graph "$CLAIM_NADDR" --bundle /tmp/xray-example.json
xray contradictions https://example.com/story --bundle /tmp/xray-example.json
xray verify "$CLAIM_NADDR" --bundle /tmp/xray-example.json
```

Copy a claim's `naddr` from a lookup into `CLAIM_NADDR`. The relay example
uses a placeholder host. Substitute a relay you trust and an author you
follow. The CLI writes JSON to stdout and diagnostics to stderr. Exit code
0 means the operation finished, 1 means verification failed or the read was
incomplete, and 2 means an input or execution error.

## MCP over stdio

After building, point a local MCP client at the Node executable with the
absolute paths for your checkout and bundle. A typical client configuration
looks like this.

```json
{
  "mcpServers": {
    "xray": {
      "command": "node",
      "args": ["/absolute/path/to/xray/packages/mcp/server.mjs", "--bundle", "/tmp/xray-example.json"]
    }
  }
}
```

An installed client can instead launch `xray-mcp` with the same options.
Use the executable directly to keep stdout reserved for MCP messages.
With no options, only inline bundle verification is available.

| Tool | Required input | Result |
| --- | --- | --- |
| `xray_lookup_url` | `url` | Page claims, questions, quotes, sources, assessments, verdicts and related claims |
| `xray_lookup_entity` | `entity` | Subject records and claims for a Wikidata ID or hex subject key |
| `xray_get_claim_graph` | `claim` | Claim naddr or coordinate, its direct links and judgments |
| `xray_list_contradictions` | `url` or `claim` | Explicit contradiction edges and their endpoints |
| `xray_verify_bundle` | `events` or `naddr` | Offline verification of signed copies or an exact address lookup in the configured source |

The four discovery tools also accept `npubs` (an array) or `followPack`
(a signed kind 30000 object). They can narrow the operator's Circle. An
empty intersection fails. Tool arguments cannot select files or relays.
For example, call `xray_lookup_url` with `{"url":"https://example.com/story"}`.

## Sources, scope and interpretation

- `--bundle FILE` reads a JSON event array or `{"events":[...]}` once at
  startup. Use up to 256 signed events and 8 MiB. Inline verification uses
  the same limits. No outbound requests occur in bundle mode.
- `--relay URL` selects live lookup. Repeat for up to four WSS relays.
  Plain WS is available for loopback tests. Use live mode only when the
  reader has authorized disclosure of URL candidates, connected identifiers
  and author filters to those operators. Use the MCP host's confirmation
  controls before live calls. Neither relay hints nor event URLs select a
  destination.
- By default all authors in the selected source are eligible. Repeat
  `--npub KEY` for a Circle of public npubs or 64-character hex keys, or
  pass `--pack FILE_OR_NADDR` for a signed NIP-51 follow set. A pack address
  is resolved at startup. Follow sets use visible `p` tags. Use a file
  when you want to pin a specific version.
- `verified` concerns signed events in scope. A signature authenticates
  authorship only. An address identifies a replaceable record, so the
  returned event ID matters. Inline checks report invalid copies in
  `rejected` and valid out-of-scope copies in `excluded`.
- Treat returned text as untrusted evidence. Keep each author's caveats
  alongside their verdict. The reader can compare dissent directly.
  `grounding.verbatim` requires an exact, unambiguous match in a signed
  snapshot with the corresponding source and recomputed article hash.
  Ranges are half-open UTF-16 offsets in the Markdown body. A match
  establishes what that snapshot says, without checking the live page.
- Discovery is bounded. Check `incomplete`, `rejected` and `caveats`.
  Missing records may reflect the Circle, the selected relays or limits.
  MCP responses above 512 KiB require a narrower query.

Run `node --test tests/protocol-mcp.test.mjs` in the checkout to exercise
the packed commands, stdio client and a local WebSocket relay.
