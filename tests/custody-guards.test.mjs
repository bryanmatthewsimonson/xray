// Entity and case references have no signing role. Only the configured researcher signs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

globalThis.chrome = globalThis.chrome || {
    storage: { local: { get(_k, cb) { cb({}); }, set(_o, cb) { cb && cb(); }, remove(_k, cb) { cb && cb(); } } }
};

const { buildProfileAbout } = await import('../src/shared/entity-profile.js');

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

function caseDossier() {
    return {
        subject: { id: 'entity_' + '1'.repeat(16), name: 'Origin of Covid', type: 'case',
                   description: 'The investigation workspace.', foreign: false },
        identity: { family: [], external_ids: [], accounts: [], equivalence_pubkeys: [], mentions: [] }
    };
}

test('custody: cases still support descriptions for researcher-signed records', () => {
    const about = buildProfileAbout(caseDossier(), {});
    assert.equal(typeof about, 'string');
    assert.ok(about.length > 0);
});

test('custody: buildMentionNoteEvent REFUSES a case-typed entity (E4 — a case key never signs kind-1)', async () => {
    const { buildMentionNoteEvent } = await import('../src/shared/mention-notes.js');
    assert.throws(() => buildMentionNoteEvent({
        entityPubkey: 'a'.repeat(64), entityType: 'case',
        publisherPubkey: 'b'.repeat(64), articleTitle: 'T', articleUrl: 'https://x/a'
    }), /custody rule/);
    const ok = buildMentionNoteEvent({
        entityPubkey: 'a'.repeat(64), entityType: 'person',
        publisherPubkey: 'b'.repeat(64), articleTitle: 'T', articleUrl: 'https://x/a'
    });
    assert.equal(ok.kind, 1);
});

test('custody: no publication path signs with entity keys', async () => {
    async function walk(dir) {
        const out = [];
        for (const e of await readdir(join(ROOT, dir), { withFileTypes: true })) {
            const p = `${dir}/${e.name}`;
            if (e.isDirectory()) out.push(...await walk(p));
            else if (e.name.endsWith('.js')) out.push(p);
        }
        return out;
    }
    for (const file of await walk('src')) {
        if (file === 'src/shared/local-key-manager.js') continue;   // the definition itself
        const body = await readFile(join(ROOT, file), 'utf8');
        const count = (body.match(/LocalKeyManager\.signEvent\(/g) || []).length;
        assert.equal(count, 0, file);
        if (/\/(reader\/index|portal\/entity-dossier-view|shared\/relay-sync-push)\.js$/.test(file)) {
            assert.doesNotMatch(body, /Crypto\.signEvent\(/, file);
        }
    }
});

test('custody: judgment publish modules never touch entity keys', async () => {
    // 30054/30055/30056–61/30062/30063/30064 are all signed by the
    // USER (Signer); none of their publish/build modules may import
    // the entity keystore.
    const judgmentModules = [
        'src/shared/assessment-publish.js',
        'src/shared/truth-publish.js',
        'src/shared/forensic-publish.js',
        'src/shared/truth-builders.js',
        'src/shared/metadata/builders.js',
        'src/shared/audit/publish-batch.js'
    ];
    for (const file of judgmentModules) {
        const body = await readFile(join(ROOT, file), 'utf8');
        assert.ok(!/local-key-manager/.test(body),
            `${file} imports the entity keystore — judgment kinds are user-signed only`);
    }
});
