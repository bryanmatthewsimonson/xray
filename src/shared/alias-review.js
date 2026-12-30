import { Crypto } from './crypto.js';

export const ALIAS_FORMAT = 'xray-alias-review/1';
const key = v => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);
const entityId = v => typeof v === 'string' && /^entity_(?:[a-f0-9]{16}|[a-f0-9]{64})$/.test(v);

export function aliasFingerprint(active, rows) {
    return Crypto.sha256(JSON.stringify([ALIAS_FORMAT, active, rows.map(r =>
        [r.id, r.name, r.type, r.reference, r.before, r.after])]));
}

// All targets, including unchanged roots, must be pinned to local public
// references. Stage the entire graph before applying a reversal. No record
// fields, timestamps or key material are imported from the file.
export async function matchAliasReview(saved, active, current, publicKeys) {
    const rows = saved?.rows;
    if (saved?.format !== ALIAS_FORMAT || !key(active) || saved.active !== active ||
        !Array.isArray(rows) || !rows.length) throw new Error('Invalid alias review for this identity.');
    const selected = new Map(), references = new Set();
    for (const item of rows) {
        const id = item?.id;
        const row = current[id];
        const reference = row?.keyName ? publicKeys.get(row.keyName) : row?.subject_pubkey;
        if (!entityId(id) || !row || row.id !== id || selected.has(id) ||
            !key(reference) || reference === active || references.has(reference) ||
            row.foreign_pubkey || row.origin === 'foreign' ||
            (row.keyName && (row.keyName !== 'entity:' + id || row.subject_pubkey)) ||
            item.reference !== reference || row.name !== item.name || row.type !== item.type ||
            ![item.before, item.after].every(v => v === null || entityId(v))) {
            throw new Error('Alias identity or public reference mismatch. Review the current archive.');
        }
        selected.set(id, item);
        references.add(reference);
    }
    const fingerprint = await aliasFingerprint(active, rows);
    if (saved.fingerprint !== fingerprint) throw new Error('Alias review fingerprint mismatch.');
    for (const item of rows) {
        for (const side of ['before', 'after']) {
            if (item[side] === null) continue;
            const parent = selected.get(item[side]);
            if (!parent || parent.type !== item.type || parent[side] !== null) {
                throw new Error('Alias target must be a reviewed root of the same type.');
            }
        }
    }
    const matches = side => rows.every(r => (current[r.id].canonical_id ?? null) === r[side]);
    const complete = matches('after');
    if (!complete && !matches('before')) throw new Error('Alias links have changed. Review the current archive.');
    const entities = { ...current }, changes = [], aliases = [];
    const now = Math.floor(Date.now() / 1000);
    for (const { id, before, after } of rows) {
        const row = current[id];
        const changed = !complete && before !== after;
        aliases.push({ name: row.name, before: current[row.canonical_id]?.name, after: current[after]?.name, changed });
        if (!changed) continue;
        entities[id] = { ...row, canonical_id: after, updated: Math.max(now, (row.updated || 0) + 1) };
        changes.push({ id, kind: 'alias' });
    }
    // Do not silently reroute a child that was outside the approved set.
    const changedIds = new Set(changes.map(c => c.id));
    if (Object.values(current).some(r => !selected.has(r.id) && changedIds.has(r.canonical_id))) {
        throw new Error('Another alias depends on a changed subject. Review it first.');
    }
    return { entities, changes, aliases, fingerprint };
}
