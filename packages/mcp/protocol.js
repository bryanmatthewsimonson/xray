// Keep the shipped Node adapter on the same implementation as the SDK
// and Web Lens without including their build tools or browser surfaces.
export {
    canonicalArticleHash, stripMetadataHeader, parseEvent, parseFollowPack, verifyEvent,
    verifyBundle, pullUrlGraph, projectUrlContext, resolveAnchor, normalizeExternalId
} from '../core/index.js';
export { articleIdentifiers } from '../../src/shared/context/doi.js';
import * as links from '../../src/shared/context/lens-links.js';
import { exact as findExact } from '../../web-lens/lookup.js';

// Public research addresses and NIP-51 follow sets. Exclude private sync.
const kinds = [
    30000, 30023, 30040, 30041, 30054, 30055, 30056, 30057, 30058, 30059, 30062,
    30063, 30064, 30068, 30070, 30071, 30072, 30073, 32125, 32126
];
export const coordinate = value => links.coordinate(value, kinds);
export const eventCoord = event => links.eventCoord(event, kinds);
export const naddr = ref => links.naddr(ref, kinds);
export const readAddress = value => links.readAddress(value, kinds);
export const exact = (query, c) => findExact(query, c, eventCoord);
export { publicSource } from '../../src/shared/context/lens-source.js';
export { eventMatchesPageUrls, resolveEventWebIdentity, canonicalUrlCandidates } from '../../src/shared/context/anchor-resolve.js';
export { dedupeReplaceableDeterministic, isSyntheticArticleEvent, safeLiveDiscoveryCandidates } from '../../src/shared/context/relay-pull.js';
export { dossier } from '../../web-lens/lookup.js';
export { reader, matches } from '../../web-lens/query.js';
