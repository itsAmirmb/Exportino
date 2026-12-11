import JSZip from 'jszip';
import { extractMessagesForCollection } from '../core/collection/collectionExtractor';
import { CollectionStore } from '../core/collection/collectionStore';
import { ConversationHydrator } from '../core/dom/conversationHydrator';
import { ChatGptDomAdapter } from '../core/dom/domAdapter';
import { MessageDetector } from '../core/dom/messageDetector';
import { ContentExtractionEngine } from '../core/extraction/extractionEngine';
import { AssetManager, computeSha256Hex } from '../core/packaging/assetManager';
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
 * Collection acceptance criteria plus modern ChatGPT DOM structure detection.
 */
export async function runMultiConversationTests(): Promise<FixtureTestResult[]> {
  const results: FixtureTestResult[] = [];

  results.push(await testModernChatGptDomDetection());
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

async function testModernChatGptDomDetection(): Promise<FixtureTestResult> {
  const start = performance.now();
  const assertions: AssertionResult[] = [];
  const hosts: HTMLDivElement[] = [];
  let zipSize = 0;

  try {
    const detector = new MessageDetector();
    const exportManager = new ExportManager();

    // Variant A: Modern ChatGPT <section data-turn="user|assistant" data-turn-id="...">
    // WITHOUT data-message-author-role or data-message-id, WITH hidden speaker headings
    const modernSectionDom = `
      <main data-conversation-title="Modern DOM Structure">
        <section data-testid="conversation-turn-1" data-turn="user" data-turn-id="turn-u-1">
          <h5 class="sr-only">You said:</h5>
          <div class="whitespace-pre-wrap">Explain zero-copy networking.</div>
          <div role="toolbar"><button data-testid="copy-turn-action-button">Copy</button></div>
        </section>
        <section data-testid="conversation-turn-2" data-turn="assistant" data-turn-id="turn-a-1">
          <h6 class="sr-only">ChatGPT said:</h6>
          <div class="markdown prose">
            <p>Zero-copy networking transfers packet buffers directly between kernel space and network interface cards without redundant CPU memory copies.</p>
          </div>
          <div role="toolbar"><button data-testid="good-response-turn-action-button">Good</button></div>
        </section>
      </main>
    `;
    const h1 = mountHtmlFixture(modernSectionDom);
    hosts.push(h1);
    const detectedModern = detector.detectMessages(h1);
    const modernIdsUnique = new Set(detectedModern.map((m) => m.id).filter(Boolean)).size === 2;
    const modernRolesCorrect =
      detectedModern.length === 2 &&
      detectedModern[0].role === 'user' &&
      detectedModern[1].role === 'assistant';
    const noSpeakerLabelsInPreview =
      !detectedModern[0]?.previewText.includes('You said:') &&
      !detectedModern[1]?.previewText.includes('ChatGPT said:');

    assertions.push({
      name: 'Modern <section data-turn> detection & stable IDs',
      passed: modernRolesCorrect && modernIdsUnique && noSpeakerLabelsInPreview,
      detail: `Detected ${detectedModern.length} messages (${detectedModern.map((m) => `${m.role}:${m.id}`).join(', ')}) with speaker chrome stripped.`,
    });

    const modernExport = await exportManager.runPipeline(h1, {
      selectedMessageIds: detectedModern.map((m) => m.id),
      format: 'markdown',
    });
    zipSize = modernExport.packageResult.totalBytes;
    const mdClean =
      modernExport.rendered.content.includes('Zero-copy networking') &&
      !modernExport.rendered.content.includes('You said:') &&
      !modernExport.rendered.content.includes('ChatGPT said:');
    assertions.push({
      name: 'Extraction & export from modern <section data-turn> DOM',
      passed: mdClean,
      detail: 'Extracted and rendered standalone Markdown cleanly from modern ChatGPT turn markup.',
    });

    // Variant B: <section data-testid="conversation-turn-*"> WITHOUT data-turn OR data-message-id
    // (Tests fallback ID generation fixing empty el.id bug + sr-only speaker role inference)
    const fallbackTurnDom = `
      <main>
        <section data-testid="conversation-turn-1">
          <h5>You said:</h5>
          <div class="whitespace-pre-wrap">What is eBPF?</div>
        </section>
        <section data-testid="conversation-turn-2">
          <h6>ChatGPT said:</h6>
          <div class="markdown"><p>eBPF executes sandboxed bytecode inside the Linux kernel for observability and packet filtering.</p></div>
        </section>
      </main>
    `;
    const h2 = mountHtmlFixture(fallbackTurnDom);
    hosts.push(h2);
    const detectedFallback = detector.detectMessages(h2);
    const fallbackOk =
      detectedFallback.length === 2 &&
      detectedFallback[0].role === 'user' &&
      detectedFallback[1].role === 'assistant' &&
      detectedFallback.every((m) => m.id.length > 0) &&
      detectedFallback[0].id !== detectedFallback[1].id;

    assertions.push({
      name: 'Fallback conversation-turn detection (no data-message-id)',
      passed: fallbackOk,
      detail: `Detected ${detectedFallback.length} turns with unique non-empty IDs (${detectedFallback.map((m) => m.id).join(', ')}).`,
    });

    // Variant C: Nested turn wrapper containing inner [data-message-author-role] (no duplicate detection)
    const nestedDom = `
      <main>
        <article data-testid="conversation-turn-1" data-turn="user">
          <div data-message-author-role="user" data-message-id="nested-u1">
            <div class="whitespace-pre-wrap">First message</div>
          </div>
        </article>
        <article data-testid="conversation-turn-2" data-turn="assistant">
          <div data-message-author-role="assistant" data-message-id="nested-a1">
            <div class="markdown"><p>Second message</p></div>
          </div>
        </article>
      </main>
    `;
    const h3 = mountHtmlFixture(nestedDom);
    hosts.push(h3);
    const detectedNested = detector.detectMessages(h3);
    const nestedOk =
      detectedNested.length === 2 &&
      detectedNested[0].id === 'nested-u1' &&
      detectedNested[1].id === 'nested-a1';
    assertions.push({
      name: 'Nested wrapper deduplication & DOM order',
      passed: nestedOk,
      detail: `Detected exact count (${detectedNested.length}) without duplicating outer turn wrappers.`,
    });

    // Variant D: Attribute-less plain <div> layout (Strategy 5: content-anchored discovery)
    // Includes a code block with .whitespace-pre-wrap inside .markdown AND a prompt composer form
    const divOnlyDom = `
      <main>
        <div class="thread-stream">
          <div class="turn-row">
            <div class="rounded-3xl"><div class="whitespace-pre-wrap">How do I check open ports on Linux?</div></div>
          </div>
          <div class="turn-row">
            <div class="markdown prose">
              <p>Use <code>ss -tulnp</code> to list listening sockets:</p>
              <pre><code class="language-bash whitespace-pre-wrap">ss -tulnp</code></pre>
            </div>
          </div>
        </div>
        <form>
          <div id="prompt-textarea" contenteditable="true" class="whitespace-pre-wrap">Draft prompt text</div>
          <button data-testid="send-button">Send</button>
        </form>
      </main>
    `;
    const h4 = mountHtmlFixture(divOnlyDom);
    hosts.push(h4);
    const detectedDivOnly = detector.detectMessages(h4);
    const divOnlyOk =
      detectedDivOnly.length === 2 &&
      detectedDivOnly[0].role === 'user' &&
      detectedDivOnly[1].role === 'assistant' &&
      detectedDivOnly[0].previewText.includes('open ports') &&
      detectedDivOnly[1].previewText.includes('ss -tulnp');
    assertions.push({
      name: 'Attribute-less <div> thread discovery (ignores code blocks & composer)',
      passed: divOnlyOk,
      detail: `Detected ${detectedDivOnly.length} turns (${detectedDivOnly.map((m) => m.role).join(' -> ')}) from plain <div> markup.`,
    });

    // Variant E: Canvas / Split-View layout where <main> holds an empty editor and chat sits in <aside>
    const splitViewDom = `
      <div class="workspace-shell">
        <main class="canvas-pane"></main>
        <aside class="chat-pane">
          <div data-message-author-role="user" data-message-id="canvas-u1">
            <div class="whitespace-pre-wrap">Refactor this function to be pure.</div>
          </div>
          <div data-message-author-role="assistant" data-message-id="canvas-a1">
            <div class="markdown"><p>I removed the external mutation and returned a new object.</p></div>
          </div>
        </aside>
      </div>
    `;
    const h5 = mountHtmlFixture(splitViewDom);
    hosts.push(h5);
    const detectedSplit = detector.detectMessages(h5);
    const splitOk =
      detectedSplit.length === 2 &&
      detectedSplit[0].id === 'canvas-u1' &&
      detectedSplit[1].id === 'canvas-a1';
    assertions.push({
      name: 'Split-view / Canvas <aside> fallback when <main> is empty',
      passed: splitOk,
      detail: `Detected ${detectedSplit.length} messages across split-view pane.`,
    });

    // Variant F: Open Shadow DOM host containing ChatGPT turns
    const h6 = mountHtmlFixture('<div class="shadow-host"></div>');
    hosts.push(h6);
    const shadowHost = h6.querySelector('.shadow-host') as HTMLElement;
    const shadow = shadowHost.attachShadow({ mode: 'open' });
    shadow.innerHTML = `
      <div data-turn="user" data-turn-id="sh-1"><div class="whitespace-pre-wrap">Shadow prompt</div></div>
      <div data-turn="assistant" data-turn-id="sh-2"><div class="markdown"><p>Shadow answer</p></div></div>
    `;
    const detectedShadow = detector.detectMessages(h6);
    const shadowOk =
      detectedShadow.length === 2 &&
      detectedShadow[0].role === 'user' &&
      detectedShadow[1].role === 'assistant';
    assertions.push({
      name: 'Open Shadow DOM deep traversal',
      passed: shadowOk,
      detail: `Detected ${detectedShadow.length} messages inside open shadowRoot.`,
    });

    // Variant G: Tailwind v4 `[--user-message-width:70%]` & `max-w-(--user-message-width)` on BOTH
    // user and assistant turns (must NOT misclassify assistant turns as user prompts!)
    const tailwindRoleCollisionDom = `
      <main>
        <article data-testid="conversation-turn-1" class="mx-auto [--user-message-width:70%] max-w-(--user-message-width)">
          <div data-message-id="tw-u1" class="user-message-bubble-color"><div class="whitespace-pre-wrap">Explain Raft consensus.</div></div>
        </article>
        <article data-testid="conversation-turn-2" class="mx-auto [--user-message-width:70%] max-w-(--user-message-width)">
          <div data-message-id="tw-a1">
            <div class="markdown prose"><p>Raft achieves consensus via leader election, log replication, and safety invariants.</p></div>
            <div role="toolbar"><button data-testid="good-response-turn-action-button">Good</button></div>
          </div>
        </article>
      </main>
    `;
    const h7 = mountHtmlFixture(tailwindRoleCollisionDom);
    hosts.push(h7);
    const detectedTailwind = detector.detectMessages(h7);
    const tailwindRoleOk =
      detectedTailwind.length === 2 &&
      detectedTailwind[0].role === 'user' &&
      detectedTailwind[1].role === 'assistant';
    assertions.push({
      name: 'Accurate assistant role despite Tailwind [--user-message-width] class',
      passed: tailwindRoleOk,
      detail: `Classified roles accurately (${detectedTailwind.map((m) => m.role).join(' -> ')}).`,
    });

    // Variant H: <picture>, linked <a><img></a> images, and HTML-error-page rejection
    const wrappedImagesDom = `
      <main>
        <div data-message-author-role="assistant" data-message-id="img-wrap-1">
          <div class="markdown">
            <p>Reference visuals:</p>
            <picture>
              <source srcset="${GENERATED_ILLUSTRATION_PNG} 2x" />
              <img src="${GENERATED_ILLUSTRATION_PNG}" alt="Architecture Diagram" />
            </picture>
            <a href="https://example.org/docs">
              <img src="${UPLOADED_ARCHITECTURE_PNG}" alt="Linked External Chart" />
            </a>
            <img src="https://blocked.example.test/photo.png" alt="Blocked Hotlink Image" />
          </div>
        </div>
      </main>
    `;
    const h8 = mountHtmlFixture(wrappedImagesDom);
    hosts.push(h8);
    const htmlRejectFetcher = async (url: string) => {
      if (url.includes('blocked.example.test')) {
        return {
          bytes: new TextEncoder().encode('<!DOCTYPE html><html><body>403 Forbidden</body></html>'),
          mimeType: 'text/html',
        };
      }
      return new AssetManager().fetchBinary(url);
    };
    const imgEngine = new ContentExtractionEngine();
    const imgExtract = await imgEngine.extract(h8, {
      selectedMessageIds: ['img-wrap-1'],
      assetManager: new AssetManager(htmlRejectFetcher),
    });
    const extractedImages = imgExtract.messages[0]?.blocks.filter((b) => b.type === 'image') ?? [];
    const preservedImgCount = extractedImages.filter((b) => b.status === 'preserved').length;
    const unavailableImgCount = extractedImages.filter((b) => b.status === 'unavailable').length;
    const hasUnavailableDiag = imgExtract.diagnostics
      .getAll()
      .some((d) => d.code === 'IMAGE_UNAVAILABLE');
    assertions.push({
      name: '<picture> & <a><img></a> extraction plus HTML-error rejection',
      passed: preservedImgCount === 2 && unavailableImgCount === 1 && hasUnavailableDiag,
      detail: `Preserved ${preservedImgCount} wrapped images and reported ${unavailableImgCount} genuine HTML-blocked failure.`,
    });

    // Variant I: Virtualized multi-turn conversation (turns unmount/mount across scroll positions)
    const h9 = mountHtmlFixture('<main><div class="virtual-list"></div></main>');
    hosts.push(h9);
    const vList = h9.querySelector('.virtual-list') as HTMLElement;
    const hydrator = new ConversationHydrator(new ChatGptDomAdapter(), new MessageDetector());
    const convKey = 'conv-virtual-test::/c/virtual-test';

    // Window 1 (bottom of long chat): only turns 5 & 6 are mounted initially
    vList.innerHTML = `
      <article data-testid="conversation-turn-5" data-turn="user" data-turn-id="v-5"><div class="whitespace-pre-wrap">Third prompt</div></article>
      <article data-testid="conversation-turn-6" data-turn="assistant" data-turn-id="v-6"><div class="markdown"><p>Third answer</p></div></article>
    `;
    const firstWindow = hydrator.harvestCurrentDom(h9, convKey);
    const detectedVirtualGap = hydrator.needsHydrationSweep(h9, convKey);

    // Window 2 (scrolled to top): turns 5 & 6 unmount while turns 1..4 mount
    vList.innerHTML = `
      <article data-testid="conversation-turn-1" data-turn="user" data-turn-id="v-1"><div class="whitespace-pre-wrap">First prompt</div></article>
      <article data-testid="conversation-turn-2" data-turn="assistant" data-turn-id="v-2"><div class="markdown"><p>First answer</p></div></article>
      <article data-testid="conversation-turn-3" data-turn="user" data-turn-id="v-3"><div class="whitespace-pre-wrap">Second prompt</div></article>
      <article data-testid="conversation-turn-4" data-turn="assistant" data-turn-id="v-4"><div class="markdown"><p>Second answer</p></div></article>
    `;
    const combinedWindow = hydrator.harvestCurrentDom(h9, convKey);
    const resolvedAll = hydrator.resolveAdaptedNodes(h9, convKey);
    const vExtract = await new ContentExtractionEngine().extract(h9, {
      selectedMessageIds: ['v-1', 'v-2', 'v-3', 'v-4', 'v-5', 'v-6', 'nonexistent-id'],
      preResolvedNodes: resolvedAll,
    });
    const orderAndRolesCorrect =
      firstWindow.length === 2 &&
      detectedVirtualGap &&
      combinedWindow.length === 6 &&
      vExtract.messages.length === 6 &&
      vExtract.messages.map((m) => m.id).join(',') === 'v-1,v-2,v-3,v-4,v-5,v-6' &&
      vExtract.messages.map((m) => m.role).join(',') === 'user,assistant,user,assistant,user,assistant';
    const reportedMissingExplicitly = vExtract.diagnostics
      .getAll()
      .some((d) => d.code === 'MESSAGE_MISSING_FROM_DOM' && d.messageId === 'nonexistent-id');
    assertions.push({
      name: 'Virtualized long conversation caching, canonical order & explicit missing diagnostic',
      passed: orderAndRolesCorrect && reportedMissingExplicitly,
      detail: `Retained all ${vExtract.messages.length} turns across virtualized windows in canonical order and flagged missing ID explicitly.`,
    });
  } finally {
    hosts.forEach((h) => document.body.removeChild(h));
  }

  return {
    fixtureId: 'modern-chatgpt-dom-detection',
    fixtureName: 'MC-00. Modern ChatGPT DOM & Fallback Detection',
    category: 'DOM detection',
    passed: assertions.every((a) => a.passed),
    durationMs: Math.round(performance.now() - start),
    assertions,
    warningCount: 0,
    assetCount: 0,
    zipSizeBytes: zipSize,
  };
}

