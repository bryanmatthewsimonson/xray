import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign } from 'node:crypto';
import { encodeCoverage, MAX_URLS } from '../../src/shared/context/coverage-filter.js';
import { bridgeMarker, coverageUrl, isSyntheticArticleEvent, resolveEventWebIdentity } from './dist/protocol.js';

// Only URL-anchored research from the first hop. Profiles, entities and
// synthetic pages do not indicate an annotation on the visited article.
const families = {
    1985: 'labels', 30023: 'articles', 30040: 'claims', 30054: 'assessments',
    30055: 'relationships', 30056: 'audits', 30057: 'audits', 30062: 'findings',
    30063: 'verdicts', 30064: 'findings', 30072: 'questions', 30073: 'quotes'
};

export class Coverage {
    #db;
    #key;
    #snapshot;
    #issued;
    #insert;

    constructor(db) {
        this.#db = db;
        // Keys belong only to this mirror. No Nostr secret or author identity
        // is needed. The relay API can read only the public events table.
        db.exec('BEGIN IMMEDIATE');
        try {
            const existing = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='coverage'").get();
            db.exec(`
                CREATE TABLE IF NOT EXISTS coverage (
                    hash TEXT, family TEXT, id TEXT REFERENCES events(id) ON DELETE CASCADE,
                    PRIMARY KEY(hash, family, id)
                ) WITHOUT ROWID;
                CREATE INDEX IF NOT EXISTS coverage_by_id ON coverage(id);
                CREATE TABLE IF NOT EXISTS filter_key (id INTEGER PRIMARY KEY, secret BLOB NOT NULL);
            `);
            this.#insert = db.prepare('INSERT OR IGNORE INTO coverage VALUES (?,?,?)');
            if (!existing) {
                // Upgrade #12 databases without requiring a replay or network access.
                for (const row of db.prepare('SELECT raw FROM events').iterate()) this.index(JSON.parse(row.raw));
            }
            const saved = db.prepare('SELECT secret FROM filter_key WHERE id=1').get();
            if (saved) this.#key = createPrivateKey({ key: Buffer.from(saved.secret), format: 'der', type: 'pkcs8' });
            else {
                this.#key = generateKeyPairSync('ed25519').privateKey;
                db.prepare('INSERT INTO filter_key VALUES (1,?)').run(this.#key.export({ type: 'pkcs8', format: 'der' }));
            }
            db.exec('COMMIT');
        } catch (error) {
            db.exec('ROLLBACK');
            throw error;
        }
    }

    get publicKey() {
        const { x } = createPublicKey(this.#key).export({ format: 'jwk' });
        return Buffer.from(x, 'base64url').toString('hex');
    }

    index(event) {
        const family = families[event.kind];
        if (!family || bridgeMarker(event) || (event.kind === 30023 && isSyntheticArticleEvent(event))) return;
        for (const url of resolveEventWebIdentity(event).ownUrls) {
            const canonical = coverageUrl(url, []);
            if (!canonical) continue;
            const hash = createHash('sha256').update(canonical).digest('hex').slice(0, 12);
            this.#insert.run(hash, family, event.id);
        }
    }

    bucket(prefix) {
        // Count each signer only once per URL, even across families.
        const rows = this.#db.prepare(`
            WITH hits AS (
                SELECT hash, family, pubkey FROM coverage JOIN events USING(id)
                WHERE hash BETWEEN ? AND ?
            ), totals AS (
                SELECT hash, COUNT(DISTINCT pubkey) AS authors FROM hits GROUP BY hash
            )
            SELECT hash, family, COUNT(*) AS records, authors FROM hits JOIN totals USING(hash)
            GROUP BY hash, family ORDER BY hash, family
        `).iterate(prefix + '00000000', prefix + 'ffffffff');
        const result = [];
        for (const { hash, family, records, authors } of rows) {
            if (result.at(-1)?.fullHashPrefix12 !== hash) {
                if (result.length >= 2048) return null;
                result.push({ fullHashPrefix12: hash, countsByFamily: {}, authorCount: authors });
            }
            result.at(-1).countsByFamily[family] = records;
        }
        return result;
    }

    snapshot(now = Date.now()) {
        const issued = Math.floor(now / 3600000) * 3600;
        if (this.#issued !== issued) {
            const hashes = this.#db.prepare('SELECT DISTINCT hash FROM coverage ORDER BY hash LIMIT ?')
                .all(MAX_URLS + 1).map(r => r.hash);
            if (hashes.length > MAX_URLS) return null;
            const data = encodeCoverage(hashes, issued);
            this.#snapshot = Buffer.concat([data, sign(null, data, this.#key)]);
            this.#issued = issued;
        }
        return this.#snapshot;
    }
}
