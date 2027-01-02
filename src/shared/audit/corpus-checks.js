// Only comparisons with quotations located on the correct sides can
// survive the model call. The model still owns the interpretation.
import { createGroundingIndex } from '../quote-grounding.js';

export function groundSourceChecks(findings, markdown, entries = []) {
    if (!findings || typeof findings !== 'object') return;
    const checks = Array.isArray(findings.corpus_source_checks) ? findings.corpus_source_checks : [];
    if (!entries.length && !checks.length) return;
    const article = createGroundingIndex(markdown);
    const sources = new Map(entries.filter(e => e?.excerpt).map(e => [e.member_url, {
        entry: e, index: createGroundingIndex(e.excerpt)
    }]));
    const checked = new Set();
    const kept = [];
    for (const check of checks) {
        const source = sources.get(check?.member_url);
        if (!source || typeof check.evidence_quote !== 'string') continue;
        const evidence = article.locate(check.evidence_quote).exact;
        if (!evidence) continue;
        const quote = typeof check.source_quote === 'string' && source.index.locate(check.source_quote).exact;
        if (check.characterization !== 'cannot_determine' && !quote) continue;
        kept.push({
            cited_as: check.cited_as, member_url: source.entry.member_url,
            characterization: check.characterization,
            ...(typeof check.note === 'string' && { note: check.note }),
            evidence_quote: evidence, source_quote: quote || null,
            matched_by: source.entry.match,
            ...(/^[0-9a-f]{64}$/.test(source.entry.member_hash) && { member_hash: source.entry.member_hash })
        });
        checked.add(source.entry.member_url);
    }
    findings.corpus_source_checks = kept;
    const caveats = Array.isArray(findings.auditor_caveats) ? findings.auditor_caveats : [];
    if (kept.length < checks.length) {
        caveats.push('A source comparison was excluded because its URL or quotations could not be matched to the supplied texts.');
    }
    for (const url of sources.keys()) {
        if (!checked.has(url)) caveats.push('No grounded comparison for ' + url);
    }
    findings.auditor_caveats = caveats;
}
