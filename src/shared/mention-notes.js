// One author-signed, explicitly approved article note. Existing entity
// mention ledger entries and signed notes remain historical records.

import { Storage } from './storage.js';
import { Utils } from './utils.js';

export const PUBLISHED_MENTIONS_KEY = 'published_mentions';
export const MENTION_NOTE_CAP_PER_ARTICLE = 1;

/** New notes use article:<publisher> in the old entity slot. */
export function mentionKey(entityId, articleUrl, articleHash) {
    return `${entityId}|${Utils.normalizeUrl(articleUrl || '') || articleUrl || ''}|${articleHash || ''}`;
}

/**
 * The verbatim quote for an entity's mention note: the tag ref's
 * grounded `context` span, else the strongest claim quote from THIS
 * article whose `about` names the entity (is_key first, oldest
 * first). Null when nothing verbatim is stored — never a paraphrase.
 *
 * @param {object} input
 * @param {object} [input.ref]     the article's entity ref (may carry context)
 * @param {string} input.entityId
 * @param {string} input.articleUrl
 * @param {Array}  [input.claims]  claims with source_url == this article
 */
export function selectMentionQuote({ ref, entityId, articleUrl, claims = [] } = {}) {
    const ctx = ref && typeof ref.context === 'string' ? ref.context.trim() : '';
    if (ctx) return ctx;
    const url = Utils.normalizeUrl(articleUrl || '');
    const candidates = claims
        .filter((c) => c && c.quote
            && (c.about || []).includes(entityId)
            && Utils.normalizeUrl(c.source_url || '') === url)
        .sort((a, b) => (b.is_key ? 1 : 0) - (a.is_key ? 1 : 0) || (a.created || 0) - (b.created || 0));
    return candidates.length ? String(candidates[0].quote).trim() : null;
}

export function buildMentionNoteEvent({
    entityPubkey, entityType, publisherPubkey, articleTitle, articleUrl,
    articleCoord = null, articleHash = null, quote = null, createdAt
} = {}) {
    if (entityType === 'case') {
        throw new Error('custody rule: case subjects are excluded from feed notes');
    }
    const lines = [`Mentioned in "${articleTitle || articleUrl}"`];
    if (quote) lines.push('', `"${quote}"`);
    lines.push('', articleUrl || '');

    const tags = [['r', articleUrl || '']];
    if (articleCoord) tags.push(['a', articleCoord, '', 'mention']);
    if (articleHash) tags.push(['x', articleHash]);
    if (!publisherPubkey || !entityPubkey || entityPubkey === publisherPubkey) throw new Error('Distinct author and subject required');
    tags.push(['p', entityPubkey, '', 'about']);
    if (quote) tags.push(['quote', quote]);
    tags.push(['client', 'xray']);

    return {
        kind: 1,
        pubkey: publisherPubkey,
        created_at: Number.isFinite(createdAt) ? createdAt : Math.floor(Date.now() / 1000),
        tags,
        content: lines.join('\n')
    };
}

/** The published-mentions ledger (workspace content). */
export const MentionLedger = {
    async getAll() {
        return await Storage.get(PUBLISHED_MENTIONS_KEY, {}) || {};
    },
    async has(key) {
        const all = await MentionLedger.getAll();
        return !!all[key];
    },
    async record(key, { eventId = null } = {}) {
        const all = await MentionLedger.getAll();
        all[key] = { at: Math.floor(Date.now() / 1000), eventId };
        await Storage.set(PUBLISHED_MENTIONS_KEY, all);
        return all[key];
    }
};
