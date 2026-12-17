// Page notes — the user's local, UNPUBLISHED personal notes anchored to
// a passage or a video moment on a web page.
//
// Storage: Storage.get('page_notes', {}) — a map keyed by note id, so
// mergeBackup accrues by id like the other content maps (registered on
// WORKSPACE_CONTENT_KEYS). Notes never leave the machine: no wire kind.

import { Storage } from './storage.js';
import { normalize } from './metadata/url-normalizer.js';

const STORAGE_KEY = 'page_notes';
export const MAX_NOTE_TEXT = 10000;
export const NOTE_ID_RE = /^pn_[0-9a-f]{16}$/;

function newId() {
    const bytes = new Uint8Array(8);
    globalThis.crypto.getRandomValues(bytes);
    return 'pn_' + Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

async function readAll() {
    const map = await Storage.get(STORAGE_KEY, {});
    return map && typeof map === 'object' && !Array.isArray(map) ? map : {};
}

export const PageNotes = {
    async list() {
        return Object.values(await readAll());
    },

    async forUrl(url) {
        const target = normalize(url);
        return (await this.list()).filter((n) => n.url === target);
    },

    async forUrls(urls) {
        const targets = new Set();
        for (const u of urls || []) {
            if (typeof u !== 'string' || !u) continue;
            try {
                const n = normalize(u);
                if (n) targets.add(n);
            } catch (_) { /* ignore bad url */ }
        }
        if (!targets.size) return [];
        const all = await this.list();
        return all.filter((n) => n && targets.has(n.url));
    },

    async save({ id, url, anchor = null, quote = null, seconds = null, endSeconds = null, text } = {}) {
        const body = typeof text === 'string' ? text.trim() : '';
        if (!body) throw new Error('Note text is required');
        if (body.length > MAX_NOTE_TEXT) {
            throw new Error(`Note text exceeds ${MAX_NOTE_TEXT} characters`);
        }
        if (typeof url !== 'string' || !url) throw new Error('Note url is required');
        if (id !== undefined && id !== null && !(typeof id === 'string' && NOTE_ID_RE.test(id))) {
            throw new Error('Invalid note id');
        }

        const map = await readAll();
        const now = Date.now();
        const noteId = id || newId();
        const prior = Object.prototype.hasOwnProperty.call(map, noteId) ? map[noteId] : null;
        const note = {
            id: noteId,
            url: normalize(url),
            anchor,
            quote,
            seconds,
            endSeconds: typeof endSeconds === 'number' && Number.isFinite(endSeconds) ? endSeconds : null,
            text: body,
            created: prior ? prior.created : now,
            updated: now
        };
        map[noteId] = note;
        await Storage.set(STORAGE_KEY, map);
        return note;
    },

    async remove(id) {
        const map = await readAll();
        if (typeof id !== 'string' || !Object.prototype.hasOwnProperty.call(map, id)) return;
        delete map[id];
        await Storage.set(STORAGE_KEY, map);
    }
};
