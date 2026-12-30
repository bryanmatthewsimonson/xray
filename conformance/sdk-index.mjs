// Executable example of reading the three optional drafts with X-Ray Core.
// The separate Go implementation consumes the same public bundle format.
import { Buffer } from 'node:buffer';
import process from 'node:process';
import { createHash } from 'node:crypto';
import { parseArgs, TextDecoder } from 'node:util';
import { pathToFileURL } from 'node:url';
import { articleDTag, canonicalArticleHash, stripMetadataHeader, parseEvent, verifyBundle } from '../packages/core/dist/index.js';

const digest = /^[0-9a-f]{64}$/;
const claim = /^30040:[0-9a-f]{64}:claim_[0-9a-f]+$/;
const short = (...parts) => createHash('sha256').update(parts.join('|')).digest('hex').slice(0, 16);
const links = new Set(['contradicts', 'duplicates', 'supports', 'updates', 'depends-on', 'narrative-patch', 'recharacterizes', 'walks-back']);

async function classify(event) {
    const { kind, tags, content } = event;
    const get = (name, role) => tags.find(t => t[0] === name && (!role || t[3] === role))?.[1] || '';
    const has = (...names) => names.every(n => get(n));
    const labeled = ns => get('L') === ns && tags.some(t => t[0] === 'l' && t[1] && t[2] === ns);
    const d = get('d'), r = get('r'), x = get('x');
    if (tags.some(([k, v]) => k === 't' && (v?.startsWith('bridge:') || ['xray-case-brief', 'xray-entity-page'].includes(v)))) return;
    if (!parseEvent(event)) return;
    switch (kind) {
        case 30023:
            if (r && d === await articleDTag(r) && x === await canonicalArticleHash(stripMetadataHeader(content))) return [1, 'capture-article'];
            break;
        case 30040:
            if (/^claim_[0-9a-f]{16}$/.test(d) && r && content.trim() && get('quote') && digest.test(x)
                && !tags.some(t => t[0] === 'a' && t[1]?.startsWith('30041:'))) return [1, 'claim'];
            break;
        case 30055: {
            const a = get('a', 'source'), b = get('a', 'target'), rel = get('relationship');
            if (!claim.test(a) || !claim.test(b) || a === b || !links.has(rel) || d !== 'rel:' + short(a, b, rel)) return;
            if (['duplicates', 'contradicts'].includes(rel) && a > b) return;
            return [1, rel === 'depends-on' ? 'dependency' : 'relationship'];
        }
        case 30071:
            if (has('name', 'entity-type') && objectBody(content)?.name) return [1, 'entity-record'];
            break;
        case 32126:
            if (has('account-platform', 'account-id') && d === get('account-platform') + ':' + get('account-id')
                && digest.test(get('p', 'account'))) return [1, 'platform-account'];
            break;
        case 30054:
            if (claim.test(get('a')) && d === 'assess:' + short(get('a'))
                && (/^(-?[12]|0)$/.test(get('stance')) || (!get('stance') && labeled('xray/assessment')))) return [2, 'assessment'];
            break;
        case 30062:
            if (d.startsWith('find:') && labeled('xray/forensic') && has('maneuver-step', 'basis')
                && digest.test(get('p', 'subject')) && content.includes('### Counter-read')) return [2, 'forensic-finding'];
            break;
        case 30063: {
            const ref = get('a', 'proposition-claim');
            if (claim.test(ref) && labeled('xray/adjudication') && has('proposition-class', 'standard', 'caveat') && !get('p')
                && !tags.some(t => t[0] === 'version') && d === 'verdict:' + short(ref, get('proposition-class'))) return [2, 'verdict'];
            break;
        }
        case 30064:
            if (d.startsWith('integrity:') && labeled('xray/adjudication') && has('word', 'deed', 'standard', 'caveat')
                && digest.test(get('p', 'subject'))) return [2, 'integrity-finding'];
            break;
        case 1985:
            if (labeled('xray/assessment') && claim.test(get('a'))) return [2, 'assessment-mirror'];
            if (labeled('xray/forensic') && digest.test(get('p'))) return [2, 'forensic-mirror'];
            if (labeled('xray/adjudication') && claim.test(get('a'))) return [2, 'verdict-mirror'];
            break;
        case 30072:
            if (r && d.startsWith('question_') && objectBody(content)?.canonical_question) return [2, 'question'];
            break;
        case 30073:
            if (r && d.startsWith('quote_') && get('attribution-chain')) return [2, 'quote'];
            break;
        case 30056: {
            const module = objectBody(content)?.module;
            if (digest.test(x) && has('module-version', 'run-at', 'auditor') && module
                && tags.some(t => t[0] === 't' && t[1] === module)
                && d === 'mod:' + short(x, module, get('module-version'), get('run-at'))) return [3, 'module-result'];
            break;
        }
        case 30057:
            if (digest.test(x) && has('run-at', 'auditor', 'a') && objectBody(content)
                && d === 'agg:' + short(x, tags.find(t => t[0] === 'auditor')[2], get('run-at'))) return [3, 'aggregate-audit'];
            break;
        case 30058:
            if (d.startsWith('pred:') && digest.test(x) && has('prediction-type', 'auditor') && content.trim()) return [3, 'prediction-entry'];
            break;
        case 30059: {
            const ref = get('a', 'prediction');
            if (ref.startsWith('30058:') && d === 'res:' + short(ref) && has('outcome', 'resolved-at', 'auditor', 'evidence')) return [3, 'prediction-resolution'];
            break;
        }
        case 30061: {
            const target = get('a', 'target');
            const kind = { 30040: 'claim', 30056: 'module_result', 30057: 'aggregate_audit',
                30059: 'prediction_resolution', 30063: 'verdict', 30064: 'integrity_finding' }[target.split(':')[0]];
            const only = (name, role) => tags.filter(t => t[0] === name && (!role || t[3] === role));
            const auditor = only('auditor');
            const pin = only('e', 'target');
            if (kind && /^\d{5}:[0-9a-f]{64}:.+$/.test(target) && kind === get('target-kind') &&
                only('a', 'target').length === 1 && only('target-kind').length === 1 &&
                d === 'dispute:' + short(target) && content.trim() && get('contested').trim() &&
                only('status').length === 1 && ['open', 'withdrawn'].includes(get('status')) &&
                auditor.length === 1 && auditor[0][1] === 'human' && auditor[0][2] === event.pubkey &&
                only('p', 'auditor').length === 1 && get('p', 'auditor') === event.pubkey &&
                (!pin.length || (pin.length === 1 && digest.test(pin[0][1]))) &&
                (!only('x').length || (only('x').length === 1 && digest.test(x))) &&
                only('evidence').length && only('evidence').every(t =>
                    ['quote', 'url', 'document_hash', 'nostr_event'].includes(t[1]) && t[2]?.trim())) return [3, 'audit-dispute'];
            break;
        }
    }
}

function objectBody(content) {
    try { return JSON.parse(content); } catch { return null; }
}

export async function readIndex(input, { tier = '0', tag = '' } = {}) {
    if (!Array.isArray(input?.events) || input.events.length > 256 || !/^[0-3]$/.test(tier)
        || (tag && !/^[a-zA-Z]=/.test(tag))) throw new Error('Invalid bundle or query');
    const { events, rejected } = await verifyBundle(input.events);
    const latest = new Map(), records = [];
    for (const event of events) {
        let address = event.id;
        if (event.kind >= 30000 && event.kind < 40000) {
            const ds = event.tags.filter(t => t[0] === 'd');
            if (ds.length !== 1 || !ds[0][1]) continue;
            address = [event.kind, event.pubkey, ds[0][1]].join(':');
        }
        const old = latest.get(address);
        if (!old || event.created_at > old.created_at || (event.created_at === old.created_at && event.id < old.id)) latest.set(address, event);
    }
    for (const [address, event] of latest) {
        if (tag && !event.tags.some(t => t[0] === tag[0] && t[1] === tag.slice(2))) continue;
        const match = await classify(event);
        if (!match || (+tier && match[0] !== +tier)) continue;
        records.push({ tier: match[0], shape: match[1], address, event });
    }
    return { rejected, records: records.sort((a, b) => a.event.id < b.event.id ? -1 : 1) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    const { values } = parseArgs({ options: { tier: { type: 'string' }, tag: { type: 'string' } } });
    const chunks = [];
    let bytes = 0;
    for await (const chunk of process.stdin) {
        bytes += chunk.length;
        if (bytes > 8 * 1024 * 1024) throw new Error('Bundle exceeds 8 MiB');
        chunks.push(chunk);
    }
    const text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
    process.stdout.write(JSON.stringify(await readIndex(JSON.parse(text), values)) + '\n');
}
