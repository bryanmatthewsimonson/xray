# @xray-protocol/core

Build and read X-Ray research records in an independent ESM client. Core has
no runtime dependencies. It uses standard JavaScript APIs including Web Crypto,
TextEncoder, URL and structuredClone. Node 22+ works without a DOM or extension.

Porting Core to another language? Use the [v1 conformance kit](https://github.com/bryanmatthewsimonson/xray/tree/main/conformance)
for portable test vectors and an offline client runner.

## Try the local package

From the X-Ray checkout, run `npm ci` and `npm run build:core`. To test the
distributable from a separate project, run `npm pack ./packages/core` in
the checkout. In the client project, install the resulting file with
`npm install /path/to/xray-protocol-core-0.1.0.tgz`. The tarball includes
TypeScript declarations. No registry release is required.

```js
import {
  buildEvent, canonicalizeUrl, parseEvent, resolveAnchor
} from '@xray-protocol/core';

const source_url = canonicalizeUrl('https://example.org/report?utm_source=email');
const verbatim = 'The committee voted on Thursday.';
const draft = await buildEvent('quote', {
  quote: { id: 'quote_42', source_url, verbatim }
});
const quote = parseEvent(draft);
const text = 'Meeting notes. ' + verbatim;
const hit = resolveAnchor(text, { type: 'TextQuoteSelector', exact: quote.verbatim });
if (hit.range) console.log(text.slice(hit.range.start, hit.range.end));
```

`resolveAnchor` returns half-open UTF-16 offsets into the original text. An
ambiguous or missing text match has a null range. Pass a selector array to
also resolve `FragmentSelector` values like `t=12,15` and `page=3`. Fuzzy
matching is opt-in for a client's own records.

## Identity and event handling

- `canonicalUrlCandidates(url)` includes supported aliases. `recoverOriginalUrl(url)`
  returns a recoverable original from a mirror URL or null. `articleDTag(url)`
  hashes the supplied URL exactly as the capture writer does.
- `canonicalArticleHash(markdown)` takes the article body. For the `x` tag
  of an existing capture use `await canonicalArticleHash(stripMetadataHeader(event.content))`.
- `normalizeExternalId(value)` returns a normalized identifier or null. It accepts
  Wikidata, DOI, arXiv, ISBN, ORCID, ROR and podcast GUIDs. This checks spelling
  only. Episode GUIDs retain case. `derivePlatformAccountPubkey(platform, stableId)`
  returns a public subject identifier. Only the publisher signs a new record.
- `buildEvent(shape, input)` returns an unsigned draft. Use the public research
  emitter names from [the registry](https://github.com/bryanmatthewsimonson/xray/blob/main/wire/kinds.json).
  Each [signed fixture](https://github.com/bryanmatthewsimonson/xray/tree/main/tests/fixtures/wire)
  shows the corresponding `inputs`. Supply public `userPubkey`, optional Unix
  seconds `createdAt` and any `entitiesById` needed by the writer. Captures take
  Markdown in `article.content`. The archival header uses the local date.
  Signing, publishing, private sync and managing keys stay with the caller.
- `buildEvent('audit-dispute', input)` constructs an unsigned 30061. Verify
  the target before supplying its coordinate, kind, event ID and article hash.
  Use the signing key's public hex as the human auditor ID. The
  [filing flow](../../docs/USER_GUIDE.md#right-of-reply) also checks the
  contested passage, evidence, previous signature and author.
- `parseEvent(event)` returns untrusted structured fields or null. It reads
  reserved kind 30060 without enabling a writer. Treat article content
  as untrusted Markdown. `verifyEvent(event)` checks the signed envelope,
  event ID and signature. `verifyBundle(events)` returns signed fields only in
  `events` and a count in `rejected`. Verification authenticates authorship,
  leaving factual judgments to the reader.

## Look up a URL

```js
import { parseFollowPack, projectUrlContext, pullUrlGraph } from '@xray-protocol/core';

export async function lookup(url, packText, relays, queryRelays) {
  const { entries: authors } = parseFollowPack(packText);
  const graph = await pullUrlGraph({ url, authors, relays, queryRelays });
  return projectUrlContext(url, graph.events, { authors });
}
```

Pass a transport `queryRelays(filter, relays, timeoutMs)` returning a list of
signed events or `{ events, relaysAnswered, relaysFailed }`. Alternatively,
supply `queryIndex(filter, timeoutMs)` for an index that accepts the same
NIP-01 filters. The adapter implements I/O and enforces its timeout.
No destination is built in. A live lookup discloses URL candidates and graph
references to the chosen service. Run it only with the reader's consent.

`parseFollowPack` accepts text, JSON lists and NIP-51 follow sets. Verify signed
packs separately. Relay hints never select destinations. The default network
scope requires authors. An empty list makes no requests. To explicitly request
public discovery use `ring: 'everyone'`. Discovery verifies responses before
following graph references. Check `filterFailures` for partial results.
Projection re-verifies its inputs and collapses unknown authors until their
keys are listed in `expandedUnfollowed`.

## Optional one-request URL lookup

Supply `queryBundle` alongside `queryRelays` to try a
[self-hosted indexer](../indexer/README.md) first. This example assumes
the reader chose both the local service and the fallback relays. The host
application supplies `queryRelays` and enforces transport limits.

```js
const graph = await pullUrlGraph({
  url, authors, relays, queryRelays,
  async queryBundle({ url, authors }, timeoutMs) {
    const endpoint = new URL('http://127.0.0.1:7447/v1/url-bundle');
    endpoint.searchParams.set('url', url);
    if (authors) endpoint.searchParams.set('authors', authors.join(','));
    const response = await fetch(endpoint, {
      signal: AbortSignal.timeout(timeoutMs), credentials: 'omit',
      redirect: 'error', referrerPolicy: 'no-referrer'
    });
    if (!response.ok) throw new Error('Indexer unavailable');
    return response.json();
  }
});
```

For remote services, use HTTPS and enforce an 8 MiB response limit before
parsing JSON. The adapter sees the source URL and requested authors.
Core verifies every event, checks author scope and repeats the URL joins
locally. It uses the configured relays if the adapter throws or the reply
is invalid, outside scope or has no matching graph. A valid partial reply
can still omit evidence. Query independent relays to compare coverage.
