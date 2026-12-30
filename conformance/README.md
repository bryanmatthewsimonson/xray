# X-Ray protocol conformance v1

Use the [JSON vectors](v1/) to check an independent client against
[X-Ray Core](../packages/core/README.md). The cases run offline with public
test data. They need no accounts, signing keys, browser or relays.

## Try it

From the repository root, run the full SDK check and the independent Python
checks with Node 22+ and Python 3.9+.

```sh
npm ci
npm run test:conformance
```

To see a small port in action, run the [hash client](hash_client.py) with
Python alone. This checks just the two named operations.

```sh
python3 conformance/run.py --only canonicalArticleHash --only articleDTag -- python3 conformance/hash_client.py
```

## Test a client in another language

Copy `v1/` into your own tests or use `run.py` beside it. Each file contains
`version`, one `operation` and a nonempty `cases` array. Call the named
operation with each case's positional `args` and compare the result to
`expected`. The files are self-contained, including signed events.

To use the runner, replace `./my-adapter` with your program and any arguments.

```sh
python3 conformance/run.py -- ./my-adapter
```

The runner starts one process. Read one UTF-8 JSON array from standard input
through EOF. For example, one request looks like this.

```json
[{"id":"d.story","operation":"articleDTag","args":["https://example.com/story"]}]
```

Write one JSON array to standard output and any logs to standard error.

```json
[{"id":"d.story","result":"ab116c15d8ac8b52"}]
```

Return every requested ID exactly once, in any order. Object key order and
JSON formatting are immaterial. Strings, array order, numeric values and
types must agree. A null result needs an explicit `"result": null`.
The runner exits nonzero for a mismatch, missing or duplicate ID, invalid
output, client error or timeout (60 seconds). Use repeated `--only` flags
before `--` to report a partial run. The [SDK adapter](../tools/conformance-client.mjs)
illustrates the complete interface.

## What to compare

| Operation | Inputs | Expected result |
| --- | --- | --- |
| [canonicalizeUrl](v1/url-canonicalization.json) | URL | Serialized normalized URL, including tracking and fragment rules |
| [canonicalUrlCandidates](v1/url-candidates.json) | URL | Ordered, deduplicated candidates with the preferred identity first |
| [recoverOriginalUrl](v1/mirror-recovery.json) | Mirror or ordinary URL | Recovered original URL or null when the URL alone cannot establish one |
| [stripMetadataHeader](v1/metadata-header.json) | Published content | Markdown body with the leading capture header removed if present |
| [canonicalArticleHash](v1/article-hash.json) | Body Markdown | Lowercase SHA-256 hex of normalized UTF-8 body bytes |
| [articleDTag](v1/d-tag.json) | Exact URL | First 16 lowercase hex characters of SHA-256 over its original UTF-8 bytes |
| [resolveAnchor](v1/anchor-resolve.json) | Text, selectors, optional options | Half-open UTF-16 offsets into the original text, match details, media range and page |
| [verifyEvent](v1/wire-fixtures.json) | Signed event | Boolean after checking the envelope, recomputed event ID and signature |

For body hashes, convert CRLF to LF, strip space and tab at each line end,
collapse runs of three or more LF to two, then remove trailing ECMAScript
whitespace. Preserve interior spaces and Unicode spelling. For a published
capture, strip the metadata header first. For the article `d` tag, hash the
URL exactly as supplied, including any trailing slash or query order.

Anchor ranges use the original string, even when comparison folds whitespace,
typography or Markdown. A missing or ambiguous match yields a null range.
Time and page fragments can resolve independently. Fuzzy matching requires
explicit opt-in.

Signed fixtures include historical and reserved formats. A valid signature
establishes authorship only. Check every copy independently, including
records with a familiar ID. The suite covers event verification. The SDK's
builder and parser tests run separately.

## Read one draft

The [three draft profiles](../docs/nips/README.md) describe independently
adoptable subsets. Try the [Core reader](sdk-index.mjs) and the independent
[Go indexer](go-index/) from the repository root. The Go program uses
[btcec](https://pkg.go.dev/github.com/btcsuite/btcd/btcec/v2/schnorr)
for BIP-340 verification. Install Node 22.13+ and Go 1.26.10+.

```sh
npm ci
go -C conformance/go-index mod download
npm run test:nips
```

The test runs the Go vectors, compares the readers on 47 signed-event
cases, checks the draft links and exercises the local NIP-01 relay in
memory. No public relay or signing account is required. The Go module
uses a separate dependency lock. Browser builds do not require Go.

To inspect a single tier, extract only public events from the vectors.

```sh
work=$(mktemp -d)
node -e 'const {cases}=require("./conformance/v1/wire-fixtures.json"); console.log(JSON.stringify({events:cases.filter(c=>c.expected).map(c=>c.args[0])}))' > "$work/public.json"
node conformance/sdk-index.mjs --tier 1 < "$work/public.json"
go -C conformance/go-index run . --tier 1 < "$work/public.json"
go -C conformance/go-index run . --tag 'i=https://example.com/story' < "$work/public.json"
```

Both commands read a UTF-8 `{"events":[…]}` bundle on stdin. Use
`--tier 1`, `--tier 2` or `--tier 3` to select one draft. Omitting the
option returns all supported shapes. `--tag name=value` matches one
single-letter tag exactly, preserving case and any further equals signs.
Input limits are 256 events and 8 MiB. A malformed bundle fails the command.

The JSON result has a `rejected` count for invalid signed-event envelopes
and `records` sorted by event ID. Each record contains `tier`, `shape`,
`address` and the original signed `event` fields. The address is a full
coordinate for addressable records or the event ID for a mirror. Each
reader verifies before choosing replacements and filtering. Both omit
unsupported shapes, ambiguous addresses, bridge notices, briefs and entity
pages. Expect 6, 9 and 5 results for the three respective tiers above.

Treat this as an index of candidate records. The readers demonstrate the
linked subset and may differ on malformed or historical payloads. They
do not establish quote location, identity ownership, evidence quality or
model calibration. Keep unsupported records opaque. Test those decisions
separately in the consuming application.

## Maintaining v1

The expected results are checked in. Running the suite never updates them.
Keep case IDs stable, add new edge cases explicitly and use a new version
for incompatible expectations. Pin a repository revision for repeatable runs.

[Golden wire fixtures](../tests/fixtures/wire/) are the source of signed
events. After reviewing an intentional fixture change, regenerate only the
portable wire file with `node tools/gen-conformance-wire.mjs`. Review its diff
and run both `npm test` and `npm run test:conformance`. The first checks the
packed SDK and fixture synchronization. The second runs the adapters,
recomputes signed event IDs independently in Python and checks runner errors.
