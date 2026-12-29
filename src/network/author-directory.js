// Read local attribution only. Opening a group view must never trigger a
// profile request, an avatar load, or a change to the follow list.
import { FollowModel } from '../shared/follow-model.js';
import { circleProfiles } from '../shared/context/circle-index.js';
import { researcher } from '../shared/researcher.js';
import { getProfiles } from './network-cache.js';

export async function authorDirectory(pubkeys) {
    const keys = [...new Set(pubkeys.filter(key => typeof key === 'string' && /^[0-9a-f]{64}$/i.test(key))
        .map(key => key.toLowerCase()))];
    if (!keys.length) return key => researcher(key);
    const [follows, circle, network] = await Promise.all([
        FollowModel.getSet({ scope: 'global' }).catch(() => []),
        circleProfiles(keys).catch(() => ({})),
        getProfiles(keys).catch(() => [])
    ]);
    const labels = new Map(follows.map(f => [f.pubkey, f.label]));
    const authors = new Map(keys.map((key, i) => {
        const cached = network[i];
        const profile = circle[key] && (!cached || circle[key].created_at >= (cached.updatedAt || 0)) ? circle[key] : cached;
        return [key, researcher(key, labels.get(key), profile)];
    }));
    return key => authors.get(String(key).toLowerCase()) || researcher(key);
}
