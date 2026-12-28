// Private Library lifecycle. Leave original entity records and published references intact.
import { Storage } from './storage.js';

export const ENTRIES = 'library_entries';

export const CASE_STATUS = 'case-status';

// Accept existing local status history without rewriting Library records.
export const isCaseStatus = row => row?.type === CASE_STATUS || row?.type === 'desk-case';

export function caseStates(rows) {
    const map = new Map();
    for (const row of rows) {
        if (!isCaseStatus(row)) continue;
        if (!map.has(row.subject) || row.version > map.get(row.subject).version) map.set(row.subject, row);
    }
    return map;
}

export function inactive(states, id) {
    const state = states.get(id)?.state;
    return !!state && state !== 'active';
}

export async function readCaseStates() {
    return caseStates(Object.values(await Storage.getStrict(ENTRIES, {})));
}
