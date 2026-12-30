#!/usr/bin/env node
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { configure, options } from './session.mjs';
import { execute } from './research.mjs';

const text = z.string().min(1).max(2048);
const event = z.record(z.string(), z.unknown());
const circle = {
    npubs: z.array(z.string().max(64)).min(1).max(200).optional().describe('Only these public authors, within the configured Circle.'),
    followPack: event.optional().describe('A signed kind 30000 follow set instead of npubs. Relay hints are ignored.')
};
const claim = text.describe('Kind 30040 claim naddr or kind:pubkey:d coordinate.');
const url = text.describe('Public HTTPS page. In relay mode the lookup discloses URL candidates.');
const tools = {
    xray_lookup_url: ['Read signed claims, quotes, source identifiers and competing verdicts for one page.', { url, ...circle }],
    xray_lookup_entity: ['Find attributed subject records and claims by Wikidata ID or subject public key.',
        { entity: text.describe('wikidata:Q42 or hex subject key'), ...circle }],
    xray_get_claim_graph: ['Read a claim, its direct relationships and attributed judgments.', { claim, ...circle }],
    xray_list_contradictions: ['Return explicit contradiction links for exactly one URL or claim.',
        { url: url.optional(), claim: claim.optional(), ...circle }],
    xray_verify_bundle: ['Check IDs and signatures of supplied events offline, or resolve one public naddr in scope.',
        { events: z.array(event).min(1).max(256).optional(), naddr: text.optional() }]
};

async function main() {
    const { values } = options(process.argv.slice(2));
    if (values.help) return console.error('xray-mcp [--bundle FILE | --relay URL ...] [--npub KEY ... | --pack FILE_OR_NADDR]');
    const config = await configure(values);
    const server = new McpServer({ name: '@xray-protocol/mcp', version: '0.1.0' });
    for (const [name, [description, fields]] of Object.entries(tools)) {
        server.registerTool(name, {
            description, inputSchema: z.strictObject(fields),
            annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: !!config.relays.length }
        }, async (args, { signal }) => {
            try {
                if (name === 'xray_list_contradictions' && !!args.url === !!args.claim) {
                    throw new Error('Supply exactly one URL or claim.');
                }
                if (name === 'xray_verify_bundle' && !!args.events === !!args.naddr) {
                    throw new Error('Supply exactly one event array or naddr.');
                }
                const result = await execute(name, args, config, signal);
                const body = JSON.stringify(result);
                if (Buffer.byteLength(body) > 512 * 1024) throw new Error('Result too large. Narrow the author list or claim.');
                return { content: [{ type: 'text', text: body }], structuredContent: result };
            } catch (error) {
                return { isError: true, content: [{ type: 'text', text: error.message }] };
            }
        });
    }
    await server.connect(new StdioServerTransport());
}

main().catch(error => {
    console.error('xray-mcp:', error.message);
    process.exitCode = 2;
});
