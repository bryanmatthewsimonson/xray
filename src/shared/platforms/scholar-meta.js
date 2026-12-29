// Scholarly metadata extraction — Phase 18 C2
// (docs/COMPLEX_CONTENT_DESIGN.md §4.3).
//
// Publishers of papers embed rich, standardized metadata in meta tags
// (Highwire `citation_*`, Dublin Core, PRISM) that Readability ignores.
// This module reads them into a `scholar` record on the capture: DOI,
// arXiv id+version, journal, authors, publication date. Metadata only —
// the captured text is always what the page said.
//
// Runs generically for every capture (the comment-extractor pattern):
// on non-scholarly pages every probe misses and it returns null.
// Testable with a stub document ({querySelectorAll}, elements with
// getAttribute).

const DOI_RE = /\b(10\.\d{4,9}\/[^\s"'<>]+)/;
const DOI_FIELDS = ['citation_doi', 'dc.identifier', 'prism.doi', 'bepress_citation_doi'];

// Discovery is stricter than capture. Accept a bounded whole identifier,
// never a substring of prose, a reference list, or a URL with a query.
export function discoveryDoi(value) {
    if (typeof value !== 'string' || value.length > 256) return null;
    const raw = value.trim().replace(/^(?:doi:\s*|https?:\/\/(?:dx\.)?doi\.org\/)/i, '');
    return /^10\.\d{4,9}\/[-._;()/:a-z0-9]+$/i.test(raw) ? 'doi:' + raw.toLowerCase() : null;
}

// undefined means no declaration. null vetoes discovery for ambiguous
// metadata, even if a previous capture retained just the first value.
export function documentDoi(doc) {
    let key;
    for (const meta of doc?.querySelectorAll?.('meta') || []) {
        const name = (meta.getAttribute('name') || meta.getAttribute('property') || '').toLowerCase();
        if (!DOI_FIELDS.includes(name)) continue;
        const value = (meta.getAttribute('content') || '').trim();
        if (!value || (name === 'dc.identifier' && !/^(?:doi:|10\.|https?:\/\/(?:dx\.)?doi\.org\/)/i.test(value))) continue;
        const next = discoveryDoi(value);
        if (!next || (key && key !== next)) return null;
        key = next;
    }
    return key;
}
// Two id generations: new-style `2401.12345` (YYMM.NNNNN, 2007+) and
// old-style `hep-th/9901001` / `math.GT/0309136` /
// `cond-mat.mes-hall/0212413` (archive.subject/YYMMNNN, SEVEN digits —
// the earliest pattern demanded eight and never matched a pre-2007
// paper's URL; subject classes are 2–12 letters and may themselves be
// hyphenated, so a two-letter class assumption missed mes-hall etc.).
const ARXIV_ID = /^(?:arxiv:)?((?:[a-z][a-z-]*(?:\.[a-z-]{2,12})?\/\d{2}(?:0[1-9]|1[0-2])\d{3})|\d{2}(?:0[1-9]|1[0-2])\.\d{4,5})(?:v([1-9]\d{0,5}))?$/i;

// A bare identifier can coexist with one explicit revision. Two different
// revisions on the same record are ambiguous, even when the paper agrees.
export function arxivIdentity(values) {
    let id, version;
    for (const value of values) {
        if (value === undefined) continue;
        const match = typeof value === 'string' && value.length <= 96 && ARXIV_ID.exec(value);
        if (!match || (id && id.toLowerCase() !== match[1].toLowerCase())
            || (version && match[2] && version !== Number(match[2]))) return null;
        id ||= match[1];
        if (match[2]) version = Number(match[2]);
    }
    return id ? { id, version, key: 'arxiv:' + id.toLowerCase() } : undefined;
}

export function arxivUrlId(url) {
    let u;
    try { u = new URL(url); } catch { return undefined; }
    if (!/^https?:$/.test(u.protocol) || u.username || u.password) return undefined;
    const paper = /^(?:(?:www|export)\.)?arxiv\.org$/.test(u.hostname);
    const rendition = ['ar5iv.labs.arxiv.org', 'ar5iv.org'].includes(u.hostname);
    const path = /^\/(abs|pdf|html)\/(.+?)\/?$/.exec(u.pathname);
    if (!path || !(paper || (rendition && path[1] === 'html'))) return undefined;
    return path[1] === 'pdf' ? path[2].replace(/\.pdf$/i, '') : path[2];
}

export function documentIdentifiers(doc) {
    const paper = arxivIdentity(metaContents(doc, 'citation_arxiv_id'));
    const arxiv = paper ? paper.key + (paper.version ? 'v' + paper.version : '') : paper;
    return { doi: documentDoi(doc), arxiv };
}

function metaContent(doc, names) {
    const metas = doc.querySelectorAll ? doc.querySelectorAll('meta') : [];
    const wanted = new Set(names.map((n) => n.toLowerCase()));
    for (const m of metas) {
        const name = String((m.getAttribute && (m.getAttribute('name') || m.getAttribute('property'))) || '').toLowerCase();
        if (!wanted.has(name)) continue;
        const content = m.getAttribute && m.getAttribute('content');
        if (content && content.trim()) return content.trim();
    }
    return '';
}

function metaContents(doc, name) {
    const metas = doc.querySelectorAll ? doc.querySelectorAll('meta') : [];
    const out = [];
    for (const m of metas) {
        const n = String((m.getAttribute && (m.getAttribute('name') || m.getAttribute('property'))) || '').toLowerCase();
        if (n !== name) continue;
        const content = m.getAttribute && m.getAttribute('content');
        if (content && content.trim()) out.push(content.trim());
    }
    return out;
}

function cleanDoi(raw) {
    const m = DOI_RE.exec(String(raw || ''));
    if (!m) return null;
    // Trailing punctuation from prose/URLs is never part of a DOI.
    return m[1].replace(/[).,;\]]+$/, '');
}

/**
 * Extract scholarly metadata from a document (and its URL).
 *
 * @param {Document|object} doc   real or stub document
 * @param {string} [url]          the page URL (arXiv/doi.org shapes)
 * @returns {object|null} { doi?, arxiv_id?, arxiv_version?, journal?,
 *                          authors?: string[], published? } or null
 */
export function extractScholarlyMeta(doc, url = '') {
    if (!doc) return null;
    const out = {};

    const doi = cleanDoi(
        metaContent(doc, DOI_FIELDS)
        // URL query/fragment (utm params, #anchors) are never part of
        // the DOI — cut them before the match or they ride into the
        // doi tag and the NIP-73 i tag.
        || (String(url).includes('doi.org/') ? String(url).split(/[?#]/)[0] : '')
    );
    if (doi) out.doi = doi;

    const paper = arxivIdentity([...metaContents(doc, 'citation_arxiv_id'), arxivUrlId(url)]);
    if (paper) {
        out.arxiv_id = paper.id;
        if (paper.version) out.arxiv_version = paper.version;
    }

    const journal = metaContent(doc, ['citation_journal_title', 'prism.publicationname']);
    if (journal) out.journal = journal;

    const authors = metaContents(doc, 'citation_author');
    if (authors.length) out.authors = authors;

    const published = metaContent(doc, ['citation_publication_date', 'citation_date', 'dc.date', 'prism.publicationdate']);
    if (published) out.published = published;

    return Object.keys(out).length ? out : null;
}
