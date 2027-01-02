import { openReferenceDialog } from '../shared/reference-dialog.js';
import { shortNpub } from '../shared/researcher.js';
import { el, svgEl } from './dom.js';
import { Storage } from '../shared/storage.js';
import { listAll as listJournal } from '../shared/event-journal.js';
import { deviceRows, filterRows, publications, publishingKeys, webUrl } from './browse-model.js';
import { articleText, colorSeed, createCoverRenderer, readingBody, showPictures, sourceLink } from './browse-article.js';
import { comparisons } from './comparison.js';
import { publishedCandidate } from './claim-picker.js';
import { mountReview } from './review.js';
import { lensPath } from '../shared/context/lens-source.js';
import { share, openForShare, shareError } from '../share/controls.js';
import { eventCoord } from '../shared/context/lens-links.js';
import { getArticle, listArticleSummaries } from '../shared/archive-cache.js';
import { CASE_TAG_CHANNEL } from '../shared/case-membership.js';
import { openLibrary, cachedPublications } from './database.js';
import { currentSigner, refreshPublications } from './publications.js';
import { researchData, projectContents, ENTRIES } from './projects.js';
import { caseWorkspace } from './case-brief.js';
import { newProject, addSources, importSources, details, openLocalCopy } from './panels.js';

const PAGE = 36;
const COVER_DOWNLOADS = 'archive_cover_downloads';
const ARTICLE_IMAGES = 'library_article_images';
const TITLES = { published: 'Published by me', local: 'On this device' };
const PATHS = {
    published: 'M4 4h16v16H4z M8 8h3v4H8z M14 8h3 M14 12h3 M8 16h9',
    local: 'M4 4v16 M8 4v16 M12 4v16 M15 5l5 14',
    project: 'M3 6h7l2 2h9v12H3z M3 10h18',
    sync: 'M4 11a8 8 0 0 1 14-4l2 2 M20 4v5h-5 M20 13a8 8 0 0 1-14 4l-2-2 M4 20v-5h5',
    search: 'M17 10a7 7 0 1 0-14 0 7 7 0 1 0 14 0 M15 15l6 6',
    filter: 'M3 7h4 M12 7h9 M3 17h9 M17 17h4 M12 7a2.5 2.5 0 1 1-5 0 2.5 2.5 0 1 1 5 0 M17 17a2.5 2.5 0 1 1-5 0 2.5 2.5 0 1 1 5 0',
    compact: 'M3 5h2 M9 5h12 M3 12h2 M9 12h12 M3 19h2 M9 19h12',
    illustrated: 'M3 4h18v16H3z M3 17l6-7 6 7 2-3 4 4 M16 8h.1',
    info: 'M22 12a10 10 0 1 0-20 0 10 10 0 1 0 20 0 M12 11v6 M12 7h.01',
    back: 'M20 12H4 M11 5l-7 7 7 7', next: 'M4 12h16 M13 5l7 7-7 7',
    add: 'M5 12h14 M12 5v14', menu: 'M6 9l6 6 6-6'
};
function icon(name) {
    const svg = svgEl('svg', { viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
        'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'stroke-width': 1.7, 'aria-hidden': true });
    svg.append(svgEl('path', { d: PATHS[name] }));
    return svg;
}
function button(label, click, glyph) {
    const b = el('button');
    b.type = 'button';
    if (glyph) b.append(icon(glyph));
    b.append(label);
    b.addEventListener('click', click);
    return b;
}

function byline(entry) {
    const line = el('div', 'shelf-byline');
    const letter = el('span', 'shelf-monogram', entry.outlet.charAt(0).toUpperCase());
    letter.setAttribute('aria-hidden', 'true');
    letter.style.backgroundColor = 'hsl(' + colorSeed(entry.outlet) % 360 + ' 48% 37%)';
    line.append(letter, el('strong', '', entry.outlet));
    if (entry.byline && entry.byline !== entry.outlet) line.append(' · ', entry.byline);
    if (entry.time && entry.year !== 'NaN') {
        const date = new Date(entry.time * 1000);
        const time = el('time', '', date.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' }));
        time.dateTime = date.toISOString();
        time.title = (entry.local ? 'Captured ' : 'Published ') + date.toLocaleString();
        line.append(' · ', time);
    }
    return line;
}

function fill(select, values, label, selected, format = v => v) {
    select.replaceChildren(new Option(label, ''));
    for (const v of values) select.add(new Option(format(v), v));
    select.value = values.includes(selected) ? selected : '';
    return select.value;
}

export function mountBrowse() {
    // Restore the canonical Library address before signing or comparing.
    if (location.search) history.replaceState(null, '', location.pathname);
    const root = document.getElementById('xr-browse');
    const get = name => document.getElementById('shelf-' + name);
    const cards = get('results');
    const covers = createCoverRenderer();
    const nav = root.querySelectorAll('[data-shelf]');
    let shelf = 'published', all = false, compact = false, limit = PAGE;
    let identity = '', signer = '', keys = [], publicRows = [], local = [], journal = [];
    let captureLoad = 0;
    let pendingRows, viewRows = [], reading = null, errors = [], busy = false;
    let research = { projects: [], entries: [], claims: [] };
    let projectId = '', signed = [];
    const project = () => research.projects.find(p => p.id === projectId);
    const title = () => shelf === 'project' ? project()?.name || 'Project' : TITLES[shelf];
    let filters = {}, resultScroll = 0, origin, currentEntry;
    let cleanupReader = () => {};
    const compare = comparisons({
        button: get('compare'),
        project: () => project() && { name: project().name, sources: viewRows },
        events: () => (pendingRows || publicRows).map(r => r.event),
        async refresh() {
            [journal, research] = await Promise.all([listJournal(), researchData()]);
            publicRows = publications(signed, journal, keys, research.projects);
            pendingRows = null;
            renderFeed();
            if (reading && currentEntry) {
                const { entry, rows } = currentEntry;
                const scroll = window.scrollY;
                const latest = entry.event && publicRows.find(r => r.key === entry.key && r.articleHash === entry.articleHash);
                await read(latest || entry, latest ? rows.map(r => r === entry ? latest : r) : rows);
                window.scrollTo(0, scroll);
            }
        },
        sources: () => [...publicRows.filter(r => r.readable), ...local],
        open(source, pin) {
            if (!source) {
                if (reading) switchShelf(shelf, all);
                get('query').focus();
                return;
            }
            if (!reading) {
                resultScroll = window.scrollY;
                origin = source.id;
                history.pushState({ libraryReader: true }, '');
            }
            read(source, [source], pin);
        }
    });
    const brief = caseWorkspace({
        container: get('brief'), sourcePanel: get('sources'), compare,
        events: () => publicRows.map(r => r.event),
        open: (entry, citation) => openArticle(entry, [entry], entry.id, citation),
        reload: () => reloadProject(projectId)
    });
    const menu = open => {
        get('menu').setAttribute('aria-expanded', String(open));
        get('nav').classList.toggle('open', open);
    };
    for (const b of nav) {
        b.prepend(icon(b.dataset.shelf));
        b.onclick = () => switchShelf(b.dataset.shelf);
    }
    get('filter').prepend(icon('filter'));
    root.querySelector('.shelf-search').prepend(icon('search'));
    get('menu').append(icon('menu'));
    get('menu').onclick = () => menu(!get('nav').classList.contains('open'));
    get('refresh').append(icon('sync'));
    get('refresh').onclick = () => refresh();
    get('identity').onclick = () => chrome.runtime.openOptionsPage();
    get('images').onchange = async () => {
        if (!await Storage.set(ARTICLE_IMAGES, get('images').checked)) {
            errors.push('Could not save your article image preference.');
            report();
        }
    };
    async function refreshLocal() {
        const request = ++captureLoad;
        const records = await listArticleSummaries();
        if (request === captureLoad) local = deviceRows(records);
    }
    if (typeof BroadcastChannel !== 'undefined') {
        const tags = new BroadcastChannel(CASE_TAG_CHANNEL);
        tags.onmessage = async () => {
            try {
                await refreshLocal();
                if (shelf === 'project') renderFeed();
            } catch {
                errors.push('Could not refresh local case tags. Reload the Library to retry.');
                report();
            }
        };
    }
    get('filter').onclick = () => {
        get('options').hidden = !get('options').hidden;
        get('filter').setAttribute('aria-expanded', String(!get('options').hidden));
    };
    get('articles').onclick = () => switchShelf('published');
    get('all').onclick = () => switchShelf('published', true);
    get('layout').onclick = () => {
        compact = !compact;
        renderList();
    };
    get('covers').onchange = async () => {
        renderList();
        if (!await Storage.set(COVER_DOWNLOADS, get('covers').checked)) {
            errors.push('Could not save the cover preference. It applies to this tab only.');
            report();
        }
    };
    get('clear').onclick = clearFilters;
    get('query').oninput = () => { limit = PAGE; renderList(); };
    get('order').onchange = () => { limit = PAGE; renderList(); };
    for (const name of ['outlet', 'year', 'kind', 'owner']) {
        get(name).onchange = e => {
            if (name === 'owner') {
                identity = e.target.value;
                get('identity').lastElementChild.textContent = identity ? shortNpub(identity) : 'All my identities';
                clearFilters();
                return;
            }
            filters[name === 'kind' ? 'type' : name] = e.target.value;
            limit = PAGE;
            renderList();
        };
    }
    function clearFilters() {
        filters = {};
        limit = PAGE;
        get('query').value = '';
        renderFeed();
    }
    function switchShelf(name, showAll = false) {
        shelf = name;
        all = showAll;
        menu(false);
        if (reading) history.replaceState(null, '');
        cleanupReader();
        reading = currentEntry = null;
        get('reader').replaceChildren();
        get('reader').hidden = true;
        get('feed').hidden = false;
        if (shelf !== 'project') projectId = '';
        if (pendingRows) acceptRefresh();
        clearFilters();
        window.scrollTo(0, 0);
    }

    function renderFeed() {
        if (reading) return;
        for (const b of nav) {
            if (b.dataset.shelf === shelf) b.setAttribute('aria-current', 'page');
            else b.removeAttribute('aria-current');
        }
        const mine = shelf === 'published';
        get('title').textContent = title();
        get('add').replaceChildren(icon('add'), 'Add');
        get('add').onclick = () => importSources(async () => {
            await refreshLocal();
            switchShelf('local');
        });
        get('project').hidden = get('project-label').hidden = shelf !== 'project';
        const search = root.querySelector('.shelf-search');
        const bar = get('feed').querySelector(shelf === 'project' ? '.shelf-bar' : '.shelf-top');
        if (search.parentElement !== bar) bar.prepend(search);
        for (const b of get('projects').querySelectorAll('[data-project]')) {
            if (b.dataset.project === projectId) b.setAttribute('aria-current', 'page');
            else b.removeAttribute('aria-current');
        }
        get('query').placeholder = mine ? 'Search your publications' : 'Search articles';
        get('tabs').hidden = !mine;
        get('articles').setAttribute('aria-pressed', String(!all));
        get('all').setAttribute('aria-pressed', String(all));
        const own = publicRows.filter(r => !identity || r.owner === identity);
        get('count').textContent = own.filter(r => r.article).length;
        const rows = {
            published: () => all ? own : own.filter(r => r.article),
            project: renderProject,
            local: () => local
        };
        viewRows = rows[shelf]();
        brief(project(), viewRows);
        const values = field => [...new Set(viewRows.map(r => r[field]).filter(Boolean))].sort();
        filters.outlet = fill(get('outlet'), values('outlet'), 'All sources', filters.outlet);
        filters.year = fill(get('year'), values('year').reverse(), 'All years', filters.year);
        get('kind').hidden = !all;
        filters.type = all ? fill(get('kind'), values('type'), 'All types', filters.type) : '';
        get('owner').hidden = keys.length < 2 || !mine;
        if (mine) fill(get('owner'), keys, 'All my identities', identity, shortNpub);
        renderList();
    }

    function renderList() {
        if (reading) return;
        const query = get('query').value;
        const filtered = !!(query || filters.outlet || filters.year || filters.type);
        const rows = filterRows(viewRows, { ...filters, query, oldest: get('order').value === 'oldest' });
        get('total').textContent = shelf === 'published' && !filtered ? '' : rows.length + (rows.length === 1 ? ' result' : ' results');
        get('layout').replaceChildren(icon(compact ? 'illustrated' : 'compact'));
        get('layout').title = compact ? 'Show covers' : 'Compact list';
        get('layout').setAttribute('aria-label', get('layout').title);
        get('filter').classList.toggle('active', !!(filters.outlet || filters.year || filters.type));
        cards.classList.toggle('compact', compact);
        covers.reset();
        cards.replaceChildren();
        if (!rows.length) {
            const blank = el('section', 'shelf-blank');
            const empty = {
                published: busy ? 'Checking your publications…' : !keys.length ? 'No publishing identity found' :
                    all ? 'No publications available yet' : 'No published articles available yet',
                local: busy ? 'Loading captures…' : 'No articles on this device',
                project: 'Add a source to start your research'
            };
            blank.append(icon(filtered ? 'search' : shelf), el('h2', '', filtered ? 'No matching results' : empty[shelf]));
            if (filtered) blank.append(button('Clear search and filters', clearFilters));
            else if (shelf === 'published') {
                if (!keys.length && !busy) blank.append(el('p', '',
                    'Read local captures now or configure signing in Settings.'));
                if (local.length) blank.append(button('Browse on this device (' + local.length + ')', () => switchShelf('local')));
                if (!busy) blank.append(button(keys.length ? 'Refresh library' : 'Identity settings',
                    keys.length ? refresh : () => chrome.runtime.openOptionsPage()));
            } else if (shelf === 'project') blank.append(button(get('add').textContent, get('add').onclick, 'add'));
            else if (shelf === 'local') blank.append(button('Add sources', get('add').onclick, 'add'));
            else blank.append(button('Browse publications', () => switchShelf('published')));
            cards.append(blank);
        }
        const show = start => {
            for (let i = start; i < Math.min(limit, rows.length); i++) cards.append(card(rows[i], rows));
            if (rows.length <= limit) return;
            const more = button('Show more · ' + (rows.length - limit) + ' remaining', () => {
                const from = limit;
                limit += PAGE;
                more.remove();
                show(from);
                cards.children[from].querySelector('button')?.focus({ preventScroll: true });
            });
            more.className = 'shelf-more';
            cards.append(more);
        };
        show(0);
    }

    function openArticle(entry, rows, originId, citation) {
        origin = originId;
        resultScroll = window.scrollY;
        history.pushState({ libraryReader: true }, '');
        read(entry, rows, citation);
    }

    function shareButton(entry) {
        const coord = eventCoord(entry.event);
        if (!coord && !entry.local) return null;
        return button('Copy share link', async ev => {
            if (coord) return share({ coord }, ev.shiftKey);
            const rec = await getArticle(entry.url).catch(() => null);
            if (rec?.publishedToRelay) {
                try { return share({ path: lensPath({ url: entry.url }) }, ev.shiftKey); }
                catch (err) { return shareError(err); }
            }
            return openForShare(() => openLocalCopy(entry.url));
        });
    }

    function card(entry, rows) {
        const node = el('article', 'shelf-card');
        node.dataset.row = entry.id;
        if (entry.covers?.length && !compact) node.append(covers.render(entry.covers, get('covers').checked));
        else node.classList.add('text-only');
        const copy = el('div', 'shelf-copy');
        copy.append(byline(entry));
        const h = el('h2');
        const title = button(entry.title, () => {
            if (!entry.readable) return details(entry);
            openArticle(entry, rows.filter(r => r.readable), entry.id);
        });
        title.className = 'shelf-headline';
        h.append(title);
        copy.append(h);
        if (entry.excerpt && !compact) copy.append(el('p', 'shelf-excerpt', entry.excerpt));
        const meta = el('div', 'shelf-meta');
        if (entry.local) meta.append('Local copy');
        const shareAction = shareButton(entry);
        if (shareAction) meta.append(shareAction);
        if (!entry.article) meta.append(entry.type);
        if (entry.size) meta.append(el('span', '', Math.max(1, Math.round(entry.size / 1300)) + ' min read'));
        if (entry.event && entry.readable) meta.append(button('Details', () => details(entry), 'info'));
        if (entry.readable && entry.url) meta.append(compare.sourceButton(entry));
        if (entry.event?.kind === 30040 && entry.url) {
            const status = el('span', 'shelf-error');
            meta.append(button('Compare claim', () => {
                const candidate = publishedCandidate(entry.event, [...publicRows.filter(r => r.readable), ...local]);
                if (candidate) compare.pin(candidate.entry, candidate.item, status);
                else status.textContent = 'No claim text available.';
            }), status);
        }
        copy.append(meta);
        node.append(copy);
        return node;
    }

    async function read(entry, rows, citation) {
        cleanupReader();
        const host = get('reader');
        const request = currentEntry = { entry, rows, citation };
        reading = entry;
        get('feed').hidden = true;
        host.hidden = false;
        const top = el('div', 'shelf-top');
        const back = button('Back to ' + title(), () => {
            if (history.state?.libraryReader) history.back();
            else returnToFeed();
        }, 'back');
        top.append(back);
        if (entry.event) top.append(button('Details', () => details(entry), 'info'));
        const shareAction = shareButton(entry);
        if (shareAction) top.append(shareAction);
        const article = el('article', 'shelf-article');
        article.append(byline(entry), el('h1', '', entry.title));
        const tools = el('div', 'shelf-meta', entry.local ? 'Local copy' : 'Published by you');
        const url = webUrl(entry.url);
        if (url) tools.append(sourceLink(url, 'Original ↗'));
        const localCopy = entry.url && local.find(r => r.url === entry.url);
        if (entry.event && localCopy?.diarized && localCopy.articleHash !== entry.articleHash) {
            tools.append(button('Read local diarized transcript', () => read(localCopy, rows)));
        }
        if (entry.local && entry.diarized) {
            const original = rows.find(r => r.event && r.url === entry.url);
            if (original) tools.append(button('Return to published edition', () => read(original, rows)));
        }
        if (entry.local || localCopy) {
            const edit = button(entry.local ? 'Open in Reader' : 'Open local copy in Reader', async () => {
                edit.disabled = true;
                try { await openLocalCopy(entry.url); }
                catch (error) { tools.append(el('span', 'shelf-error', error.message)); }
                finally { edit.disabled = false; }
            });
            tools.append(edit);
        }
        const sizes = ['smaller', 'regular', 'larger'];
        const type = button('Aa', () => {
            article.dataset.size = sizes[(sizes.indexOf(article.dataset.size) + 1) % sizes.length];
        });
        article.dataset.size = 'regular';
        type.setAttribute('aria-label', 'Change reading size');
        type.title = 'Change reading size';
        const images = button(get('images').checked ? 'Hide images' : 'Show images', async () => {
            get('images').checked = !get('images').checked;
            get('images').onchange();
            const position = window.scrollY;
            await read(entry, rows);
            if (reading === entry) window.scrollTo(0, position);
        });
        if (entry.url) tools.append(compare.sourceButton(entry));
        const linkReference = entry.articleHash && (entry.local || localCopy?.articleHash === entry.articleHash)
            ? (citingQuote = '', href = '') => openReferenceDialog(document, { source: entry, citingQuote, href }) : null;
        if (linkReference) tools.append(button('References', () => linkReference()));
        tools.append(type, images);
        article.append(tools);
        const workspace = el('div', 'article-workspace');
        workspace.append(article);
        host.replaceChildren(top, workspace);
        window.scrollTo(0, 0);
        back.focus({ preventScroll: true });
        try {
            const text = await articleText(entry);
            if (reading !== entry || currentEntry !== request) return;
            const body = readingBody(text, get('images').checked);
            article.append(body);
            const stopImages = get('images').checked ? showPictures(body, entry, get('covers').checked) : null;
            const stopReview = mountReview({ entry, body, workspace, top, compare, citation, linkReference, onReview: brief.reviewed,
                events: publicRows.map(r => r.event) });
            cleanupReader = () => { stopReview(); stopImages?.(); };
        } catch (err) {
            if (reading !== entry) return;
            article.append(el('p', 'shelf-error', entry.local ? err.message : 'Could not render the formatted edition.'));
            if (entry.event) article.append(el('pre', '', entry.event.content));
        }
        const foot = el('div', 'shelf-pager');
        const index = rows.indexOf(entry);
        if (index > 0) foot.append(button('Previous', () => read(rows[index - 1], rows), 'back'));
        if (index < rows.length - 1) foot.append(button('Next article', () => read(rows[index + 1], rows), 'next'));
        article.append(foot);
    }

    function returnToFeed() {
        cleanupReader();
        reading = null;
        get('reader').hidden = true;
        get('reader').replaceChildren();
        get('feed').hidden = false;
        renderFeed();
        const target = [...cards.children].find(c => c.dataset.row === origin);
        window.scrollTo(0, resultScroll);
        const tab = get('brief').querySelector('[role=tab][aria-selected=true]');
        (get('sources').hidden ? tab : target?.querySelector('button') || get('query'))?.focus({ preventScroll: true });
    }
    window.addEventListener('popstate', e => {
        if (root.hidden) return;
        if (e.state?.libraryReader && currentEntry) read(currentEntry.entry, currentEntry.rows, currentEntry.citation);
        else if (reading) returnToFeed();
    });
    chrome.storage.onChanged.addListener(async (changes, area) => {
        if (area !== 'local') return;
        if (changes[ARTICLE_IMAGES]) {
            get('images').checked = await Storage.getStrict(ARTICLE_IMAGES, true).catch(() => false) === true;
        }
        if (changes[COVER_DOWNLOADS]) {
            const enabled = await Storage.getStrict(COVER_DOWNLOADS, true).catch(() => false);
            if (get('covers').checked !== enabled) {
                get('covers').checked = enabled;
                renderList();
            }
        }
        if (changes[ENTRIES] || changes.entities || changes.article_claims || changes.evidence_links) {
            const updated = await researchData().catch(() => null);
            if (!updated) return;
            research = updated;
            renderProjects();
            if (shelf === 'project' && !project()) switchShelf('local');
            else if (shelf === 'project') renderFeed();
        }
    });

    function report() {
        get('alert').replaceChildren();
        if (pendingRows) get('alert').append(button('Show updated publications', acceptRefresh, 'sync'));
        for (const message of errors) get('alert').append(el('p', 'shelf-error', message));
    }
    function acceptRefresh() {
        publicRows = pendingRows;
        pendingRows = null;
        report();
        renderFeed();
    }

    function selectProject(id) {
        projectId = id;
        switchShelf('project');
    }

    async function reloadProject(id) {
        const [updated] = await Promise.all([researchData(), refreshLocal()]);
        research = updated;
        publicRows = publications(signed, journal, keys, research.projects);
        pendingRows = null;
        renderProjects();
        const destination = research.projects.find(p => p.family.has(id));
        if (!destination) throw new Error('Project unavailable. Refresh the Library and try again.');
        selectProject(destination.id);
    }

    function renderProjects() {
        const list = get('projects');
        list.replaceChildren(el('h2', '', 'Projects'));
        for (const p of research.projects) {
            const b = button(p.name, () => selectProject(p.id));
            b.dataset.project = p.id;
            b.style.setProperty('--dot', 'hsl(' + colorSeed(p.name) % 360 + ' 54% 56%)');
            list.append(b);
        }
        list.append(button('New project', () => newProject(id => reloadProject(id)), 'add'));
    }

    function renderProject() {
        const current = project();
        if (!current) return [];
        const sources = [...publicRows.filter(r => r.readable), ...local];
        const content = projectContents(current, sources, research.entries);
        const header = get('project');
        header.replaceChildren();
        const done = () => reloadProject(current.id);
        get('query').placeholder = 'Search project sources';
        get('add').replaceChildren(icon('add'), 'Add sources');
        get('add').onclick = () => {
            const available = sources.filter(r => !content.memberKeys.has(r.key));
            if (available.length) addSources(current, available, done);
            else importSources(done, current.id);
        };
        header.append(button('Import links', () => importSources(done, current.id)));
        return content.sources;
    }

    function displayPublications() {
        const next = publications(signed, journal, keys, research.projects);
        const changed = publicRows.length !== next.length || next.some((r, i) => publicRows[i]?.id !== r.id);
        if (changed && publicRows.length && (reading || window.scrollY > 100)) {
            pendingRows = next;
        } else {
            publicRows = next;
            pendingRows = null;
        }
        report();
        renderFeed();
    }

    async function refresh() {
        if (busy) return;
        busy = get('refresh').disabled = true;
        const progress = get('progress');
        progress.textContent = 'Refreshing library…';
        errors = [];
        if (!viewRows.length) renderList();
        const fallback = (name, empty) => () => {
            errors.push('Could not load ' + name + '. Refresh to try again.');
            return empty;
        };
        try {
            const [author, data, db, rows, allowCovers, allowImages] = await Promise.all([
                currentSigner().catch(fallback('signing identity', '')),
                researchData().catch(fallback('projects', research)),
                openLibrary().catch(fallback('offline publications', null)),
                listJournal().catch(fallback('publication history', [])),
                Storage.getStrict(COVER_DOWNLOADS, true).catch(fallback('the cover preference', false)),
                Storage.getStrict(ARTICLE_IMAGES, true).catch(fallback('the image preference', false)),
                refreshLocal().catch(fallback('local captures'))
            ]);
            journal = rows;
            research = data;
            get('covers').checked = allowCovers === true;
            get('images').checked = allowImages === true;
            const authors = publishingKeys(author, data.claims, journal);
            if (signer !== author || authors.join() !== keys.join()) {
                signer = author;
                identity = signer || (authors.length === 1 ? authors[0] : '');
                publicRows = [];
                pendingRows = currentEntry = null;
                if (reading) switchShelf('published');
            }
            keys = authors;
            get('identity').replaceChildren(icon('published'), el('span', '', identity ? shortNpub(identity)
                : keys.length ? 'All my identities' : 'Identity settings'));
            renderProjects();
            if (shelf === 'project' && !project()) switchShelf('local');
            signed = db ? await cachedPublications(db, keys).catch(fallback('cached articles', [])) : [];
            displayPublications();
            if (!keys.length) return;
            const update = await refreshPublications(db, keys);
            if (update.partial) progress.textContent = 'Some publications may be missing. Refresh to check again.';
            if (update.events.length) {
                signed = signed.concat(update.events);
                displayPublications();
            }
        } catch (error) {
            errors.push('Could not refresh your library. ' + error.message);
        } finally {
            busy = get('refresh').disabled = false;
            if (progress.textContent === 'Refreshing library…') progress.textContent = '';
            if (!viewRows.length && !reading) renderList();
            report();
        }
    }
    return refresh();
}
