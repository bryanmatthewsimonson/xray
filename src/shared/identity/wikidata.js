// One subject per record. Conflicting declarations disable discovery.
export const isQid = id => typeof id === 'string' && /^Q[1-9]\d{0,18}$/.test(id);
const wikidata = id => typeof id === 'string' && /^wikidata:/i.test(id);

export function wikidataId(ids) {
    const values = new Set(Array.isArray(ids) ? ids.filter(wikidata) : []);
    if (values.size !== 1) return null;
    const [value] = values;
    return value.startsWith('wikidata:') && isQid(value.slice(9)) ? value.slice(9) : null;
}

export function setWikidata(record, id) {
    if (id === undefined) return;
    if (record.foreign_pubkey || (id !== null && (record.type === 'case' || !isQid(id)))) {
        throw new Error('Invalid Wikidata link for this entity.');
    }
    const kept = (record.external_ids || []).filter(value => !wikidata(value));
    if (id) kept.push('wikidata:' + id);
    if (kept.length) record.external_ids = kept.sort();
    else delete record.external_ids;
}
