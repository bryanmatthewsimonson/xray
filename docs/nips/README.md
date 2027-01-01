# Modular Nostr proposals for web research

`draft` `optional` · X-Ray interoperability review · No upstream number assigned

Choose the smallest protocol that answers a reader's question. Each proposal
can be implemented as a reader without implementing the other two writers.

| Draft | Reader task | Signed examples |
| --- | --- | --- |
| [Web evidence and claims](web-evidence.md) | Find a capture, check a quotation, follow a claim link or resolve a subject reference | 6 |
| [Judgments and attributed speech](judgments.md) | Show who made a judgment, its evidence and limits, or who asked a question or spoke | 9 |
| [Audits and predictions](audits.md) | Compare audit runs on the same text or follow a prediction to a resolution | 4 |

The [full wire reference](../NIP_DRAFT.md) remains the compatibility source
for existing clients. [The kind schedule](../../wire/kinds.json) records
which emitters are gated, active or historical. The examples link to the
`event` field of signed test fixtures. They test individual shapes. Their
references need not all resolve to other fixtures. The claim, question and
quote examples use sample IDs. Use the [writer test](../../conformance/profiles.test.mjs)
to reproduce the address formulas on a single captured passage.

## Read a bundle

Try the [two readers](../../conformance/README.md#read-one-draft) on the same
input. Run `npm run test:nips` to check signed examples, cross-client output
and a local relay. No client needs an X-Ray account, a trust list or a new
relay command. An address can be displayed as unresolved.

| Implementation | Demonstrated scope |
| --- | --- |
| [Core reader](../../conformance/sdk-index.mjs) | Uses the browser project's JavaScript event parsers and signature verification. The extension, Web Lens, MCP and CLI share code with this implementation. |
| [Go indexer](../../conformance/go-index/) | Separately implemented NIP-01 decoding, signature verification with btcec, capture hashing, address resolution, shape recognition and exact tag lookup. No SDK dependency. |
| [Local mirror](../../packages/indexer/README.md) | Accepts and returns signed events via NIP-01. The integration test sends each example, checks its acknowledgment and queries each draft through end of stored events. |

The two readers demonstrate independent implementations of a **read subset**.
They do not demonstrate two full publishing clients or independent operators.
Classification only establishes a recognizable record type. Check each
proposal's evidence requirements before displaying conclusions.

## Shared conventions

- Verify the [NIP-01](https://github.com/nostr-protocol/nips/blob/master/01.md)
  event ID and signature over the original ordered tags and content before
  parsing or following links. Keep only signed fields. A signature authenticates
  the signer. It cannot establish authorship of a quoted source or factual accuracy.
- All kinds here except `1985` are addressable. Require one nonempty `d`.
  Split `kind:pubkey:d` at the first two colons. For one address, prefer
  the greatest `created_at`, then the lowest event ID for ties. Apply query
  filters after replacement. Keep distinct signers and regular event IDs.
  An `a` reference names an address. An `e` reference pins a particular version.
  With a fourth field, the third is the relay hint or the empty string and
  the fourth identifies the role. Never dial a hint automatically.
- `H(s)` denotes the first 16 lowercase hexadecimal characters of SHA-256
  over the UTF-8 bytes of `s`. In formulas, join fields with one literal
  `|`, with no extra whitespace. `norm(text)` trims, collapses whitespace
  runs to one ASCII space and lowercases as in ECMAScript. Preserve the
  author's original text and byte-exact identifiers separately.
- Ignore unknown additive tags. Keep signed but unsupported shapes opaque.
  Never interpret an unfamiliar kind, incomplete query, unsupported state
  or missing parent as evidence against someone. A label, quote and audit
  answer different questions. Never turn them into a combined score.
- A query can disclose a URL, identifier, subject or reading interest.
  Use local data first. Obtain consent before network discovery or public
  release. Treat all content, names, media, URLs and relay hints as untrusted.
  Render text safely. Automations marked `t=bridge:<family>` require separate
  opt-in and attribution. The example readers omit them.

## Before sending any draft upstream

The [kind registry](https://github.com/nostr-protocol/registry-of-kinds/blob/master/schema.yaml)
records other uses of `30040` and `30063`. The numbers here describe existing
X-Ray traffic. They are **not requests for exclusive allocation**. A kind
filter alone cannot identify the format. Even a discriminator cannot prevent
two applications using the same signer's address from replacing one another.

1. Discuss [publication indexes](https://github.com/limina1/NKBIPs/blob/main/01.md)
   and [software releases](https://github.com/nostr-protocol/nips/blob/master/82.md)
   with implementers. Recheck the registry for every kind. Resolve numbering
   and document migration of addresses, links and version pins under
   [Article 10](../CONSTITUTION.md#article-10--the-wire-covenant) before any
   reassignment. Never edit or re-sign a third party's history.
2. Demonstrate complete implementations of the proposed scope in two clients
   and a relay where applicable. Record revisions, supported operations,
   failures and interoperability runs. Review the upstream
   [acceptance criteria](https://github.com/nostr-protocol/nips#criteria-for-acceptance-in-this-repository).
3. Submit each proposal separately with resolved examples and implementation
   links. Keep any existing reader compatibility rules explicit. These local
   drafts have neither been submitted nor accepted upstream.
