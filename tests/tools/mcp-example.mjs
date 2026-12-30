// Self-contained synthetic research graph for the CLI and MCP quickstart.
// Only signed public events go to stdout. Nothing contacts a relay.
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { articleHash } from '../../src/shared/audit/article-hash.js';
import { eventCoord } from '../../src/shared/context/lens-links.js';
import { FIXED_TIME_S, signWith, TV1, TV2 } from './fixture-keys.mjs';

const fixture = name => JSON.parse(readFileSync(new URL('../fixtures/wire/' + name + '.json', import.meta.url))).event;
const signed = (kind, tags, content, author = TV1) =>
    signWith({ kind, tags, content, created_at: FIXED_TIME_S }, author);

export async function example() {
    const entity = fixture('30071-entity-record');
    const initial = fixture('30040-claim');
    const article = fixture('30023-capture-article');
    const body = '# The Story\n\n' + initial.content;
    const hash = await articleHash(body);
    const setHash = tags => tags.map(t => t[0] === 'x' ? ['x', hash] : t);
    const snapshot = await signed(30023, [...setHash(article.tags), ['i', 'doi:10.1234/story'], ['k', 'doi']], body);
    const claim = await signed(30040, setHash(initial.tags), initial.content);
    const counter = await signed(30040, [['d', 'claim_other'], ['r', 'https://example.org/update'],
        ['quote', 'The board named a different CEO.']], 'The board named a different CEO.', TV2);
    const link = await signed(30055, [['d', 'rel:dispute'], ['relationship', 'contradicts'],
        ['a', eventCoord(claim), '', 'source'], ['a', eventCoord(counter), '', 'target']],
        'The two records disagree.', TV2);
    const verdict = await signed(30063, fixture('30063-verdict').tags.map(t => {
        if (t[0] === 'criteria') return ['criteria', 'The current head of Acme Corp.'];
        if (t[0] === 'evidence-for') return ['evidence-for', claim.content, 'tier-1', 'https://example.com/story'];
        if (t[0] === 'caveat') return ['caveat', 'The report has no effective date.'];
        return t;
    }), 'The profile names Jane Roe as the current head.');
    const dissent = await signed(30063, verdict.tags.map(t => {
        if (t[0] === 'l') return ['l', 'established-false', t[2]];
        if (t[0] === 'evidence-for') return ['evidence-against', counter.content, 'tier-1', 'https://example.org/update'];
        if (t[0] === 'caveat') return ['caveat', 'The update may describe a different time period.'];
        return t;
    }), 'A later report disputes the claim.', TV2);
    const pack = await signed(30000, [['d', 'example'], ['p', TV1.pubkey, 'wss://ignored.example']], '');
    return { events: [snapshot, entity, claim, counter, link, verdict, dissent, pack] };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    console.log(JSON.stringify(await example(), null, 2));
}
