import { Crypto, encodeBech32 } from '../crypto.js';

const lensKinds = [30000, 30023, 30040, 30055, 30063, 30068, 30072, 30073];
const hex = /^[0-9a-f]{64}$/;
const clean = s => typeof s === 'string' && s.length && !/[\p{Cc}\p{Cf}]/u.test(s);

export function coordinate(value, kinds = lensKinds) {
    const [number, pubkey, ...tail] = String(value).split(':');
    const d = tail.join(':'), kind = Number(number);
    if (String(kind) !== number || !kinds.includes(kind) || !hex.test(pubkey) || !clean(d)
        || new TextEncoder().encode(d).length > 255) return null;
    return { kind, pubkey, d };
}

export function eventCoord(event, kinds = lensKinds) {
    const tags = event?.tags?.filter(t => t[0] === 'd');
    if (tags?.length !== 1 || !clean(tags[0][1])) return null;
    const ref = [event.kind, event.pubkey, tags[0][1]].join(':');
    return coordinate(ref, kinds) ? ref : null;
}

export function naddr(ref, kinds = lensKinds) {
    const c = coordinate(ref, kinds);
    if (!c) throw new Error('Unsupported public record.');
    const d = new TextEncoder().encode(c.d);
    return encodeBech32('naddr', [0, d.length, ...d, 2, 32, ...c.pubkey.match(/../g).map(b => parseInt(b, 16)),
        3, 4, 0, 0, c.kind >> 8, c.kind & 255]);
}

// Never dial relay hints from an untrusted link.
export function readAddress(value, kinds = lensKinds) {
    if (!/^naddr1[0-9a-z]{6,2048}$/.test(value)) return null;
    const bytes = Crypto.decodeBech32('naddr', value);
    if (!bytes) return null;
    const fields = new Map();
    for (let i = 0; i < bytes.length;) {
        const type = bytes[i++], len = bytes[i++];
        if (len === undefined || i + len > bytes.length) return null;
        if ([0, 2, 3].includes(type) && fields.has(type)) return null;
        fields.set(type, bytes.slice(i, i + len));
        i += len;
    }
    if (!fields.get(0)?.length || fields.get(2)?.length !== 32 || fields.get(3)?.length !== 4) return null;
    const kind = new DataView(fields.get(3).buffer).getUint32(0);
    try {
        const d = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(fields.get(0));
        return coordinate([kind, Crypto.bytesToHex(fields.get(2)), d].join(':'), kinds);
    } catch { return null; }
}

export function lensBase(value) {
    const u = new URL(value);
    if (u.protocol !== 'https:' || u.username || u.password || u.search || u.hash || !/^\/[\w./-]*$/.test(u.pathname)) {
        throw new Error('Use an HTTPS viewer address without credentials, query or fragment.');
    }
    return u.origin + u.pathname.replace(/\/*$/, '/');
}

export function addressPath(coord) {
    return (coordinate(coord)?.kind === 30000 ? 'pack/' : 'a/') + naddr(coord);
}
