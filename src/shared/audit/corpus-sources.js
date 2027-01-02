// Cited excerpts for news source quality and opinion premise accuracy.
// A manual identification is a lead, never an author-supplied link.
// Resolve only within the supplied archive or case. No web fetches.
import { manualReferenceRows } from '../source-references.js';
import { Utils } from '../utils.js';
import {
    collectReferenceCandidates, createReferenceResolver
} from '../reference-resolver.js';

// At most this many resolved sources ride along — the spend confirm
// discloses the added characters, and four full excerpts is already a
// substantial prompt. Deterministic pick: resolution-tier order
// (manual > doi > url > alias), then member url, so re-runs attach the same set.
export const MAX_CORPUS_SOURCES = 4;

// Per-source excerpt cap. Long enough to cover most cited passages,
// short enough that four sources stay well under the article's own
// 120k budget.
export const MAX_SOURCE_EXCERPT_CHARS = 6000;

const MATCH_RANK = { manual: -1, doi: 0, url: 1, alias: 2 };

/**
 * Pick the resolved rows that become corpus sources: deterministic
 * or manually identified (never title suggestions), self excluded, deduped by
 * member, capped. Pure.
 *
 * @param {Array} resolvedRows  resolveReferenceCandidates output
 * @param {object} [opts]
 * @param {string} [opts.selfHash]  the audited article's hash
 * @param {string} [opts.selfUrl]   the audited article's normalized url
 * @param {number} [opts.max]
 */
export function pickCorpusSources(resolvedRows, { selfHash = '', selfUrl = '', max = MAX_CORPUS_SOURCES } = {}) {
    const seen = new Set();
    const out = [];
    const rows = (resolvedRows || [])
        .filter((r) => r && r.status === 'resolved' && Object.hasOwn(MATCH_RANK, r.match) && r.member)
        .filter((r) => r.member.articleHash !== selfHash && r.member.url !== selfUrl)
        .sort((a, b) => (MATCH_RANK[a.match] ?? 9) - (MATCH_RANK[b.match] ?? 9)
            || String(a.member.url).localeCompare(String(b.member.url)));
    for (const r of rows) {
        if (seen.has(r.member.articleHash)) continue;
        seen.add(r.member.articleHash);
        out.push(r);
        if (out.length >= max) break;
    }
    return out;
}

/**
 * Project picked rows + member bodies into the entries the prompt and
 * the request carry. Pure; `bodyOf(member)` is injected.
 *
 * @returns {Array<{cited_as, member_url, member_title, match, excerpt, truncated}>}
 */
export function buildCorpusSourceEntries(picked, bodyOf, { excerptChars = MAX_SOURCE_EXCERPT_CHARS } = {}) {
    const out = [];
    for (const r of picked || []) {
        const body = String(bodyOf(r.member) || '');
        if (!body.trim()) continue;
        // A locator chooses a window in the saved text. Never append
        // user input to an excerpt or silently move a missing locator.
        const focus = r.passage ? (r.passageStart ?? body.indexOf(r.passage)) : 0;
        if (focus < 0 || (r.passage && (!body.startsWith(r.passage, focus)
            || (r.passageStart === undefined && body.lastIndexOf(r.passage) !== focus)))) continue;
        const start = Math.max(0, Math.min(body.length - excerptChars,
            focus - Math.floor((excerptChars - (r.passage?.length || 0)) / 2)));
        out.push({
            cited_as: r.display || r.member.title || r.member.url || '',
            member_url: r.member.url || '',
            member_title: r.member.title || '',
            match: r.match,
            member_hash: r.member.articleHash,
            ...(r.citingQuote && { citing_quote: r.citingQuote }),
            ...(r.passage && { reference_quote: r.passage }),
            excerpt: body.slice(start, start + excerptChars),
            truncated: body.length > excerptChars
        });
    }
    return out;
}

/** Total excerpt characters added to the comparison call — for the
 *  spend confirm (P12: disclose before spending). */
export function corpusSourcesChars(entries) {
    return (entries || []).reduce((n, e) => n + (e?.excerpt
        ? e.excerpt.length + (e.citing_quote?.length || 0) + (e.reference_quote?.length || 0) : 0), 0);
}

/** Member index rows + record lookup from archive records — the
 *  portal corpus-runner path, where all records are already in hand. */
export function memberIndexFromRecords(records, normalizeUrl) {
    const members = [];
    const recByHash = new Map();
    for (const rec of records || []) {
        if (!rec || !rec.article) continue;
        const scholar = rec.article.scholar;
        const member = {
            articleHash: rec.articleHash || `url:${normalizeUrl(rec.url || '')}`,
            url: rec.url || '',
            title: rec.article.title || null,
            doi: scholar && scholar.doi ? String(scholar.doi).toLowerCase() : null
        };
        members.push(member);
        recByHash.set(member.articleHash, rec);
    }
    return { members, recByHash };
}

/** Corpus sources for ONE record resolved against its sibling records —
 *  the portal corpus-runner path. Pure over injected pieces. */
export function corpusSourcesForRecord(rec, {
    members, recByHash, aliasMap = {}, resolveWithMapFn, extraction = null,
    assembleBody, normalizeUrl, references = [], resolveCandidate
}) {
    if (!rec || !rec.article) return [];
    const candidates = collectReferenceCandidates({
        links: rec.article.links || [],
        references: rec.article.references || [],
        mapSources: (extraction && extraction.sources) || []
    });
    const rows = manualReferenceRows(references, rec, members);
    if (candidates.length) {
        const resolve = resolveCandidate || createReferenceResolver(members, {
            resolve: u => resolveWithMapFn(aliasMap, u)
        });
        for (const candidate of candidates) rows.push(resolve(candidate));
    }
    const picked = pickCorpusSources(rows, {
        selfHash: rec.articleHash || `url:${normalizeUrl(rec.url || '')}`,
        selfUrl: normalizeUrl(rec.url || '')
    });
    return buildCorpusSourceEntries(picked, (member) => {
        const r = recByHash.get(member.articleHash);
        return r ? assembleBody(r.article) : '';
    });
}

/**
 * Gather corpus sources for ONE article about to be audited — the
 * reader path. Resolves cited DOI / URL / alias matches across the
 * whole archive alongside direct, manually identified captures.
 * Every dependency is injected so the core is testable and failures
 * degrade to [] (enrichment, never a blocker).
 *
 * @param {object} params
 * @param {object} params.article    the audited article (links/references/url)
 * @param {string} params.selfHash   its canonical hash ('' ok)
 * @param {object} params.io {
 *   listArticles(): Promise<Array<archiveRecord>>,
 *   listSourceReferences?(): Promise<Array>,
 *   getArticleExtraction(hash): Promise<record|null>,
 *   loadAliasMap(): Promise<object>,
 *   resolveWithMap(map, url): string,
 *   normalizeUrl(url): string,
 *   assembleBody(article): string }
 * @returns {Promise<{entries: Array, memberCount: number}>}
 */
export async function gatherCorpusSources({ article, selfHash = '', io }) {
    try {
        const records = await io.listArticles();
        if (!Array.isArray(records) || records.length === 0) return { entries: [], memberCount: 0 };

        const { members, recByHash } = memberIndexFromRecords(records, io.normalizeUrl);
        if (members.length === 0) return { entries: [], memberCount: 0 };

        const extraction = selfHash
            ? await io.getArticleExtraction(selfHash).catch(() => null)
            : null;
        const aliasMap = await io.loadAliasMap().catch(() => ({}));
        const references = io.listSourceReferences ? await io.listSourceReferences() : [];
        const entries = corpusSourcesForRecord({ article, articleHash: selfHash, url: article?.url }, {
            members, recByHash, aliasMap, extraction, references,
            resolveWithMapFn: io.resolveWithMap, normalizeUrl: io.normalizeUrl, assembleBody: io.assembleBody
        });
        return { entries, memberCount: members.length };
    } catch (err) {
        Utils.error('corpus-sources: gather failed (audit proceeds without)', err);
        return { entries: [], memberCount: 0 };
    }
}
