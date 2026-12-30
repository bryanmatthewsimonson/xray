// A field result belongs to a specific client build and X-Ray revision.
// An automated relay check must never be counted as client support.
export const groups = [
    {
        name: 'Desktop plugins', apps: ['Obsidian', 'Logseq', 'Zotero'],
        tasks: {
            install: 'Load plugin', selection: 'Export selection',
            citation: 'Import citation', tamper: 'Reject altered receipt'
        }
    },
    {
        name: 'Nostr clients', apps: ['Damus', 'Amethyst', 'Primal', 'YakiHonne', 'Coracle'],
        tasks: {
            article: 'Read article', mention: 'Read mention', label: 'Show label',
            link: 'Open Nostr link', url: 'Find by URL', episode: 'Find by GUID'
        }
    }
];
export const outcomes = { pass: 'Passed', fail: 'Failed', blocked: 'Blocked', unsupported: 'Unsupported' };
export const groupFor = app => groups.find(group => group.apps.includes(app));

function check(ok) {
    if (!ok) throw new Error('Invalid observation. Check the client, task, result, date and public text fields.');
}

function text(value, max) {
    check(typeof value === 'string' && value.trim() && value.length <= max &&
        !/[\p{Cc}\p{Cf}]|nsec1[a-z0-9]{20}|[0-9a-f]{64}/iu.test(value));
    return value.trim();
}

function observation(row) {
    const tasks = groupFor(row?.app)?.tasks;
    check(tasks && Object.hasOwn(tasks, row.task) && typeof row.task === 'string' &&
        typeof row.outcome === 'string' && Object.hasOwn(outcomes, row.outcome));
    const day = text(row.date, 10);
    const date = new Date(day + 'T00:00:00Z');
    check(/^\d{4}-\d\d-\d\d$/.test(day) && date.getTime() <= Date.now() && date.toISOString().startsWith(day));
    // Rebuild from public fields only. Never forward clipboard data or arbitrary imports.
    return { app: row.app, task: row.task, outcome: row.outcome, version: text(row.version, 64),
        platform: text(row.platform, 64), date: day, evidence: text(row.evidence, 360) };
}

export function report(kit, rows) {
    check(Array.isArray(rows) && rows.length <= 100);
    const results = rows.map(observation);
    const keys = results.map(r => JSON.stringify([r.app, r.version, r.platform, r.task]));
    check(new Set(keys).size === results.length);
    return { schema: 'xray-workflows-field/1', revision: kit.revision,
        eventIds: kit.records.map(r => r.event.id), results };
}

export function restore(kit, raw) {
    check(typeof raw === 'string' && raw.length < 262144);
    const data = JSON.parse(raw);
    const expected = report(kit, []);
    if (data?.schema !== expected.schema || data.revision !== expected.revision ||
        JSON.stringify(data.eventIds) !== JSON.stringify(expected.eventIds)) {
        throw new Error('This report belongs to another revision, fixture set or report format.');
    }
    return report(kit, data.results).results;
}

export function record(kit, rows, input) {
    const next = observation(input);
    const others = rows.filter(r => r.app !== next.app || r.task !== next.task ||
        r.version !== next.version || r.platform !== next.platform);
    return report(kit, [...others, next]).results;
}

export function coverage(rows, group) {
    const matrix = [];
    for (const app of group.apps) {
        const builds = new Map();
        for (const r of rows.filter(r => r.app === app)) {
            const key = JSON.stringify([r.version, r.platform]);
            if (!builds.has(key)) builds.set(key, { app, version: r.version, platform: r.platform, cells: {} });
            builds.get(key).cells[r.task] = r;
        }
        if (!builds.size) matrix.push({ app, cells: {} });
        matrix.push(...builds.values());
    }
    return matrix;
}

// Compare in memory. Do not echo unexpected keys or retain pasted data.
export function matchesSelection(raw, expected) {
    if (typeof raw !== 'string' || raw.length > 4096) return false;
    try {
        const value = JSON.parse(raw);
        const spec = JSON.parse(expected);
        return Object.keys(value).length === 3 && Object.keys(spec).every(key => value[key] === spec[key]);
    } catch { return false; }
}
