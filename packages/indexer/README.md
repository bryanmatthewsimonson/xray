# X-Ray graph indexer

Run a personal mirror of signed research. A Nostr client can subscribe over
WebSocket. A client that knows the HTTP API can retrieve several graph hops
in one request. The same SQLite database serves both. No Nostr key, browser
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

## Browser discovery

1. Start the example above. Copy the **coverage verification key** printed
   on startup. For a remote mirror, get the public key directly from its
   operator over an independent trusted channel.
2. Build the extension with `npm run build` and load this checkout unpacked.
   Under **Settings → Advanced → In-page & YouTube overlay**, enable
   highlighting and Circle Sync. Leave live URL discovery off.
3. Under **Find research beyond your Circle**, select **Signed download**.
   Use `http://127.0.0.1:7447` and the 64-hex verification key. Save. The
   example reports three covered URLs. If your browser sends an Origin
   header, allow that exact extension origin with `--origin`.
4. Open `https://example.com/story`. The green **?** badge means the
   index may have research. Existing local counts take priority. Right-click
   X-Ray and choose **Review page research**. The normal click still captures.
5. The side panel shows the destination and canonical URL. **Load from
   indexer** sends that URL to this mirror. The worker verifies signatures
   and replays the graph queries locally. Preview an unfamiliar author to
   see their work. **Check everyone** separately queries configured relays.

Run `npm run smoke:coverage` to exercise both modes in a fresh Chromium
profile with a synthetic page and a loopback mirror. No public relay or
external page is needed. Applying the Reader preset resets discovery to Off.
Settings, snapshot and status are local to this installation.

| Mode | What the indexer can observe before an explicit lookup |
| --- | --- |
| Off (default) | No discovery traffic. |
| Signed download | The request for a common snapshot when enabled, at browser startup and hourly. Page membership checks are local. |
| Hash prefix | A four-hex bucket per eligible lookup, IP and timing. A small or distinctive bucket can reveal the page. No minimum anonymity set is guaranteed. |

Both modes honor site mutes, the discovery blocklist and public URL checks.
The worker ignores subframes, stale page messages and incognito tabs. No
prefix query follows an offline miss, failure or expiry. A hint never triggers
a URL request. Coverage can be incomplete, stale or malicious. Treat it as
a prompt to check evidence.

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
The service creates an independent Ed25519 signing key on first use and
stores it in a private table in the SQLite database. Restrict access to
the database, its directory, sidecars and backups, including existing
databases upgraded from #12. The CLI sets a restrictive creation mask.
Only the public key is printed. A new database or a fresh `:memory:`
process has a different key. Reconfirm the pin with the operator after
rotation. This key signs coverage snapshots only.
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

### Coverage endpoints

The browser and mirror use the [same source rules](../../src/shared/context/coverage-url.js).
Apply public HTTPS checks, recover supported mirror originals, normalize
tracking parameters and YouTube aliases with `discoveryUrlKey`, and remove
fragments. Hash the single UTF-8 canonical URL with SHA-256. The index
covers direct URL research, including source snapshots, claims, questions,
quotes and judgments. Synthetic articles, secondary `i` references and
ineligible sources do not seed coverage. Upgrading an existing database
backfills locally. Replacements update the prefix index transactionally.

**`GET /v1/prefix/<4hex>`** takes exactly four lowercase hex characters
and no query parameters. It returns a JSON array ordered by 12-hex prefix.
For example, `/v1/prefix/ab11` for the sample contains

```json
[{"fullHashPrefix12":"ab116c15d8ac","countsByFamily":{"articles":1,"claims":1},"authorCount":1}]
```

The receiver compares all 12 digits locally. Counts are per family and
signers are distinct across families. No URLs, signer IDs, full digests,
event bodies or judgments are returned. Counts are unsigned hints. An
empty bucket returns `[]`. Buckets above 2,048 entries return HTTP 413.

**`GET /v1/filter.gcs`** returns `application/octet-stream`, generated
on demand once per UTC hour per process. The v1 format uses
[Golomb-Rice coding](https://bips.dev/158/) with X-Ray's own framing and
hash mapping. A compatible reader follows these steps.

1. Verify the last 64 bytes as an Ed25519 signature over all preceding
   bytes, including padding, with the pinned raw 32-byte public key.
2. Read ASCII `XRG1`, then unsigned big-endian 32-bit issuance seconds
   and 32-bit URL prefix count `N`. Reject counts over 1,000,000, snapshots
   at least two hours old and timestamps over five minutes in the future.
3. Map each distinct 12-hex prefix `h` to `floor(h × N / 2^37)`. Here
   `h` is the unsigned 48-bit value. Sort, retaining mapped collisions.
   Starting at zero, encode each successive delta as its quotient by
   2,048 in unary (ones followed by a zero) and 11 remainder bits, MSB
   first. Only the last byte may have zero padding. Decode exactly `N`
   entries. Reject trailing data, truncation and values outside `[0, N × 2048)`.
4. A zero-count snapshot matches nothing. Otherwise reduce the lookup
   prefix the same way and binary search the decoded values.

The maximum response is 1,625,076 bytes. Larger indexes return HTTP 413.
An authenticated snapshot proves who signed the set. A mirror can still
omit or invent entries. The extension retains a valid unexpired snapshot
on failed refresh and rechecks cached bytes on worker restart.

### Signed-event HTTP endpoints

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
the extension by default.
