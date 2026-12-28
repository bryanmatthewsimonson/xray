// Both the card and its CSP fallback use this explicit, DOI-only action.
// Store results on this drawer's context, never on a later navigation.
export async function checkDoi(state, url, ring, paint) {
    const doi = state.pageContext?.doi;
    if (!doi || doi.search?.busy || !['network', 'everyone'].includes(ring)) return;
    state.ring = ring;
    doi.search = { ring, busy: true };
    paint();
    try {
        const result = await chrome.runtime.sendMessage({
            type: 'xray:overlay:pull', url, ring, doi: doi.key
        });
        doi.search = result?.ok
            ? { ring, editions: result.editions, failed: result.relaysFailed }
            : { ring, error: result?.error || 'DOI lookup failed.' };
    } catch {
        doi.search = { ring, error: 'DOI lookup failed. Try again.' };
    }
    paint();
}
