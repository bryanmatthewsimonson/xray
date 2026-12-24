// Run inside a disposable extension tab with requests blocked by the smoke proxy.
import { Storage } from '../../src/shared/storage.js';
import { EntityModel } from '../../src/shared/entity-model.js';
import { saveArticle } from '../../src/shared/archive-cache.js';
import { recordPublished } from '../../src/shared/event-journal.js';
import { Crypto } from '../../src/shared/crypto.js';
import { EventBuilder } from '../../src/shared/event-builder.js';
import { ClaimModel } from '../../src/shared/claim-model.js';
import { QuoteModel } from '../../src/shared/quote-model.js';
import { QuestionModel } from '../../src/shared/question-model.js';
import { buildDiarizedBody } from '../../src/shared/diarized-transcript.js';
import { ContentExtractor } from '../../src/shared/content-extractor.js';
import { setOverride } from '../../src/shared/metadata/feature-flags.js';

window.seedLibrary = async () => {
    const relay = 'ws://127.0.0.1:1';
    const signer = await Storage.primaryIdentity.generate();
    await Storage.preferences.set({ signing_method: 'local', default_relays: [relay] });
    await setOverride('assessmentPublishing', true);
    const watchUrl = 'https://www.youtube.com/watch?v=G2h_JFpPz00';
    const { markdown, timeMap, transcriptMeta } = buildDiarizedBody({
        platform: 'youtube', watchUrl, result: { segments: [
            { start: 15.5, end: 19, speaker: 'SPEAKER_00', text: 'Where did the sampling take place?' },
            { start: 21, end: 30, speaker: 'SPEAKER_01', text: 'We moved three stations.' }
        ] }
    });
    await saveArticle({ article: {
        title: 'A conversation about sampling', url: watchUrl, platform: 'youtube', contentType: 'transcript',
        content: ContentExtractor.markdownToHtml(markdown), markdown, timeMap, transcript_meta: transcriptMeta,
        entities: [{ entity_id: 'entity_host', context: 'Speaker 1', type: 'person', name: 'Ava Reed' },
            { entity_id: 'entity_guest', context: 'Speaker 2', type: 'person', name: 'Maya Ortiz' }]
    } });
    await ClaimModel.create({ source_url: watchUrl, source: 'Speaker 2',
        text: 'The team relocated three stations.', quote: 'We moved three stations.' });
    await ClaimModel.create({ source_url: watchUrl, text: 'Volunteers conducted the survey.',
        quote: 'This fabricated quotation does not occur in the transcript.' });
    const project = await EntityModel.create({
        name: 'River restoration', type: 'case', description: 'How has water quality changed since the dam was removed?'
    });
    const first = {
        url: 'https://smoke.test/report', domain: 'smoke.test', title: 'What the new river samples show',
        content: '<p>A private draft</p><p>By late summer, the river looked clear from the footbridge. But the view from the bank told only part of the story.</p>' +
            '<p>Eight of the twelve sampling sites met the oxygen target this summer. Last year, only five did.</p>' +
            '<h2>What changed downstream?</h2><p>Three stations were moved upstream in April. The team has yet to release results for the nine stations that stayed in place.</p>' +
            '<p>“We need a second season before we can call this a trend,” said Maya Ortiz, who led the survey.</p>',
        siteName: 'Field Notes', byline: 'M. Chen', publishedAt: Date.UTC(2025, 8, 9) / 1000,
        entities: [{ entity_id: project.id, type: 'case', name: project.name }]
    };
    await saveArticle({ article: first });
    await saveArticle({ article: {
        title: 'The 2024 baseline', url: 'https://smoke.test/baseline', publishedAt: Date.UTC(2024, 9, 20) / 1000,
        siteName: 'Annual review', content: 'In 2024, five of twelve sites cleared the summer oxygen threshold.'
    } });
    await ClaimModel.create({ source_url: first.url, source: 'M. Chen', is_key: true,
        text: 'Eight sites met the summer oxygen target.', quote: 'Eight of the twelve sampling sites met the oxygen target this summer.' });
    await ClaimModel.create({ source_url: 'https://smoke.test/baseline', source: 'Annual review',
        text: 'Five sites met the target in 2024.', quote: 'In 2024, five of twelve sites cleared the summer oxygen threshold.' });
    for (const [slug, year, title, text] of [
        ['update', 2025, 'Revisiting our September report', 'Eight sites did not meet the summer oxygen target after recalibration.'],
        ['pilot', 2023, 'The pilot survey', 'Six sites met a lower oxygen target in the pilot survey.'],
        ['unrelated', 2024, 'Housing report', 'Rents increased downtown last year.']
    ]) {
        const url = 'https://smoke.test/' + slug;
        await saveArticle({ article: { title, url, content: text, publishedAt: Date.UTC(year, 10, 1) / 1000 } });
        await ClaimModel.create({ source_url: url, source: slug === 'unrelated' ? 'R. Hall' : 'M. Chen', text, quote: text });
    }
    await QuoteModel.create({ source_url: first.url, speaker: 'Maya Ortiz', verbatim: 'We need a second season before we can call this a trend' });
    await QuestionModel.create({ source_url: first.url, verbatim: 'What changed downstream?', answer_status: 'answered_in_source',
        in_source_answer: 'Three stations were moved upstream in April.' });
    const draft = await EventBuilder.buildArticleEvent({
        ...first, content: 'The **published edition**.\n\n![Inline](https://smoke.test/pixel.png)',
        featuredImage: 'https://smoke.test/hero.png'
    }, [], signer.pubkey, []);
    const event = await Crypto.signEvent(draft, signer.privateKey);
    await recordPublished(event, { results: [{ url: relay, success: true }] });
    const plain = await EventBuilder.buildArticleEvent({
        title: 'Interview before diarization', url: watchUrl, platform: 'youtube', content: 'A plain transcript.'
    }, [], signer.pubkey);
    plain.created_at = event.created_at - 60;
    await recordPublished(await Crypto.signEvent(plain, signer.privateKey), { results: [{ url: relay, success: true }] });
};
