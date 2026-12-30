// These names describe a mapping, never an endorsed operator or a trust level.
export const BRIDGES = {
    'science-integrity': {
        title: 'Science Integrity', sources: { crossref: 'Crossref', 'retraction-watch': 'Retraction Watch', pubpeer: 'PubPeer' }
    },
    'primary-source': {
        title: 'Primary-Source Filing', sources: { sec: 'SEC EDGAR', courtlistener: 'CourtListener', congress: 'Congress.gov', 'federal-register': 'Federal Register' }
    }
};

const providerHosts = {
    crossref: 'doi.org', 'retraction-watch': 'doi.org', pubpeer: 'pubpeer.com',
    sec: 'www.sec.gov', courtlistener: 'www.courtlistener.com', congress: 'www.congress.gov', 'federal-register': 'www.federalregister.gov'
};

export function bridgeMarker(event) {
    if (!Array.isArray(event?.tags)) return;
    return event.tags.find(t => Array.isArray(t) && t[0] === 't' && typeof t[1] === 'string' && t[1].startsWith('bridge:'))?.[1];
}

// Only a signed, explicitly selected bot can contribute a notice. Treat every
// other event from that subscription as out of scope, even an unmarked verdict.
export function bridgeNotice(event, family) {
    const marker = bridgeMarker(event);
    if (!marker && !family) return null;
    const excluded = { hidden: true };
    if (event.kind !== 30023 || !Object.hasOwn(BRIDGES, family) || marker !== 'bridge:' + family) return excluded;
    const sources = event.tags.filter(t => t?.[0] === 'bridge-source');
    const [, provider, url] = sources[0] || [];
    const config = BRIDGES[family];
    if (sources.length !== 1 || !Object.hasOwn(config.sources, provider) || typeof url !== 'string'
        || !url.startsWith('https://' + providerHosts[provider] + '/') || event.tags.find(t => t?.[0] === 'r')?.[1] !== url) return excluded;
    return { label: 'Automated bridge · ' + config.sources[provider], url };
}

export function bridgePackTags(family, pubkey) {
    if (!Object.hasOwn(BRIDGES, family)) throw new Error('Unknown bridge');
    const label = 'Automated bridge · ' + BRIDGES[family].title;
    return [['d', 'bridge:' + family], ['title', label], ['t', 'bridge:' + family], ['p', pubkey, '', label]];
}
