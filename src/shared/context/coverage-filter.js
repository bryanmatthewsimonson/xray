// XRG1. A signed, sorted Golomb-Rice set of URL hashes. Range reduction
// uses the first 48 SHA-256 bits so both interfaces share the same input.
// N * 2^11 fits in uint32 throughout. Signatures cover header and padding.
const MAGIC = 0x58524731;
const HEADER = 12, SIGNATURE = 64, P = 11, M = 1 << P;
export const MAX_URLS = 1000000;
export const MAX_FILTER_BYTES = HEADER + SIGNATURE + Math.ceil(MAX_URLS * (P + 2) / 8);
export const SNAPSHOT_AGE = 2 * 3600;

function check(ok) {
    if (!ok) throw new Error('Invalid coverage snapshot');
}

function reduce(hash, count) {
    check(/^[0-9a-f]{12}$/.test(hash));
    return Number((BigInt('0x' + hash) * BigInt(count)) >> 37n);
}

// Input is distinct, lexicographically sorted 12-hex prefixes from SQLite.
export function encodeCoverage(hashes, issued) {
    const n = hashes.length;
    check(n <= MAX_URLS && Number.isInteger(issued) && issued > 0 && issued <= 0xffffffff);
    // Quotients sum to less than N. Each remainder needs P bits and a terminator.
    const bytes = new Uint8Array(HEADER + Math.ceil(n * (P + 2) / 8));
    const view = new DataView(bytes.buffer);
    view.setUint32(0, MAGIC);
    view.setUint32(4, issued);
    view.setUint32(8, n);
    let bit = HEADER * 8, prev = 0;
    function write(value) {
        if (value) bytes[bit >> 3] |= 128 >> (bit & 7);
        bit++;
    }
    for (let i = 0; i < n; i++) {
        check(!i || hashes[i] > hashes[i - 1]);
        const next = reduce(hashes[i], n), delta = next - prev;
        for (let q = delta >>> P; q > 0; q--) write(1);
        write(0);
        for (let j = P - 1; j >= 0; j--) write(delta & (1 << j));
        prev = next;
    }
    return bytes.subarray(0, Math.ceil(bit / 8));
}

// Verify the operator's pinned Ed25519 key before allocating the index.
// A match is only a hint. It cannot establish authorship or content.
export async function verifyCoverage(bytes, pin, now = Math.floor(Date.now() / 1000)) {
    check(bytes instanceof Uint8Array && bytes.length >= HEADER + SIGNATURE && bytes.length <= MAX_FILTER_BYTES);
    check(typeof pin === 'string' && /^[0-9a-f]{64}$/.test(pin));
    const raw = Uint8Array.from(pin.match(/../g), h => parseInt(h, 16));
    const key = await crypto.subtle.importKey('raw', raw, 'Ed25519', false, ['verify']);
    const data = new Uint8Array(bytes.subarray(0, -SIGNATURE));
    check(await crypto.subtle.verify('Ed25519', key, bytes.subarray(-SIGNATURE), data));
    const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
    const issued = view.getUint32(4), n = view.getUint32(8);
    check(view.getUint32(0) === MAGIC && n <= MAX_URLS && issued <= now + 300 && issued + SNAPSHOT_AGE > now);
    check(data.length >= HEADER + Math.ceil(n * (P + 1) / 8));
    const values = new Uint32Array(n);
    let bit = HEADER * 8, value = 0;
    function read() {
        check(bit < data.length * 8);
        const i = bit++;
        return (data[i >> 3] >> (7 - (i & 7))) & 1;
    }
    for (let i = 0; i < n; i++) {
        while (read()) value += M;
        for (let j = P - 1; j >= 0; j--) value += read() << j;
        check(value < n * M);
        values[i] = value;
    }
    check(Math.ceil(bit / 8) === data.length);
    while (bit % 8) check(!read());
    return {
        issued, count: n,
        has(hash) {
            const target = reduce(hash, n);
            let lo = 0, hi = n;
            while (lo < hi) {
                const mid = (lo + hi) >>> 1;
                if (values[mid] < target) lo = mid + 1;
                else hi = mid;
            }
            return lo < n && values[lo] === target;
        }
    };
}
