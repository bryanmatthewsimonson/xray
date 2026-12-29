import { isQid, wikidataId } from './wikidata.js';

// Per extension page, bounded and memory-only. Nothing enters sync or backup.
const cache = new Map();
export async function searchWikidata(name, signal, request = fetch) {
    const query = name.trim();
    if (query.length < 2 || query.length > 100 || /[\p{Cc}\p{Cf}]/u.test(query)) {
        throw new Error('Enter a name of 2–100 characters.');
    }
    const hit = cache.get(query);
    if (hit?.expires > Date.now()) return hit.rows;
    const url = new URL('https://www.wikidata.org/w/api.php');
    url.search = new URLSearchParams({ action: 'wbsearchentities', search: query,
        language: 'en', type: 'item', limit: '5', format: 'json', origin: '*' });
    const response = await request(url.href, {
        credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer', cache: 'no-store',
        headers: { 'Api-User-Agent': 'X-Ray (https://github.com/bryanmatthewsimonson/xray)' },
        signal: AbortSignal.any([signal, AbortSignal.timeout(7000)])
    });
    const body = response.ok && await response.json();
    if (body?.error || !Array.isArray(body?.search)) throw new Error('Wikidata unavailable.');
    const rows = [];
    for (const item of body.search.slice(0, 5)) {
        if (!isQid(item?.id) || typeof item.label !== 'string' || !item.label.trim()
            || rows.some(r => r.id === item.id)) continue;
        rows.push({ id: item.id, label: item.label.slice(0, 100),
            description: typeof item.description === 'string' ? item.description.slice(0, 160) : '' });
    }
    if (cache.size >= 32) cache.delete(cache.keys().next().value);
    cache.set(query, { rows, expires: Date.now() + 900000 });
    return rows;
}

// The enclosing form owns the save. Selecting a result never mutates
// the registry or silently changes the user's name, type or signing key.
export function mountWikidata(input, { entity, onChange, type } = {}) {
    const doc = input.ownerDocument;
    const box = doc.createElement('div');
    box.className = 'xr-wd';
    input.parentElement.after(box);
    const initial = wikidataId(entity?.external_ids);
    let selected = initial, pending, timer, active = false;
    function button(parent, label, click) {
        const btn = doc.createElement('button');
        btn.type = 'button';
        btn.textContent = label;
        btn.onclick = click;
        parent.append(btn);
        return btn;
    }
    function cancel() {
        clearTimeout(timer);
        pending?.abort();
    }
    function choose(id) {
        selected = id;
        active = false;
        render();
        onChange?.();
    }
    function render() {
        cancel();
        box.replaceChildren();
        box.hidden = type?.() === 'case' && !initial;
        if (type?.() === 'case') {
            active = false;
            if (initial) box.textContent = 'Saving as a case removes the Wikidata link.';
            return;
        }
        const details = doc.createElement('small');
        if (selected) {
            const link = doc.createElement('a');
            link.textContent = 'Wikidata · ' + selected + ' ↗';
            link.href = 'https://www.wikidata.org/wiki/' + selected;
            link.target = '_blank';
            link.rel = 'noopener noreferrer';
            box.append(link);
            button(box, 'Remove', () => choose(null));
            details.textContent = 'The saved ID is public when you publish this entity.';
        } else {
            button(box, active ? 'Stop Wikidata search' : 'Search Wikidata', () => {
                active = !active;
                render();
            });
            details.textContent = (initial ? 'Save to remove link. ' : '') + 'While open, search sends the name and edits to Wikidata.';
        }
        box.append(details);
        if (!active) return;
        const list = doc.createElement('div');
        list.setAttribute('aria-live', 'polite');
        box.append(list);
        const controller = pending = new AbortController();
        list.textContent = 'Searching…';
        timer = setTimeout(async () => {
            if (!list.isConnected || !input.getClientRects().length) return;
            try {
                const rows = await searchWikidata(input.value, controller.signal);
                if (!list.isConnected || controller.signal.aborted) return;
                list.textContent = rows.length ? '' : 'No matching items.';
                for (const row of rows) {
                    button(list, [row.label + ' · ' + row.id, row.description].filter(Boolean).join('\n'), () => choose(row.id));
                }
            } catch (error) {
                if (!controller.signal.aborted) list.textContent = error?.message?.startsWith('Enter a name')
                    ? error.message : 'Wikidata unavailable. You can continue without a link.';
            }
        }, 400);
    }
    input.addEventListener('input', () => {
        if (active) render();
        else if (selected && selected !== initial) choose(initial);
    });
    render();
    return {
        render,
        get value() { return type?.() === 'case' ? null : selected; },
        get changed() { return this.value !== initial; }
    };
}
