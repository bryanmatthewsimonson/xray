#!/usr/bin/env node
import { configure, options } from './session.mjs';
import { execute } from './research.mjs';

const usage = `xray <command> <target> (--bundle FILE | --relay URL ...) [--npub KEY ... | --pack FILE_OR_NADDR]
  lookup URL             Read the research graph for a public HTTPS URL
  entity wikidata:Q42    Find subject records and their claims
  graph CLAIM            Follow a claim naddr or coordinate
  contradictions TARGET  List direct contradictions for a URL or claim
  verify NADDR           Verify a public address in the selected source

Use a signed-event JSON bundle for offline reads. Relay mode sends lookup
filters to the configured relays. Without a Circle all authors are eligible.`;

async function main() {
    const { values, positionals } = options(process.argv.slice(2), true);
    if (values.help) return console.log(usage);
    const [command, target] = positionals;
    const commands = {
        lookup: ['xray_lookup_url', 'url'],
        entity: ['xray_lookup_entity', 'entity'],
        graph: ['xray_get_claim_graph', 'claim'],
        contradictions: ['xray_list_contradictions', /^https?:/i.test(target) ? 'url' : 'claim'],
        verify: ['xray_verify_bundle', 'naddr']
    };
    if (!Object.hasOwn(commands, command) || positionals.length !== 2 || !target) throw new Error(usage);
    const [tool, key] = commands[command];
    const result = await execute(tool, { [key]: target }, await configure(values));
    console.log(JSON.stringify(result, null, 2));
    if (result.verified === false || result.incomplete) process.exitCode = 1;
}

main().catch(error => {
    console.error('xray:', error.message);
    process.exitCode = 2;
});
