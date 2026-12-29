import { prepareLink, copyLink, reviewPublish, shareError } from '../share/controls.js';
import { lensPath } from '../shared/context/lens-source.js';
import { getArticle } from '../shared/archive-cache.js';

export async function shareCapture(state, publish, edit) {
    try {
        const url = state.article.url;
        const link = await prepareLink({ path: lensPath({ url }) }, edit);
        if (!link) return;
        const rec = await getArticle(url);
        if (state.article.url !== url) throw new Error('The capture changed. Try again.');
        if (rec?.publishedToRelay) return copyLink(link);
        await publish(link);
    } catch (err) { await shareError(err); }
}

export async function reviewCapture({ releaseFlags, article, comments, entities, claims, relations, primary, pubkey, relays, link, mediaType }) {
    const extras = [
        ['platformAccountPublishing', 'account links'],
        ['assessmentPublishing', 'assessments, labels and claim links'],
        ['epistemicAuditing', 'audits, predictions and extraction records'],
        ['forensicPublishing', 'forensic findings and evidence links'],
        ['truthAdjudicationPublishing', 'verdicts and integrity findings'],
        ['entityCorpusPublishing', 'entity profiles, mention notes and a public list of all owned entity keys']
    ].filter(([flag]) => releaseFlags[flag]).map(([, name]) => name);
    // A fresh, unchecked choice for each release, including republishes.
    let option, archive;
    if (mediaType) {
        option = document.createElement('label');
        option.style.cssText = 'display:flex;gap:8px;align-items:baseline;margin:12px 0;cursor:pointer';
        archive = document.createElement('input');
        archive.type = 'checkbox';
        option.append(archive, `Also archive the ${mediaType} file to Blossom (requires the local companion)`);
    }
    const approved = await reviewPublish({ pubkey, relays, link, option, lines: [
        '1 full article with source URL, metadata and tags\n' + article.title + '\n' + article.url,
        comments + ' comments · ' + claims + ' claims · ' + relations + ' relationships · ' + entities.length + ' entity records',
        ...(entities.length || releaseFlags.entityCorpusPublishing ? ['Entity signing keys (including any legacy profiles)\n' +
            [...new Set([primary?.pubkey, ...entities.map(e => e.keypair?.pubkey)].filter(Boolean))].join('\n')] : []),
        ...(extras.length ? ['Additional enabled batches depend on earlier results and can include ' + extras.join(', ') + '.'] : []),
        ...(releaseFlags.blossomArchiving ? [
            'X-Ray may upload images, screenshots, source documents and captions directly to Blossom before publishing.'
        ] : [])
    ] });
    return approved ? { archiveMedia: !!archive?.checked } : null;
}
