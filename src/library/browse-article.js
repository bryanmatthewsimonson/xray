import { el } from './dom.js';
import { createCoverLoader, fetchCover } from './cover-cache.js';
import { coverUrl, webUrl } from './browse-model.js';
import { ContentExtractor } from '../shared/content-extractor.js';
import { EventBuilder } from '../shared/event-builder.js';
import { getArticle } from '../shared/archive-cache.js';
import { archivedDraftIsCanonical, archivedDraftSource } from '../shared/archive-draft.js';
import { EntityModel } from '../shared/entity-model.js';
import { markTurns, speakerNames } from './speakers.js';

export async function articleText(entry, retrieve = getArticle) {
    if (entry.event) return entry.event.content.slice(entry.start);
    const record = await retrieve(entry.url);
    if (!record?.article || (entry.articleHash && record.articleHash !== entry.articleHash)) {
        throw new Error('The local copy has changed or is unavailable. Go back and refresh the Library.');
    }
    const a = record.article;
    const draft = archivedDraftSource(a);
    const useDraft = draft && (!a.content || await archivedDraftIsCanonical({
        ...a, _articleHash: record.articleHash
    }));
    return EventBuilder.assembleArticleBody(useDraft
        ? { ...a, content: draft, _contentIsMarkdown: true }
        : { ...a, content: a.content || a.textContent || '' });
}

// Compare and its evidence verifier use the same inert text as Research.
// A numbered voice can only borrow a name from this exact edition.
export async function comparisonBody(entry, images = false) {
    const transcript = entry.diarized || entry.event?.tags?.some(t => t[0] === 'transcript_meta');
    const record = transcript && entry.url ? await getArticle(entry.url) : null;
    const text = await articleText(entry, record ? () => record : getArticle);
    const body = readingBody(text, images);
    if (!transcript) return { body };
    const article = record && record.articleHash === entry.articleHash ? record.article : null;
    const speakers = speakerNames(article, entry.event, await EntityModel.getAll());
    return { body, speakers, turns: markTurns(body, speakers, article?.timeMap) };
}

export function sourceLink(href, label) {
    const node = el('a', '', label);
    node.href = href;
    node.target = '_blank';
    node.rel = 'noopener noreferrer';
    return node;
}

// Keep publisher markup inert. Only the guarded raster loader gets to
// initiate image requests, including for raw HTML in a signed article.
const BLOCKS = new Set(('p br b strong i em s del u code pre h1 h2 h3 h4 h5 h6 ul ol li blockquote hr ' +
    'sup sub figure figcaption table thead tbody tfoot tr th td caption details summary').split(' '));
export function readingBody(text, images) {
    const body = el('div', 'shelf-body');
    const html = ContentExtractor.markdownToHtml(text);
    const parsed = new DOMParser().parseFromString('<template>' + html + '</template>', 'text/html');
    const append = (parent, source) => {
        for (const child of source.childNodes) {
            if (child.nodeType === Node.TEXT_NODE) {
                parent.append(child.textContent);
                continue;
            }
            const tag = child.localName;
            if (!tag) continue;
            if (tag === 'img') {
                const url = webUrl(child.getAttribute('src'));
                if (images && coverUrl(url)) {
                    parent.append(picture(url, child.alt));
                } else if (url) {
                    parent.append(sourceLink(url, child.alt || 'View image'));
                } else if (child.alt) parent.append(child.alt);
                continue;
            }
            const href = tag === 'a' && webUrl(child.getAttribute('href'));
            const node = href ? sourceLink(href, '') : BLOCKS.has(tag) ? el(tag) : parent;
            if (tag === 'ol') node.start = child.start;
            if (tag === 'th' || tag === 'td') {
                node.colSpan = Math.min(100, child.colSpan);
                node.rowSpan = Math.min(100, child.rowSpan);
            }
            if (node !== parent) parent.append(node);
            append(node, child);
        }
    };
    append(body, parsed.querySelector('template').content);
    if (!body.hasChildNodes()) body.textContent = text || 'This edition has no body text.';
    return body;
}

function picture(src, alt) {
    const frame = el('span', 'article-picture');
    frame.dataset.src = src;
    frame.dataset.alt = alt || '';
    return frame;
}

// Reuse the cover request policy and browser HTTP cache, but keep the
// full resolution of a chart. Never replace it with a card thumbnail.
async function original(bytes, type) {
    const blob = new Blob([bytes], { type });
    const image = await createImageBitmap(blob);
    try { return Math.min(image.width, image.height) >= 16 ? blob : null; }
    finally { image.close(); }
}

export function showPictures(body, entry, allowCovers) {
    const frames = [...body.querySelectorAll('.article-picture')];
    if (entry.covers?.length && !frames.some(f => entry.covers.includes(f.dataset.src))) {
        const hero = picture(entry.covers[0], '');
        hero.classList.add('article-hero');
        body.prepend(hero);
        frames.unshift(hero);
    }
    const queue = new Set();
    let active = 0;
    const observer = new IntersectionObserver(batch => {
        for (const e of batch) {
            if (e.isIntersecting) queue.add(e.target);
            else queue.delete(e.target);
        }
        drain();
    }, { rootMargin: '280px' });
    const cachedCover = createCoverLoader();
    async function load(frame) {
        const { src, alt } = frame.dataset;
        const hero = frame.classList.contains('article-hero');
        const blob = await (hero ? cachedCover(entry.covers, allowCovers) : fetchCover(src, { resize: original })).catch(() => null);
        if (!frame.isConnected) return;
        if (!blob) {
            if (hero) frame.remove();
            else frame.replaceWith(sourceLink(src, alt || 'View image'));
            return;
        }
        const img = el('img');
        img.alt = alt;
        const url = URL.createObjectURL(blob);
        img.onload = img.onerror = () => URL.revokeObjectURL(url);
        img.src = url;
        frame.replaceChildren(img);
    }
    function drain() {
        while (active < 4 && queue.size) {
            const frame = queue.values().next().value;
            queue.delete(frame);
            observer.unobserve(frame);
            if (!frame.isConnected) continue;
            active++;
            load(frame).finally(() => { active--; drain(); });
        }
    }
    frames.forEach(frame => observer.observe(frame));
    return () => { queue.clear(); observer.disconnect(); };
}

export function colorSeed(key) {
    let n = 0;
    for (const ch of key) n = (Math.imul(31, n) + ch.charCodeAt(0)) >>> 0;
    return n;
}

// Only enqueue cards near the viewport. Rebuilding the feed discards
// pending frames, while any download already underway can finish caching.
export function createCoverRenderer() {
    const load = createCoverLoader();
    const waiting = new Set();
    const jobs = new WeakMap();
    let active = 0;
    const observer = new IntersectionObserver(entries => {
        for (const { target, isIntersecting } of entries) {
            if (isIntersecting && target.isConnected) waiting.add(target);
            else waiting.delete(target);
        }
        drain();
    }, { rootMargin: '180px' });

    function omit(frame) {
        frame.parentElement?.classList.add('text-only');
        frame.remove();
    }

    async function paint(frame) {
        const { sources, allowDownload } = jobs.get(frame);
        const blob = await load(sources, allowDownload);
        if (!frame.isConnected) return;
        if (!blob) return omit(frame);
        const img = el('img');
        img.alt = '';
        img.decoding = 'async';
        const src = URL.createObjectURL(blob);
        img.onload = () => URL.revokeObjectURL(src);
        img.onerror = () => {
            URL.revokeObjectURL(src);
            omit(frame);
        };
        img.src = src;
        frame.append(img);
    }

    function drain() {
        while (active < 4 && waiting.size) {
            const frame = waiting.values().next().value;
            waiting.delete(frame);
            observer.unobserve(frame);
            if (!frame.isConnected) continue;
            active++;
            paint(frame).catch(() => omit(frame)).finally(() => {
                active--;
                drain();
            });
        }
    }

    return {
        reset() {
            observer.disconnect();
            waiting.clear();
        },
        render(sources, allowDownload) {
            const frame = el('div', 'shelf-cover');
            frame.setAttribute('aria-hidden', 'true');
            jobs.set(frame, { sources, allowDownload });
            observer.observe(frame);
            return frame;
        }
    };
}
