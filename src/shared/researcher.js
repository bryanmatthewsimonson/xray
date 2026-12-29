// Names describe a signing key. A private follow label takes precedence
// over the signer's own kind-0 claim. Neither is an identity check.
import { encodeBech32 } from './crypto.js';

export function shortNpub(pubkey) {
    return researcher(pubkey).shortKey;
}

function clean(value) {
    return typeof value === 'string'
        ? [...value.replace(/[\p{Cc}\p{Cf}]/gu, ' ').replace(/\s+/g, ' ').trim()].slice(0, 80).join('')
        : '';
}

export function researcher(pubkey, label, profile) {
    const key = typeof pubkey === 'string' ? pubkey.toLowerCase() : '';
    if (!/^[0-9a-f]{64}$/.test(key)) {
        return { shortKey: 'Unknown', text: 'Unknown', title: 'Unknown signing key', name: '', claimed: false };
    }
    const npub = encodeBech32('npub', key.match(/../g).map(b => parseInt(b, 16)));
    const shortKey = npub.slice(0, 12) + '…' + npub.slice(-6);
    const local = clean(label);
    const name = local || clean(profile?.display_name) || clean(profile?.name);
    const claimed = !!name && !local;
    const text = name ? (claimed ? 'Profile: ' : '') + name + ' · ' + shortKey : shortKey;
    const source = claimed ? 'Self-reported profile name' : local ? 'Your follow label' : 'Signing key';
    return { name, claimed, shortKey, npub, text, title: [source, npub, key].join('\n') };
}

// Extension HTML only. Keep arbitrary label text isolated from the key,
// including when the researcher's name uses a right-to-left script.
export function authorChip(identity) {
    const escape = s => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    const name = identity.name ? (identity.claimed ? 'Profile: ' : '') + '<bdi>' + escape(identity.name) + '</bdi> · ' : '';
    return '<span class="xr-researcher" title="' + escape(identity.title) + '">' + name
        + '<bdi dir="ltr">' + escape(identity.shortKey) + '</bdi></span>';
}
