// Portal header imports — case binding was retired on 2026-12-14 in
// favor of one unified archive. Header imports land untagged
// (`caseEntityId: null`) and refresh the library on completion, while
// each panel still honors an explicit `caseEntityId` when mounted
// inside a case view.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const repoUrl = (p) => new URL(`../${p}`, import.meta.url);
const readRepo = (p) => readFileSync(repoUrl(p), 'utf8');

function stripComments(source) {
    return source
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/(^|[^:])\/\/.*$/gm, '$1');
}

const PORTAL = stripComments(readRepo('src/portal/index.js'));

test('header imports enter the unified archive untagged and refresh the library on completion', () => {
    assert.ok(!PORTAL.includes('resolveActiveCaseRef'),
        'header imports must not bind to an active workspace case');
    for (const mount of ['mountTranscriptImport', 'mountUrlImport', 'mountMediaTranscribe', 'mountBookImport']) {
        const calls = [...PORTAL.matchAll(new RegExp(`${mount}\\(([^;]*?)\\);`, 'g'))];
        assert.ok(calls.length >= 1, `${mount} is no longer mounted from the header`);
        for (const c of calls) {
            assert.match(c[1], /caseEntityId:\s*null/, `${mount} header mount passes caseEntityId: null`);
            assert.match(c[1], /onDone/, `${mount} must refresh the library on completion`);
            assert.ok(!/onDone:\s*null/.test(c[1]),
                `${mount}'s onDone must actually refresh, not null out`);
        }
    }
});

test('the consumer side is real: every panel still tags an explicit caseEntityId when mounted in a case view', () => {
    for (const [file, marker] of [
        ['src/portal/import-transcript.js', /addArticlesToCase\(caseEntityId/],
        ['src/portal/import-urls.js', /caseEntityId/],
        ['src/portal/import-media.js', /addArticlesToCase\(caseEntityId/],
        ['src/portal/import-book.js', /addArticlesToCase\(caseEntityId, savedUrls\)/]
    ]) {
        assert.match(readRepo(file), marker, `${file} does not consume caseEntityId`);
    }
});
