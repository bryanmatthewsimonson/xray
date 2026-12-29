// Card and CSP fallback use the same explicit action for DOI, arXiv and episode keys.
// Store results on this drawer's context, never on a later navigation.
export async function checkEdition(state, url, ring, index, paint) {
    const group = state.pageContext?.editionGroups?.[index];
    if (!group?.key || group.search?.busy || !['network', 'everyone'].includes(ring)) return;
    state.ring = ring;
    group.search = { ring, busy: true };
    paint();
    try {
        const result = await chrome.runtime.sendMessage({
            type: 'xray:overlay:pull', url, ring, editionKey: group.key
        });
        group.search = result?.ok
            ? { ring, editions: result.editions, failed: result.relaysFailed }
            : { ring, error: result?.error || 'Edition lookup failed.' };
    } catch {
        group.search = { ring, error: 'Edition lookup failed. Try again.' };
    }
    paint();
}
