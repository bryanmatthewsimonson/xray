import { DatabaseSync } from 'node:sqlite';
import { Coverage } from './coverage.mjs';
import { bridgeMarker, discoveryUrlKey, isSignedEventShape, replaceableKey, resolveEventWebIdentity, verifyBundle,
    HOP1_URL_KINDS, HOP2_CLAIM_KINDS, HOP2_HASH_KINDS } from './dist/protocol.js';

// Public research, follow sets and attribution. Audit disputes (30061)
// appear in legacy read filters but remain reserved in the Constitution.
export const KINDS = [...new Set([0, 1, 30000, 30041, 30059, 30071, 32125, 32126,
    ...HOP1_URL_KINDS, ...HOP2_CLAIM_KINDS, ...HOP2_HASH_KINDS])].filter(k => k !== 30061);
export const HEX = /^[0-9a-f]{64}$/;
export const MAX_EVENTS = 256;
export const MAX_BYTES = 8 * 1024 * 1024;
export const MAX_FRAME = 1024 * 1024;
export const isKey = s => typeof s === 'string' && HEX.test(s);
const uint = n => Number.isSafeInteger(n) && n >= 0;

export class Invalid extends Error {}
export class TooLarge extends Error {}

export function validateFilter(filter) {
    if (!filter || typeof filter !== 'object' || Array.isArray(filter)) throw new Invalid();
    let terms = 0;
    for (const [key, value] of Object.entries(filter)) {
        if (['since', 'until', 'limit'].includes(key)) {
            if (!uint(value)) throw new Invalid();
            continue;
        }
        if (!Array.isArray(value) || !value.length || (terms += value.length) > 1024) throw new Invalid();
        if (key === 'kinds' && value.every(n => uint(n) && n <= 65535)) continue;
        if (['ids', 'authors'].includes(key) && value.every(isKey)) continue;
        if (/^#[a-zA-Z]$/.test(key) && value.every(s => typeof s === 'string')) continue;
        throw new Invalid();
    }
}

export function matchesLive(event, filter) {
    return Object.entries(filter).every(([key, value]) => {
        switch (key) {
            case 'limit': return true;
            case 'since': return event.created_at >= value;
            case 'until': return event.created_at <= value;
            case 'kinds': return value.includes(event.kind);
            case 'authors': return value.includes(event.pubkey);
            case 'ids': return value.includes(event.id);
            default: return event.tags.some(t => t[0] === key.slice(1) && value.includes(t[1]));
        }
    });
}

// One budget across all branches of the graph. Never return a successful
// partial bundle chosen by insertion order or by a relay's opinion.
export class Bundle {
    #items = new Map();
    #bytes = 13;
    add(events) {
        for (const event of events) {
            if (this.#items.has(event.id)) continue;
            this.#bytes += 1 + Buffer.byteLength(JSON.stringify(event));
            if (this.#bytes > MAX_BYTES || this.#items.size >= MAX_EVENTS) throw new TooLarge();
            this.#items.set(event.id, event);
        }
        return events;
    }
    get events() { return [...this.#items.values()]; }
}

const slots = values => '(' + values.map(() => '?').join(',') + ')';

export class Store {
    #db;
    constructor(path) {
        this.#db = new DatabaseSync(path);
        this.#db.exec(`
            PRAGMA journal_mode=WAL;
            PRAGMA foreign_keys=ON;
            CREATE TABLE IF NOT EXISTS events (
                num INTEGER PRIMARY KEY, id TEXT NOT NULL, kind INTEGER NOT NULL, pubkey TEXT NOT NULL,
                created_at INTEGER NOT NULL, coord TEXT, raw TEXT NOT NULL
            );
            CREATE UNIQUE INDEX IF NOT EXISTS event_id ON events(id);
            CREATE UNIQUE INDEX IF NOT EXISTS address ON events(coord);
            CREATE INDEX IF NOT EXISTS recent ON events(created_at DESC, id);
            CREATE INDEX IF NOT EXISTS by_kind ON events(kind, created_at DESC, id);
            CREATE INDEX IF NOT EXISTS by_author ON events(pubkey, kind, created_at DESC, id);
            CREATE TABLE IF NOT EXISTS tags (
                name TEXT, value TEXT, id TEXT REFERENCES events(id) ON DELETE CASCADE,
                PRIMARY KEY(name, value, id)
            ) WITHOUT ROWID;
            CREATE INDEX IF NOT EXISTS by_event ON tags(id);
            CREATE VIRTUAL TABLE IF NOT EXISTS claims USING fts5(content);
        `);
        this.coverage = new Coverage(this.#db);
    }

    close() { this.#db.close(); }

    async ingest(input) {
        if (!isSignedEventShape(input) || !KINDS.includes(input.kind)
            || (input.kind === 1 && !input.tags.some(t => t[0] === 'client' && t[1] === 'xray'))
            || Buffer.byteLength(JSON.stringify(input)) > MAX_FRAME - 1024) throw new Invalid();
        const ds = input.tags.filter(t => t[0] === 'd');
        if (input.kind >= 30000 && (ds.length !== 1 || !ds[0][1])) throw new Invalid();
        // Verify even a known id. Store only the verifier's signed-field snapshot.
        const { events: [event] } = await verifyBundle([input]);
        if (!event) throw new Invalid();
        const { id, kind, pubkey, created_at, tags, content } = event;
        const coord = replaceableKey(event);
        const db = this.#db;
        db.exec('BEGIN IMMEDIATE');
        try {
            const prev = db.prepare('SELECT num, id, created_at FROM events WHERE id=? OR coord=?').get(id, coord);
            if (prev?.id === id) {
                db.exec('COMMIT');
                return { duplicate: true };
            }
            if (prev && (prev.created_at > created_at || (prev.created_at === created_at && prev.id < id))) {
                throw new Invalid('superseded');
            }
            if (prev) {
                if (kind === 30040) db.prepare('DELETE FROM claims WHERE rowid=?').run(prev.num);
                db.prepare('DELETE FROM events WHERE id=?').run(prev.id);
            }
            const row = db.prepare('INSERT INTO events VALUES (NULL,?,?,?,?,?,?)')
                .run(id, kind, pubkey, created_at, coord, JSON.stringify(event));
            const put = db.prepare('INSERT OR IGNORE INTO tags VALUES (?,?,?)');
            for (const [name, value] of tags) {
                if (/^[a-zA-Z]$/.test(name) && value !== undefined) put.run(name, value, id);
            }
            // Internal keys are separate from exact, single-letter NIP-01 tags.
            for (const url of resolveEventWebIdentity(event).ownUrls) put.run('@url', discoveryUrlKey(url), id);
            if (kind === 30040 && !bridgeMarker(event)) db.prepare('INSERT INTO claims(rowid,content) VALUES (?,?)').run(row.lastInsertRowid, content);
            this.coverage.index(event);
            db.exec('COMMIT');
            return { event };
        } catch (error) {
            db.exec('ROLLBACK');
            throw error;
        }
    }

    // Wire filters must pass validateFilter before using this internal API.
    select({ ids, kinds, authors, since, until, limit, ...tags }, { coords, search } = {}) {
        const where = [], params = [];
        for (const [field, values] of Object.entries({ id: ids, kind: kinds, pubkey: authors, coord: coords })) {
            if (!values) continue;
            if (!values.length) return [];
            where.push('e.' + field + ' IN ' + slots(values));
            params.push(...values);
        }
        if (since !== undefined) { where.push('created_at >= ?'); params.push(since); }
        if (until !== undefined) { where.push('created_at <= ?'); params.push(until); }
        for (const [key, values] of Object.entries(tags)) {
            if (!values.length) return [];
            where.push('e.id IN (SELECT id FROM tags WHERE name=? AND value IN ' + slots(values) + ')');
            params.push(key.slice(1), ...values);
        }
        if (search) { where.push('claims MATCH ?'); params.push(search); }
        // SQLite otherwise prefers scanning every row of a popular kind in
        // date order even for one exact tag or address in a large mirror.
        const index = coords ? 'INDEXED BY address ' : ids || Object.keys(tags).length ? 'INDEXED BY event_id ' : '';
        const from = search ? 'claims CROSS JOIN events e ON e.num=claims.rowid ' : 'events e ' + index;
        const sql = 'SELECT e.raw FROM ' + from
            + (where.length ? 'WHERE ' + where.join(' AND ') : '')
            + ' ORDER BY ' + (search ? 'rank, ' : '') + 'created_at DESC, e.id ASC LIMIT ?';
        const rows = this.#db.prepare(sql).iterate(...params, Math.min(limit ?? MAX_EVENTS + 1, MAX_EVENTS + 1));
        const batch = new Bundle();
        for (const row of rows) batch.add([JSON.parse(row.raw)]);
        return batch.events;
    }
}
