import { resolveUrlIdentityFromUrl } from '../../src/shared/url-identity.js';
import { buildTextIndex, resolve, locate } from '../../src/shared/context/anchor-resolve.js';
import { timeRangeFromSelectors } from '../../src/shared/context/media-time.js';
import { pageFromAnchor } from '../../src/shared/claim-model.js';
import { parseFollowPackInput } from '../../src/shared/context/follow-packs.js';
import { discoveryDoi, arxivIdentity, arxivUrlId } from '../../src/shared/platforms/scholar-meta.js';
import { episodeKey } from '../../src/shared/context/doi.js';
import { isQid } from '../../src/shared/identity/wikidata.js';

export { normalize as canonicalizeUrl } from '../../src/shared/metadata/url-normalizer.js';
export { canonicalUrlCandidates } from '../../src/shared/context/anchor-resolve.js';
export { articleHash as canonicalArticleHash, stripMetadataHeader } from '../../src/shared/audit/article-hash.js';
export { deriveAccountPubkey as derivePlatformAccountPubkey } from '../../src/shared/identity/platform-account.js';
export { buildEvent, parseEvent, articleDTag } from './events.js';
export { verifyEvent, verifyBundle, pullUrlGraph, projectUrlContext } from './graph.js';

export function recoverOriginalUrl(url) {
    return resolveUrlIdentityFromUrl(url)?.original || null;
}

export function resolveAnchor(text, selectors, { quote, allowFuzzy = false } = {}) {
    const anchor = Array.isArray(selectors) ? selectors : [selectors];
    const index = buildTextIndex([{ ref: 0, text }]);
    const result = resolve(index, { anchor, quote }, { allowFuzzy });
    // resolve() works in normalized text. Consumers slice the original.
    const raw = result.range && locate(index, result.range.start, result.range.end);
    return {
        ...result,
        range: raw ? { start: raw.startOffset, end: raw.endOffset } : null,
        timeRange: timeRangeFromSelectors(anchor),
        page: pageFromAnchor(anchor) || null
    };
}

export function parseFollowPack(input) {
    return parseFollowPackInput(typeof input === 'string' ? input : JSON.stringify(input));
}

// Canonical identifier spelling only. This makes no assertion that an
// identifier is registered, or that two records describe the same subject.
export function normalizeExternalId(value) {
    if (typeof value !== 'string' || value.length > 540) return null;
    const podcast = /^(podcast:(?:item:)?guid:)(.*)$/is.exec(value);
    if (podcast) return episodeKey(podcast[2]) && podcast[1].toLowerCase() + podcast[2];
    const raw = value.trim();
    const doi = discoveryDoi(raw);
    if (doi) return doi;
    const arxiv = arxivIdentity([arxivUrlId(raw) ?? raw]);
    if (arxiv) return arxiv.key;
    const qid = raw.replace(/^(?:wikidata:|https?:\/\/(?:www\.)?wikidata\.org\/(?:entity|wiki)\/)/i, '').toUpperCase();
    if (isQid(qid)) return 'wikidata:' + qid;
    if (/^lei:[a-z0-9]{18}\d{2}$/i.test(raw)) return 'lei:' + raw.slice(4).toUpperCase();
    if (/^isbn:/i.test(raw)) {
        const isbn = raw.slice(5).replace(/[- ]/g, '').toUpperCase();
        if (/^(?:\d{9}[\dX]|97[89]\d{10})$/.test(isbn)) return 'isbn:' + isbn;
    }
    const orcid = /^(?:orcid:|https?:\/\/orcid\.org\/)(\d{4})-?(\d{4})-?(\d{4})-?(\d{3}[\dx])$/i.exec(raw);
    if (orcid) return 'orcid:' + orcid.slice(1).join('-').toUpperCase();
    const ror = /^(?:ror:|https?:\/\/ror\.org\/)(0[0-9a-hj-km-np-tv-z]{6}\d{2})$/i.exec(raw);
    return ror ? 'ror:' + ror[1].toLowerCase() : null;
}
