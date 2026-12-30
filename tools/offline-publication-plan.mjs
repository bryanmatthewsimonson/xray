// Isolated Node process. Supply the production planner with a public-only
// storage adapter and temporary in-memory IndexedDB databases.
import 'fake-indexeddb/auto';
import { Crypto } from '../src/shared/crypto.js';

async function populate(db, name, rows) {
    await new Promise((resolve, reject) => {
        const tx = db.transaction(name, 'readwrite');
        tx.oncomplete = resolve;
        tx.onabort = () => reject(tx.error);
        const store = tx.objectStore(name);
        for (const row of rows) store.add(row);
    });
}

export async function planOffline({ backup, active, article, publicKeys, entities }) {
    const deny = () => { throw new Error('Disabled for offline reconciliation'); };
    globalThis.WebSocket = class { constructor() { deny(); } };
    globalThis.fetch = deny;
    Crypto.signEvent = Crypto.deriveChildKey = Crypto.generatePrivateKey = deny;
    const { storage, databases } = backup;
    const read = v => typeof v === 'string' ? JSON.parse(v) : v;
    const prefs = read(storage.preferences);
    const exposed = {
        preferences: JSON.stringify({ signing_method: 'local', relays: prefs.relays }),
        entities: JSON.stringify(entities), local_primary_identity: JSON.stringify({ pubkey: active }),
        local_keys: JSON.stringify(Object.fromEntries([...publicKeys].map(([name, pubkey]) =>
            [name, { name, pubkey, npub: Crypto.hexToNpub(pubkey) }])))
    };
    for (const k of ['article_claims', 'article_quotes', 'article_questions', 'behavioral_findings', 'claim_assessments',
        'evidence_links', 'platform_accounts', 'adjudicated_verdicts', 'integrity_findings', 'adjudicable_propositions',
        'xray:sharing-profile', 'xray:flags']) {
        if (Object.hasOwn(storage, k)) exposed[k] = storage[k];
    }
    globalThis.chrome = { storage: { local: {
        get(keys, cb) {
            const names = keys == null ? Object.keys(exposed) : [keys].flat();
            cb(Object.fromEntries(names.filter(k => Object.hasOwn(exposed, k)).map(k => [k, exposed[k]])));
        }, set: deny, remove: deny, clear: deny
    } } };
    const { openArchiveDb, listArticles } = await import('../src/shared/archive-cache.js');
    const { openAuditDb } = await import('../src/shared/audit/audit-cache.js');
    const { openEventJournalDb, listAll } = await import('../src/shared/event-journal.js');
    const { referenceReport } = await import('../src/shared/reference-report.js');
    const articles = databases['xray-archive'].articles;
    const rows = databases['xray-events'].published_events;
    await populate(await openArchiveDb(), 'articles', articles.map(({ article, priorVersions, ...row }) => ({
        ...row, article: { title: article.title, url: article.url, entities: article.entities, _nostrPubkey: article._nostrPubkey }
    })));
    const audit = await openAuditDb();
    for (const name of ['runs', 'predictions', 'resolutions']) await populate(audit, name, databases['xray-audits'][name]);
    await populate(await openEventJournalDb(), 'published_events', rows);
    if ((await listArticles()).length !== articles.length || (await listAll()).length !== rows.length) {
        throw new Error('Incomplete offline planner inputs');
    }
    return referenceReport({ active, articles, rows, article, entityCount: Object.keys(entities).length });
}
