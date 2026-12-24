import { workKey } from './claim-picker.js';
import { caseJudgments } from './claim-review.js';
import { action, el } from './dom.js';
import { setCaseQuestion } from './projects.js';
import { getCaseBrief } from '../shared/audit/audit-cache.js';
import { analyzeCase, caseThreads, corpusConfig, liveCitation, planCase, questionKey, recordDecision } from './case-analysis.js';

const date = time => new Date(time).toLocaleString();
const text = message => el('p', '', message);
const hint = message => el('p', 'case-hint', message);
const row = (...children) => {
    const bar = el('div', 'case-actions');
    bar.append(...children);
    return bar;
};
function field(label, value = '') {
    const input = el('textarea');
    input.placeholder = label;
    input.setAttribute('aria-label', label);
    input.value = value;
    input.maxLength = 3000;
    return input;
}
function uniqueRefs(refs) {
    return [...new Map(refs.map(r => [JSON.stringify([r.article_hash, r.quote]), r])).values()];
}
function citations(record) {
    return [...(record?.brief?.load_bearing || []), ...(record?.brief?.cruxes || []).flatMap(q => q.evidence_refs || [])];
}

const sections = [
    ['sources', 'Sources'], ['overview', 'Overview'], ['positions', 'Positions'], ['evidence', 'Evidence'],
    ['gaps', 'Gaps'], ['cruxes', 'Cruxes'], ['tracking', 'Tracking']
];

export function caseWorkspace({ container, sourcePanel, events, open, compare, reload }) {
    let signature, active;
    const show = (project, sources = []) => {
        const next = project && JSON.stringify([project.id, project.name, project.focus, project.description,
            sources.map(s => [s.id, s.articleHash, s.title])]);
        if (next === signature) return;
        const prior = active?.id === project?.id ? active : null;
        signature = next;
        container.replaceChildren();
        sourcePanel.hidden = false;
        sourcePanel.removeAttribute('role');
        sourcePanel.removeAttribute('aria-labelledby');
        active = null;
        if (!project) return;
        const token = active = { id: project.id, tab: prior?.tab || 'sources' };
        mount({ container, sourcePanel, project, sources, events, open, compare, reload,
            token, current: () => active === token });
    };
    show.reviewed = () => active?.updateJudgments?.();
    return show;
}

function mount({ container, sourcePanel, project, sources, events, open, compare, reload, token, current }) {
    const panel = el('section', 'case-panel');
    const status = el('p', 'case-status');
    status.setAttribute('role', 'status');
    const title = el('div', 'case-title');
    const nav = el('div', 'case-tabs');
    nav.setAttribute('role', 'tablist');
    nav.setAttribute('aria-label', 'Case sections');
    const content = el('div');
    content.id = 'case-content';
    const panes = new Map(), tabs = new Map();
    let record, threads = new Map(), plan, busy = false, selected = '', filter = 'active';
    let judgments = new Map();
    const report = message => { status.textContent = message; };
    for (const [id, label] of sections) {
        const tab = action(label, () => visit(id));
        tab.id = 'case-tab-' + id;
        tab.setAttribute('role', 'tab');
        tab.setAttribute('aria-label', label);
        const pane = id === 'sources' ? sourcePanel : el('section', 'case-page');
        if (pane !== sourcePanel) {
            pane.id = 'case-' + id;
            pane.tabIndex = 0;
            content.append(pane);
        }
        pane.setAttribute('role', 'tabpanel');
        pane.setAttribute('aria-labelledby', tab.id);
        tab.setAttribute('aria-controls', pane.id);
        tabs.set(id, tab);
        panes.set(id, pane);
        nav.append(tab);
    }
    nav.onkeydown = event => {
        const index = sections.findIndex(([id]) => tabs.get(id) === event.target);
        const size = sections.length;
        const to = { ArrowRight: (index + 1) % size, ArrowLeft: (index + size - 1) % size, Home: 0, End: size - 1 }[event.key];
        if (!Number.isInteger(to)) return;
        event.preventDefault();
        visit(sections[to][0]);
    };
    const edit = action(project.focus ? 'Edit question' : 'Set question', () => {
        const input = field('Case question', project.focus || project.description);
        const save = action('Save question', () => perform(async () => {
            if (project.focus && input.value.trim() === project.focus) { paintHeader(); return; }
            await setCaseQuestion(project.id, input.value, project.focus);
            token.tab = 'overview';
            await reload();
        }), 'case-primary');
        title.replaceChildren(input, row(save, action('Cancel', paintHeader)));
        input.focus();
    });
    panel.append(title, nav, status, content);
    container.append(panel);
    function paintHeader() {
        title.replaceChildren();
        const question = project.focus || project.description;
        if (question) title.append(text(question));
        title.append(edit);
    }
    function counts() {
        const tally = {
            sources: sources.length,
            cruxes: record?.brief?.cruxes?.length,
            tracking: [...threads.values()].filter(t => t.latest.state !== 'closed').length
        };
        for (const [id, count] of Object.entries(tally)) {
            const button = tabs.get(id);
            button.querySelector('span')?.remove();
            if (count) button.append(el('span', '', count));
        }
    }
    function visit(id, focus = true) {
        token.tab = id;
        for (const [key, tab] of tabs) {
            tab.setAttribute('aria-selected', String(key === id));
            tab.tabIndex = key === id ? 0 : -1;
            panes.get(key).hidden = key !== id;
        }
        if (focus) {
            tabs.get(id).focus({ preventScroll: true });
            tabs.get(id).scrollIntoView({ block: 'nearest', inline: 'nearest' });
        }
        if (id !== 'sources' && !busy && !plan) load();
        else if (plan && id !== 'sources' && !panes.get(id).childElementCount) draw(id);
    }
    async function perform(fn) {
        if (busy || !current()) return;
        busy = true;
        panel.setAttribute('aria-busy', 'true');
        content.inert = edit.disabled = true;
        try { report(''); await fn(); }
        catch (error) { report(error.message || 'Unable to update the case.'); }
        finally {
            panel.removeAttribute('aria-busy');
            content.inert = edit.disabled = false;
            busy = false;
            if (current() && token.tab !== 'sources' && !plan && !status.textContent) load();
        }
    }
    async function refresh() {
        [record, threads] = await Promise.all([getCaseBrief(project.id), caseThreads(project)]);
        if (current() && plan) render();
    }
    function load() {
        perform(async () => {
            report('Checking project sources…');
            const prepared = await planCase(project, sources, events());
            await Promise.all([refresh(), updateJudgments(prepared)]);
            if (!current()) return;
            plan = prepared;
            render();
            report('');
        });
    }
    async function updateJudgments(corpus) {
        if (!corpus) return;
        const updates = await caseJudgments(corpus.claims);
        if (!current()) return;
        judgments = updates;
        if (panes.get('overview').childElementCount) draw('overview');
        for (const badge of content.querySelectorAll('.case-stamps')) paintStamps(badge);
    }
    token.updateJudgments = () => updateJudgments(plan).catch(() => report('Reopen the case to refresh judgments.'));
    function paintStamps(badge) {
        const labels = judgments.get(badge.dataset.claim) || [];
        badge.hidden = !labels.length;
        badge.replaceChildren(...labels.map(e => el('span', '', e.label)));
    }
    function showThread(key) {
        selected = key;
        filter = threads.get(key)?.latest.state === 'closed' ? 'closed' : 'active';
        panes.get('tracking').replaceChildren();
        visit('tracking');
    }
    function decide(question, change) {
        return perform(async () => {
            const key = questionKey(question);
            const latest = threads.get(key)?.latest;
            if (change.state === 'closed') {
                const live = await planCase(project, sources, events());
                if (!current() || plan.stamp !== live.stamp) throw new Error('Evidence changed. Reopen the brief to check the new sources.');
            }
            await recordDecision(plan, question, latest, change);
            await refresh();
            showThread(key);
        });
    }
    function preview(host, thread) {
        perform(async () => {
            const cfg = await corpusConfig();
            if (!cfg?.enabled || !cfg.hasKey) {
                host.replaceChildren(text('Enable LLM assist and Case synthesis and configure a model key in Settings → Advanced.'),
                    action('Open settings', () => chrome.runtime.openOptionsPage()));
                return;
            }
            const reviewed = await planCase(project, sources, events());
            const { members, missing } = reviewed;
            if (!members.length) throw new Error('Add at least one readable, identified edition.');
            const fresh = members.filter(m => !m.cached);
            const chars = fresh.reduce((n, m) => n + m.text.length, 0);
            const confirm = action('Run analysis', () => perform(async () => {
                host.replaceChildren();
                await analyzeCase(reviewed, cfg, thread, message => {
                    host.replaceChildren(text(message));
                }, current).finally(() => host.replaceChildren());
                plan = reviewed;
                await refresh();
                if (thread) showThread(questionKey(thread.question));
                else visit('overview');
            }), 'case-primary');
            const details = el('details');
            details.append(el('summary', '', 'Review source coverage'));
            for (const unit of members) details.append(text(unit.title + ' · ' + (unit.cached ? 'cached' : 'send text')
                + (unit.truncated || unit.cached?.partial ? ' · partial' : '')));
            for (const name of missing) details.append(text(name + ' · unavailable'));
            host.replaceChildren(el('strong', '', thread?.question || project.focus),
                text(cfg.provider + ' · ' + cfg.model + ' · Up to ' + fresh.length + ' source calls (' + chars.toLocaleString()
                    + ' characters), ' + (members.length - fresh.length) + ' cached, then one synthesis call. Charges may apply.'),
                text('Sends new source text, titles and URLs, then the project name, question, extracts and matched claims. '
                    + 'Includes the entire project regardless of filters. Your decisions stay private.'),
                details, row(confirm, action('Cancel', () => host.replaceChildren())));
        });
    }
    function sourceRow(ref) {
        if (!liveCitation(plan, ref)) return null;
        const unit = plan.units.get(ref.article_hash);
        const matches = unit.claims.filter(c => c.quote === ref.quote);
        // Distinct claims can share one sentence. Avoid silently
        // choosing an assertion when only the passage is unambiguous.
        const named = matches.find(c => c.id === ref.id);
        if (named) return named;
        if (matches.length === 1) return matches[0];
        return { entry: unit.entry, item: { kind: 'Passage', text: ref.quote, quote: ref.quote,
            anchor: [{ type: 'TextQuoteSelector', exact: ref.quote }] } };
    }
    function passage(ref) {
        const box = el('div', 'case-citation');
        const unit = plan.units.get(ref.article_hash);
        const label = unit?.title || ref.title || 'Original edition unavailable';
        box.append(el('blockquote', '', ref.quote));
        const source = sourceRow(ref);
        if (source) {
            const { item, entry } = source;
            if (item.location) box.append(hint(item.location));
            if (item.claimId) {
                const badge = el('div', 'case-stamps');
                badge.dataset.claim = item.claimId;
                paintStamps(badge);
                box.append(badge);
            }
            const buttons = row(action((entry.title || label) + ' ↗', () => open(entry, { ...item, quote: ref.quote, itemId: item.id })));
            if (entry.url) buttons.append(action(item.claimId ? 'Compare claim' : 'Compare passage', () => compare.pin(entry, item, status)));
            box.append(buttons);
        } else box.append(hint(label + ' · Cannot verify a unique passage in this edition.'));
        return box;
    }
    function suggestion(crux, owner, first) {
        const box = el('details', 'case-suggestion');
        const question = crux.question.trim(), key = questionKey(question);
        if (!key) return box;
        box.open = first;
        box.append(el('summary', '', question));
        const sides = el('div', 'case-sides');
        for (const side of crux.sides || []) {
            const arg = el('div');
            arg.append(el('strong', '', side.position_label || 'Perspective'), text(side.view));
            sides.append(arg);
        }
        if (sides.childElementCount) box.append(sides);
        if (crux.what_would_resolve) box.append(el('strong', '', 'What would resolve it'), text(crux.what_would_resolve));
        const refs = crux.evidence_refs || [];
        refs.forEach(ref => box.append(passage(ref)));
        if (!refs.length) box.append(hint('No verified quotation attached. Seek evidence before closing.'));
        const thread = threads.get(key);
        const actions = row(thread ? action('View question · ' + thread.latest.state, () => showThread(key))
            : action('Track question', () => decide(question, {
                state: 'open', refs, criterion: crux.what_would_resolve, from: owner.scopeQuestion || project.focus,
                model: owner.model, analyzedAt: owner.analyzedAt
            })));
        if (refs.length === 2) {
            const [a, b] = refs.map(sourceRow);
            if (a?.item.claimId && b?.item.claimId && a.item.claimId !== b.item.claimId && a.entry.url && b.entry.url &&
                refs[0].article_hash !== refs[1].article_hash && workKey(a.entry.url) !== workKey(b.entry.url)) {
                actions.prepend(action('Compare these claims', () => compare.compareRows(a, b)));
            }
        }
        box.append(actions);
        return box;
    }
    function provenance(host, result) {
        const proof = result.grounding;
        host.append(hint([result.model, result.promptVersion, result.analyzedAt && date(result.analyzedAt),
            (result.analyzed ?? result.members) + '/' + result.members + ' analyzed',
            proof && proof.checked + ' quotes checked · ' + proof.dropped + ' dropped'].filter(Boolean).join('  ·  ')));
        if (result.scopeQuestion && result.scopeQuestion !== project.focus) host.append(el('strong', '', result.scopeQuestion));
        if (result.unavailable?.length) host.append(text('Unavailable · ' + result.unavailable.join(' · ')));
        if (result.limited?.length) host.append(text('Partial text or extraction · ' + result.limited.join(' · ')));
    }
    function empty(host, message) {
        host.append(el('p', 'case-empty', message));
    }
    function positions(host, result) {
        const positions = result?.brief.positions || [];
        if (!positions.length) empty(host, 'There are no positions in this brief yet.');
        const grid = el('div', 'case-positions');
        for (const position of positions) {
            const card = el('article', 'case-position');
            card.append(el('h4', '', position.label), text(position.core_argument));
            const holders = row();
            for (const holder of position.holders || []) {
                const entry = plan.units.get(holder.article_hash)?.entry;
                if (entry) holders.append(action(entry.title + ' ↗', () => open(entry)));
                else holders.append(hint('Unverified source'));
            }
            card.append(holders);
            grid.append(card);
        }
        host.append(grid);
    }
    function evidence(host, result, includeClaims = false) {
        const refs = uniqueRefs(citations(result));
        const choices = row();
        const list = el('div', 'case-evidence');
        const search = el('input');
        search.type = 'search';
        search.placeholder = 'Find a statement, passage or source';
        search.setAttribute('aria-label', 'Search case evidence');
        let captured = !refs.length && includeClaims;
        const drawList = () => {
            list.replaceChildren();
            const query = search.value.trim().toLowerCase();
            const pool = (captured ? plan.claims : refs).filter(ref => [
                ref.text, ref.quote, ref.why, plan.units.get(ref.article_hash)?.title
            ].join(' ').toLowerCase().includes(query));
            let offset = 0;
            function more() {
                for (const ref of pool.slice(offset, offset + 24)) {
                    const card = el('article', 'case-exhibit');
                    if (ref.text && ref.text !== ref.quote) card.append(el('h4', '', ref.text));
                    card.append(passage(ref));
                    if (ref.why) card.append(text(ref.why));
                    list.append(card);
                }
                offset += 24;
                if (offset < pool.length) list.append(action('Show more', e => { e.target.remove(); more(); }));
            }
            more();
            if (!pool.length) empty(list, query ? 'No matching evidence.' : 'No verified passages in this view yet.');
            for (const btn of choices.querySelectorAll('button')) btn.setAttribute('aria-pressed', String(btn.dataset.pool === String(captured)));
        };
        if (includeClaims) {
            for (const [label, value] of [['Brief citations · ' + refs.length, false], ['Captured claims · ' + plan.claims.length, true]]) {
                const button = action(label, () => { captured = value; drawList(); });
                button.dataset.pool = String(value);
                choices.append(button);
            }
            search.oninput = drawList;
            choices.append(search);
            host.append(choices);
        }
        host.append(list);
        drawList();
    }
    function gaps(host, result) {
        const gaps = result?.brief.coverage_gaps || [];
        if (!gaps.length) empty(host, 'This brief lists no evidence gaps. Check coverage before drawing conclusions.');
        for (const gap of gaps) {
            const item = el('article', 'case-gap');
            item.append(text(gap), action('Research this gap', () => {
                selected = '';
                filter = 'active';
                draw('tracking');
                visit('tracking');
                const add = panes.get('tracking').querySelector('.case-add');
                add.open = true;
                add.querySelectorAll('textarea')[1].value = gap;
                add.querySelector('textarea').focus();
            }));
            host.append(item);
        }
        if (result) provenance(host, result);
    }
    function cruxes(host, result) {
        const list = result?.brief.cruxes || [];
        if (!list.length) empty(host, 'No suggested cruxes yet. You can define a question and a resolution test in Tracking.');
        list.forEach((q, i) => host.append(suggestion(q, result, i === 0)));
    }
    function followUp(host, result) {
        const tabs = row(), body = el('div');
        const views = {
            Summary(box, data) {
                box.append(el('p', 'case-summary', data.brief.summary));
                provenance(box, data);
            },
            Positions: positions, Evidence: evidence, Gaps: gaps, Cruxes: cruxes
        };
        for (const [label, paint] of Object.entries(views)) {
            const tab = action(label, () => {
                for (const other of tabs.children) other.setAttribute('aria-pressed', String(tab === other));
                body.replaceChildren();
                paint(body, result);
            });
            tabs.append(tab);
        }
        if (result.stamp !== plan.stamp) host.append(el('p', 'case-warning', 'This analysis uses an earlier case snapshot.'));
        host.append(tabs, body);
        tabs.firstChild.click();
    }
    function overview(host) {
        const layout = el('div', 'case-overview');
        const story = el('div', 'case-story');
        const rail = el('aside', 'case-recent');
        if (record?.brief) {
            story.append(el('span', 'case-eyebrow', 'Case brief'), el('p', 'case-summary', record.brief.summary));
            provenance(story, record);
        } else {
            story.append(el('span', 'case-eyebrow', 'Case brief'), el('h3', '', 'Bring the accounts together'),
                text('Analyze the sources in this project to see where accounts overlap, where they diverge and which questions could change your conclusion.'));
            if (!project.focus) story.append(hint('Set a case question above to guide the analysis.'));
            if (!plan.members.length) story.append(hint('Add a readable source to begin.'));
        }
        if (plan.missing.length) story.append(hint('Unavailable · ' + plan.missing.join(' · ')));
        const stats = el('div', 'case-stats');
        for (const [id, label, count] of [
            ['sources', 'Sources', sources.length],
            ['evidence', 'Claims with quotes', plan.claims.length],
            ['gaps', 'Evidence gaps', record?.brief?.coverage_gaps?.length],
            ['cruxes', 'Cruxes', record?.brief?.cruxes?.length]
        ]) {
            const link = action(label, () => {
                visit(id);
                if (id === 'evidence') panes.get(id).querySelector('[data-pool=true]')?.click();
            });
            link.prepend(el('b', '', count ?? '—'));
            stats.append(link);
        }
        story.append(stats);
        const active = [...threads.values()].filter(t => t.latest.state !== 'closed');
        const unresolved = (record?.brief?.cruxes || []).find(q => !threads.has(questionKey(q.question)));
        if (active.length || unresolved) {
            const next = active.sort((a, b) => b.latest.at - a.latest.at)[0];
            const box = el('div', 'case-next');
            box.append(el('span', 'case-eyebrow', next ? 'Continue investigating' : 'Suggested crux'),
                action((next || unresolved).question + ' →', () => {
                    if (next) return showThread(questionKey(next.question));
                    visit('cruxes');
                    const target = [...panes.get('cruxes').querySelectorAll('.case-suggestion')].find(d =>
                        d.querySelector('summary')?.textContent === unresolved.question.trim());
                    if (target) { target.open = true; target.scrollIntoView({ block: 'nearest' }); }
                }));
            story.append(box);
        }
        rail.append(el('h3', '', 'Recent activity'));
        const activity = [...threads].flatMap(([key, thread]) => thread.events.map(event => ({
            at: event.at, label: event.review ? 'Follow-up analysis' : event.state === 'closed' ? 'Resolved'
                : event.state === 'investigating' ? 'Investigating' : event === thread.origin ? 'Tracking' : 'Reopened',
            title: thread.question, run: () => showThread(key)
        })));
        for (const source of sources) activity.push({
            at: source.time * 1000, label: source.local ? 'Captured' : 'Published', title: source.title, run: () => open(source),
            style: 'source-update'
        });
        for (const claim of plan.claims) {
            for (const update of judgments.get(claim.id) || []) {
                activity.push({ ...update, title: claim.text, style: 'claim-update', run: () => {
                    const row = sourceRow(claim);
                    if (row) open(row.entry, { ...row.item, itemId: row.item.id });
                } });
            }
        }
        for (const event of activity.sort((a, b) => b.at - a.at).slice(0, 6)) {
            const link = action(event.title, event.run, event.style);
            link.prepend(el('span', '', event.label + (event.at ? ' · ' + new Date(event.at).toLocaleDateString(undefined,
                { month: 'short', day: 'numeric', year: 'numeric' }) : '')));
            rail.append(link);
        }
        if (!activity.length) rail.append(hint('Source and question updates appear here.'));
        layout.append(story, rail);
        host.append(layout);
    }
    function closing(host, thread) {
        const reason = field('What answers this question, and how does the evidence support it?');
        const choices = el('div', 'case-choices');
        const search = el('input');
        search.type = 'search';
        search.placeholder = 'Search evidence and captured claims';
        search.setAttribute('aria-label', search.placeholder);
        const chosen = new Set();
        const refs = uniqueRefs([...thread.origin.refs || [], ...citations(thread.review), ...citations(record),
            ...plan.claims.map(c => ({ quote: c.quote, article_hash: c.article_hash, claim_ref: c.id }))]
            .filter(r => liveCitation(plan, r)));
        if (!refs.length) {
            host.replaceChildren(text('No exact citation is available. Add sources or capture a supporting claim, then reopen the brief.'));
            return;
        }
        function show() {
            choices.replaceChildren();
            for (const ref of refs) {
                const title = plan.units.get(ref.article_hash).title;
                if (!(title + ' ' + ref.quote).toLowerCase().includes(search.value.trim().toLowerCase())) continue;
                const label = el('label'), input = el('input');
                input.type = 'checkbox';
                input.checked = chosen.has(ref);
                input.onchange = () => input.checked ? chosen.add(ref) : chosen.delete(ref);
                label.append(input, el('span', '', title + ' · “' + ref.quote + '”'));
                choices.append(label);
            }
        }
        search.oninput = show;
        show();
        host.replaceChildren(reason, el('strong', '', 'Cite at least one supporting passage'), search, choices,
            row(action('Close with evidence', () => decide(thread.question, {
                state: 'closed', reason: reason.value.trim(), refs: [...chosen].map(r => ({
                    article_hash: r.article_hash, quote: r.quote, title: plan.units.get(r.article_hash).title,
                    claim_ref: sourceRow(r)?.item.claimId
                }))
            }), 'case-primary'), action('Cancel', () => host.replaceChildren())));
        reason.focus();
    }
    function showReview(thread) {
        const box = el('div', 'case-review case-current');
        const { origin, latest, review, question } = thread;
        const closed = latest.state === 'closed';
        if (origin.from) box.append(hint('From · ' + origin.from));
        if (origin.criterion) box.append(el('strong', '', 'Resolution test'), text(origin.criterion));
        if (latest.stamp !== plan.stamp) box.append(el('p', 'case-warning', 'Case changed since the last decision. Review the evidence.'));
        if (closed) box.append(text(latest.reason));
        if (closed) latest.refs.forEach(ref => box.append(passage(ref)));
        else if (origin.refs?.length) {
            const evidence = el('details');
            evidence.append(el('summary', '', 'Original evidence · ' + origin.refs.length));
            origin.refs.forEach(ref => evidence.append(passage(ref)));
            box.append(evidence);
        }
        const controls = row(), form = el('div', 'case-form');
        if (closed) controls.append(action('Reopen question', () => decide(question, { state: 'open' })));
        else {
            if (latest.state === 'open') controls.append(action('Start investigating', () => decide(question, { state: 'investigating' })));
            if (project.focus && plan.members.length) controls.append(action('Analyze this question', () => preview(form, thread)));
            controls.append(action('Resolve…', () => closing(form, thread)));
        }
        box.append(controls, form);
        const history = el('details');
        history.append(el('summary', '', 'Decision history · ' + thread.events.length));
        for (const event of thread.events) {
            history.append(text(date(event.at) + ' · ' + event.state + (event.review ? ' · ' + event.review.model : '')));
            if (event.reason) history.append(text(event.reason));
            if (event.review) history.append(text(event.review.brief.summary));
            if (event.state === 'closed') for (const ref of event.refs) history.append(passage(ref));
        }
        box.append(history);
        if (review) {
            box.append(el('h3', '', 'Follow-up analysis'));
            followUp(box, review);
        }
        return box;
    }
    function tracking(host) {
        const tracking = el('div', 'case-tracking');
        const queue = el('div', 'case-queue');
        const tabs = row();
        for (const name of ['active', 'closed']) {
            const list = [...threads.values()].filter(t => (t.latest.state === 'closed') === (name === 'closed'));
            const btn = action((name === 'active' ? 'Active' : 'Closed') + ' · ' + list.length,
                () => { filter = name; selected = ''; draw('tracking'); });
            btn.setAttribute('aria-pressed', String(filter === name));
            tabs.append(btn);
        }
        queue.append(tabs);
        const list = [...threads].filter(([, t]) => (t.latest.state === 'closed') === (filter === 'closed'));
        if (!list.some(([key]) => key === selected)) selected = list[0]?.[0] || '';
        for (const [key, thread] of list) {
            const button = action(thread.question, () => { selected = key; draw('tracking'); }, 'case-thread');
            button.setAttribute('aria-pressed', String(selected === key));
            button.prepend(el('span', 'case-eyebrow', thread.latest.state + (thread.latest.stamp !== plan.stamp ? ' · review' : '')));
            queue.append(button);
        }
        const detail = el('div', 'case-detail');
        const add = el('details', 'case-add');
        const question = field('What question could change your answer?');
        const criterion = field('What evidence would resolve it?');
        add.append(el('summary', '', 'Add a crux'), question, criterion, action('Track crux', () => {
            if (!criterion.value.trim()) { report('Describe what would resolve this crux.'); return; }
            if (threads.has(questionKey(question.value))) { showThread(questionKey(question.value)); return; }
            decide(question.value, { state: 'open', criterion: criterion.value.trim(), from: project.focus });
        }, 'case-primary'));
        queue.append(add);
        if (selected) detail.append(el('h3', '', threads.get(selected).question), showReview(threads.get(selected)));
        else {
            empty(detail, filter === 'active' ? 'Track a suggested crux or add your own question and resolution test.' : 'No questions closed yet.');
            if (filter === 'active') detail.append(action('See suggested cruxes', () => visit('cruxes')));
        }
        tracking.append(queue, detail);
        host.append(tracking);
    }
    function draw(id) {
        const pane = panes.get(id);
        const names = { overview: 'Overview', positions: 'Positions', evidence: 'Key evidence', gaps: 'Missing evidence',
            cruxes: 'Suggested cruxes', tracking: 'Tracked cruxes' };
        const top = row(el('h2', '', names[id]));
        const form = el('div', 'case-form');
        if (id === 'overview') {
            if (project.focus && plan.members.length) top.append(action(record ? 'Analyze again' : 'Analyze corpus', () => preview(form), 'case-primary'));
        } else if (id === 'tracking') top.append(hint('Private to this workspace'));
        else if (!record) top.append(action('Set up analysis →', () => visit('overview')));
        pane.replaceChildren(top, form);
        if (record?.brief && record.stamp !== plan.stamp) {
            pane.append(el('p', 'case-warning', record.stamp ?
                'The question, sources or claims changed. Review the earlier analysis before using it.'
                : 'Earlier brief. Its original question and coverage cannot be verified.'));
        }
        const paint = { overview, positions, evidence, gaps, cruxes, tracking }[id];
        paint(pane, record, true);
    }
    function render() {
        counts();
        for (const [id, pane] of panes) if (id !== 'sources') pane.replaceChildren();
        if (plan && token.tab !== 'sources') draw(token.tab);
    }
    paintHeader();
    counts();
    visit(token.tab, false);
    if (token.tab === 'sources') {
        Promise.all([getCaseBrief(project.id), caseThreads(project)]).then(([brief, rows]) => {
            if (!current() || plan) return;
            record = brief;
            threads = rows;
            counts();
        }).catch(() => {});
    }
}
