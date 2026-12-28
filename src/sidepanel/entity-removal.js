// Case records use the Library's status history. Only ordinary entities
// use the older delete action that removes keys and unlinks aliases.
import { EntityModel, canonicalIdOf } from '../shared/entity-model.js';
import { inactive } from '../shared/case-status.js';
import { retireCase, writeCaseState } from '../library/case-lifecycle.js';
import { currentSigner } from '../library/publications.js';

export function caseHidden(entity, state) {
    return entity.type === 'case' && inactive(state.caseStates, canonicalIdOf(entity.id, state.entities));
}

function element(tag, text, className) {
    const node = document.createElement(tag);
    if (text) node.textContent = text;
    if (className) node.className = className;
    return node;
}

function action(label, run, danger = false) {
    const button = element('button', label, 'xr-side__btn');
    if (danger) button.classList.add('xr-side__ghost-btn--danger');
    button.type = 'button';
    button.onclick = run;
    return button;
}

export function entityRemoval({state, openDetail, changed, toast}) {
    const remove = document.getElementById('xr-delete');

    function configure(entity) {
        const isCase = entity.type === 'case';
        remove.disabled = false;
        remove.textContent = isCase ? 'Move to Trash' : 'Delete';
        remove.title = isCase ? 'Move this case to Trash' : 'Delete this entity';
        remove.onclick = isCase ? () => confirmCase(entity, 'trash') : () => deleteEntity(entity);
        if (isCase && entity.canonical_id) {
            const id = canonicalIdOf(entity.id, state.entities);
            remove.textContent = 'View main case';
            remove.title = 'Manage this alias from its main case';
            remove.disabled = id === entity.id || state.entities[id]?.type !== 'case' || !!state.entities[id].canonical_id;
            remove.onclick = () => openDetail(id);
        } else if (isCase && EntityModel.isForeign(entity)) {
            remove.disabled = true;
            remove.title = 'Only locally owned cases can be moved to Trash';
        }
        remove.classList.toggle('xr-side__ghost-btn--danger', !isCase || !entity.canonical_id);
    }

    async function deleteEntity(entity) {
        const count = Object.values(state.entities).filter(e => e.canonical_id === entity.id).length;
        const aliases = count ? ' This will unlink ' + count + (count === 1 ? ' alias.' : ' aliases.') : '';
        const key = entity.keyName ? ' This will also remove its local signing key.' : '';
        if (!confirm('Delete “' + entity.name + '”?' + key + aliases + ' Published copies stay on relays.')) return;
        try {
            await EntityModel.delete(entity.id);
            await changed('Deleted');
        } catch (err) {
            toast('Could not delete the entity. ' + err.message, 'error');
        }
    }

    function confirmCase(entity, next) {
        const previous = state.caseStates.get(entity.id);
        const purge = next === 'purge';
        const restoring = next === 'active';
        const verb = purge ? 'Delete permanently' : restoring ? 'Restore' : 'Move to Trash';
        const dialog = element('dialog', '', 'xr-side__case-dialog');
        dialog.setAttribute('aria-labelledby','xr-case-confirm-title');
        const heading = element('h3',verb + ' · ' + entity.name);
        heading.id = 'xr-case-confirm-title';
        const explanation = purge
            ? 'Only an empty case can be removed. X-Ray will check for references before deleting the case record and reporting question. This cannot be undone.'
            : restoring ? 'This case will be available again in your Library.'
                : 'You can restore the case from Trash in the entity side panel.';
        dialog.append(heading,element('p',explanation));
        if (next === 'trash' && Object.values(state.entities).some(e => e.canonical_id === entity.id)) {
            dialog.append(element('p','The case’s aliases will be hidden until you restore it.'));
        }
        dialog.append(element('p','Sources, claims, signing keys, alias links and case history stay intact.'));
        const status = element('p');
        status.setAttribute('role','status');
        const cancel = action('Cancel',() => dialog.close());
        const input = element('input');
        const confirmAction = action(verb, async () => {
            if (purge && input.value !== entity.name) return;
            cancel.disabled = confirmAction.disabled = input.disabled = true;
            status.textContent = purge ? 'Checking for case references…' : 'Saving case status…';
            try {
                if (purge) {
                    const keys = new Set([entity.keypair?.pubkey].filter(Boolean));
                    await retireCase({id:entity.id,name:entity.name,keys},previous,input.value,(phase,done,total) => {
                        status.textContent = phase + (total ? ' · ' + done + ' of ' + total : '') + '…';
                    });
                } else {
                    const actor = await currentSigner().catch(() => '');
                    await writeCaseState(entity,previous,next,actor || 'Local editor');
                }
            } catch (error) {
                status.textContent = error.message;
                cancel.disabled = confirmAction.disabled = input.disabled = false;
                return;
            }
            dialog.close();
            await changed(purge ? 'Case permanently deleted' : restoring ? 'Case restored' : 'Case moved to Trash');
        }, !restoring);
        if (purge) {
            const label = element('label','Type the case name');
            input.autocomplete = 'off';
            input.spellcheck = false;
            confirmAction.disabled = true;
            input.oninput = () => { confirmAction.disabled = input.value !== entity.name; };
            label.append(input);
            dialog.append(label);
        }
        const actions = element('div','','xr-side__case-actions');
        actions.append(cancel,confirmAction);
        dialog.append(status,actions);
        dialog.oncancel = event => { if (cancel.disabled) event.preventDefault(); };
        dialog.onclose = () => dialog.remove();
        document.body.append(dialog);
        dialog.showModal();
        (purge ? input : cancel).focus();
    }

    function renderInactiveCases(list) {
        const all = Object.values(state.entities);
        const cases = all.filter(e => e.type === 'case' && !e.canonical_id && !EntityModel.isForeign(e));
        const trash = cases.filter(e => state.caseStates.get(e.id)?.state === 'trash');
        const archived = cases.filter(e => state.caseStates.get(e.id)?.state === 'archive');
        const archive = state.typeFilter === 'archive';
        document.getElementById('xr-case-archive').hidden = !archive && !archived.length;
        document.getElementById('xr-case-trash').textContent = trash.length ? 'Trash (' + trash.length + ')' : 'Trash';
        if (!archive && state.typeFilter !== 'trash') return false;
        const aliases = new Set(all.map(e => e.canonical_id).filter(Boolean));
        const query = state.searchQuery.trim().toLowerCase();
        const visible = (archive ? archived : trash).filter(e => e.name.toLowerCase().includes(query)).sort((a,b) => a.name.localeCompare(b.name));
        list.replaceChildren();
        if (!visible.length) list.append(element('p',archive || trash.length ? 'No matching cases.' : 'Case Trash is empty.','xr-side__empty'));
        for (const entity of visible) {
            const card = element('section','','xr-side__trash-case');
            const actions = element('div','','xr-side__case-actions');
            card.append(element('strong',entity.name));
            actions.append(action('Restore',() => confirmCase(entity,'active')));
            if (!archive && (entity.publishedAt || entity.publishedEventId || aliases.has(entity.id))) {
                card.append(element('p','Published cases and cases with aliases cannot be permanently deleted.'));
            } else if (!archive) {
                actions.append(action('Delete permanently',() => confirmCase(entity,'purge'),true));
            }
            card.append(actions);
            list.append(card);
        }
        document.getElementById('xr-count').textContent = visible.length + (archive ? ' archived' : ' in Trash');
        return true;
    }

    return {configure, renderInactiveCases};
}
