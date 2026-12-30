import { readFile } from 'node:fs/promises';
import { TV1, TV2, FIXED_TIME_S } from './fixture-keys.mjs';
import '../../packages/bridges/build.mjs';

export const { buildBundle, checkBundle } = await import('../../packages/bridges/publisher.mjs');
export const keys = { 'science-integrity': TV1.privateKey, 'primary-source': TV2.privateKey };
const input = async name => JSON.parse(await readFile(new URL('../fixtures/bridges/' + name + '.json', import.meta.url)));
export const science = await input('science');
export const filings = await input('filings');
export const research = await buildBundle(science, keys, FIXED_TIME_S);
export const primary = await buildBundle(filings, keys, FIXED_TIME_S);
export const directory = { version: 1, packs: [research.events[0], primary.events[0]] };
