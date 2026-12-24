import { candidateHay, collectClaimCandidates, matchesCandidateQuery } from '../shared/claim-candidates.js';
import { exactFromAnchor, parseClaimEvent } from '../shared/claim-model.js';
import { buildClaimCoord } from '../shared/claim-ref.js';
import { normalize } from '../shared/metadata/url-normalizer.js';
import { youtubeVideoId } from '../shared/media-key.js';
import { location } from './review-model.js';
import { sourceDate } from './browse-model.js';
import { suggestClaims } from './claim-suggestions.js';
import { action, el } from './dom.js';

export function workKey(url) {
    const video = url && youtubeVideoId(url);
    return video ? 'youtube:' + video : normalize(url);
}

function publishedClaim(event) {
    const claim = parseClaimEvent(event);
    if (!claim.id || !claim.url || !claim.text) return null;
    const ref = buildClaimCoord(event.pubkey, claim.id);
    return { ...claim, ref, speaker: claim.source, origin: 'published', eventId: event.id };
}

function candidateFor(claim, available) {
    const url = claim.url_raw || claim.url;
    const matched = available.filter(e => !claim.articleHash || e.articleHash === claim.articleHash);
    const local = claim.origin === 'local';
    const entry = matched.find(e => !!e.local === local) || (claim.articleHash && matched[0]) || {
        id: 'ref:' + claim.ref, url, title: claim.title || url, articleHash: claim.articleHash, claimOnly: true
    };
    const item = {
        id: 'claim:' + claim.ref, kind: 'Claim', claimId: claim.ref, text: claim.text,
        speaker: claim.speaker, speakerId: claim.speakerId, subjects: claim.subjects || claim.about,
        articleHash: claim.articleHash,
        quote: claim.quote || exactFromAnchor(claim.anchor) || '',
        anchor: claim.anchor, location: location(claim.anchor), eventId: claim.eventId, assessed: claim.origin === 'assessed'
    };
    return { entry, item };
}

export function publishedCandidate(event, sources) {
    const claim = publishedClaim(event);
    if (!claim) return null;
    const url = normalize(claim.url);
    return candidateFor(claim, sources.filter(s => normalize(s.url) === url));
}

// The Reader's candidate pool owns reference canonicalization. Add
// verified Library publications and match body editions separately.
// A claim without a retained article remains a claim, never a URL link.
export async function claimCandidates(sources, events, other) {
    const signed = new Map();
    for (const event of events) {
        if (event.kind !== 30040) continue;
        const claim = publishedClaim(event);
        if (claim) signed.set(claim.ref, claim);
    }
    const candidates = await collectClaimCandidates({
        extra: [...signed.values()], exclude: [other?.claimId]
    });
    const editions = new Map();
    for (const entry of sources) {
        const key = normalize(entry.url);
        if (!editions.has(key)) editions.set(key, []);
        editions.get(key).push(entry);
    }
    const rows = [];
    for (const c of candidates) {
        const claim = signed.get(c.ref) || c;
        const url = claim.url_raw || claim.url;
        if (!claim.text || !url || (other && workKey(other.url) === workKey(url))) continue;
        const available = editions.get(normalize(url)) || [];
        const { entry, item } = candidateFor(claim, available);
        rows.push({ item, entry, origin: claim.origin, key: claim.isKey, created: claim.created || claim.created_at || 0,
            hay: candidateHay({ ...item, url }) + ' ' + entry.title + ' ' + (entry.outlet || '') });
    }
    return rows.sort((a, b) => Number(!!b.key) - Number(!!a.key) || b.created - a.created);
}

export function claimPicker({ index, other, sources, events, current, project, choose, browse, investigate }) {
    const panel = el('section', 'claim-picker');
    const header = el('div', 'compare-row');
    const label = index ? 'B' : 'A';
    header.append(el('b', '', label), el('strong', '', other ? 'Find a related claim' : 'Choose a claim'));
    const scope = el('select');
    scope.setAttribute('aria-label', 'Search scope');
    if (current && !other) scope.add(new Option('This article', 'current'));
    if (project) scope.add(new Option(project.name, 'project'));
    scope.add(new Option('All claims', 'all'));
    // Search across the corpus by default once either side is selected.
    if (other) scope.value = 'all';
    header.append(scope);
    const query = el('input');
    query.type = 'search';
    const placeholder = 'Search claims, quotes, speakers or sources';
    query.placeholder = placeholder;
    query.setAttribute('aria-label', 'Search claims');
    const count = el('small', '', 'Looking up claims…');
    count.setAttribute('role', 'status');
    const list = el('div', 'candidate-list');
    const more = action('Browse articles to select a passage', browse);
    let candidates = [];
    const investigateButton = action('Investigate', () => investigate(candidates));
    investigateButton.hidden = true;
    const filters = el('div', 'suggestion-filters');
    filters.setAttribute('role', 'group');
    filters.setAttribute('aria-label', 'Explore related claims');
    let mode = other ? 'Suggested' : 'Browse';
    const modes = ['Suggested', 'Differences', 'Same speaker', 'Browse'];
    if (other) panel.append(header, filters, query, count, list, investigateButton, more);
    else panel.append(header, query, count, list, more);
    const projectEditions = new Map();
    for (const source of project?.sources || []) {
        const key = workKey(source.url);
        if (!projectEditions.has(key)) projectEditions.set(key, new Set());
        projectEditions.get(key).add(source.articleHash || '');
    }
    function inProject(entry) {
        const hashes = projectEditions.get(workKey(entry.url));
        return hashes && (!entry.articleHash || hashes.has('') || hashes.has(entry.articleHash));
    }
    function inScope({ entry }) {
        if (scope.value === 'project') return inProject(entry);
        if (scope.value === 'current') return workKey(current.url) === workKey(entry.url) &&
            (!current.articleHash || !entry.articleHash || current.articleHash === entry.articleHash);
        return true;
    }
    claimCandidates(sources, events, other).then(async rows => {
        let suggestions;
        function switchMode(value) {
            query.value = '';
            mode = value;
            render();
        }
        if (other) for (const value of modes) filters.append(action(value, () => switchMode(value)));
        function render() {
            list.replaceChildren();
            investigateButton.hidden = true;
            const search = query.value.trim();
            const refining = mode === 'Same speaker' || mode === 'Differences';
            const view = search && !refining ? 'Search' : mode;
            query.placeholder = refining ? 'Filter these claims' : placeholder;
            for (const b of filters.children) b.setAttribute('aria-pressed', b.textContent === view);
            if (!suggestions && !['Browse', 'Search'].includes(view)) {
                count.textContent = 'Finding related claims on this device…';
                return;
            }
            const pool = rows.filter(inScope);
            let filtered = pool;
            let description = '';
            if (view === 'Suggested') {
                filtered = suggestions.filter(r => r.topical && inScope(r));
                description = 'Suggested from ' + pool.length + ' other ' + (pool.length === 1 ? 'claim' : 'claims');
                if (!filtered.length && pool.length) {
                    description = 'No close matches. Browse other claims below.';
                    filtered = pool;
                }
            }
            if (view === 'Differences') {
                filtered = suggestions.filter(r => r.cue && inScope(r));
                description = 'Check differences in wording and figures in context.';
            }
            if (view === 'Same speaker') {
                filtered = suggestions.filter(r => r.speaker && inScope(r)).sort((a, b) =>
                    (a.entry.sourceTime || Infinity) - (b.entry.sourceTime || Infinity));
                description = 'By source publication date, oldest first. Undated sources follow.';
            }
            if (search) {
                filtered = filtered.filter(r => matchesCandidateQuery(r.hay, search));
                description = '';
            }
            if (other?.kind === 'Claim' && investigate) {
                // Include differently worded claims even without lexical overlap.
                const shown = new Set(filtered.map(r => r.item.claimId));
                candidates = view === 'Suggested'
                    ? [...filtered, ...pool.filter(r => !shown.has(r.item.claimId))]
                    : filtered;
                investigateButton.hidden = !candidates.length;
            }
            count.textContent = description || filtered.length + (filtered.length === 1 ? ' claim' : ' claims') +
                (other ? ' from other sources' : '');
            if (!filtered.length) {
                const message = search ? 'No matches. Try fewer words.' :
                    view === 'Same speaker' ? 'No other statements with a matching speaker attribution.' :
                    view === 'Differences' ? 'No clear wording or number changes found. Other differences may still exist.' :
                    'Select a passage while reading to make a claim from the original words.';
                list.append(el('p', 'compare-hint', message));
                if (scope.value !== 'all') list.append(action('Search all claims', () => { scope.value = 'all'; render(); }));
            }
            let offset = 0;
            function next() {
                for (const { entry, item, origin, reason, linked } of filtered.slice(offset, offset + 24)) {
                    const row = action('', () => choose(entry, item), 'candidate');
                    const date = sourceDate(entry.sourceTime);
                    if (view === 'Same speaker') {
                        const days = date && other.sourceTime &&
                            Math.floor(entry.sourceTime / 86400) - Math.floor(other.sourceTime / 86400);
                        const when = days < 0 ? 'Earlier source' : days > 0 ? 'Later source' : '';
                        row.append(el('small', 'suggestion-why', [date || 'Source date unknown', when].filter(Boolean).join(' · ')));
                    } else if (reason) {
                        const labels = reason.slice(0, 2);
                        if (linked) labels.push('Already linked · ' + linked);
                        row.append(el('small', 'suggestion-why', labels.join(' · ')));
                    }
                    row.append(el('strong', '', item.text));
                    if (item.quote && item.quote !== item.text) row.append(el('span', '', item.quote));
                    row.append(el('small', '', [item.speaker, item.location, entry.title,
                        view !== 'Same speaker' && date, origin === 'assessed' && 'Assessed claim',
                        project && scope.value === 'all' && !inProject(entry) && 'Outside project'].filter(Boolean).join(' · ')));
                    list.append(row);
                }
                offset += 24;
                if (offset < filtered.length) list.append(action('More claims', e => { e.target.remove(); next(); }));
            }
            next();
            list.scrollTop = 0;
        }
        query.oninput = scope.onchange = render;
        render();
        if (other) {
            try { suggestions = await suggestClaims(other, rows, events); }
            catch {
                filters.hidden = true;
                mode = 'Browse';
                if (!query.value.trim()) {
                    render();
                    count.textContent = 'Suggestions unavailable. Browse or search claims.';
                }
                return;
            }
            if (mode !== 'Browse' && (mode !== 'Suggested' || !query.value.trim())) render();
        }
    }).catch(() => { count.textContent = 'Could not load claims. Reopen Compare to retry.'; });
    return panel;
}
