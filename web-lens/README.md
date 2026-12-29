# X-Ray Web Lens

A read-only viewer for public Nostr research. Visitors need a modern browser. The viewer reads directly from relays and checks each accepted event's ID and BIP-340 signature using the [same verifier as the extension](../src/shared/crypto.js). It needs no extension, account, signing key, indexer or application server.

## Build and serve

From the repository root with Node 22 or later, run

```sh
npm ci
npm run build:lens
python3 -m http.server 8080 --bind 127.0.0.1 --directory web-lens/dist
```

Open [the local home page](http://127.0.0.1:8080/) to try a URL lookup. The basic Python server serves the home page and query strings. For deep links use the routing configuration below or run the offline browser walk.

Deploy **only the contents of `web-lens/dist/`** over HTTPS. Serve the real JS and CSS assets first, then rewrite unknown paths under the mount point to its `index.html` while preserving the browser URL. The build includes a Pages-style `_redirects` and a `404.html` fallback for hosts such as GitHub Pages. A rewrite returns HTTP 200 and is preferable when available. For a project hosted at `https://example.org/xray/`, run

```sh
LENS_PATH=/xray/ npm run build:lens
```

The default mounting path is `/`. The default relay list comes from the enabled readers in [config.js](../src/shared/config.js). To select up to four public read relays at build time, use e.g.

```sh
LENS_RELAYS=wss://relay.damus.io,wss://nos.lol npm run build:lens
```

Choose relays that carry the records you intend to share. The build pins the WebSocket origins in the content security policy. The browser ignores relay hints supplied in links and records. Never put credentials or private relay addresses in the build. The operator serves code that readers must trust. Review the build and use a host you control.

## Addresses

| Path relative to the viewer | Lookup |
| --- | --- |
| `?url=<percent-encoded public HTTPS URL>` | Article or video context, including linked claims, disagreements and a separate audit section |
| `?url=…&npub=<npub>` or `?url=…&pack=<naddr>` | Restrict the source lookup to one author or the pack's public members |
| `a/<naddr>` | Exact kind, signer and identifier for articles (30023), claims (30040), relationships (30055), verdicts (30063), briefs (30068), questions (30072) or quotes (30073) |
| `e/Q42` or `e/<64-hex subject key>` | Attributed entity records and claims about or from the subject |
| `pack/<naddr>` | Public members of a kind 30000 follow set, with a copy action for X-Ray's importer |

Addresses follow [NIP-19](https://github.com/nostr-protocol/nips/blob/master/19.md). An addressable record can change. Inspect the event ID to identify the exact version you read. The viewer chooses the newest matching version returned, breaking timestamp ties by the lowest event ID.

### Recognizing signers

For a source view, the viewer reuses the profiles returned with the source query. Other views can request kind-0 metadata for up to 40 displayed signers from the same configured relays. The record appears first. A missing or malformed profile leaves the abbreviated npub in view. Hover to compare the full keys. The viewer fetches no avatars and sends no separate profile requests for the members of a Follow Pack. **Copy for import** copies their public npubs only.

### Reading snapshots and briefs

The viewer formats the Markdown stored in a signed article snapshot. For a structured case brief it generates Markdown from the signed fields. Where a member article address immediately precedes its hash, numbered citations open that address in the viewer. The address can resolve to a newer snapshot. Compare the cited hash with the article's `x` tag before relying on a specific version.

**View raw Markdown** shows the text used for display. **Inspect signed event** shows the record received from the relay. The viewer bundles `markdown-it` locally, escapes embedded HTML, displays image descriptions without fetching images, and filters external links through the same public HTTPS checks as source lookups.

## Privacy and limits

Opening a link reveals the route and query to the hosting service. The viewer sends the lookup and related public identifiers to its configured relays. No analytics, embedded remote media, automatic source fetches or server-side previews are required. Archived media links are external. The publisher signs the reference. The viewer does not check the bytes of an external file.

The viewer limits each filter to 40 records per relay, the verification budget to 160 candidates per lookup, the Wikidata expansion to ten subject records and pack previews to 200 public keys. Timeouts, unsupported payloads, stale relays and size limits can leave gaps. A signature establishes who signed a record. Check the evidence and the identity of the signer separately.

## Verification

```sh
node --test tests/web-lens.test.mjs
npm run smoke:lens
```

For the full extension-to-viewer test run `npm run smoke:group`. See the [two-researcher walk](../docs/TWO_RESEARCHER_WALK.md).

The browser walk uses Playwright Chromium, the default build configuration, simulated WebSockets and signed fixtures. It opens all four address types at phone width, exercises the 404 fallback, checks invalid signatures and confirms that an unsafe URL sends no request. It checks formatted briefs, inline and standalone snapshots, raw Markdown and inert media. It requires a locally installed Playwright Chromium or an `XR_CHROME` executable. The normal extension build and ZIP remain separate.
