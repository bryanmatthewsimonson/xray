// The protocol schedule is documentation and test data. The extension
// never loads it to decide whether an event can be signed or published.
import { readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const root = new URL('../', import.meta.url);
export const registry = JSON.parse(readFileSync(new URL('wire/kinds.json', root), 'utf8'));
export const live = row => ['active', 'gated'].includes(row.status);

export function validate(rows) {
    const seen = new Set();
    for (const row of rows) {
        const { kind, name, status, family, flag, transport, emitters, drafts } = row;
        const check = (ok, reason) => {
            if (!ok) throw new Error('wire/kinds.json kind ' + kind + ' — ' + reason);
        };
        check(Number.isInteger(kind) && kind >= 0 && kind <= 65535 && !seen.has(kind), 'invalid or duplicate number');
        seen.add(kind);
        check([name, family].every(s => typeof s === 'string' && s.trim() && !/[|\n]/.test(s)), 'invalid name or family');
        check(live(row) || ['reserved', 'retired'].includes(status), 'unknown status');
        check(status === 'gated' ? /^[a-z][a-zA-Z]+$/.test(flag || '') : flag === undefined, 'invalid gate');
        check(live(row) ? ['relay', 'relay-auth', 'http-auth'].includes(transport) : transport === undefined, 'invalid transport');
        check(live(row) ? !!emitters : emitters === undefined, 'only live kinds have emitters');
        check(!drafts || status === 'reserved', 'only reservations can have draft builders');
        check(!row.historical || status === 'retired', 'only retirements can have historical builders');
        const sites = emitters ?? drafts ?? row.historical;
        if (!sites) continue;
        check(typeof sites === 'object' && !Array.isArray(sites), 'expected a shape map');
        check(Object.keys(sites).length > 0, 'missing shapes');
        for (const [shape, site] of Object.entries(sites)) {
            const allowed = row.historical ? /^tests\/tools\/legacy-(?:identity|audit)\.mjs#\w+$/ : /^src\/[\w/-]+\.js#\w+$/;
            check(/^[a-z0-9-]+$/.test(shape) && allowed.test(site), 'invalid shape or builder');
        }
    }
}

function replaceBlock(doc, block, generated) {
    const start = '<!-- BEGIN ' + block + ' (npm run docs:wire) -->';
    const end = '<!-- END ' + block + ' -->';
    const parts = doc.split(start);
    const tail = parts[1]?.split(end);
    if (parts.length !== 2 || tail?.length !== 2 || parts[0].includes(end)) {
        throw new Error('Missing or duplicate markers for ' + block);
    }
    return parts[0] + start + '\n' + generated + '\n' + end + tail[1];
}

export function renderDocs(rows, constitution, nip) {
    validate(rows);
    // Require a single readable section per kind. The short, stable anchors
    // avoid coupling third-party links to punctuation in prose headings.
    const sections = [...nip.matchAll(/^<a id="kind-(\d+)"><\/a>\n## Kind (\d+) — /gm)];
    const headings = [...nip.matchAll(/^## Kind (\d+)\b/gm)];
    if (headings.length !== rows.length || sections.length !== rows.length) {
        throw new Error('Each registered kind needs exactly one anchored ## Kind section');
    }
    const appendix = nip.indexOf('\n## Appendix\n');
    if (appendix < 0) throw new Error('Missing NIP_DRAFT appendix');
    const liveRows = rows.filter(live);
    const deferred = rows.filter(r => !live(r));
    for (const row of rows) {
        const match = sections.find(m => +m[1] === row.kind && m[1] === m[2]);
        if (!match || live(row) !== (match.index < appendix)) {
            throw new Error('Missing or misplaced NIP_DRAFT section for kind ' + row.kind);
        }
    }
    const table = (entries, prefix) => [
        '| Kind | Record | Status | Scope |',
        '|---|---|---|---|',
        ...entries.map(r => {
            const link = '[' + r.kind + '](' + prefix + '#kind-' + r.kind + ')';
            const status = r.flag ? 'gated by `' + r.flag + '`' : r.status;
            return '| ' + [link, r.name, status, r.family].join(' | ') + ' |';
        })
    ].join('\n');
    const summary = liveRows.filter(r => r.transport === 'relay').length + ' relay event kinds and '
        + liveRows.filter(r => r.transport !== 'relay').length + ' authentication kinds have production paths. '
        + 'Gated kinds identify the option for interactive publishing. Other kinds can still require a user action or a per-feature opt-in.';
    const schedule = table([...liveRows, ...deferred], 'NIP_DRAFT.md');
    const index = summary + '\n\n' + table(liveRows, '');
    return {
        'docs/CONSTITUTION.md': replaceBlock(constitution, 'wire-schedule', schedule),
        'docs/NIP_DRAFT.md': replaceBlock(replaceBlock(nip, 'wire-index', index), 'wire-appendix', table(deferred, ''))
    };
}

export function checkDocs(write = false) {
    const read = file => readFileSync(new URL(file, root), 'utf8');
    const docs = renderDocs(registry, read('docs/CONSTITUTION.md'), read('docs/NIP_DRAFT.md'));
    for (const [file, expected] of Object.entries(docs)) {
        if (read(file) === expected) continue;
        if (!write) throw new Error(file + ' is stale. Run npm run docs:wire');
        writeFileSync(new URL(file, root), expected);
    }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    checkDocs(!process.argv.includes('--check'));
    console.log('Wire schedule and kind index agree with all ' + registry.length + ' registered kinds.');
}
