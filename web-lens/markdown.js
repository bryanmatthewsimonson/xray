import MarkdownIt from 'markdown-it';
import { parseCaseBriefEvent, renderCaseBriefMarkdown } from '../src/shared/corpus-publish.js';
import { coordinate } from '../src/shared/context/lens-links.js';
import { lensPath, publicSource } from '../src/shared/context/lens-source.js';

// A signature authenticates the bytes, not the markup. Keep HTML inert, never
// embed remote media, and emit only the link attributes the viewer controls.
const md = new MarkdownIt({ html: false, breaks: true });
const escape = md.utils.escapeHtml;
md.renderer.rules.image = (tokens, i) => escape(tokens[i].content || '[Image]');
md.renderer.rules.link_open = (tokens, i, _options, env) => {
    const href = tokens[i].attrGet('href');
    const url = env.members?.has(href) ? href : publicSource(href);
    return url ? `<a href="${escape(url)}" rel="noreferrer noopener">` : '<a>';
};
// Drop the parser's inline alignment styles under the viewer's strict CSP.
md.renderer.rules.th_open = () => '<th>';
md.renderer.rules.td_open = () => '<td>';

export function briefDocument(event) {
    const parsed = parseCaseBriefEvent(event);
    // The publisher emits a member coordinate immediately before its hash.
    // Some hashes have no coordinate, so never zip the two lists by index.
    const memberIndex = Object.create(null);
    const members = new Set();
    for (let i = 1; i < event.tags.length; i++) {
        const [key, hash] = event.tags[i];
        const [tag, coord, , role] = event.tags[i - 1];
        if (key !== 'x' || !/^[0-9a-f]{64}$/.test(hash) || tag !== 'a' || role !== 'member'
            || coordinate(coord)?.kind !== 30023) continue;
        const url = lensPath({ coord });
        memberIndex[hash] = { url, title: 'Article snapshot · ' + hash.slice(0, 12) };
        members.add(url);
    }
    const markdown = renderCaseBriefMarkdown(parsed.brief, {
        caseName: parsed.caseName || parsed.title?.replace(/^Case brief — /, ''),
        scopeQuestion: parsed.scopeQuestion, memberIndex
    });
    return { markdown, members };
}

export function renderDocument({ markdown, members }) {
    // The closing rule in X-Ray's capture header otherwise turns the entire
    // byline into a Setext heading. Keep it separate from the article title.
    const header = markdown.match(/^---\n(\*\*Source\*\*: [\s\S]*?)\n---\n\n?/);
    const body = header ? markdown.slice(header[0].length) : markdown;
    return {
        metadata: header ? md.render(header[1]) : '',
        html: md.render(body, { members })
    };
}
