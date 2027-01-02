// The dossier carries summaries of the entire archive. Derive case
// membership before reading bodies, including sources tagged without claims.
import { deriveArticleRows } from '../shared/case-dossier.js';
import { getArticleByHash } from '../shared/archive-cache.js';

export async function caseSourceRecords(data, { read = getArticleByHash, metadataOnly = false } = {}) {
    const { rows } = deriveArticleRows(data);
    const byUrl = new Map(data.articles.map(r => [r.url, r]));
    const records = [];
    for (const row of rows) {
        const summary = byUrl.get(row.url);
        if (!summary?.article) continue;
        const rec = summary.urlHash ? await read(summary.urlHash) : summary;
        if (!rec?.article || rec.url !== row.url) continue;
        if (rec.articleHash !== summary.articleHash) throw new Error('A case capture changed. Refresh the case and try again.');
        const { title, links, references, scholar, byline, authorName, siteName } = rec.article;
        records.push({
            url: rec.url, articleHash: rec.articleHash, cachedAt: rec.cachedAt, captureUrl: rec.captureUrl,
            article: metadataOnly ? { title, links, references, scholar, byline, authorName, siteName, videoMeta: summary.article.videoMeta,
                excerpt: summary.article.excerpt?.slice?.(0, 1600) } : rec.article
        });
    }
    return records;
}
