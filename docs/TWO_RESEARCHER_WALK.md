# Two researchers, one public source

Use this walk to check [Horizon 1](SHARING_UBIQUITY_STRATEGY.md#horizon-1--protocol-hardening--zero-install-share-loop-weeks-16). The browser test checks the software. The release decision also needs two people on different machines with independently configured relays.

## Repeatable browser check

With dependencies installed and Playwright Chromium available, run `npm run smoke:group`. Use `XR_CHROME` for an existing full Chromium executable. This builds the extension and Web Lens, opens separate disposable profiles and starts an in-memory Nostr relay on loopback. A third browser has no extension. Its Web Lens requests use the same test records through simulated sockets.

The test relay holds signed profiles as it would for existing Nostr users. Each participant signs new research records with one researcher identity and publishes through the extension worker. B applies Reader mode in Setup, imports a Follow Pack copied from Web Lens and later enables public sharing. The walk checks author-only sync filters, an offline Circle card, a temporary Wikidata match, a deterministic platform account, accepted claim and verdict provenance, and separate authors on contrary judgments. A test helper calls the entity, proposal and share functions directly. It does not exercise every dialog, an external signer, a live deployment or relay replication.

The walk also opens a second report linked to A's claim. B sees the original judgment there and chooses **Accept into Library → Same assertion**. The test checks the new quote, selector, source URL, linked coordinate and signer on a cached identity match. None of these actions should contact the relay.

## Live check for B14 and B15

Use public material both participants have agreed to share. Each person keeps their own key. Confirm the full npubs independently. Names are self-reported and may coincide. Public events can persist after deletion. The Web Lens host and read relays learn each lookup.

1. **Prepare both machines.** Record build, browser, date and which relay each person reads or writes. Apply **Read & Verify** in Setup to enable highlights and Circle Sync with live URL discovery off. Enable the Network page for the Queue. Use an HTTPS Web Lens that reads at least one relay carrying the publications.
2. **A publishes.** Switch to **Research & Publish → Share Research Publicly** and save. Choose a public source with a named subject and a stable platform account. Save its Wikidata ID and link the account. Review the article, claim and verdict, signer, destinations and public scope. Confirm relay acceptance and record the event IDs. Check that the entity record (30071) and account (32126) are available. Share a public Follow Pack containing A's npub, or supply A's npub directly and note that the pack step is pending.
3. **B follows and reads.** In Web Lens choose **Copy for import**. Review the keys, paste into Setup and choose **Follow & sync**. Open the source in Circle. Check the claim, verdict, source and signer. Confirm that reading the page sends no URL to relays. Relabel A locally, reopen the view and confirm the same npub remains visible.
4. **B compares identities.** Save the same Wikidata ID on B's independently created subject. Use **Find researchers** in the side panel. Compare signer and subject, include only A's matching subject for this read, then exclude it. Check that the local entity stays unchanged. Independently link the same stable platform ID and compare the derived account keys.
5. **B responds.** Pull A's records in Network. Review the Queue and explicitly accept the claim and judgment. Verify that the Reader credits A and excludes A's claim from B's publication. If the evidence supports disagreement, B can save **Research & Publish → Share Research Publicly** in Setup and publish an independent contrary assessment referencing the same claim. Record the signer and coordinate. Never manufacture a public disagreement for the test.
6. **A verifies.** Open B's shared record in a browser without X-Ray. Check the signed event, then open the source link. Confirm that the two judgments have distinct npubs, reasons and standards. Compare the relay answers on both machines. Record any missing coverage, stale version, attribution confusion or publishing friction.

Append a dated entry to the [journal](JOURNAL.md) with the participants' consent, build and browser versions, steps attempted, public evidence or redacted observations, failures and follow-up. Keep private labels, unpublished work and all secrets out of the entry. A partial run stays partial. Leave the Network default unchanged pending maintainer review.
