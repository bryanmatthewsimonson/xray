// Offline Library → Reader → Thorough audit. Synthetic captures, a disposable
// extension profile and a simulated model response, no API credentials.
import { strict as assert } from 'node:assert';
import { join } from 'node:path';
import { SMOKE_DIR, ensureOut, launchExtension, loadPlaywright, resolveChrome, seedBundle } from './lib/browser.mjs';

const pw = await loadPlaywright();
const { ctx, extId, close } = await launchExtension({ pw, chrome: resolveChrome(pw), viewport: { width: 1250, height: 850 } });
const seed = seedBundle(join(SMOKE_DIR, 'library-seed.js'), '_smoke-references.bundle.js');
try {
    const worker = ctx.serviceWorkers()[0];
    const page = await ctx.newPage();
    const base = 'chrome-extension://' + extId + '/';
    const button = (host, name) => host.getByRole('button', { name, exact: true }).click();
    const ready = () => page.waitForFunction(() => document.documentElement.dataset.xrReady === 'library');
    ctx.setDefaultTimeout(7500);
    await page.goto(base + 'src/library/index.html');
    await ready();
    await page.addScriptTag({ url: base + seed.urlPath });
    await page.evaluate(() => window.seedLibrary());
    await page.reload();
    await ready();
    await button(page, 'On this device');
    await button(page, 'What the new river samples show');
    const evidence = 'Three stations were moved upstream in April.';
    const quote = 'We moved three stations.';
    const select = async (page, selector, words) => {
        await page.locator(selector).filter({ hasText: words }).first().evaluate((el, text) => {
            const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
            while (walker.nextNode()) {
                const node = walker.currentNode;
                const start = node.data.indexOf(text);
                if (start < 0) continue;
                window.getSelection().setBaseAndExtent(node, start, node, start + text.length);
                el.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
                return;
            }
            throw new Error('No matching passage');
        }, words);
    };
    await select(page, '.article-workspace article p', evidence);
    await button(page, 'Link reference');
    const dialog = page.getByRole('dialog', { name: 'Source references' });
    const query = dialog.getByRole('combobox', { name: 'Find a referenced capture' });
    await button(dialog, 'Search these words');
    assert.equal(await query.inputValue(), evidence);
    await query.fill('unmatched phrase');
    await dialog.getByText(/No matches in/).waitFor();
    await query.fill('conversation');
    assert.equal(await dialog.getByRole('option').count(), 1);
    await dialog.screenshot({ path: join(ensureOut(), 'source-search.png') });
    await query.press('ArrowDown');
    await query.press('Enter');
    assert.equal(await dialog.getByLabel('From the citing capture', { exact: true }).inputValue(), evidence);
    await dialog.getByLabel('Relationship').selectOption('responds to');
    const target = dialog.getByLabel('From the referenced capture', { exact: true });
    await target.fill('Nonexistent passage');
    await button(dialog, 'Save reference');
    await dialog.getByText(/were not found/).waitFor();
    await button(dialog, 'Find in text · From the referenced capture');
    await dialog.getByLabel('Find in saved text').fill('THREE stations');
    assert.equal(await dialog.locator('mark').textContent(), 'three stations');
    assert.doesNotMatch(await dialog.locator('.passage-body').innerText(), /youtube\.com/);
    assert.match(await dialog.locator('.passage-body').textContent(), /youtube\.com/);
    await dialog.screenshot({ path: join(ensureOut(), 'source-find.png') });
    await select(dialog, '.passage-body', quote.slice(0, 8));
    await button(dialog, 'Use selected words');
    assert.equal(await target.inputValue(), quote.slice(0, 8).trim());
    await button(dialog, 'Find in text · From the referenced capture');
    await dialog.getByLabel('Find in saved text').fill(quote.toUpperCase());
    await button(dialog, 'Use selected words');
    assert.equal(await target.inputValue(), quote);
    await button(dialog, 'Find in text · From the citing capture');
    await dialog.getByLabel('Find in saved text').fill('the');
    await button(dialog, 'Next');
    await dialog.getByText(/^2 of \d+$/).waitFor();
    await button(dialog, 'Previous');
    await button(dialog, 'Back');
    await dialog.screenshot({ path: join(ensureOut(), 'source-passages.png') });
    await button(dialog, 'Save reference');
    await dialog.getByText(/Saved\./).waitFor();
    await dialog.screenshot({ path: join(ensureOut(), 'source-references.png') });
    await button(dialog, 'A conversation about sampling');
    await dialog.getByText('Referenced by (1)').waitFor();
    const report = 'https://smoke.test/report';
    const source = 'https://www.youtube.com/watch?v=G2h_JFpPz00';
    await worker.evaluate(async url => {
        self.requests = [];
        const original = self.fetch;
        self.fetch = async (address, init) => {
            if (!String(address).startsWith('https://api.anthropic.com/')) return original(address, init);
            const req = JSON.parse(init.body);
            const name = req.tools[0].name;
            self.requests.push({ name, body: req.messages[0].content });
            const modules = {
                emit_headline_body_fidelity: { headline: 'What the new river samples show', subhead: null,
                    headline_implications: [], body_findings: [], structural_issues: [] },
                emit_asymmetric_language: { has_contrast_structure: false, parties_identified: [],
                    language_applied: [], asymmetry_findings: [] },
                emit_number_hygiene: { numerical_claims: [], summary: { total_claims: 0, claims_failing_at_least_one_test: 0 } },
                emit_internal_coherence: { contradictions: [], logical_gaps: [] },
                emit_definitional_precision: { contested_terms: [], weasel_quantifiers: [], category_laundering: [] },
                emit_omission: { topic_summary: 'Sampling', voices_directly_quoted: [], voices_paraphrased_only: [],
                    voices_referenced_but_silent: [], natural_stakeholder_set: [], voices_expected_but_absent: [], speaks_for_instances: [] },
                emit_prediction_extraction: { predictions: [], summary: { total_predictions: 0 } }
            };
            const input = { score: 70, confidence: 0.8, auditor_caveats: [], ...modules[name] };
            if (name === 'emit_source_quality') Object.assign(input, {
                sources: [], claim_to_source_map: [], single_sourced_contested_claims: [], primary_documents: [],
                summary: { total_sources: 0, named_count: 0, anonymous_count: 0, anonymous_justified_count: 0,
                    expert_says_vague_count: 0, documents_cited: 0, documents_specifically_identified: 0 },
                corpus_source_checks: [{
                    cited_as: 'the interview', member_url: url, characterization: 'accurate',
                    evidence_quote: 'Three stations were moved upstream in April.',
                    source_quote: 'We moved three stations.', note: 'Both texts describe relocating three stations.'
                }]
            });
            const rows = [
                { type: 'message_start', message: { id: 'test', role: 'assistant', model: req.model } },
                { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 't', name, input: {} } },
                { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify(input) } },
                { type: 'content_block_stop', index: 0 },
                { type: 'message_delta', delta: { stop_reason: 'tool_use' } }, { type: 'message_stop' }
            ];
            return new Response(rows.map(r => 'event: ' + r.type + '\ndata: ' + JSON.stringify(r) + '\n\n').join(''),
                { headers: { 'content-type': 'text/event-stream' } });
        };
        await chrome.storage.local.set({ 'xray:flags': JSON.stringify({ llmAssist: true }),
            'xray:llm:model': 'claude-sonnet-4-6', 'xray:llm:key': 'offline-test-key' });
    }, source);
    const [reader] = await Promise.all([ctx.waitForEvent('page'), button(dialog, 'Open in Reader')]);
    await reader.waitForURL(/src\/reader\/index.html/);
    const prompts = [];
    reader.on('dialog', d => { prompts.push(d.message()); return d.accept(); });
    await reader.waitForFunction(() => document.documentElement.dataset.xrReady === 'reader');
    await select(reader, '.xr-article__body p', evidence);
    await reader.locator('.xr-tagger-popover').screenshot({ path: join(ensureOut(), 'reader-reference-selection.png') });
    await reader.locator('.xr-tagger-popover__reference-btn').click();
    const readerDialog = reader.getByRole('dialog', { name: 'Source references' });
    const find = readerDialog.getByRole('combobox', { name: 'Find a referenced capture' });
    await reader.emulateMedia({ colorScheme: 'dark' });
    await find.fill('https://youtu.be/G2h_JFpPz00?t=21');
    await readerDialog.getByRole('option', { name: /A conversation/ }).click();
    assert.equal(await readerDialog.getByLabel('From the referenced capture', { exact: true }).inputValue(), quote);
    assert.equal(await readerDialog.getByLabel('Relationship').inputValue(), 'responds to');
    await readerDialog.screenshot({ path: join(ensureOut(), 'reader-reference-edit.png') });
    await reader.setViewportSize({ width: 375, height: 667 });
    assert.ok(await readerDialog.evaluate(el => el.scrollWidth <= el.clientWidth
        && el.querySelector('.content').scrollWidth <= el.querySelector('.content').clientWidth));
    await readerDialog.screenshot({ path: join(ensureOut(), 'reader-reference-narrow.png') });
    await reader.setViewportSize({ width: 1250, height: 850 });
    await button(readerDialog, 'Update reference');
    await readerDialog.getByText(/Saved\./).waitFor();
    await button(readerDialog, 'Show in article');
    assert.equal(await reader.evaluate(() => window.getSelection().toString()), evidence);
    await reader.locator('#xr-audit-run-thorough').click();
    await reader.locator('.xr-audit__module summary').filter({ hasText: 'source quality' }).click();
    await reader.getByText(/Both texts describe/).waitFor();
    assert.equal(await reader.locator('.xr-audit__module .xr-audit__chip--failed').count(), 0);
    await reader.getByRole('button', { name: 'Open referenced capture' }).waitFor();
    const requests = await worker.evaluate(() => self.requests);
    assert.equal(prompts.some(s => s.includes(source)), true);
    assert.equal(requests.length, 8);
    assert.deepEqual(requests.filter(r => r.body.includes('We moved three stations.')).map(r => r.name), ['emit_source_quality']);
    assert.match(requests.find(r => r.name === 'emit_source_quality').body, /identified by researcher/);
    await button(reader, 'References');
    assert.match(requests.find(r => r.name === 'emit_source_quality').body, /Selected words in the article under audit: "Three stations/);
    await readerDialog.getByText(report, { exact: true }).waitFor();
    await readerDialog.getByText(evidence, { exact: true }).first().waitFor();
    await readerDialog.getByText(quote, { exact: true }).waitFor();
    await button(readerDialog, 'Change');
    const origin = readerDialog.getByRole('combobox', { name: 'Find a citing capture' });
    await origin.fill('sampling');
    await origin.press('Enter');
    await readerDialog.getByText('Referenced by (1)').waitFor();
    await button(readerDialog, 'What the new river samples show');
    await button(readerDialog, 'Remove');
    await readerDialog.getByText(/Reference removed/).waitFor();
    assert.equal(await readerDialog.getByText('References (1)').count(), 0);
    console.log('Source identification, backlinks, audit attachment, quote display and removal passed.');
} finally {
    seed.cleanup();
    await close();
}
