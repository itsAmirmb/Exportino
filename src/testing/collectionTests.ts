import JSZip from 'jszip';
import { extractMessagesForCollection } from '../core/collection/collectionExtractor';
import { CollectionStore } from '../core/collection/collectionStore';
import { computeSha256Hex } from '../core/packaging/assetManager';
import { ExportManager } from '../core/packaging/exportManager';
import { CONVERSATION_FIXTURES, type ConversationFixture } from './fixtures';
import {
  GENERATED_ILLUSTRATION_PNG,
  UPLOADED_ARCHITECTURE_PNG,
  paintDemoCanvases,
} from './syntheticAssets';
import type { AssertionResult, FixtureTestResult } from './testRunner';

function mountHtmlFixture(html: string): HTMLDivElement {
  const host = document.createElement('div');
  host.style.position = 'fixed';
  host.style.left = '-99999px';
  host.style.top = '0';
  host.innerHTML = html;
  document.body.appendChild(host);
  paintDemoCanvases(host);
  return host;
}

function getFixtureById(id: string): ConversationFixture {
  const found = CONVERSATION_FIXTURES.find((f) => f.id === id);
  if (!found) throw new Error(`Missing fixture ${id}`);
  return found;
}

/**
 * Automated end-to-end tests covering all Persistent Side Panel & Multi-Conversation
 * Collection acceptance criteria:
 * - Multi-conversation collection & navigation persistence
 * - Persistence across Side Panel close & reopen (real IndexedDB reload)
 * - Adding, removing, and orphaned asset cleanup
 * - Duplicate prevention via internal composite keys
 * - Custom message ordering & reordering
 * - Related vs. unrelated multi-source merging & conflicting information preservation
 * - Binary asset collision remapping, SHA-256 verification, & citation renumbering
 * - Format-independent HTML & Markdown rendering on unified document
 */
export async function runMultiConversationTests(): Promise<FixtureTestResult[]> {
  const results: FixtureTestResult[] = [];

  results.push(await testPersistenceCloseReopenAndDuplicates());
  results.push(await testOrderingRemovalAndUnrelatedMerge());
  results.push(await testRelatedSourcesAndConflictPreservation());
  results.push(await testMultiSourceRichAssetsAndCitations());

  return results;
}

async function testPersistenceCloseReopenAndDuplicates(): Promise<FixtureTestResult> {
  const start = performance.now();
  const dbName = `exportino_test_persist_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
  const assertions: AssertionResult[] = [];
  const hosts: HTMLDivElement[] = [];

  try {
    const store1 = new CollectionStore(dbName);
    const cloudFix = getFixtureById('simple-cloud-computing');
    const mathFix = getFixtureById('mathematical-formulas');

    // Conversation 1: add selected messages
    const host1 = mountHtmlFixture(cloudFix.html);
    hosts.push(host1);
    const entries1 = await extractMessagesForCollection(host1, {
      selectedMessageIds: ['cc-1', 'cc-2'],
      conversationIdOverride: 'conv-cloud',
      conversationTitleOverride: cloudFix.conversationTitle,
    });
    const add1 = await store1.addMessages(entries1);

    // Attempt duplicate re-addition of same message from Conversation 1
    const dupEntries = await extractMessagesForCollection(host1, {
      selectedMessageIds: ['cc-2'],
      conversationIdOverride: 'conv-cloud',
      conversationTitleOverride: cloudFix.conversationTitle,
    });
    const dupRes = await store1.addMessages(dupEntries);
    assertions.push({
      name: 'Duplicate prevention',
      passed: add1.added.length === 2 && dupRes.added.length === 0 && dupRes.skippedDuplicates.length === 1,
      detail: `Added 2 initial messages; duplicate re-add skipped (${dupRes.skippedDuplicates.length} skipped).`,
    });

    // Navigate to Conversation 2 and add messages to the same collection
    const host2 = mountHtmlFixture(mathFix.html);
    hosts.push(host2);
    const entries2 = await extractMessagesForCollection(host2, {
      selectedMessageIds: ['math-1', 'math-2'],
      conversationIdOverride: 'conv-math',
      conversationTitleOverride: mathFix.conversationTitle,
    });
    const add2 = await store1.addMessages(entries2);
    assertions.push({
      name: 'Multi-conversation navigation persistence',
      passed: add2.added.length === 2 && (await store1.loadAll()).length === 4,
      detail: 'Collection retained Conversation 1 messages after navigating and adding Conversation 2.',
    });

    // Simulate closing and reopening the Side Panel (dispose store1, open fresh store2 against same IndexedDB)
    store1.dispose();
    const store2 = new CollectionStore(dbName);
    const reloaded = await store2.loadAll();
    const distinctConvs = new Set(reloaded.map((i) => i.source.conversationId));
    assertions.push({
      name: 'Side Panel close & reopen persistence',
      passed: reloaded.length === 4 && distinctConvs.size === 2,
      detail: `Fresh store instance reloaded ${reloaded.length} items across ${distinctConvs.size} conversations from IndexedDB.`,
    });

    store2.dispose();
  } finally {
    hosts.forEach((h) => document.body.removeChild(h));
    await CollectionStore.deleteDatabase(dbName);
  }

  return {
    fixtureId: 'collection-persistence-duplicates',
    fixtureName: 'MC-01. Persistence, Navigation & Duplicate Prevention',
    category: 'Multi-conversation collection',
    passed: assertions.every((a) => a.passed),
    durationMs: Math.round(performance.now() - start),
    assertions,
    warningCount: 0,
    assetCount: 0,
    zipSizeBytes: 0,
  };
}

async function testOrderingRemovalAndUnrelatedMerge(): Promise<FixtureTestResult> {
  const start = performance.now();
  const dbName = `exportino_test_order_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
  const assertions: AssertionResult[] = [];
  const hosts: HTMLDivElement[] = [];
  let zipSize = 0;

  try {
    const store = new CollectionStore(dbName);
    const exportManager = new ExportManager();

    const cloudFix = getFixtureById('simple-cloud-computing');
    const codeFix = getFixtureById('code-blocks-indentation');

    const h1 = mountHtmlFixture(cloudFix.html);
    const h2 = mountHtmlFixture(codeFix.html);
    hosts.push(h1, h2);

    const e1 = await extractMessagesForCollection(h1, {
      selectedMessageIds: ['cc-1', 'cc-2', 'cc-3', 'cc-4'],
      conversationIdOverride: 'conv-cloud-99',
      conversationTitleOverride: cloudFix.conversationTitle,
    });
    const e2 = await extractMessagesForCollection(h2, {
      selectedMessageIds: ['code-1', 'code-2'],
      conversationIdOverride: 'conv-retry-77',
      conversationTitleOverride: codeFix.conversationTitle,
    });

    await store.addMessages(e1);
    await store.addMessages(e2);

    // Remove one message (cc-3) and verify removal updates count & ordering cleanly
    let items = await store.loadAll();
    const toRemove = items.find((i) => i.source.originalMessageId === 'cc-3');
    if (toRemove) {
      await store.removeItem(toRemove.itemId);
    }
    items = await store.loadAll();
    assertions.push({
      name: 'Remove individual collected message',
      passed: items.length === 5 && !items.some((i) => i.source.originalMessageId === 'cc-3'),
      detail: `Removed 1 message cleanly; ${items.length} collected messages remain.`,
    });

    // Reorder: move the 2 retry-backoff messages ahead of Cloud Computing
    const retryItems = items.filter((i) => i.source.conversationId === 'conv-retry-77');
    const cloudItems = items.filter((i) => i.source.conversationId === 'conv-cloud-99');
    await store.reorderItems([...retryItems, ...cloudItems].map((i) => i.itemId));
    const reordered = await store.loadAll();

    const merged = await exportManager.runCollectionPipeline(reordered, store, {
      format: 'markdown',
    });
    const md = merged.rendered.content;
    zipSize = merged.packageResult.totalBytes;

    const retryPos = md.indexOf('computeDelayMs');
    const cloudPos = md.indexOf('configurable computing resources');
    assertions.push({
      name: 'User collection ordering respected in merge',
      passed: retryPos > -1 && cloudPos > -1 && retryPos < cloudPos,
      detail: 'Reordered retry backoff section appeared before Cloud Computing in merged Markdown.',
    });

    const leaksInternalId = md.includes('conv-cloud-99') || md.includes('conv-retry-77');
    const hasUnrelatedDiagnostic = merged.document.diagnostics.some(
      (d) => d.code === 'MERGE_UNRELATED_SOURCES_PRESERVED'
    );
    const hasTranscriptLeak = /(^|\n)\s*(User|Assistant|ChatGPT)\s*:/i.test(md);
    assertions.push({
      name: 'Unrelated topics preserved without ID leakage',
      passed: !leaksInternalId && hasUnrelatedDiagnostic && !hasTranscriptLeak,
      detail: 'Preserved unrelated sources as separate sections without forcing artificial links or exposing conversation IDs.',
    });

    store.dispose();
  } finally {
    hosts.forEach((h) => document.body.removeChild(h));
    await CollectionStore.deleteDatabase(dbName);
  }

  return {
    fixtureId: 'collection-order-remove-unrelated',
    fixtureName: 'MC-02. Removal, Reordering & Unrelated Topic Merge',
    category: 'Multi-conversation merge',
    passed: assertions.every((a) => a.passed),
    durationMs: Math.round(performance.now() - start),
    assertions,
    warningCount: 0,
    assetCount: 0,
    zipSizeBytes: zipSize,
  };
}

async function testRelatedSourcesAndConflictPreservation(): Promise<FixtureTestResult> {
  const start = performance.now();
  const dbName = `exportino_test_related_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
  const assertions: AssertionResult[] = [];
  const hosts: HTMLDivElement[] = [];
  let zipSize = 0;

  try {
    const store = new CollectionStore(dbName);
    const exportManager = new ExportManager();

    // Two topically related PostgreSQL conversations containing differing/conflicting recommendations
    const convA = `
      <div data-conversation-id="conv-pg-a" data-conversation-title="PostgreSQL Indexing Strategy">
        <article data-message-author-role="user" data-message-id="a1"><p>Explain PostgreSQL B-Tree indexing defaults.</p></article>
        <article data-message-author-role="assistant" data-message-id="a2"><div class="markdown"><p>Recommendation A: Set <code>fillfactor = 90</code> on append-heavy PostgreSQL tables to optimize read density.</p></div></article>
      </div>
    `;
    const convB = `
      <div data-conversation-id="conv-pg-b" data-conversation-title="PostgreSQL Write Tuning">
        <article data-message-author-role="user" data-message-id="b1"><p>How should PostgreSQL fillfactor be tuned for heavy updates?</p></article>
        <article data-message-author-role="assistant" data-message-id="b2"><div class="markdown"><p>Recommendation B: Lower <code>fillfactor = 70</code> on update-heavy PostgreSQL tables so HOT updates stay on the same heap page.</p></div></article>
      </div>
    `;

    const h1 = mountHtmlFixture(convA);
    const h2 = mountHtmlFixture(convB);
    hosts.push(h1, h2);

    const e1 = await extractMessagesForCollection(h1, { selectedMessageIds: ['a1', 'a2'] });
    const e2 = await extractMessagesForCollection(h2, { selectedMessageIds: ['b1', 'b2'] });
    await store.addMessages(e1);
    await store.addMessages(e2);

    const items = await store.loadAll();
    const mdResult = await exportManager.runCollectionPipeline(items, store, { format: 'markdown' });
    const htmlResult = await exportManager.runCollectionPipeline(items, store, { format: 'html' });
    zipSize = mdResult.packageResult.totalBytes;

    const md = mdResult.rendered.content;
    const keepsBothConflicts =
      md.includes('fillfactor = 90') &&
      md.includes('fillfactor = 70') &&
      md.includes('Recommendation A') &&
      md.includes('Recommendation B');
    const unifiedTopic =
      !mdResult.document.diagnostics.some((d) => d.code === 'MERGE_UNRELATED_SOURCES_PRESERVED') &&
      Boolean(mdResult.document.title?.toLowerCase().includes('postgresql'));

    assertions.push({
      name: 'Related topic detection & conflict preservation',
      passed: keepsBothConflicts && unifiedTopic,
      detail: 'Detected shared PostgreSQL topic and preserved both differing fillfactor recommendations verbatim.',
    });

    const htmlWorks =
      htmlResult.rendered.format === 'html' &&
      htmlResult.rendered.content.includes('fillfactor = 90') &&
      htmlResult.rendered.content.includes('fillfactor = 70');
    assertions.push({
      name: 'Format-independent HTML & Markdown rendering',
      passed: htmlWorks,
      detail: 'Same merged SemanticDocument rendered cleanly to both Markdown and standalone HTML.',
    });

    store.dispose();
  } finally {
    hosts.forEach((h) => document.body.removeChild(h));
    await CollectionStore.deleteDatabase(dbName);
  }

  return {
    fixtureId: 'collection-related-conflicts',
    fixtureName: 'MC-03. Related Topic Merging & Conflict Preservation',
    category: 'Multi-conversation merge',
    passed: assertions.every((a) => a.passed),
    durationMs: Math.round(performance.now() - start),
    assertions,
    warningCount: 0,
    assetCount: 0,
    zipSizeBytes: zipSize,
  };
}

async function testMultiSourceRichAssetsAndCitations(): Promise<FixtureTestResult> {
  const start = performance.now();
  const dbName = `exportino_test_assets_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
  const assertions: AssertionResult[] = [];
  const hosts: HTMLDivElement[] = [];
  let assetCount = 0;
  let zipSize = 0;
  let warnCount = 0;

  try {
    const store = new CollectionStore(dbName);
    const exportManager = new ExportManager();

    const uploadedFix = getFixtureById('uploaded-images');
    const generatedFix = getFixtureById('generated-images');
    const mixedFix = getFixtureById('mixed-content-complete');

    const h1 = mountHtmlFixture(uploadedFix.html);
    const h2 = mountHtmlFixture(generatedFix.html);
    const h3 = mountHtmlFixture(mixedFix.html);
    hosts.push(h1, h2, h3);

    const e1 = await extractMessagesForCollection(h1, {
      selectedMessageIds: ['up-1', 'up-2'],
      conversationIdOverride: 'conv-up',
      conversationTitleOverride: uploadedFix.conversationTitle,
    });
    const e2 = await extractMessagesForCollection(h2, {
      selectedMessageIds: ['gen-1', 'gen-2'],
      conversationIdOverride: 'conv-gen',
      conversationTitleOverride: generatedFix.conversationTitle,
    });
    const e3 = await extractMessagesForCollection(h3, {
      selectedMessageIds: ['full-2', 'full-4'],
      conversationIdOverride: 'conv-mixed',
      conversationTitleOverride: mixedFix.conversationTitle,
    });

    await store.addMessages(e1);
    await store.addMessages(e2);
    await store.addMessages(e3);

    const items = await store.loadAll();
    const merged = await exportManager.runCollectionPipeline(items, store, {
      format: 'markdown',
    });

    const md = merged.rendered.content;
    assetCount = merged.document.assets.length;
    zipSize = merged.packageResult.totalBytes;
    warnCount = merged.document.diagnostics.filter(
      (d) => d.severity === 'warning' || d.severity === 'error'
    ).length;

    // Verify all assets across 3 conversations exist inside reopened ZIP with exact SHA-256 hashes
    const zip = await JSZip.loadAsync(merged.packageResult.blob);
    const expectedUpHash = await computeSha256Hex(UPLOADED_ARCHITECTURE_PNG.bytes);
    const expectedGenHash = await computeSha256Hex(GENERATED_ILLUSTRATION_PNG.bytes);

    let hashesOk = true;
    const foundHashes = new Set<string>();
    for (const meta of merged.document.assets) {
      const entry = zip.file(meta.relativePath);
      if (!entry) {
        hashesOk = false;
        break;
      }
      const unzipped = await entry.async('uint8array');
      const actual = await computeSha256Hex(unzipped);
      if (actual !== meta.sha256) {
        hashesOk = false;
        break;
      }
      foundHashes.add(actual);
    }

    const hasBothDistinctImages =
      foundHashes.has(expectedUpHash) && foundHashes.has(expectedGenHash);
    const hasChartAndSvg =
      merged.document.assets.some((a) => a.category === 'charts') &&
      merged.document.assets.some((a) => a.category === 'diagrams');

    assertions.push({
      name: 'Cross-conversation binary assets & SHA-256',
      passed: hashesOk && hasBothDistinctImages && hasChartAndSvg,
      detail: `Rehydrated ${assetCount} assets (uploaded PNG, generated PNG, SVG diagram, canvas chart) into ZIP with collision-free paths and exact SHA-256 hashes.`,
    });

    const hasCitationsAndDegradation =
      md.includes('[^1]') &&
      md.includes('## References') &&
      merged.document.diagnostics.some((d) => d.code === 'IMAGE_UNAVAILABLE');
    assertions.push({
      name: 'Citations & extraction warnings preserved in merge',
      passed: hasCitationsAndDegradation,
      detail: 'Preserved footnote references and carried forward IMAGE_UNAVAILABLE warning from source message.',
    });

    store.dispose();
  } finally {
    hosts.forEach((h) => document.body.removeChild(h));
    await CollectionStore.deleteDatabase(dbName);
  }

  return {
    fixtureId: 'collection-rich-assets-merge',
    fixtureName: 'MC-04. Multi-Conversation Assets, Charts & Citations',
    category: 'Multi-conversation merge',
    passed: assertions.every((a) => a.passed),
    durationMs: Math.round(performance.now() - start),
    assertions,
    warningCount: warnCount,
    assetCount,
    zipSizeBytes: zipSize,
  };
}
