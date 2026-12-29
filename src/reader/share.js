import { prepareLink, copyLink, reviewPublish, shareError } from '../share/controls.js';
import { lensPath } from '../shared/context/lens-source.js';
import { getArticle } from '../shared/archive-cache.js';
import { isEnabled } from '../shared/metadata/feature-flags.js';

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

export function reviewCapture({ article, comments, entities, claims, relations, primary, pubkey, relays, link }) {
    const extras = [
        ['platformAccountPublishing', 'account links'],
        ['assessmentPublishing', 'assessments, labels and claim links'],
        ['epistemicAuditing', 'audits, predictions and extraction records'],
        ['forensicPublishing', 'forensic findings and evidence links'],
        ['truthAdjudicationPublishing', 'verdicts and integrity findings'],
        ['entityCorpusPublishing', 'entity profiles, mention notes and a public list of all owned entity keys']
    ].filter(([flag]) => isEnabled(flag)).map(([, name]) => name);
    return reviewPublish({ pubkey, relays, link, lines: [
        '1 full article with source URL, metadata and tags\n' + article.title + '\n' + article.url,
        comments + ' comments · ' + claims + ' claims · ' + relations + ' relationships · ' + entities.length + ' entity records',
        ...(entities.length || isEnabled('entityCorpusPublishing') ? ['Entity signing keys (including any legacy profiles)\n' +
            [...new Set([primary?.pubkey, ...entities.map(e => e.keypair?.pubkey)].filter(Boolean))].join('\n')] : []),
        ...(extras.length ? ['Additional enabled batches depend on earlier results and can include ' + extras.join(', ') + '.'] : []),
        'Configured media archiving may upload assets to Blossom before publication.'
    ] });
}
