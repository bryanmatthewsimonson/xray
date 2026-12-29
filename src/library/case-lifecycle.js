// Local case status and permanent removal from the entity side panel.
import { Storage } from '../shared/storage.js';
import { EntityModel } from '../shared/entity-model.js';
import { caseStates, CASE_STATUS, isCaseStatus, ENTRIES } from '../shared/case-status.js';
import { listArticleKeys, getArticleByHash } from '../shared/archive-cache.js';
import { listAll as listJournal } from '../shared/event-journal.js';
import { listCaseBriefs, listRuns, listArticleExtractions, getCaseLinkRun, getEntityPage } from '../shared/audit/audit-cache.js';
import { openLibrary, hasCasePublication } from './database.js';
import { appendProjectEntries } from './projects.js';

async function strict(name) {
    const values = await Storage.getStrict(name, {});
    if (!values || typeof values !== 'object' || Array.isArray(values)) throw new Error('Cannot read ' + name);
    return values;
}
const stale = () => new Error('This record has changed. Reopen it and check the new version.');
const fail = message => { throw new Error(message); };

// A microtask alone does not let the browser paint or dispatch input.
function removalCheckpoint(progress) {
    let last = performance.now();
    return async (phase, done, total) => {
        if (performance.now() - last < 12) return;
        progress?.(phase, done, total);
        if (globalThis.scheduler?.yield) await globalThis.scheduler.yield();
        else await new Promise(resolve => setTimeout(resolve, 0));
        last = performance.now();
    };
}

// Bound the number of full records in memory, including displaced bodies
// and screenshots. A purge must inspect them before any summarization.
async function* captureBatches(hashes, checkpoint, phase) {
    for (let i = 0; i < hashes.length; i += 8) {
        await checkpoint(phase,i,hashes.length);
        const batch = await Promise.all(hashes.slice(i,i+8).map(hash => getArticleByHash(hash)));
        if (batch.some(rec => !rec)) throw stale();
        yield batch;
    }
}

export async function writeCaseState(project, previous, state, actor) {
    if (!['active','trash'].includes(state)) throw stale();
    await appendProjectEntries('', async rows => {
        const latest = caseStates(rows).get(project.id);
        if (latest?.id !== previous?.id) throw stale();
        const root = (await EntityModel.readRecordsStrict())[project.id];
        if (!root || root.id !== project.id || root.type !== 'case' || root.canonical_id || EntityModel.isForeign(root) || root.name !== project.name) throw stale();
        return [{ type: CASE_STATUS, subject: project.id, projectId: project.id,
            actor, state, name: root.name, version: (latest?.version || 0) + 1, at: Date.now() }];
    });
}

// Re-read dependencies once under the Library and registry locks.
async function checkCaseReferences(project, expected, root, progress) {
    const rows = Object.values(await strict(ENTRIES));
    const latest = caseStates(rows).get(project.id);
    if (latest?.state !== 'trash' || latest.id !== expected.id ||
        root.id !== project.id || root.name !== project.name) throw stale();
    const pubkeys = new Set(project.keys);
    const currentKey = root.subject_pubkey || (root.keyName && (await strict('local_keys'))[root.keyName]?.pubkey);
    if (currentKey) pubkeys.add(currentKey);
    const ids = [project.id,...pubkeys];
    const referenced = () => fail('This case still has references. Keep it in Trash to preserve its history.');
    const check = value => {
        const text = JSON.stringify(value);
        if (ids.some(id => text?.includes(id))) referenced();
    };
    const checkpoint = removalCheckpoint(progress);
    for (const row of rows) if (!isCaseStatus(row)) check(row);
    for (const name of ['article_claims','article_quotes','article_questions','case_hypotheses',
        'hypothesis_edges','library_comparisons','claim_assessments','evidence_links','incorporated_artifacts',
        'behavioral_findings','adjudicable_propositions','adjudicated_verdicts']) {
        await checkpoint('Checking private records');
        check(await strict(name));
    }
    if (await getEntityPage(project.id) || await getCaseLinkRun(project.id)) referenced();
    for (const list of [listCaseBriefs,listJournal,listArticleExtractions,listRuns]) {
        const records = await list();
        for (const [i,record] of records.entries()) {
            if (!(i % 64)) await checkpoint('Checking saved research',i,records.length);
            check(record);
        }
    }
    if (await hasCasePublication(await openLibrary(),pubkeys)) referenced();
    for await (const batch of captureBatches(await listArticleKeys(),checkpoint,'Checking saved editions')) {
        for (const rec of batch) check(rec);
    }
}

// Retire only the case record. Preserve its signing key and lifecycle log,
// including the Trash marker used when the same case name is recreated.
export async function retireCase(p, expected, confirmation, progress) {
    if (confirmation !== p.name || expected?.state !== 'trash') throw stale();
    await navigator.locks.request('xray.library_entries', () =>
        EntityModel.retireEmptyCase(p.id, root => checkCaseReferences(p,expected,root,progress)));
}
