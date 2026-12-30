// Smoke-only seed harness. Bundled by esbuild into dist/ (gitignored) so
// bare npm specifiers resolve exactly as they do in the real bundles, then
// injected into the portal page as a same-origin script.
import { planEntityRecords } from '../../src/shared/entity-publication.js';
import { signLocalEvent } from '../../src/shared/local-signer.js';
import { EntityModel } from '../../src/shared/entity-model.js';
import { ClaimModel } from '../../src/shared/claim-model.js';
import { saveArticle, listArticles } from '../../src/shared/archive-cache.js';
import { recordArticleExtraction, partitionAssertions } from '../../src/shared/map-artifacts.js';
import { getArticleExtraction } from '../../src/shared/audit/audit-cache.js';
import { Storage } from '../../src/shared/storage.js';
import { EventBuilder } from '../../src/shared/event-builder.js';
import {
    buildExtractionAnalysisEvent, publishableAnalysis, parseExtractionAnalysisEvent,
    claimCoordIndex, EXTRACTION_ANALYSIS_KIND
} from '../../src/shared/extraction-publish.js';
import { buildEntityRecordEvent } from '../../src/shared/identity-builders.js';
import { saveRecords } from '../../src/portal/portal-cache.js';

window.__xr = {
    EntityModel, ClaimModel, planEntityRecords, signLocalEvent, saveArticle, listArticles, recordArticleExtraction,
    partitionAssertions, getArticleExtraction, Storage, EventBuilder,
    buildExtractionAnalysisEvent, publishableAnalysis, parseExtractionAnalysisEvent,
    claimCoordIndex, EXTRACTION_ANALYSIS_KIND, buildEntityRecordEvent, saveRecords
};
window.__xrReady = true;
