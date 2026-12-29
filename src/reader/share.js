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

export async function reviewCapture({ releaseFlags, article, comments, plan, mention, claims, relations, pubkey, relays, link, mediaType }) {
    const extras = [
        ['platformAccountPublishing', 'account links'],
        ['assessmentPublishing', 'assessments, labels and claim links'],
        ['epistemicAuditing', 'audits, predictions and extraction records'],
        ['forensicPublishing', 'forensic findings and evidence links'],
        ['truthAdjudicationPublishing', 'verdicts and integrity findings']
    ].filter(([flag]) => releaseFlags[flag]).map(([, name]) => name);
    // A fresh, unchecked choice for each release, including republishes.
    const option = document.createElement('div');
    function choice(text) {
        const label = document.createElement('label');
        label.style.cssText = 'display:flex;gap:8px;align-items:baseline;margin:12px 0;cursor:pointer;white-space:pre-line';
        const box = document.createElement('input');
        box.type = 'checkbox';
        label.append(box, text);
        option.append(label);
        return box;
    }
    if (plan.subjects.length || plan.unresolved.length) {
        const details = document.createElement('details');
        const summary = document.createElement('summary');
        summary.style.cursor = 'pointer';
        summary.textContent = 'Review subjects and public fields (' + plan.subjects.length + ')';
        details.append(summary);
        const descriptions = new Map(plan.records.map(({ event }) => {
            const body = JSON.parse(event.content);
            const extra = event.tags.filter(t => ['i', 'refers_to', 'canonical'].includes(t[0])).map(t => t[1]);
            return [body.entity_pubkey, [body.about, body.nip05, ...extra].filter(Boolean).join('\n')];
        }));
        for (const row of plan.subjects) {
            const entry = document.createElement('p');
            entry.style.whiteSpace = 'pre-line';
            entry.textContent = [row.name + ' · ' + row.type, row.subject,
                descriptions.get(row.subject) ?? (row.foreign ? 'External reference' : 'Already confirmed')].join('\n');
            details.append(entry);
        }
        option.append(details);
    }
    const archive = mediaType && choice('Also archive the ' + mediaType + ' file to Blossom (requires the local companion)');
    const post = mention && choice('Also post one note to my Nostr feed linking this article and tagging ' +
        mention.name + ' (once per edition)' + (mention.quote ? '\n“' + mention.quote + '”' : ''));
    const approved = await reviewPublish({ pubkey, relays, link, option, lines: [
        '1 full article with source URL, metadata and tags\n' + article.title + '\n' + article.url,
        comments + ' comments · ' + claims + ' claims · ' + relations + ' relationships · ' + plan.records.length + ' entity records',
        ...(plan.subjects.length ? ['Subject references can link this research to previous publications under other identities.'] : []),
        ...(plan.unresolved.length ? ['Unresolved subjects will be skipped: ' + plan.unresolved.join(', ')] : []),
        ...(extras.length ? ['Additional enabled batches depend on earlier results and can include ' + extras.join(', ') + '.'] : []),
        ...(releaseFlags.blossomArchiving ? [
            'X-Ray may upload images, screenshots, source documents and captions directly to Blossom before publishing.'
        ] : [])
    ] });
    return approved ? { archiveMedia: !!archive?.checked, postMention: !!post?.checked } : null;
}
