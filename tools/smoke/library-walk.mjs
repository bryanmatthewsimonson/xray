import assert from 'node:assert/strict';
import { join } from 'node:path';
import {
    REPO, SMOKE_DIR, ensureOut, loadPlaywright, launchExtension, resolveChrome, seedBundle
} from './lib/browser.mjs';

const pw = await loadPlaywright();
const { ctx, extId, close } = await launchExtension({ pw, chrome: resolveChrome(pw), viewport: { width: 1210, height: 820 } });
const seed = seedBundle(join(SMOKE_DIR, 'library-seed.js'), '_smoke-library.bundle.js');
try {
    const base = 'chrome-extension://' + extId + '/';
    const url = base + 'src/library/index.html';
    // Exercise the real worker signer, gate, journal and verified relay
    // queries. Only the socket is simulated, in this disposable profile.
    const worker = ctx.serviceWorkers()[0];
    await worker.evaluate(() => {
        self.received = [];
        self.WebSocket = class {
            static OPEN = 1;
            constructor(url) {
                if (url !== 'ws://127.0.0.1:1') throw new Error('Offline smoke test');
                this.readyState = 1;
                queueMicrotask(() => this.onopen());
            }
            close() {}
            send(message) {
                const [type, id, filter] = JSON.parse(message);
                const reply = (...args) => queueMicrotask(() => this.onmessage({ data: JSON.stringify(args) }));
                if (type === 'EVENT') {
                    self.received.push(id);
                    reply('OK', id.id, true, '');
                }
                if (type === 'REQ') {
                    for (const event of self.received) {
                        if (filter.ids && !filter.ids.includes(event.id)) continue;
                        if (filter.kinds && !filter.kinds.includes(event.kind)) continue;
                        if (filter['#d'] && !filter['#d'].includes(event.tags.find(t => t[0] === 'd')[1])) continue;
                        reply('EVENT', id, event);
                    }
                    reply('EOSE', id);
                }
            }
        };
    });
    async function launchFrom(path, name) {
        const launcher = await ctx.newPage();
        launcher.setDefaultTimeout(5500);
        await launcher.goto(base + path);
        await launcher.waitForFunction(() => !!document.documentElement.dataset.xrReady);
        assert.ok(await launcher.getByRole('button', { name: 'My Archive', exact: true }).isVisible());
        const [opened] = await Promise.all([
            ctx.waitForEvent('page', { timeout: 5500 }),
            launcher.getByRole('button', { name, exact: true }).click()
        ]);
        await opened.waitForURL(url, { timeout: 5500 });
        await launcher.close();
        return opened;
    }
    const fromSettings = await launchFrom('src/options/options.html', 'Research Library');
    await fromSettings.waitForFunction(() => document.documentElement.dataset.xrReady === 'library');
    // The comparison handler accepts messages only from the exact Library URL.
    await fromSettings.goto(url + '?from=smoke');
    await fromSettings.waitForFunction(() => document.documentElement.dataset.xrReady === 'library');
    assert.equal(fromSettings.url(), url);
    await fromSettings.close();
    const page = await launchFrom('src/sidepanel/index.html', 'Library');
    const errors = [], otherPages = [];
    page.setDefaultTimeout(5500);
    page.on('pageerror', err => errors.push(err.message));
    ctx.on('page', tab => otherPages.push(tab));
    let covers = 0;
    await page.route('https://smoke.test/hero.png', route => {
        covers++;
        return route.fulfill({ path: join(REPO, 'icons/icon-128.png'), contentType: 'image/png' });
    });
    let inline = 0;
    await page.route('https://smoke.test/pixel.png', route => {
        inline++;
        return route.fulfill({ path: join(REPO, 'icons/icon-128.png'), contentType: 'image/png' });
    });
    const ready = () => page.waitForFunction(() => document.documentElement.dataset.xrReady === 'library');
    const cover = () => page.waitForFunction(() => document.querySelector('.shelf-cover img')?.naturalWidth === 128);
    const click = name => page.getByRole('button', { name, exact: typeof name === 'string' }).click();
    const section = name => page.getByRole('tab', { name, exact: true }).click();
    const save = name => page.locator('dialog').getByRole('button', { name }).click();
    const modalClosed = () => page.locator('dialog').waitFor({ state: 'hidden' });
    await ready();
    await page.addScriptTag({ url: base + seed.urlPath });
    await page.evaluate(() => window.seedLibrary());
    await page.reload();
    await ready();
    await cover();
    await page.getByRole('searchbox').fill('Chen');
    await click('What the new river samples show');
    await page.getByText('published edition', { exact: true }).waitFor();
    await page.waitForFunction(() => document.querySelector('#shelf-reader img[alt="Inline"]')?.naturalWidth === 128);
    await click('Hide images');
    await page.getByRole('button', { name: 'Show images' }).waitFor();
    assert.equal(await page.locator('#shelf-reader img').count(), 0);
    assert.equal(await page.locator('.shelf-bookmark, [data-shelf=saved], [data-shelf=notes]').count(), 0);
    await click('Details');
    await page.getByText('Event ID').waitFor();
    await click('Close');
    await click('Back to Published by me');
    await page.getByRole('searchbox').waitFor();
    assert.equal(await page.getByRole('searchbox').inputValue(), 'Chen');
    await click('River restoration');
    const sources = page.locator('.shelf-headline');
    assert.equal(await sources.count(), 1);
    await click('Add sources');
    await page.locator('dialog').getByText('The 2024 baseline').click();
    await save('Add to project');
    await modalClosed();
    assert.equal(await sources.count(), 2);
    await click('What the new river samples show');
    await page.locator('#shelf-reader').getByText('A private draft', { exact: true }).waitFor();
    assert.equal(await page.getByRole('button', { name: /New note|New question/ }).count(), 0);
    await page.getByRole('button', { name: 'Pin source', exact: true }).waitFor();
    await page.reload();
    await ready();
    await cover();
    assert.equal(covers, 1);
    await click('River restoration');
    assert.equal(await sources.count(), 2);
    assert.equal(await page.getByRole('button', { name: /Open questions|Notes/ }).count(), 0);
    await page.screenshot({ path: join(ensureOut(), 'library-project.png') });
    await click('Published by me');
    await click('What the new river samples show');
    await page.getByRole('button', { name: 'Show images' }).waitFor();
    assert.equal(inline, 1);
    await click('Show images');
    await page.waitForFunction(() => document.querySelector('#shelf-reader img[alt="Inline"]')?.naturalWidth === 128);
    await click('River restoration');
    await page.setViewportSize({ width: 1440, height: 910 });
    await click('What the new river samples show');
    const firstCard = page.locator('.research-card').first();
    await firstCard.getByText('Key claim').waitFor();
    await firstCard.getByText('Show passage').click();
    await page.waitForFunction(() => CSS.highlights.get('research-active')?.size === 1);
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.screenshot({ path: join(ensureOut(), 'library-research.png') });
    await page.getByLabel('Search research').fill('eight sites');
    await firstCard.getByText('Assess', { exact: true }).click();
    await page.locator('.xr-assess [data-stance="-1"]').click();
    await page.locator('.xr-assess__custom-input').fill('check-baseline');
    await page.locator('.xr-assess__custom-add').click();
    await page.locator('.xr-assess__sel-mark').click();
    await page.evaluate(() => {
        const [range] = CSS.highlights.get('research-active');
        window.getSelection().removeAllRanges();
        window.getSelection().addRange(range.cloneRange());
        document.dispatchEvent(new MouseEvent('mouseup'));
    });
    await page.locator('.xr-assess [data-action=mark-done]').click();
    await page.locator('.xr-assess__rationale').fill('Check the baseline sites.');
    await page.locator('.xr-assess [data-action=save]').click();
    await firstCard.getByText(/Disagree.*Check the baseline sites/).waitFor();
    await firstCard.getByText('Edit assessment').click();
    assert.equal(await page.locator('.xr-assess__rationale').inputValue(), 'Check the baseline sites.');
    assert.match(await page.locator('.xr-assess__sel-mark').innerText(), /✓/);
    await page.locator('.xr-assess [data-action=cancel]').click();
    await firstCard.getByText('Adjudicate', { exact: true }).click();
    await page.locator('.xr-adjudicate [data-cls="event-fact"]').click();
    await page.locator('.xr-adjudicate__criteria').fill('Check the monitor records for the twelve sites.');
    await page.locator('.xr-adjudicate [data-state=unresolved]').click();
    await page.locator('.xr-adjudicate [data-action=add-against]').click();
    await page.locator('.xr-adjudicate__picker-search').fill('recalibration');
    await page.locator('.xr-adjudicate__picker-item').filter({ hasText: 'recalibration' }).first().click();
    await page.locator('.xr-adjudicate__ev-against .xr-adjudicate__ev-tier').selectOption('tier-2');
    await page.locator('.xr-adjudicate__ev-against .xr-adjudicate__ev-note').fill('Compare adjusted measurements.');
    await page.locator('.xr-adjudicate__caveats').fill('Missing raw data.');
    await page.locator('.xr-adjudicate [data-action=save]').click();
    await firstCard.getByText(/Verdict.*Unresolved/).waitFor();
    await firstCard.getByText(/Missing raw data/).waitFor();
    await firstCard.getByText('Review ruling').click();
    await page.locator('.xr-adjudicate__chain').getByText('Unresolved').waitFor();
    await page.locator('.xr-adjudicate [data-action=cancel]').click();
    await firstCard.getByText('Review ruling').waitFor();
    assert.equal(await page.getByLabel('Search research').inputValue(), 'eight sites');
    await page.getByLabel('Search research').fill('');
    assert.equal(await worker.evaluate(() => self.received.length), 0);
    assert.equal(await page.evaluate(() => CSS.highlights.get('research-active')?.size), 1);
    await page.screenshot({ path: join(ensureOut(), 'library-reviewed.png') });
    await click('Pin source');
    await page.getByLabel('Find source B').fill('baseline');
    await page.locator('.candidate').filter({ hasText: 'The 2024 baseline' }).click();
    const sourceA = page.getByRole('region', { name: 'Source A' });
    const sourceB = page.getByRole('region', { name: 'Source B' });
    await sourceA.getByText('Eight sites met the summer oxygen target.').waitFor();
    await sourceB.getByText('Five sites met the target in 2024.').waitFor();
    assert.equal(await page.locator('.source-pane .candidate').count(), 2);
    await page.screenshot({ path: join(ensureOut(), 'library-source-pair.png') });
    await sourceA.getByText('Read text').click();
    await sourceB.getByText('Read text').click();
    await sourceA.locator('.source-body').getByText('A private draft').waitFor();
    await sourceB.locator('.source-body').getByText(/five of twelve/).waitFor();
    await sourceA.getByText('Claims (1)').click();
    await sourceB.getByText('Claims (1)').click();
    await sourceA.locator('.candidate').click();
    await sourceB.getByText(/Figures differ/).waitFor();
    await sourceB.locator('.candidate').click();
    await click('Compare selected claims');
    assert.equal(await page.getByLabel('Relationship from A to B').inputValue(), '');
    await click('Investigate');
    await page.getByText(/2 of 2 claims matched verbatim/).waitFor();
    await page.getByText(/These evidence checks ran locally/).waitFor();
    assert.equal(await page.getByText('Run investigation').count(), 0);
    // An offline fixture exercises the real corpus job, tool payload, SSE
    // parser and result validation. No API key or live provider is used.
    await worker.evaluate(async () => {
        const storage = chrome.storage.local;
        const flags = JSON.parse((await storage.get('xray:flags'))['xray:flags']);
        self.analysisCalls = [];
        const original = self.fetch;
        self.fetch = async (url, init) => {
            if (!String(url).startsWith('https://api.anthropic.com/')) return original(url, init);
            const request = JSON.parse(init.body);
            self.analysisCalls.push(request);
            const body = request.messages[0].content;
            const example = 'Eight of the twelve sampling sites met the oxygen target this summer.';
            let input;
            if (request.tools[0].name === 'emit_corpus_extract') {
                const quote = body.includes(example) ? example : 'In 2024, five of twelve sites cleared the summer oxygen threshold.';
                input = { position: { summary: 'A summer survey.' }, key_assertions: [{ quote, load_bearing: true }] };
            } else if (request.tools[0].name === 'emit_case_brief') {
                const baseline = 'In 2024, five of twelve sites cleared the summer oxygen threshold.';
                const refFor = quote => body.split('ARTICLE ').find(part => part.includes(quote)).split(' ')[0];
                const ref = refFor(example);
                input = {
                    summary: 'More sites met the target, but three stations moved between surveys.',
                    cruxes: [{ question: 'Were the same sites sampled?',
                        sides: [{ position_label: 'Improvement', view: 'Eight sites met the target this year.' },
                            { position_label: 'Sampling change', view: 'Three stations moved upstream.' }],
                        evidence_refs: [{ article_hash: ref, quote: example }, { article_hash: refFor(baseline), quote: baseline },
                            { article_hash: ref, quote: 'Fabrication.' }],
                        what_would_resolve: 'Compare coordinates across both survey years.' }],
                    coverage_gaps: ['Results for the nine unchanged sites are missing.']
                };
            } else {
                const [a, b] = JSON.parse(body);
                const lead = {
                    a: a.id, b: b.id, quote_a: a.quote, quote_b: b.quote, pattern: 'scope',
                    observation: 'The two reports count eight and five sites meeting a summer target.',
                    alternative: 'The survey years differ. Changes in the sample could explain the counts.',
                    check: 'Did both surveys use the same sites and oxygen threshold?'
                };
                input = { leads: [lead, { ...lead, quote_b: 'Invented quotation.' }] };
            }
            const records = [
                { type: 'message_start', message: { id: 'test', role: 'assistant', model: request.model } },
                { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'tool', name: request.tools[0].name, input: {} } },
                { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify(input) } },
                { type: 'content_block_stop', index: 0 },
                { type: 'message_delta', delta: { stop_reason: 'tool_use' } }, { type: 'message_stop' }
            ];
            return new Response(records.map(r => 'event: ' + r.type + '\ndata: ' + JSON.stringify(r) + '\n\n').join(''),
                { headers: { 'content-type': 'text/event-stream' } });
        };
        await storage.set({ 'xray:flags': JSON.stringify({ ...flags, llmAssist: true, caseSynthesis: true }),
            'xray:llm:model': 'claude-sonnet-4-6', 'xray:llm:key': 'offline-test-key' });
    });
    await click('Check again');
    await page.getByText('Run investigation').waitFor();
    assert.equal(await worker.evaluate(() => self.analysisCalls.length), 0);
    await page.screenshot({ path: join(ensureOut(), 'library-investigation-preview.png') });
    await click('Run investigation');
    await page.getByText('Different scope', { exact: true }).waitFor();
    await page.getByText(/Withheld · 1 quotation did not match/).waitFor();
    const requests = await worker.evaluate(() => self.analysisCalls);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].tools[0].name, 'investigate_claims');
    assert.doesNotMatch(JSON.stringify(requests), /private draft|downstream|recalibration/i);
    assert.equal(await page.locator('.investigation-lead').count(), 1);
    await page.screenshot({ path: join(ensureOut(), 'library-investigation.png') });
    await page.locator('.investigation-lead').getByText('View passage').first().click();
    await page.waitForFunction(() => CSS.highlights.get('research-active')?.size === 1);
    await click('Back to investigation');
    assert.equal(await worker.evaluate(() => self.analysisCalls.length), 1);
    await click('Compare these claims');
    assert.equal(await page.getByLabel('Relationship from A to B').inputValue(), '');
    assert.equal(await page.getByLabel('Comparison reasoning').inputValue(), '');
    await save('Back to investigation');
    await click('Back to Compare');
    await click('Investigate');
    await click('Run investigation');
    await page.getByText('Different scope', { exact: true }).waitFor();
    assert.equal(await worker.evaluate(() => self.analysisCalls.length), 1);
    await click('Dismiss results');
    await click('Pinned sources');
    await click('Clear pins');
    await click('Close');
    assert.equal(await worker.evaluate(() => self.received.length), 0);
    assert.deepEqual(await page.evaluate(() => chrome.storage.local.get(['library_comparisons', 'evidence_links'])), {});
    await firstCard.getByText('Compare claim', { exact: true }).click();
    const picker = page.getByRole('searchbox', { name: 'Search claims', exact: true });
    const scope = page.getByLabel('Search scope');
    const matches = page.locator('.candidate');
    await matches.first().getByText(/Negation in one claim/).waitFor();
    assert.equal(await picker.inputValue(), '');
    assert.equal(await scope.inputValue(), 'all');
    assert.equal(await matches.count(), 3);
    assert.match(await matches.first().innerText(), /Outside project/);
    await page.screenshot({ path: join(ensureOut(), 'library-suggestions.png') });
    await click('Investigate');
    await page.getByText(/6 of 7 claims matched verbatim/).waitFor();
    await page.locator('.investigation-group').getByText(/Maya Ortiz · 0:21–0:30/).waitFor();
    assert.equal(await page.locator('.investigation-group').getByText(/fabricated quotation/).count(), 0);
    await click('Back to Compare');
    await matches.first().getByText(/Negation in one claim/).waitFor();
    await click('Same speaker');
    assert.equal(await matches.count(), 2);
    assert.match(await matches.first().innerText(), /pilot survey/);
    assert.match(await matches.last().innerText(), /recalibration/);
    assert.match(await matches.first().innerText(), /Earlier source/);
    assert.match(await matches.last().innerText(), /Later source/);
    await page.screenshot({ path: join(ensureOut(), 'library-speaker-history.png') });
    await picker.fill('oxygen');
    assert.equal(await matches.count(), 2);
    await picker.fill('pilot');
    assert.equal(await matches.count(), 1);
    await click('Differences');
    await scope.selectOption('project');
    assert.equal(await matches.count(), 1);
    assert.match(await matches.first().innerText(), /Figures differ/);
    await scope.selectOption('all');
    await click('Browse');
    assert.equal(await matches.count(), 6);
    await click('Suggested');
    await picker.fill('annual threshold five');
    const otherClaim = page.locator('.candidate').filter({ hasText: 'Five sites met' });
    await otherClaim.waitFor();
    assert.equal(await page.locator('.candidate').count(), 1);
    await page.screenshot({ path: join(ensureOut(), 'library-claim-picker.png') });
    await otherClaim.click();
    const relation = page.getByLabel('Relationship from A to B');
    assert.equal(await relation.inputValue(), '');
    await relation.selectOption('updates');
    await page.getByLabel('Comparison reasoning').fill('Three stations moved. Compare the nine unchanged sites before inferring a trend.');
    assert.equal(await page.evaluate(async () => (await chrome.storage.local.get('library_comparisons')).library_comparisons), undefined);
    await save('Keep private draft');
    await page.getByText('Draft saved. Nothing was published.').waitFor();
    await page.screenshot({ path: join(ensureOut(), 'library-compare.png') });
    await save('Review for Nostr');
    const note = page.getByLabel('Public explanation');
    assert.equal(await note.inputValue(), '');
    await note.fill('The new survey reports eight sites, up from five in 2024.');
    await page.screenshot({ path: join(ensureOut(), 'library-publish.png') });
    await page.locator('.publish-details summary').click();
    assert.doesNotMatch(await page.locator('.publish-details pre').textContent(), /Three stations moved|private draft/);
    assert.equal(await worker.evaluate(() => self.received.length), 0);
    await save('Back to Compare');
    await page.reload();
    await ready();
    await click('Compare claims');
    await page.locator('.compare-history button').filter({ hasText: 'Updates' }).click();
    assert.equal(await relation.inputValue(), 'updates');
    await click('Swap claims');
    assert.equal(await relation.inputValue(), '');
    await click('Close');
    assert.equal(await page.evaluate(async () => (await chrome.storage.local.get('evidence_links')).evidence_links), undefined);
    await click('New project');
    await page.getByPlaceholder('Project name').fill('Other investigation');
    await page.getByPlaceholder(/What are you investigating/).fill('What is upstream?');
    await save('Create project');
    await modalClosed();
    await page.getByText('What is upstream?', { exact: true }).waitFor();
    assert.equal(await sources.count(), 0);
    assert.equal(await page.locator('.shelf-card').count(), 0);
    await page.setViewportSize({ width: 375, height: 800 });
    await click('Library');
    await click('River restoration');
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
    await page.screenshot({ path: join(ensureOut(), 'library-mobile.png') });
    await page.locator('.shelf-card').filter({ hasText: 'The 2024 baseline' }).getByText('Pin source').click();
    await page.getByLabel('Find source B').fill('new river samples');
    await page.locator('.candidate').filter({ hasText: 'Local copy' }).click();
    await sourceB.getByText('Eight sites met the summer oxygen target.').waitFor();
    assert.equal(await page.locator('dialog').evaluate(d => d.scrollWidth <= d.clientWidth), true);
    await click('Clear pins');
    await click('Close');
    await click('What the new river samples show');
    await click('Research · 4');
    await page.getByLabel('Research type').selectOption('Quote');
    await firstCard.getByText('Maya Ortiz').waitFor();
    await page.screenshot({ path: join(ensureOut(), 'library-mobile-review.png') });
    await firstCard.getByText('Show passage').click();
    await page.locator('.shelf-body p').nth(1).evaluate(node => window.getSelection().selectAllChildren(node));
    await click('Compare passage');
    await otherClaim.click();
    assert.ok(await relation.isDisabled());
    const assertion = page.getByLabel('Draft claim A');
    await assertion.fill('The river appeared clear near the footbridge.');
    await relation.selectOption('supports');
    await save('Keep private draft');
    await page.getByText('Draft saved. Nothing was published.').waitFor();
    await page.screenshot({ path: join(ensureOut(), 'library-mobile-compare.png') });
    assert.equal(await page.locator('dialog').evaluate(d => d.scrollWidth <= d.clientWidth), true);
    await save('Review for Nostr');
    await note.waitFor();
    assert.equal(await page.locator('dialog').evaluate(d => d.scrollWidth <= d.clientWidth), true);
    await save('Back to Compare');
    await page.locator('dialog').getByRole('button', { name: 'View in context' }).first().click();
    await page.waitForFunction(() => CSS.highlights.get('research-active')?.size === 1);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
    assert.equal(page.url(), url);
    await page.setViewportSize({ width: 1440, height: 910 });
    await click(/^Back to /);
    await click('Published by me');
    await click('Interview before diarization');
    await page.locator('.shelf-body').getByText('A plain transcript.').waitFor();
    await click('Read local diarized transcript');
    await click('Return to published edition');
    await click('Read local diarized transcript');
    const voice = page.locator('.shelf-body [data-speaker]').first();
    await voice.waitFor();
    assert.equal(await voice.getAttribute('data-speaker'), 'Ava Reed');
    assert.equal(await voice.textContent(), 'Speaker 1:');
    await page.screenshot({ path: join(ensureOut(), 'library-speakers.png') });
    await voice.evaluate(node => {
        const range = document.createRange();
        range.selectNodeContents(node.nextSibling);
        window.getSelection().removeAllRanges();
        window.getSelection().addRange(range);
    });
    await click('Compare passage');
    await page.getByText('Ava Reed · 0:15–0:19', { exact: true }).waitFor();
    await page.locator('.compare-history button').filter({ hasText: 'Updates' }).click();
    await save('Review for Nostr');
    await note.fill('Compare the survey years.');
    await save('Publish to Nostr');
    await page.getByText(/Published. Retrieved all signed events/).waitFor();
    const sent = await worker.evaluate(() => self.received);
    assert.deepEqual(sent.map(e => e.kind), [30040, 30040, 30055]);
    assert.equal(sent[2].content, 'Compare the survey years.');
    assert.doesNotMatch(JSON.stringify(sent), /Three stations moved|private draft/);
    await save('Done');
    await modalClosed();
    await click('Back to Published by me');
    await click('On this device');
    await click('What the new river samples show');
    await page.locator('.research-card').getByText(/Compare the survey years/).first().waitFor();
    await click('Back to On this device');
    await click('Compare claims');
    await save('Start over');
    await picker.fill('eight oxygen');
    await page.locator('.candidate').filter({ hasText: 'Eight sites met' }).click();
    await otherClaim.getByText(/Already linked/).waitFor();
    await otherClaim.click();
    await relation.selectOption('supports');
    await save('Link claims');
    await page.getByText('Linked in X-Ray. Nothing was published.').waitFor();
    assert.equal(await worker.evaluate(() => self.received.length), 3);
    await click('Close');
    await click('River restoration');
    await click('Set question');
    await click('Save question');
    await click('Analyze corpus');
    await page.getByText(/Up to 2 source calls/).waitFor();
    const callsBefore = await worker.evaluate(() => self.analysisCalls.length);
    await click('Run analysis');
    await page.getByText(/3 quotes checked · 1 dropped/).waitFor();
    const analyzed = await worker.evaluate(() => self.analysisCalls.slice(-3));
    assert.deepEqual(analyzed.map(r => r.tools[0].name), ['emit_corpus_extract', 'emit_corpus_extract', 'emit_case_brief']);
    assert.match(analyzed[2].system, /How has water quality changed/);
    assert.doesNotMatch(JSON.stringify(analyzed), /recalibration|Check the baseline sites|Missing raw data|Compare adjusted measurements/);
    assert.ok(await sources.first().isHidden());
    assert.equal(await page.locator('#case-overview .claim-update').count(), 2);
    await page.screenshot({ path: join(ensureOut(), 'library-overview.png') });
    await page.locator('.case-stats button').filter({ hasText: 'Claims with quotes' }).click();
    assert.equal(await page.locator('#case-evidence [data-pool=true]').getAttribute('aria-pressed'), 'true');
    await page.locator('#case-evidence .case-stamps').getByText('Unresolved').first().waitFor();
    await section('Sources');
    assert.ok(await sources.first().isVisible());
    await page.getByRole('tab', { name: 'Sources' }).press('ArrowRight');
    assert.equal(await page.getByRole('tab', { selected: true }).innerText(), 'Overview');
    await section('Positions');
    await section('Evidence');
    await page.getByLabel('Search case evidence').fill('oxygen');
    await section('Gaps');
    await page.locator('#case-gaps').getByText(/nine unchanged sites/).waitFor();
    await section('Cruxes');
    await click('Compare these claims');
    await page.locator('.compare-slots').getByText('Five sites met the target in 2024.').waitFor();
    await click('Close');
    await click('Track question');
    await click('Start investigating');
    await page.screenshot({ path: join(ensureOut(), 'library-brief.png'), fullPage: true });
    await section('Cruxes');
    await page.locator('#case-cruxes .case-citation button').first().click();
    await page.waitForFunction(() => CSS.highlights.get('research-active')?.size === 1);
    await page.locator('.research-card').getByText('Review ruling').first().waitFor();
    await click('Back to River restoration');
    assert.equal(await page.getByRole('tab', { selected: true }).getAttribute('aria-label'), 'Cruxes');
    await section('Tracking');
    await click('Analyze this question');
    await page.getByText(/Up to 0 source calls/).waitFor();
    await click('Run analysis');
    await page.getByText('Follow-up analysis', { exact: true }).waitFor();
    assert.equal(await worker.evaluate(() => self.analysisCalls.length), callsBefore + 4);
    assert.match(await worker.evaluate(() => self.analysisCalls.at(-1).system), /Were the same sites sampled/);
    await click('Resolve…');
    await click('Close with evidence');
    await page.getByText(/Choose current, unambiguous evidence/).waitFor();
    await page.locator('.case-form textarea').fill('The survey reports three relocations.');
    await page.locator('.case-choices input').first().check();
    await click('Close with evidence');
    await page.getByText('Reopen question').waitFor();
    await page.reload();
    await ready();
    await click('River restoration');
    await section('Tracking');
    await click('Closed · 1');
    await page.locator('.case-thread').getByText('closed', { exact: true }).waitFor();
    await click('Reopen question');
    await page.getByText('Decision history · 5').waitFor();
    await page.setViewportSize({ width: 375, height: 800 });
    await page.getByRole('tab', { name: 'Tracking' }).press('Home');
    await page.getByRole('tab', { name: 'Sources' }).press('End');
    assert.equal(await page.getByRole('tab', { selected: true }).getAttribute('aria-label'), 'Tracking');
    assert.ok(await page.locator('.case-tabs').evaluate(nav => nav.scrollWidth > nav.clientWidth && nav.offsetHeight <= 65));
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
    assert.equal(await worker.evaluate(() => self.received.length), 3);
    assert.equal(otherPages.length, 0);
    const dbs = await page.evaluate(async () => (await indexedDB.databases()).map(db => db.name));
    assert.ok(dbs.includes('xray-library'));
    assert.ok(!dbs.includes('xray-portal'));
    assert.deepEqual(errors, []);
    console.log('Library reading, images, speaker identification, span assessment, adjudication, private drafts, offline Nostr publication, source pins, semantic investigation, automatic suggestions, speaker chronology, claim linking, case tabs, synthesis, crux closure and reopening passed.');
} finally {
    seed.cleanup();
    await close();
}
