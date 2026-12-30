import { BRIDGES, Crypto, bridgeMarker, bridgePackTags, buildEvent, derivePlatformAccountPubkey, readDirectory, verifyBundle } from './dist/protocol.js';
import { mapRecord } from './sources.mjs';

const value = (event, key) => event.tags.find(t => t[0] === key)?.[1];

export async function buildBundle({ family, records }, keys, createdAt = Math.floor(Date.now() / 1000)) {
    if (!Array.isArray(records) || !records.length || records.length > 100) throw new Error('Expected 1–100 records');
    const bots = Object.keys(BRIDGES).map(k => {
        if (!/^[0-9a-f]{64}$/.test(keys?.[k])) throw new Error('Invalid bridge keys');
        return Crypto.getPublicKey(keys[k]);
    });
    if (new Set(bots).size !== bots.length) throw new Error('Use distinct bridge keys');
    const rows = records.map(row => mapRecord(family, row));
    const key = keys[family], userPubkey = Crypto.getPublicKey(key);
    const common = { userPubkey, createdAt };
    const events = [await Crypto.signEvent({
        kind: 30000, created_at: createdAt, pubkey: userPubkey, content: '', tags: bridgePackTags(family, userPubkey)
    }, key)];
    const entities = new Map(), notices = new Set();
    for (const { source, provider, url, targets, type, quote, paper, entity } of rows) {
        const provenance = [
            ['t', 'bridge:' + family], ['suggested-by', 'bridge:' + family],
            ['bridge-source', source, url], ['bridge-type', type]
        ];
        const sign = async event => {
            event.tags.push(...provenance);
            events.push(await Crypto.signEvent(event, key));
        };
        const title = 'Automated bridge · ' + provider + ' · ' + type + ' — ' + quote;
        // Indent the untrusted title as literal Markdown, preserving the exact
        // selector. The hash describes only this notice, never the paper.
        const content = ['Automated bridge · ' + provider + ' · ' + type, '    ' + quote,
            ...targets.map(t => '    ' + t)].join('\n\n');
        const article = await buildEvent('capture-article', { ...common, article: {
            url, title, content, publishedAt: createdAt,
            ...(paper && { scholar: { doi: paper } }),
            respondsTo: targets.map(target => ({ target, relationship: 'contextualizes' })),
            links: targets.map(target => ({ url: target, text: paper ? 'Original paper' : 'Commentary' }))
        } });
        // Keep distinct papers and commentary links at separate coordinates.
        const id = await Crypto.sha256(JSON.stringify([source, url, targets, entity?.id]));
        if (notices.has(id)) throw new Error('Duplicate notice in batch');
        notices.add(id);
        article.tags.find(t => t[0] === 'd')[1] = 'bridge_' + id;
        if (entity) {
            const subject = await derivePlatformAccountPubkey('bridge-entity', entity.id);
            article.tags.push(['p', subject, '', 'about'], ['i', entity.id, ''], ['link', url, 'Primary record']);
            if (entities.has(subject) && entities.get(subject) !== entity.name) throw new Error('Conflicting subject names');
            if (!entities.has(subject)) {
                const record = await buildEvent('entity-record', { ...common, externalIds: [entity.id],
                    entity: { id: 'entity_' + subject, subject_pubkey: subject, name: entity.name, type: 'organization' },
                    about: 'Automated bridge · operator-supplied subject link'
                });
                if (entity.id.startsWith('lei:')) record.tags.push(['k', 'lei']);
                await sign(record);
                entities.set(subject, entity.name);
            }
        }
        await sign(article);
        if (paper) {
            const claim = await buildEvent('claim', { ...common, articleUrl: url, articleTitle: title, claim: {
                id: 'claim_' + id, text: quote, quote, article_hash: value(article, 'x'), created: createdAt,
                anchor: [{ type: 'TextQuoteSelector', exact: quote }]
            } });
            claim.tags.push(['i', 'doi:' + paper], ['k', 'doi'], ...targets.map(target => ['r', target]));
            await sign(claim);
        }
    }
    return { events };
}

export async function checkBundle(bundle) {
    const inputs = bundle?.events;
    if (!Array.isArray(inputs) || inputs.length < 3 || inputs.length > 201) throw new Error('Invalid bundle size');
    const [{ family, pubkey, event }] = await readDirectory({ version: 1, packs: [inputs[0]] });
    const { events, rejected } = await verifyBundle(inputs.slice(1));
    const kinds = family === 'science-integrity' ? [30023, 30040] : [30023, 30071];
    if (rejected || kinds.some(kind => !events.some(e => e.kind === kind)) || events.some(e =>
        !kinds.includes(e.kind) || e.pubkey !== pubkey || bridgeMarker(e) !== 'bridge:' + family
        || !Object.hasOwn(BRIDGES[family].sources, value(e, 'bridge-source')))) throw new Error('Invalid bridge release');
    return [event, ...events];
}
