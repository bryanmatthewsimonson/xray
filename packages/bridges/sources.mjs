// Input is a local, operator-reviewed snapshot. Only copy the fields below,
// never a response body, request URL with API credentials, or user comments.
import { BRIDGES, normalizeExternalId, publicSource } from './dist/protocol.js';

function field(value, pattern = /^[^\p{Cc}\p{Cf}<>]{1,500}$/u) {
    if (typeof value !== 'string' || !value.trim() || !pattern.test(value)) throw new Error('Invalid source field');
    return value.trim();
}

function web(value, host) {
    const url = publicSource(value);
    if (!url || !url.startsWith('https://') || (host && new URL(url).host !== host)) throw new Error('Invalid public source URL');
    return url;
}

function doi(value) {
    const id = normalizeExternalId(value);
    if (!id?.startsWith('doi:') || /[?#\\]/.test(id) || id.split('/').some(s => s === '.' || s === '..')) {
        throw new Error('Expected DOI');
    }
    return id.slice(4);
}

const resolver = id => web('https://doi.org/' + id);
const digits = v => field(String(v), /^[1-9]\d{0,9}$/);

function science({ source, data, paperUrl }) {
    let paper, url, type, quote;
    switch (source) {
        case 'crossref': {
            // One row per affected paper. Never guess from title keywords.
            const updates = data['update-to'];
            if (!Array.isArray(updates) || updates.length !== 1) throw new Error('Expected one Crossref update-to entry');
            paper = doi(updates[0].DOI);
            type = field(updates[0].type, /^(correction|retraction|withdrawal|expression_of_concern)$/);
            url = resolver(doi(data.DOI));
            quote = field(Array.isArray(data.title) && data.title[0]);
            break;
        }
        case 'retraction-watch':
            paper = doi(data.OriginalPaperDOI);
            url = resolver(doi(data.RetractionDOI));
            type = field(data.RetractionNature, /^(Retraction|Correction|Expression of concern|Reinstatement)$/i);
            quote = field(data.Title);
            break;
        case 'pubpeer':
            paper = doi(data.doi);
            type = 'public discussion';
            url = web(data.url, 'pubpeer.com');
            if (!/^\/publications\/[a-z0-9_-]+$/i.test(new URL(url).pathname)) throw new Error('Expected a public PubPeer thread');
            quote = field(data.title);
            break;
    }
    if (url === resolver(paper)) throw new Error('Notice and paper must be distinct');
    const targets = [...new Set([resolver(paper), ...(paperUrl ? [web(paperUrl)] : [])])];
    return { url, type, quote, paper, targets };
}

function filing({ source, data, commentaryUrl, entity }) {
    let url, quote;
    switch (source) {
        case 'sec': {
            const cik = digits(String(data.cik).replace(/^0+/, ''));
            const accession = field(data.accessionNumber, /^\d{10}-\d{2}-\d{6}$/).replaceAll('-', '');
            const file = field(data.primaryDocument, /^[a-z0-9_-][a-z0-9._-]*\.(?:html?|txt|xml|pdf)$/i);
            url = 'https://www.sec.gov/Archives/edgar/data/' + cik + '/' + accession + '/' + file;
            quote = field(data.form) + ' · ' + field(data.filingDate, /^\d{4}-\d\d-\d\d$/);
            break;
        }
        case 'courtlistener':
            url = 'https://www.courtlistener.com' + field(data.absolute_url, /^\/opinion\/\d+\/[a-z0-9_-]+\/$/i);
            quote = field(data.case_name);
            break;
        case 'congress': {
            const kind = field(data.type, /^(HR|S)$/i).toUpperCase() === 'HR' ? 'house-bill' : 'senate-bill';
            const n = digits(data.congress);
            const suffix = new Intl.PluralRules('en', { type: 'ordinal' }).select(Number(n));
            const ordinal = n + ({ one: 'st', two: 'nd', few: 'rd', other: 'th' })[suffix];
            url = 'https://www.congress.gov/bill/' + ordinal + '-congress/' + kind + '/' + digits(data.number) + '/text';
            quote = field(data.title);
            break;
        }
        case 'federal-register':
            url = web(data.html_url, 'www.federalregister.gov');
            if (!new URL(url).pathname.startsWith('/documents/')) throw new Error('Expected Federal Register document');
            quote = field(data.title);
            break;
    }
    const id = normalizeExternalId(entity?.id);
    if (!/^(lei:|wikidata:)/.test(id)) throw new Error('Expected LEI or Wikidata ID');
    return { url: web(url), quote, type: 'primary record', targets: [web(commentaryUrl)], entity: { id, name: field(entity.name) } };
}

export function mapRecord(family, row) {
    const { source } = row;
    if (typeof family !== 'string' || typeof source !== 'string' || !Object.hasOwn(BRIDGES, family)
        || !Object.hasOwn(BRIDGES[family].sources, source)) throw new Error('Unexpected bridge source');
    const record = family === 'science-integrity' ? science(row) : filing(row);
    if (record.targets.includes(record.url)) throw new Error('Self-referencing notice');
    return { ...record, source, provider: BRIDGES[family].sources[source] };
}
