# X-Ray Workflows

Select a passage in a research app, review a release in a local browser tab,
then bring a signed citation back into your notes. You can also write the
excerpt directly in the browser. No plugin needs your signing key.

## Try it without publishing

From the repository root, use Node 22.13 or newer and run:

```sh
npm ci
npm run workflows
```

Open [the local publisher](http://127.0.0.1:4786/). Paste this under
**Import from Obsidian, Logseq or Zotero**, then choose **Start a new draft**.

```json
{"title":"Field recording","url":"https://example.org/field.mp3","content":"At noon the tide covered the outer rocks."}
```

1. Enter start `67` and podcast episode GUID `field-recording-3`.
2. Choose **Eyewitness account** for the quote, or enter a claim. With a
   [NIP-07](https://github.com/nostr-protocol/nips/blob/master/07.md) browser
   signer, use `ws://127.0.0.1:1` as an intentionally closed destination.
3. **Review release** requests your public key. Inspect the excerpt, signer
   npub, destination, and exact event payloads. Choose **Cancel** to stop.

For an end-to-end run without any signer extension or library, use
`npm exec -- playwright install chromium` and `npm run smoke:workflows`.
This uses public test vectors, a temporary browser profile and a local
in-memory relay. `node --test tests/protocol-workflows.test.mjs` exercises
host commands with test doubles, invalid receipts and relay errors.

## Right of reply

Choose **Open right of reply**, or **Right of reply** on a verified claim
receipt. Paste a signed record to verify it locally or supply a public
Nostr address and a read relay. Use **Check replies** to retrieve public
challenges. Each lookup discloses the address to the chosen relay.
No signer is required for reading.

For a [challenge or correction](../../docs/USER_GUIDE.md#right-of-reply),
identify a signed field or exact quotation, explain the issue and include
evidence. Choose a write relay and review the event before signing with
NIP-07. Workflows has its own explicit confirmation. It does not inherit
your extension's settings. Never paste a private key. Only the filer can
amend or withdraw the reply. Neither action erases public copies.

Run `npm run smoke:replies` to exercise both the Library and Workflows
with a temporary browser, fixture keys and a loopback relay.

## Desktop plugins

`npm run build:workflows` builds all three under `packages/workflows/dist/`.
Install only in a test profile first. These are development builds for
manual installation. No marketplace submissions or automatic updates.

| Host | Installation and export | Bring a signed receipt back |
| --- | --- | --- |
| [Obsidian desktop](https://github.com/obsidianmd/obsidian-sample-plugin) | Copy `obsidian/xray-workflows` to the vault's `.obsidian/plugins/`, reload and enable **X-Ray Workflows**. Select text in a Markdown editor and run **Copy selection for public review**. Optional frontmatter fields are `title` and `source`. | Copy a signed receipt. Run **Insert signed citation from clipboard** to add a literal block after the selection. |
| [Logseq desktop](https://github.com/logseq/logseq-plugin-samples) | In developer mode use **Load unpacked plugin** on `logseq/`. Choose one Markdown block, run **X-Ray • Export current block**, then copy the JSON. Block properties `title` and `source` are optional. | Choose a parent block, run **X-Ray • Import signed receipt**, paste the receipt and select **Verify and insert**. This adds one child. |
| [Zotero 8](https://www.zotero.org/support/dev/zotero_8_for_developers) | Use **Install Plugin From File** in the plugin manager with `zotero.xpi`. Right-click a single note and choose **X-Ray • Copy note for public review**. This takes the whole note as plain text and the parent's title and URL if present. Formatting can change. | Right-click the matching bibliographic item and use **X-Ray • Import signed citation**. It creates a child note in that library. |

Each transfer is manual. The clipboard, the browser and the destination
library (including its configured sync service) can see what you copy.
Check the selection for private text, document links and pasted credentials.
No vault crawl, polling, automatic library edits or background relay sync.
Missing titles and URLs can be entered in the publisher. Imports compare
the source when the destination provides one. Zotero requires it. Each
import adds one citation with the signer, addresses and signed event ID.
Keep the JSON receipt too if you need to reverify the exact version offline.

## Publish a real release

Use your own public HTTPS source, an excerpt you can share and a WSS relay
you trust. URL tracking parameters and fragments are removed before the
Core builders run. The exact passage must occur once in the excerpt.
Any quote is marked as reported and unverified against the primary source.
The publisher never infers a speaker, author, mention or assessment.

- **Review release** calls `getPublicKey`. The server serves static files
  on loopback only. The publisher does not persist drafts. Use a trusted
  browser and signer. Do not enter an nsec.
- The consent checkbox and **Sign and publish** authorize this release.
  A capture can replace a previous full capture at the same URL for that
  key. Repeating the same claim, quote or assessment can also replace it.
  Review addresses and sign with a separate research identity if needed.
  Public copies can persist even after deletion.
- All signed fields and signatures are checked before the first relay write.
  Records are sent individually in order. Only a matching positive NIP-01
  `OK` counts. A failure can leave a partial release. **Retry signed events**
  reuses the same IDs. Edits or reloading discard the retry state.
- After acknowledgement, copy the signed receipt for either a claim or
  a quote. Each receipt is a JSON array `[source, item]` of the two signed
  events. Signing authenticates the key and text. It does not establish the
  signer's real identity, factual accuracy, timing or relay retention.

## Podcast and YouTube cards

Use the public media URL and the exact episode GUID from the feed for
a podcast. Playback uses `#t=start,end`, so the target must support media
fragments. Use a YouTube watch or youtu.be URL without an episode GUID for
a YouTube card. Enter whole seconds for start and, optionally, end.
The signed `FragmentSelector` preserves the range. YouTube opens at the start.

After publishing, or by pasting a receipt into **Creator cards** without a
signer, preview the card locally. To embed it publicly:

1. Serve only `dist/web/embed.html`, `embed.js` and `style.css` together under
   an HTTPS directory you control. Leave the publisher on loopback.
2. Enter the HTTPS directory ending in `/` under **Creator cards**. Select
   **Copy embed HTML** and paste the iframe into the episode page. Check
   your host's iframe policy and URL length limit. A short excerpt works best.
3. The URL fragment carries the entire signed excerpt and one signed item.
   Treat it as public. The iframe verifies both signatures, author equality,
   addresses, canonical body hash, source, passage, time selector and any
   episode identifier locally. It never contacts a relay or loads the media.
   A click opens the source or an installed Nostr handler.

## General Nostr clients

Use **Open** or **Copy** for a [NIP-21](https://github.com/nostr-protocol/nips/blob/master/21.md)
URI. Try the article or mention in Damus, Amethyst, Primal, YakiHonne or
Coracle with the same relay configured. The app chooses which kinds it can
display. No app-specific SDK, gateway or account is required.

| Reader capability | Public record |
| --- | --- |
| [Long-form reading](https://github.com/nostr-protocol/nips/blob/master/23.md) | `30023` Markdown excerpt with source and body hash |
| Feed mention | Optional `1` note with an explicit subject npub, quote and article address. Exclude case subjects. |
| [Labels](https://github.com/nostr-protocol/nips/blob/master/32.md) | An explicit issue label creates `30054` and its `1985` mirror on the claim coordinate |
| [External discovery](https://github.com/nostr-protocol/nips/blob/master/73.md) | Query `#i` for the canonical URL or the capture's `podcast:item:guid:<GUID>` |
| Research readers | `30040` claim or `30073` quote, verified against the signed capture |

Plugin packaging, host API doubles, Chromium and a local X-Ray relay are
covered here. Real desktop profiles, mobile URL handlers and rendering in
each named client still need hands-on checks. Run `npm run field:workflows`
to test the [same six records](../../tools/field/README.md) with each app
and save observations by client version and platform. Keep the
[provisional kind conflicts](../../docs/nips/README.md#before-sending-any-draft-upstream)
in mind. Readers must check the record shape before interpreting `30040`.
