# Attributed bridges and Community Follow Packs

A community can offer **Science Integrity** and **Primary-Source Filing**
notices under two dedicated Nostr identities. Each notice links to a public
record. The operator chooses the records, identifies the paper or commentary
and checks the attribution. A signature identifies that operator. It gives
no assurance that a provider endorses the feed, the link is correct or the
set is complete. A discussion thread alone says nothing about misconduct.

## Try both packs without publishing

With Node 22.13 or later, run these commands from the repository root.

```sh
npm ci
npm run smoke:bridges
```

The walk uses fictional inputs, temporary Chromium storage and a loopback
relay. It checks two separate opt-ins, the badge on both fixture pages and
unfollowing. The browser has no access to public relays.

To inspect a directory by hand, run the following in a POSIX shell.

```sh
npm run build:bridges
work=$(mktemp -d)
echo "$work"
npm run bridge -- init "$work/demo.bridge-keys"
npm run bridge -- build "$work/demo.bridge-keys" tests/fixtures/bridges/science.json "$work/science.json"
npm run bridge -- build "$work/demo.bridge-keys" tests/fixtures/bridges/filings.json "$work/filings.json"
npm run bridge -- directory "$work/directory.json" "$work/science.json" "$work/filings.json"
```

Use **Settings → Advanced → Community Follow Pack directory** to open
`directory.json`. You can also open an individual signed pack downloaded
from the [Web Lens](../../web-lens/README.md). Preview is local. Check the
full npub with the operator through a channel you already trust. Nothing
is preselected. There is no default directory server or built-in bot key.

**Follow & sync** adds only the selected key and reads Circle from the
reader's relays. For a private demo, set the sole enabled read relay to
`ws://127.0.0.1:7447` in a disposable profile and run the local mirror
below first. Otherwise the configured or default relays can learn which
keys you follow. Packs carry no relay hints. Enable both overlays to see
the notices. Use **Unfollow** in the same section to stop sync and hide
cached notices. No directory file is needed for removal.

## Review and send a batch

For the fictional example, start the [indexer](../indexer/README.md) in a
second terminal. Leave its default loopback bind in place.

```sh
npm run build:indexer
npm run indexer -- --db :memory: --publish
```

Back in the first terminal, review one bundle and the target relay. Read
the signed JSON, including every URL, quote, subject, signer and source.
Check the printed npub against the one from `init`. The digest binds the
reviewed signed fields, ordering and destination. Review each file separately.

```sh
relay=ws://127.0.0.1:7447
npm run bridge -- review "$work/science.json" "$relay"
# Only after review, replace DIGEST with the value printed above.
npm run bridge -- publish "$work/science.json" "$relay" DIGEST
```

Only `publish` opens a socket. It accepts one `wss:` destination or
loopback `ws:` with no credentials, query or fragment. Each event needs
its own positive acknowledgment. A timeout or refusal may leave a partial
release. Retry the same signed file after checking the relay. A fresh build
changes timestamps and can replace older records. Even local signed files
can be republished by anyone with access. Public copies may last indefinitely.

For production, create a fresh key file outside the repository in a private
directory. Keep this **unencrypted** owner-only file and backups secret.
Never use a personal signing key. Only distribute the directory or public
pack. The build prints a `pack/<naddr>` path for a viewer configured to read
the publishing relay. A community can combine up to 32 distinct signed packs
from independent operators in `{"version":1,"packs":[…]}`. Each signer is
verified individually. A directory curator can omit or substitute entries.

## Prepare a source snapshot

Use the [science](../../tests/fixtures/bridges/science.json) and
[filing](../../tests/fixtures/bridges/filings.json) examples for field names.
Replace all example data. The input is a JSON object with `family` and
1–100 `records`. Each row has `source` and `data`. Export the selected
metadata from an authorized source and check reuse terms and provenance.
The CLI neither crawls sites nor downloads attachments or discussion text.

| Source | Fields copied or used from a selected row |
| --- | --- |
| `crossref` | One [Crossref work](https://github.com/CrossRef/rest-api-doc/blob/master/api_format.md) with notice `DOI`, `title[0]` and one `update-to` with paper `DOI` and `type`. Split multiple targets into separate rows. |
| `retraction-watch` | From the [Retraction Watch dataset distributed by Crossref](https://www.crossref.org/documentation/retrieve-metadata/retraction-watch/), use `Title`, `OriginalPaperDOI`, `RetractionDOI` and `RetractionNature`. Rows lacking either DOI need manual review. |
| `pubpeer` | Supply a paper `doi`, its `title` and the public [PubPeer](https://pubpeer.com/guidelines) thread `url`. A discussion is labeled as such. |
| `sec` | From [SEC EDGAR](https://www.sec.gov/about/developer-resources), join the submissions `cik` to one aligned row of `filings.recent` with `accessionNumber`, `primaryDocument`, `form` and `filingDate`. |
| `courtlistener` | A [CourtListener opinion cluster](https://www.courtlistener.com/help/api/rest/) with `case_name` and `absolute_url`. |
| `congress` | A [Congress.gov bill](https://github.com/LibraryOfCongress/api.congress.gov) with `congress`, `type` (`HR` or `S`), `number` and `title`. The link opens the bill text. |
| `federal-register` | A [Federal Register document](https://www.federalregister.gov/developers/documentation/api/v1) with `title` and `html_url`. |

Science rows use `family` `science-integrity`. Include `paperUrl` for the
publisher page in addition to the DOI resolver. Filing rows use `primary-source`.
Provide a public `commentaryUrl` and `entity` with `name` and `id` (`lei:…`
or `wikidata:Q…`). These are assertions by the operator. ID syntax checks
cannot establish registration or who owns a record. Check that URLs reveal
no private terms or access tokens. An invalid row rejects the whole batch.

## Signed records

- Each bot signs one `30000` follow set with a single self `p` tag. Its
  `d` and `t` equal `bridge:<family>`. The directory accepts only the exact
  labeled template. No follow hints or extra members are allowed.
- The `30023` notice has its own primary `r`, an `x` over the notice body,
  and `responds-to`, `r` and `link` references to the original target.
  `t` and `suggested-by` mark automation. `bridge-source` names the provider
  and record URL. `bridge-type` preserves the reported action. This is a
  metadata summary, unsuitable for snapshot recovery or change detection.
- The science `30040` quotes the exact title embedded in the notice, with
  its selector and hash. Both records carry the original `i` DOI. Filing
  `30071` records use the SDK's deterministic account derivation in the
  `bridge-entity` namespace for a public subject reference. This key cannot
  authenticate the subject. The bot signs the record and the filing links
  to the subject via `p`. There is no ownership or equivalence grant.
- Readers that ignore these additive tags may display ordinary articles,
  claims or organization records. Current Circle readers isolate opted-in
  notices from human claims and verdicts. A community directory does not
  add people to a public contact list. No external operator has launched
  by virtue of installing this code.
