import { EntityModel, canonicalIdOf } from '../shared/entity-model.js';
import { LocalKeyManager } from '../shared/local-key-manager.js';
import { ClaimModel } from '../shared/claim-model.js';
import { Utils } from '../shared/utils.js';
import { Storage } from '../shared/storage.js';
import { addArticlesToCase } from '../shared/case-membership.js';
import { caseScopeQuestion } from '../shared/case-dossier.js';

import { ENTRIES, caseStates, inactive, readCaseStates } from '../shared/case-status.js';
export { ENTRIES };
const normalized = url => url ? Utils.normalizeUrl(url) : '';
const intersects = (ids, family) => Array.isArray(ids) && ids.some(id => family.has(id));

export function projectList(entities, claims) {
    const roots = new Map();
    for (const entity of Object.values(entities)) {
        if (entity.type !== 'case' || EntityModel.isForeign(entity)) continue;
        const id = canonicalIdOf(entity.id, entities);
        const root = entities[id];
        if (!root || EntityModel.isForeign(root)) continue;
        if (!roots.has(id)) roots.set(id, {
            id, name: root.name, focus: caseScopeQuestion({ case: root, entitiesById: entities }),
            description: root.description || '',
            family: new Set(), keys: new Set(), claimUrls: new Set()
        });
        const project = roots.get(id);
        project.family.add(entity.id);
        if (entity.keypair?.pubkey) project.keys.add(entity.keypair.pubkey);
    }
    for (const claim of claims) {
        if (!claim.source_url) continue;
        for (const related of claim.about || []) {
            roots.get(canonicalIdOf(related, entities))?.claimUrls.add(normalized(claim.source_url));
        }
    }
    return [...roots.values()].sort((a, b) => a.name.localeCompare(b.name));
}

export async function researchData() {
    await LocalKeyManager.init();
    const [entities, claims, entries] = await Promise.all([
        EntityModel.getAll(), ClaimModel.getAll(), Storage.getStrict(ENTRIES, {})
    ]);
    const records = Object.values(claims);
    const states = caseStates(Object.values(entries));
    return { projects: projectList(entities, records).filter(p => !inactive(states, p.id)),
        claims: records, entries: Object.values(entries).filter(e => e.type === 'source') };
}

// Keep editions separate unless the source and its content hash both
// match. Published-only sources can be pinned without rewriting a capture.
export function projectContents(project, sources, entries) {
    const personal = entries.filter(e => project.family.has(e.projectId));
    const pins = personal.filter(e => e.type === 'source');
    const members = sources.filter(source => pins.some(pin => pin.sourceKey === source.key &&
        (!pin.eventId || pin.eventId === source.event?.id))
        || source.projectIds?.includes(project.id) || intersects(source.entityIds, project.family)
        || project.claimUrls.has(normalized(source.url)));
    const edition = r => r.articleHash && r.url && normalized(r.url) + '\n' + r.articleHash;
    const published = new Set(members.filter(r => !r.local).map(edition).filter(Boolean));
    const visible = members.filter(r => !r.local || !published.has(edition(r)));
    return { sources: visible, memberKeys: new Set(members.map(r => r.key)) };
}

export async function setCaseQuestion(id, text, previous) {
    if (inactive(await readCaseStates(), id)) throw new Error('Restore this case in the entity side panel before editing it.');
    const root = await EntityModel.get(id);
    if (!root || root.type !== 'case' || EntityModel.isForeign(root) || root.canonical_id ||
        caseScopeQuestion({ case: root, entitiesById: { [id]: root } }) !== previous) {
        throw new Error('The project changed. Refresh before editing the question.');
    }
    if (!text.trim()) throw new Error('Write the question this project should investigate.');
    await EntityModel.update(id, {
        authored_fields: { ...root.authored_fields, scope_question: { value: text.trim() } }
    }, fresh => {
        if (fresh.canonical_id || JSON.stringify(fresh.authored_fields) !== JSON.stringify(root.authored_fields)) {
            throw new Error('The project changed. Refresh before editing the question.');
        }
    });
}

export async function appendProjectEntries(projectId, changes, check) {
    const write = async () => {
        const entries = await Storage.getStrict(ENTRIES, {});
        if (!entries || typeof entries !== 'object' || Array.isArray(entries)) throw new Error('Cannot read project sources.');
        const rows = Object.values(entries);
        if (projectId && inactive(caseStates(rows), projectId)) throw new Error('Restore this case before editing it.');
        check?.(rows);
        for (const change of typeof changes === 'function' ? await changes(rows) : changes) {
            const id = crypto.randomUUID();
            entries[id] = { projectId, ...change, id, created: Math.floor(Date.now() / 1000) };
        }
        if (!await Storage.set(ENTRIES, entries)) throw new Error('Could not save the project changes.');
    };
    return navigator.locks ? navigator.locks.request('xray.library_entries', write) : write();
}

export async function attachSources(projectId, sources) {
    const urls = sources.filter(r => r.local).map(r => r.url);
    const pins = sources.filter(r => !r.local).map(r => ({ type: 'source', sourceKey: r.key }));
    if (urls.length) await addArticlesToCase(projectId, urls);
    if (pins.length) await appendProjectEntries(projectId, pins);
}
