# X-Ray graph indexer

Run a personal mirror of signed research. A Nostr client can subscribe over
WebSocket. A client that knows the HTTP API can retrieve several graph hops
in one request. The same SQLite database serves both. No signing key, browser
extension, account or external service is required.

## Try it with two authors who disagree

From the repository root, use Node 22.13 or later with `node:sqlite` and FTS5.
Node 22 may print an experimental SQLite warning.

```sh
npm ci
npm run build:indexer
npm run build:mcp
node tests/tools/mcp-example.mjs > /tmp/xray-example.json
npm run indexer -- --db :memory: --import /tmp/xray-example.json
```

In a second terminal, from the same checkout, try both interfaces.

```sh
curl -fsSG http://127.0.0.1:7447/v1/url-bundle \
  --data-urlencode 'url=https://example.com/story' > /tmp/xray-graph.json
node packages/mcp/cli.mjs lookup https://example.com/story --bundle /tmp/xray-graph.json
node packages/mcp/cli.mjs lookup https://example.com/story --relay ws://127.0.0.1:7447
curl -fsSG http://127.0.0.1:7447/v1/entity-bundle --data-urlencode 'id=wikidata:Q9999999999999'
curl -fsS http://127.0.0.1:7447/v1/claim-similar -H 'Content-Type: application/json' \
  -d '{"text":"Acme Corp","limit":5}'
```

The CLI verifies the returned events. Both lookups should include competing
verdicts. The URL response has seven signed events. The separate follow
set stays in the database. Stop with Ctrl-C. With `:memory:` the data goes
away on exit.

## Run your own mirror

For a [single executable](https://nodejs.org/api/single-executable-applications.html),
use an official Node 26 distribution with SEA support, then run
`npm run build:indexer:binary`. Copy `packages/indexer/dist/xray-indexer`
to a machine with the same OS and architecture. On macOS the build uses
an ad hoc signature. If your Node distribution disables SEA, the normal
build produces `dist/indexer.cjs`, which runs with Node alone.

To build the Linux image from the repository root and keep a named volume,
run the following commands. The container runs as UID 10001. The host port
is bound to loopback.

```sh
docker build -f packages/indexer/Dockerfile -t xray-indexer .
docker run --rm -p 127.0.0.1:7447:7447 -v xray-data:/data \
  -v /tmp/xray-example.json:/example.json:ro \
  xray-indexer --import /example.json
```

| Option | Behavior |
| --- | --- |
| `--host`, `--port` | Default to `127.0.0.1` and `7447`. Inside Docker the entrypoint binds `0.0.0.0`. |
| `--db PATH` | Defaults to `xray-indexer.sqlite` in the working directory. Keep the SQLite WAL and shared memory files together. |
| `--import FILE` | Verify a JSON object with an `events` array before listening. Up to 256 records and 8 MiB. Reports rejected records, keeps valid records. |
| `--upstream URL` | Repeat to subscribe to chosen `wss://` relays. Plain `ws://` is limited to loopback. No credentials, query strings, fragments, redirects, tag hints or implicit destinations. |
| `--publish` | Accept direct NIP-01 writes from reachable peers. No authentication. Writes are local and never forwarded. |
| `--origin ORIGIN` | Repeat for exact browser origins allowed over HTTP and WebSocket. By default requests carrying an Origin header are refused. Native clients can omit it. |

No upstream is configured by default. Each upstream subscription requests
the most recent 256 matching events and follows live arrivals. It reconnects
with backoff. A missed interval can contain more events than the backfill.
Use imports to seed older history. A general relay with many profile updates
can crowd out research. Prefer a dedicated feed for this reference service.

**Privacy and operations.** Every reachable client can read the database.
Origin checks only constrain browsers. Import only data intended for that
audience. The service does not log queries or fetch source pages. A full URL
lookup discloses the URL and any author filter to the operator. Search terms
and entity IDs are also sensitive. Use explicitly chosen servers and avoid
proxy access logs. For shared hosting, use TLS, access controls, connection
and rate limits, storage quotas and backups. Writes and mirrored feeds can
grow the database indefinitely. This reference has no automated pruning,
deletion requests, spam policy, or completeness guarantee.

## Verifiable Indexer API v1

Both interfaces serve the current signed versions. Every arrival is checked
against the event ID and BIP-340 signature, including repeats of a known ID.
The current address is `kind:pubkey:d` for addressable events and `0:pubkey`
for profiles. A newer timestamp wins, then the lexicographically lower ID.
Tags and FTS entries change in the same transaction. Two different authors
can issue opposite verdicts on the same claim.

### HTTP

All successful responses are JSON of the form `{"events":[...]}`.
Each entry has only `id`, `sig`, `pubkey`, `created_at`, `kind`, `tags` and
`content`. All signed values are preserved. Event IDs are unique within a
response. An empty array is a miss. Ordering conveys no authority. Graph
bundles carry no scores, merged identities or computed judgments.

| Request | Inputs and coverage |
| --- | --- |
| `GET /v1/url-bundle?url=…` | A public source accepted by X-Ray's discovery guard. Resolve URL aliases and primary source tags. Gather first-hop events, article-hash results, claim judgments, links and their exact counterpart claims. Include judgments on direct duplicates and the cited claims behind their contradictions. Attach related entity records, platform accounts and available signer and subject profiles. |
| `GET /v1/entity-bundle?id=…` | A subject public key in lowercase hex, or a Core external ID such as `wikidata:Q42`. Resolve signed `30071` and `32126` records, account links, claims, article references and snapshots, then apply the same graph joins. Conflicting Wikidata declarations cannot establish a match. |
| `POST /v1/claim-similar` | JSON body with `text` (1–1024 characters, up to 64 unique terms), optional `limit` (1–50, default 10) and optional `authors`. FTS5 searches literal words in claim content with OR, returning ranked signed `30040` candidates. A hit does not assert equivalence. |

For GET, `authors` is an optional comma-separated list of 1–256 lowercase
64-hex public keys. For POST, supply an array. It restricts **every** lookup,
including counterparts and profiles, by event signer. Omit it for all authors.
An empty or malformed scope fails closed. Encode query values, including
embedded `&` and `#`. Unknown or repeated parameters are rejected.

HTTP 400 indicates invalid input, 403 a rejected origin or host, 404 an
unknown route, 413 a request or graph exceeding bounds, and 500 a lookup
failure. POST bodies are limited to 32 KiB. A graph or any intermediate
lookup exceeding 256 events, 8 MiB or 1,024 join keys fails explicitly.
Narrow the scope or query relays directly. Search has its own result limit.

### WebSocket at `/`

The [NIP-01](https://github.com/nostr-protocol/nips/blob/master/01.md)
interface supports `REQ` with OR filters, history followed by `EOSE`,
live `EVENT` delivery, subscription replacement and `CLOSE`. Direct
`EVENT` yields `OK` including rejections. Unsupported filters yield
`CLOSED`. Filters accept full hex `ids` and `authors`, `kinds`, inclusive
`since` and `until`, exact single-letter `#` tags and `limit` (zero for
live only). A filter returns up to 256 recent events. Aggregate subscription
history uses the same count and byte budget as HTTP. A connection supports
16 subscriptions, each with up to eight filters and 64 KiB of filter data.
Maximum frame size is 1 MiB. Reserve 1 KiB for the event envelope.

Accepted kinds are profiles (0), X-Ray notes (1 with `client=xray`),
1985, 30000, 30023, 30040–30041, 30054–30059, 30062–30064, 30068,
30070–30073 and 32125–32126. Addressable records require one nonempty
`d` tag. Mirroring omits kind 1 to avoid the general short-note stream.
Sync, vault and authorization events are excluded.

### Client responsibilities

Verify each ID and signature locally with [Core](../core/README.md) or
an independent verifier. Reapply author scope and graph membership before
using records. A signature proves authorship, never truth or completeness.
Use independent relays to check for omissions. Core's optional `queryBundle`
adapter falls back to the caller's configured NIP-01 transport on unavailable,
invalid, out-of-scope or empty replies. No discovery service is enabled in
the extension by this package. Prefix and GCS discovery remain separate.
