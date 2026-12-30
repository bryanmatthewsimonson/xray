// collectBackupBlob writes the storage header followed by database/store
// arrays. An entire export can exceed V8's maximum *string* length. Keep
// the bytes intact and let JSON.parse decode one store row at a time.
const decoder = new TextDecoder('utf-8', { fatal: true });
const encoder = new TextEncoder();

export function parseBackupBytes(bytes) {
    const decode = (from, to) => decoder.decode(bytes.subarray(from, to));
    const marker = encoder.encode(',"databases":{');
    let start = bytes.indexOf(marker[0]);
    while (start !== -1 && !marker.every((b, i) => bytes[start + i] === b)) {
        start = bytes.indexOf(marker[0], start + 1);
    }
    if (start === -1) throw new Error('Expected a compact X-Ray backup export');
    const header = JSON.parse(decode(0, start) + '}');
    const stores = [];
    let depth = 0, quoted = false, from = start + marker.length - 1;
    let frame = '', rowStart = 0, rows = null;
    for (let i = from; i < bytes.length; i++) {
        const ch = bytes[i];
        if (quoted) {
            if (ch === 92) i++; // escaped byte
            else if (ch === 34) quoted = false;
            continue;
        }
        if (ch === 34) quoted = true;
        if (ch === 91 && depth === 2) { // start of a store array
            frame += decode(from, i) + '[' + stores.length + ']';
            rows = [];
            stores.push(rows);
            rowStart = i + 1;
        }
        if (rows && depth === 3 && (ch === 44 || ch === 93)) {
            const value = decode(rowStart, i);
            if (ch === 44 || rows.length || value.trim()) rows.push(JSON.parse(value));
            rowStart = i + 1;
            if (ch === 93) {
                from = rowStart;
                rows = null;
            }
        }
        if (ch === 91 || ch === 123) depth++;
        if (ch === 93 || ch === 125) depth--;
    }
    if (quoted || rows || depth !== -1) throw new Error('Incomplete backup export');
    // The final brace belongs to the backup envelope.
    const databases = JSON.parse('{"databases":' + frame + decode(from, bytes.length)).databases;
    const seen = new Set();
    for (const db of Object.values(databases)) {
        for (const [name, slot] of Object.entries(db)) {
            if (slot === null) continue; // omitted source bytes
            if (!Array.isArray(slot) || slot.length !== 1 || !stores[slot[0]] || seen.has(slot[0])) {
                throw new Error('Invalid backup store');
            }
            seen.add(slot[0]);
            db[name] = stores[slot[0]];
        }
    }
    if (seen.size !== stores.length) throw new Error('Duplicate backup stores');
    return { backup: { ...header, databases }, headerBytes: start };
}

export async function readBackupFile(file) {
    if (file.size < 512 * 1000 * 1000) return JSON.parse(await file.text());
    return parseBackupBytes(new Uint8Array(await file.arrayBuffer())).backup;
}
