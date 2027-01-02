// Private, directional identifications between captured editions. Never
// amend article.links, respondsTo, the body, or a claim's evidence.
import { Storage } from './storage.js';
import { normalize } from './metadata/url-normalizer.js';

const KEY = 'source_references';
export const REFERENCE_TYPES = ['references', 'quotes', 'responds to'];

function endpoint(record) {
    return { url: normalize(record.url), articleHash: record.articleHash };
}

export function sameEdition(a, b) {
    return !!a && !!b && a.articleHash === b.articleHash && normalize(a.url) === normalize(b.url);
}

function validEndpoint(e) {
    return typeof e?.url === 'string' && !!e.url && typeof e.articleHash === 'string'
        && /^[0-9a-f]{64}$/.test(e.articleHash);
}

function validReference(r) {
    return validEndpoint(r?.from) && validEndpoint(r.to)
        && r.from.articleHash !== r.to.articleHash && normalize(r.from.url) !== normalize(r.to.url)
        && REFERENCE_TYPES.includes(r.relationship) && typeof r.passage === 'string'
        && (r.citingQuote === undefined || typeof r.citingQuote === 'string')
        && (r.passageStart === undefined || (Number.isSafeInteger(r.passageStart) && r.passageStart >= 0))
        && Array.isArray(r.mentions) && r.mentions.every(m => typeof m === 'string');
}

async function readMap() {
    const map = await Storage.getStrict(KEY, {});
    if (!map || typeof map !== 'object' || Array.isArray(map)) throw new Error('Unreadable source references.');
    return map;
}

export async function listSourceReferences() {
    return Object.entries(await readMap()).filter(([id, r]) => r?.id === id && validReference(r)).map(([, r]) => r);
}

function changeReference(change) {
    const write = async () => {
        const map = await readMap();
        const result = change(map);
        if (!await Storage.set(KEY, map)) throw new Error('Could not save source references.');
        return result;
    };
    return globalThis.navigator?.locks ? navigator.locks.request('xray.' + KEY, write) : write();
}

export function saveSourceReference({ from, to, relationship, passage = '', passageStart, citingQuote = '', mention = '' }) {
    return changeReference(map => {
        const ref = { from: endpoint(from), to: endpoint(to), relationship, passage: passage.trim(), mentions: [] };
        if (citingQuote.trim()) ref.citingQuote = citingQuote.trim();
        if (ref.passage && passageStart !== undefined) ref.passageStart = passageStart;
        if (!validReference(ref)) throw new Error('Choose two different archived editions and a relationship.');
        const prior = Object.values(map).find(r => validReference(r) && sameEdition(ref.from, r.from) && sameEdition(ref.to, r.to));
        ref.id = prior?.id || crypto.randomUUID();
        ref.mentions = [...new Set([...(prior?.mentions || []), mention].filter(Boolean))];
        map[ref.id] = ref;
        return ref;
    });
}

export function removeSourceReference(id) {
    return changeReference(map => { delete map[id]; });
}

// Only direct links whose two endpoints still match the caller's scope
// survive. The reverse direction is for browsing only.
export function manualReferenceRows(references, from, members) {
    const rows = [];
    for (const r of references) {
        if (!sameEdition(r?.from, from) || !validReference(r)) continue;
        const member = members.find(m => sameEdition(m, r.to));
        if (member) rows.push({
            status: 'resolved', match: 'manual', member, display: member.title || member.url,
            relationship: r.relationship, passage: r.passage, passageStart: r.passageStart,
            citingQuote: r.citingQuote, mentions: r.mentions
        });
    }
    return rows;
}
