# Web evidence and claims

`draft` `optional` · Tier 1 · [Status and shared rules](README.md)

A reader should be able to find a source, locate a quotation and follow
a link to a second claim without running an assessment or audit engine.
Use [NIP-01](https://github.com/nostr-protocol/nips/blob/master/01.md)
events and filters. Verify signatures, resolve address replacements and
keep the signer visible. `H` and `norm` follow the [shared conventions](README.md#shared-conventions).

## Discover by URL

Start with the artifact's source URL after any proven mirror recovery.
Preserve it verbatim in the **first** `r`. Further `r` tags may point to
responses, citations or feeds. They cannot establish page identity.

For HTTP(S) with a host and without credentials or ASCII controls, add
[the web identifier](https://github.com/nostr-protocol/nips/blob/master/73.md).
Use WHATWG URL parsing, lowercase scheme and host, omit default ports,
drop known tracking keys, stably sort the remaining decoded query pairs
by key in UTF-16 order and serialize via `encodeURIComponent`. Omit
`=` on empty values. Remove one trailing slash on non-root paths. Strip
**all** fragments for `i`, including text fragments retained for local
navigation. See the [parameter list and exceptions](../../src/shared/metadata/url-normalizer.js)
and [URL vectors](../../conformance/v1/url-canonicalization.json).
Keep both the original and discovery forms.

```json
[["r","https://Example.com/story/?utm_source=mail#notes"],["i","https://example.com/story"],["k","web"]]
```

For example, after consent, request these candidates and check their
primary URLs and evidence locally. The two filters are alternatives.

```json
["REQ","source",{"kinds":[30023,30040],"#i":["https://example.com/story"]},{"kinds":[30023,30040],"#r":["https://example.com/story"]}]
```

A DOI, arXiv ID or podcast episode GUID in `i` can identify related
editions. It cannot transfer a text anchor, authorship or a judgment.

## 30023 · Captures and responses

Use [long-form Markdown](https://github.com/nostr-protocol/nips/blob/master/23.md).
For a web capture, set `d=H(first r)` before discovery normalization.
Include `title`, `published_at` in Unix seconds, the source tags and an
`x` containing the full lowercase SHA-256 hex digest of the normalized body.

1. Remove at most one leading metadata block matching
   `^---\n[\s\S]*?\n---\n\n?`. Do this before converting line endings.
2. Convert CRLF to LF, remove trailing spaces and tabs per line, compress
   runs of three or more LFs to two, and trim trailing ECMAScript whitespace.
3. Hash the UTF-8 bytes. Reject a mismatch as evidence for that text.
   Keep the signed original unchanged.

An independently published article can point back to another source with
`["responds-to",target,relation]` and an optional fourth relay hint.
Relations are `rebuts`, `supports`, `extends`, `contextualizes` or `corrects`.
Repeat a URL target as a secondary `r`. This is an article citation.
Use [NIP-22](https://github.com/nostr-protocol/nips/blob/master/22.md) for
comments. Briefs, entity pages and automated notices are not source captures.

[Signed capture](../../tests/fixtures/wire/30023-capture-article.json) ·
[Hash vectors](../../conformance/v1/article-hash.json) ·
[Address vectors](../../conformance/v1/d-tag.json)

## 30040 · Source-grounded claim

This number also carries [publication indexes](https://github.com/limina1/NKBIPs/blob/main/01.md).
Do not classify by number alone. In this subset require `d=claim_` followed
by `H(trim(first r)|norm(content))`, a source, nonempty assertion in `content`,
an exact `quote` and the article's `x`. Preserve legacy ungrounded events
separately. Exclude chapter indexes. A foreign format remains opaque.

The `anchor` tag holds a JSON string of selector objects. A
`TextQuoteSelector` has `exact` and may include `prefix` and `suffix` to
disambiguate repeated text. A `FragmentSelector` can locate media with
`t=12,18`. Check the capture digest and locate the quotation uniquely before
marking a passage grounded. Otherwise show the unresolved quotation.
A matching quote does not prove a paraphrase. Keep `p` roles `source` and
`about` distinct from the signer.

[Signed claim](../../tests/fixtures/wire/30040-claim.json) ·
[Selector vectors](../../conformance/v1/anchor-resolve.json)

## 30055 · Typed links

Require two claim coordinates with fourth-position roles `source` and
`target` on `a`. Use the same roles for optional `e` pins. Include one
`relationship` value. Address the link with
`d=rel:` followed by `H(source|target|relationship)`. Carry each distinct
source URL in `r` and its discovery form in `i`. Content is the author's note.

- Sort coordinates lexically for `contradicts` and `duplicates` before
  assigning roles and hashing. A duplicate assertion preserves two origins.
- Preserve direction for `supports`, `updates` and `depends-on`. The last
  means the source requires the target. For `narrative-patch`,
  `recharacterizes` and `walks-back`, source is the earlier statement.
- Look up `#a` on the exact coordinate. Verify both endpoints and roles.
  Credit the link author separately. Never merge claims by text alone.

[Signed support link](../../tests/fixtures/wire/30055-relationship.json) ·
[Signed dependency](../../tests/fixtures/wire/30055-dependency.json)

## 30071 and 32126 · Subjects and accounts

A `30071` uses an opaque `entity_` identifier in `d` plus `name` and
`entity-type`. Content is a JSON object with name, type and optional
description and `entity_pubkey`. If provided, a `p` tagged `entity` must
agree with that key. Index external identifiers such as `wikidata:Q42`
with `i`. Compare namespace and type before proposing a match.

A `32126` carries `account-platform` and `account-id`, with
`d=<platform>:<stableId>`. Preserve the stable ID's case. A `p` tagged
`account` identifies the [derived reference](../../src/shared/identity/platform-account.js).
An optional `linked-entity` role expresses the signer's proposed association.
A deterministic public identifier supplies no proof of account control.
Resolve conflicts per signer. Never silently combine two identities.

[Signed entity](../../tests/fixtures/wire/30071-entity-record.json) ·
[Signed platform account](../../tests/fixtures/wire/32126-platform-account.json)

## Privacy and compatibility

Start with a local index. Querying by URL or `#p` can reveal reading or
research interests. Ask before contacting relays. Do not fetch embedded
media or relay hints by default. Clients without these extensions can still
read ordinary long-form content and ignore unknown tags.
