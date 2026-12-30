/* global Zotero */
import { selection, citation } from './sync.mjs';

const clipboard = () => Zotero.Utilities.Internal;
function copyNote(item) {
    if (!item.isNote()) throw new Error('Select one note to copy.');
    const parent = item.parentItem;
    // Decode plain text only. Do not attach HTML to a live document.
    const body = item.getNote().replace(/<br\s*\/?>|<\/(?:p|li|div)>/gi, '\n').replace(/<[^>]*>/g, '');
    const text = Zotero.Utilities.unescapeHTML(body);
    clipboard().copyTextToClipboard(selection(text, {
        title: parent?.getField('title') || undefined, source: parent?.getField('url')
    }));
}

async function importNote(parent) {
    const url = parent.isRegularItem() && parent.getField('url');
    if (!url) throw new Error('Choose a bibliographic item with the matching source URL.');
    const raw = clipboard().getClipboard('text/plain') || clipboard().getClipboard('text/unicode');
    const text = await citation(raw, url);
    const item = new Zotero.Item('note');
    item.libraryID = parent.libraryID;
    item.parentID = parent.id;
    const escaped = text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
    item.setNote('<p>' + escaped.replaceAll('\n', '<br>') + '</p>');
    await item.saveTx();
}

export function onMainWindowLoad({ window }) {
    window.MozXULElement.insertFTLIfNeeded('xray-workflows.ftl');
}

let menu;
export function startup({ id }) {
    for (const window of Zotero.getMainWindows()) onMainWindowLoad({ window });
    const action = (l10nID, run) => ({
        menuType: 'menuitem', l10nID,
        onCommand: async () => {
            const window = Zotero.getMainWindow();
            try {
                const selected = window.ZoteroPane.getSelectedItems();
                if (selected.length !== 1) throw new Error('Select one item.');
                await run(selected[0]);
                window.alert(run === copyNote ? 'Paste the selection into X-Ray Workflows.' : 'Added signed citation.');
            } catch (error) { window.alert(error.message); }
        }
    });
    menu = Zotero.MenuManager.registerMenu({
        menuID: 'xray-workflows', pluginID: id, target: 'main/library/item',
        menus: [action('xray-workflows-copy', copyNote), action('xray-workflows-import', importNote)]
    });
}

export function shutdown() {
    if (menu) Zotero.MenuManager.unregisterMenu(menu);
}
