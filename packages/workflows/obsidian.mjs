import { Plugin, Notice } from 'obsidian';
import { selection, note } from './sync.mjs';

export default class XRay extends Plugin {
    onload() {
        const command = (id, name, run) => this.addCommand({
            id, name,
            editorCallback: async (editor, view) => {
                try {
                    const file = view.file;
                    const metadata = this.app.metadataCache.getFileCache(file)?.frontmatter || {};
                    await run(editor, metadata, () => view.file === file);
                } catch (error) { new Notice(error.message); }
            }
        });
        command('export', 'Copy selection for public review', async (editor, metadata) => {
            await navigator.clipboard.writeText(selection(editor.getSelection(), metadata));
            new Notice('Paste the selection into X-Ray Workflows.');
        });
        command('import', 'Insert signed citation from clipboard', async (editor, metadata, sameFile) => {
            const text = await note(await navigator.clipboard.readText(), metadata.source);
            if (!sameFile()) throw new Error('Note changed. Retry import.');
            editor.replaceRange(text, editor.getCursor('to'));
        });
    }
}
