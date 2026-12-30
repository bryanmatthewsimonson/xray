export function canonicalizeUrl(url: string): string;
export function canonicalUrlCandidates(url: string): string[];
export function recoverOriginalUrl(url: string): string | null;
export function canonicalArticleHash(markdown: string): Promise<string>;
export function stripMetadataHeader(content: string): string;
export function articleDTag(url: string): Promise<string>;
export function derivePlatformAccountPubkey(platform: string, stableId: string): Promise<string>;
export function normalizeExternalId(value: string): string | null;

export type Selector =
    | { type: 'TextQuoteSelector'; exact: string; prefix?: string; suffix?: string }
    | { type: 'FragmentSelector'; value: string; conformsTo?: string };
export interface AnchorResult {
    /** Half-open UTF-16 offsets into the original text. */
    range: { start: number; end: number } | null;
    confidence: number;
    method: string;
    reason?: string;
    timeRange: { startSec: number; endSec: number | null } | null;
    page: number | null;
}
export function resolveAnchor(text: string, selectors: Selector | readonly Selector[],
    options?: { quote?: string; allowFuzzy?: boolean }): AnchorResult;

export interface UnsignedEvent {
    kind: number;
    created_at: number;
    content: string;
    tags: string[][];
    pubkey?: string;
}
export interface SignedEvent extends UnsignedEvent {
    id: string;
    sig: string;
    pubkey: string;
}
export function verifyEvent(input: unknown): Promise<boolean>;
export function verifyBundle(inputs: readonly unknown[]): Promise<{ events: SignedEvent[]; rejected: number }>;

type Fields = Record<string, unknown>;
type Atom = Fields & { id: string; verbatim: string; source_url: string; anchor?: Selector[] };
type Link = { sourceCoord: string; targetCoord: string; relationship: string };
type Brief = { record: Fields; caseName: string };
export interface ShapeInputs {
    'article-note': { publisherPubkey: string; entityPubkey: string; articleUrl: string };
    'capture-article': { article: Fields & { url: string; content: string }; entities?: Fields[]; claims?: Fields[] };
    'case-brief-article': Brief;
    'entity-page-article': { record: Fields; entity: Fields };
    claim: { articleUrl: string; claim: Fields & { id: string; text: string }; entities?: Record<string, Fields> };
    comment: { articleUrl: string; comment: Fields & { id: string; text: string } };
    'entity-article': { entity: Fields; articleUrl: string; relationshipType: string };
    'platform-account': { platform: string; raw: Fields };
    'entity-record': { entity: Fields };
    'case-brief': Brief;
    question: { question: Atom };
    quote: { quote: Atom };
    'extraction-analysis': { record: Fields; articleUrl: string };
    assessment: { claimCoord: string };
    relationship: Link;
    dependency: Link;
    'module-result': { articleHash: string };
    'aggregate-audit': { articleHash: string };
    'prediction-entry': { articleHash: string; predictionText: string };
    'prediction-resolution': { predictionCoord: string };
    'audit-dispute': {
        targetCoord: string; targetEventId?: string; articleHash?: string; supersedesEventId?: string;
        targetKind: 'claim' | 'module_result' | 'aggregate_audit' | 'prediction_resolution' | 'verdict' | 'integrity_finding';
        auditor: { kind: 'human'; id: string }; status?: 'open' | 'withdrawn';
        contested: string[]; disputeSummary: string;
        evidence: { kind: 'url' | 'nostr_event' | 'document_hash' | 'quote'; value: string; description?: string }[];
    };
    'forensic-finding': { subjectPubkey: string; maneuver: string };
    verdict: { claimCoord: string; verdict: string };
    'integrity-finding': { subjectPubkey: string };
    'assessment-mirror': { claimCoord: string };
    'forensic-mirror': { subjectPubkey: string };
    'verdict-mirror': { claimCoord: string };
    'same-as': { left: string; right: string; reason: string };
    'review-label': { targetCoord: string };
}
export type Shape = keyof ShapeInputs;
export type BuildInput<S extends Shape> = ShapeInputs[S] & Fields & {
    userPubkey?: string;
    createdAt?: number;
    entitiesById?: Record<string, Fields>;
};
export function buildEvent<S extends Shape>(shape: S, input: BuildInput<S>): Promise<UnsignedEvent>;
/** Parsing does not verify signatures. Unknown kinds and unreadable records return null. */
export function parseEvent(event: unknown): Fields | null;

export interface FollowEntry { pubkey: string; label?: string; relayHints?: string[] }
export interface FollowPack { entries: FollowEntry[]; invalid: string[]; title?: string }
export function parseFollowPack(input: string | object): FollowPack;
export type Author = string | FollowEntry;
export interface Filter {
    kinds: number[];
    authors?: string[];
    limit: number;
    [tag: `#${string}`]: string[] | undefined;
}
export type Batch = unknown[] | { events: unknown[]; relaysAnswered?: number; relaysFailed?: number };
export interface Graph {
    events: SignedEvent[];
    profiles: Record<string, { pubkey: string; name: string; display_name: string }>;
    relaysAnswered: number;
    relaysFailed: number;
    filterFailures?: number;
    pulledAt: number;
}
export type GraphOptions = {
    url: string;
    authors?: Author[];
    ring?: 'network' | 'everyone';
    timeoutMs?: number;
} & ({
    relays: string[];
    queryRelays: (filter: Filter, relays: string[], timeoutMs: number) => Batch | Promise<Batch>;
    queryBundle?: (request: { url: string; authors?: string[] }, timeoutMs: number) =>
        { events: unknown[] } | Promise<{ events: unknown[] }>;
    queryIndex?: never;
} | {
    queryIndex: (filter: Filter, timeoutMs: number) => Batch | Promise<Batch>;
    queryRelays?: never;
});
export function pullUrlGraph(options: GraphOptions): Promise<Graph>;
export interface ContextItem extends Fields {
    id: string;
    kind: string;
    ring: string;
    quote: string;
    anchor: Selector[] | null;
    seconds: number | null;
    endSeconds: number | null;
}
export interface UrlContext {
    url: string;
    candidates: string[];
    items: ContextItem[];
    counts: Record<string, number>;
    pageContext: Record<string, unknown[]>;
    unfollowedCollapsed: Fields[];
    stealthEdit: unknown;
    absence: unknown;
}
export function projectUrlContext(url: string, events: readonly unknown[],
    options?: { authors?: Author[]; expandedUnfollowed?: string[] }): Promise<UrlContext>;
