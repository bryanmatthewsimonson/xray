// Search only the metadata already supplied by the archive or case.
// URL equivalence is a ranking hint, never authorization to link editions.
import { youtubeVideoId } from './media-key.js';
import { normalize } from './metadata/url-normalizer.js';
import { resolveWithMap } from './url-aliases.js';

export function captureTitle(r) {
    return r.article?.title || r.title || r.url;
}

function fold(value) {
    return String(value || '').normalize('NFKD').toLowerCase()
        .replace(/\p{M}/gu, '').replace(/['’]/g, '')
        .replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

function key(url, aliases) {
    if (!url || typeof url !== 'string') return '';
    const address = resolveWithMap(aliases, url);
    const video = youtubeVideoId(address);
    return video ? 'video:' + video : address;
}

function pastedUrl(text) {
    const match = text.match(/(?:https?:\/\/|(?:www\.|youtu\.be\/|youtube\.com\/))[^\s<>"']+/i);
    if (!match) return '';
    const url = match[0].replace(/[.,;!?)\]]+$/, '');
    return /^https?:/i.test(url) ? url : 'https://' + url;
}

export function captureByline(record) {
    const a = record.article || {};
    return [...new Set([a.byline || a.authorName || a.author, a.videoMeta?.channelName, a.siteName]
        .filter(x => typeof x === 'string' && x.trim()))].join(' · ');
}

export function createCaptureSearch(records, aliases = {}) {
    const index = records.map(record => {
        const article = record.article || {};
        const title = fold(captureTitle(record));
        const url = fold([record.url, record.captureUrl].join(' '));
        const metadata = fold(captureByline(record));
        const fields = [title, url, metadata, fold(article.excerpt), fold(article.description)].join(' ');
        return { record, title, url, metadata, fields, canonical: normalize(record.url),
            keys: [key(record.url, aliases), key(record.captureUrl, aliases)].filter(Boolean) };
    });

    return function search(query, { from, hint = '', href = '' } = {}) {
        const text = query.trim();
        const needle = fold(text);
        const words = needle.split(' ').filter(Boolean);
        const direct = key(pastedUrl(text), aliases);
        const origin = normalize(from?.url);
        const selected = key(href || pastedUrl(hint), aliases);
        const cues = [...new Set(fold(hint).split(' ').filter(w => w.length >= 4))].slice(0, 16);
        const links = from?.article?.links;
        const linked = new Set(Array.isArray(links) ? links.map(l => key(l?.url, aliases)).filter(Boolean) : []);
        const results = [];
        for (const { record, title, url, metadata, fields, keys, canonical } of index) {
            if (from && (record.articleHash === from.articleHash || canonical === origin)) continue;
            let score = 0, reason = '';
            if (direct && keys.includes(direct)) {
                score = 200;
                reason = 'URL match';
            } else if (text) {
                if (!words.length || !words.every(w => fields.includes(w))) continue;
                if (title === needle) score = 120;
                else if (title.startsWith(needle)) score = 105;
                else if (title.includes(needle)) score = 100;
                else if (url.includes(needle)) score = 90;
                else if (words.every(w => title.includes(w))) score = 85;
                else if (words.every(w => (title + ' ' + url + ' ' + metadata).includes(w))) score = 70;
                else { score = 40; reason = 'In excerpt'; }
            } else if (selected && keys.includes(selected)) {
                score = 200;
                reason = 'Selected link';
            } else if (keys.some(k => linked.has(k))) {
                score = 100;
                reason = 'Linked in text';
            } else if (cues.length) {
                const hits = cues.filter(w => title.includes(w) || metadata.includes(w)).length;
                if (hits >= Math.min(2, cues.length)) {
                    score = 10 + hits;
                    reason = 'Similar wording';
                }
            }
            results.push({ record, score, reason });
        }
        return results.sort((a, b) => b.score - a.score || (b.record.cachedAt || 0) - (a.record.cachedAt || 0)
            || captureTitle(a.record).localeCompare(captureTitle(b.record)));
    };
}
