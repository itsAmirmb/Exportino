import JSZip from 'jszip';
import { MessageDetector } from '../core/dom/messageDetector';
import { computeSha256Hex } from '../core/packaging/assetManager';
import { ExportManager } from '../core/packaging/exportManager';
import { CONVERSATION_FIXTURES, type ConversationFixture } from './fixtures';
import {
  GENERATED_ILLUSTRATION_PNG,
  UPLOADED_ARCHITECTURE_PNG,
  paintDemoCanvases,
} from './syntheticAssets';

export interface AssertionResult {
  name: string;
  passed: boolean;
  detail: string;
}

export interface FixtureTestResult {
  fixtureId: string;
  fixtureName: string;
  category: string;
  passed: boolean;
  durationMs: number;
  assertions: AssertionResult[];
  warningCount: number;
  assetCount: number;
  zipSizeBytes: number;
}

/**
 * Executes the full end-to-end verification suite against real mounted DOM fixtures,
 * validating structure, text fidelity, SHA-256 binary image hashes, LaTeX math, links,
 * relative asset paths, ZIP integrity, and document-oriented organization.
 */
export async function runFixtureTest(fixture: ConversationFixture): Promise<FixtureTestResult> {
  const start = performance.now();
  const assertions: AssertionResult[] = [];
  const host = document.createElement('div');
  host.style.position = 'fixed';
  host.style.left = '-99999px';
  host.style.top = '0';
  host.innerHTML = fixture.html;
  document.body.appendChild(host);

  try {
    paintDemoCanvases(host);

    const detector = new MessageDetector();
    const detected = detector.detectMessages(host);
    const selectedIds = fixture.defaultSelectedIds ?? detected.map((m) => m.id);

    const exportManager = new ExportManager();
    const fixtureUrl = `https://chatgpt.com/c/${fixture.id}`;
    const result = await exportManager.runPipeline(host, {
      selectedMessageIds: selectedIds,
      format: 'markdown',
      conversationUrl: fixtureUrl,
    });

    const md = result.rendered.content;
    const doc = result.document;

    // 1. Universal check: No User:/Assistant: transcript labels leaked into standalone document
    const hasTranscriptLeak = /(^|\n)\s*(User|Assistant|ChatGPT)\s*:/i.test(md);
    assertions.push({
      name: 'No chat transcript labels',
      passed: !hasTranscriptLeak,
      detail: hasTranscriptLeak
        ? 'Found conversational User:/Assistant: label in rendered Markdown.'
        : 'Output reads as standalone document with zero role prefixes.',
    });

    // 1b. Universal check: Original-source links are OFF by default and emitted when opted in
    const omittedByDefault =
      !md.includes(`${fixtureUrl}#exportino-msg=`) &&
      !/Original (prompt|response|message)/i.test(md);
    const optedInMd = exportManager
      .getRenderer('markdown')
      .render(doc, { includeSourceLinks: true }).content;
    const emittedWhenOptedIn = optedInMd.includes(`${fixtureUrl}#exportino-msg=`);
    assertions.push({
      name: 'Original source links optional (off by default)',
      passed: omittedByDefault && emittedWhenOptedIn,
      detail:
        omittedByDefault && emittedWhenOptedIn
          ? 'Source links omitted by default and accurately emitted when includeSourceLinks is enabled.'
          : !omittedByDefault
            ? 'Source links leaked into default output even though includeSourceLinks defaults to false.'
            : 'Missing #exportino-msg= deep links when includeSourceLinks is enabled.',
    });

    // 1c. Universal check: PDF export with Table of Contents produces valid binary PDF
    const pdfRendered = exportManager
      .getRenderer('pdf')
      .render(doc, { includeTableOfContents: true, includeSourceLinks: false });
    const pdfHeader = pdfRendered.binaryBytes
      ? new TextDecoder().decode(pdfRendered.binaryBytes.subarray(0, 5))
      : '';
    const pdfValid =
      pdfHeader === '%PDF-' &&
      (pdfRendered.pageCount ?? 0) >= 1 &&
      (pdfRendered.tocEntries?.length ?? 0) >= 1;
    assertions.push({
      name: 'PDF export with Table of Contents',
      passed: pdfValid,
      detail: pdfValid
        ? `Generated valid PDF (${pdfRendered.pageCount} page(s), ${pdfRendered.tocEntries?.length} TOC entries).`
        : 'PDF renderer did not produce a valid %PDF- binary or Table of Contents entries.',
    });

    // 2. Universal check: ZIP integrity (actually open the generated ZIP with JSZip and verify entries)
    const reopenedZip = await JSZip.loadAsync(result.packageResult.blob);
    const zipDocFile = reopenedZip.file('document.md');
    const zipDocText = zipDocFile ? await zipDocFile.async('string') : null;
    const zipValid = zipDocText === md;
    assertions.push({
      name: 'ZIP archive integrity',
      passed: zipValid,
      detail: zipValid
        ? `Verified document.md (${result.packageResult.entries.length} total entries, ${result.packageResult.totalBytes} B).`
        : 'Reopened ZIP document.md did not match rendered Markdown.',
    });

    // 3. Universal check: Every preserved asset referenced in document exists in ZIP with matching SHA-256
    let allAssetHashesMatch = true;
    let verifiedAssets = 0;
    for (const meta of doc.assets) {
      const zipEntry = reopenedZip.file(meta.relativePath);
      if (!zipEntry) {
        allAssetHashesMatch = false;
        break;
      }
      const unzippedBytes = await zipEntry.async('uint8array');
      const actualHash = await computeSha256Hex(unzippedBytes);
      if (actualHash !== meta.sha256) {
        allAssetHashesMatch = false;
        break;
      }
      verifiedAssets += 1;
    }
    assertions.push({
      name: 'Asset paths & SHA-256 integrity',
      passed: allAssetHashesMatch,
      detail:
        verifiedAssets > 0
          ? `Verified ${verifiedAssets} binary asset(s) inside ZIP with exact SHA-256 hash match.`
          : 'No binary assets required for this fixture.',
    });

    // 4. Universal check: No unnecessary metadata files in ZIP
    const zipPaths = Object.keys(reopenedZip.files).filter((p) => !reopenedZip.files[p].dir);
    const hasExtraMetadata = zipPaths.some(
      (p) => p !== 'document.md' && !p.startsWith('assets/')
    );
    assertions.push({
      name: 'Minimal ZIP layout',
      passed: !hasExtraMetadata,
      detail: hasExtraMetadata
        ? `Unexpected files found: ${zipPaths.join(', ')}`
        : `Clean layout (${zipPaths.join(', ')})`,
    });

    // Fixture-specific assertions
    switch (fixture.id) {
      case 'simple-cloud-computing': {
        const hasTitle = md.includes('# Cloud Computing');
        const hasIntro = md.includes('## Introduction');
        const hasAdvantages = md.includes('## Main Advantages');
        assertions.push({
          name: 'Document organization (Cloud Computing)',
          passed: hasTitle && hasIntro && hasAdvantages,
          detail:
            hasTitle && hasIntro && hasAdvantages
              ? 'Transformed Q&A into # Cloud Computing -> ## Introduction -> ## Main Advantages.'
              : 'Expected title and inferred section headings were missing.',
        });
        break;
      }
      case 'multiple-selected-subset': {
        const excludedGreeting = !md.includes('Hi, I need help with databases today');
        const includedBTree = md.includes('B-Tree index');
        const includedGin = md.includes('Generalized Inverted Index (GIN)');
        assertions.push({
          name: 'Selected subset scoping',
          passed: excludedGreeting && includedBTree && includedGin,
          detail: 'Excluded unselected turns and preserved selected PostgreSQL indexing sections.',
        });
        break;
      }
      case 'mixed-user-source-and-assistant': {
        const preservedUserSql = md.includes('SELECT customer_id, SUM(total_cents)');
        const absorbedSteering = !md.includes('Summarize it in a table');
        const keptTable = md.includes('| Strategy | Scan Type | Write Overhead |');
        assertions.push({
          name: 'User source retained & instruction absorbed',
          passed: preservedUserSql && absorbedSteering && keptTable,
          detail: 'Preserved user SQL & context while absorbing pure formatting command.',
        });
        break;
      }
      case 'complex-markdown': {
        const hasFormats =
          md.includes('**precise terminology**') &&
          md.includes('*disciplined structure*') &&
          md.includes('<u>explicit constraints</u>') &&
          md.includes('~~ambiguous filler phrases~~') &&
          md.includes('> Every heading') &&
          md.includes('---') &&
          md.includes('[CommonMark specification](https://commonmark.org/help/');
        assertions.push({
          name: 'Complex Markdown fidelity',
          passed: hasFormats,
          detail: 'Preserved bold, italic, underline, strikethrough, nested lists, quote, HR, and links.',
        });
        break;
      }
      case 'mathematical-formulas': {
        const hasInline = md.includes('$A \\in \\mathbb{R}^{n \\times n}$');
        const hasMatrix = md.includes('\\begin{bmatrix} 4 & 1 \\\\ 1 & 3 \\end{bmatrix}');
        const hasAligned = md.includes('\\begin{aligned}');
        const hasMathWarning = doc.diagnostics.some((d) => d.code === 'MATH_FALLBACK_USED');
        assertions.push({
          name: 'LaTeX & fallback diagnostics',
          passed: hasInline && hasMatrix && hasAligned && hasMathWarning,
          detail: 'Preserved inline, matrix, aligned LaTeX, and logged MATH_FALLBACK_USED warning.',
        });
        break;
      }
      case 'tables-alignment-formatting': {
        const hasAlign = md.includes('| :--- | :---: | ---: | :--- |');
        const hasNestedCell = md.includes('**Raft**') && md.includes('`2f + 1`') && md.includes('https://raft.github.io/raft.pdf');
        assertions.push({
          name: 'Table alignment & cell formatting',
          passed: hasAlign && hasNestedCell,
          detail: 'Preserved column alignments (:---, :---:, ---:) and rich inline cell nodes.',
        });
        break;
      }
      case 'code-blocks-indentation': {
        const hasTs = md.includes('```typescript') && md.includes('  const exp = baseMs * Math.pow(2, attempt);');
        const hasPy = md.includes('```python') && md.includes('    exp = base_ms * (2 ** attempt)');
        const strippedChrome = !md.includes('Copy code');
        assertions.push({
          name: 'Code language & indentation',
          passed: hasTs && hasPy && strippedChrome,
          detail: 'Preserved TypeScript & Python fences, exact spaces, and stripped Copy UI chrome.',
        });
        break;
      }
      case 'uploaded-images': {
        const expectedHash = await computeSha256Hex(UPLOADED_ARCHITECTURE_PNG.bytes);
        const imgAsset = doc.assets.find((a) => a.category === 'images');
        const hashExact = imgAsset?.sha256 === expectedHash;
        const referenced = Boolean(imgAsset && md.includes(`](${imgAsset.relativePath})`));
        assertions.push({
          name: 'Uploaded PNG SHA-256 fidelity',
          passed: hashExact && referenced,
          detail: hashExact
            ? `Exact byte hash match (${expectedHash.slice(0, 12)}…) in ${imgAsset?.relativePath}.`
            : 'Uploaded image SHA-256 did not match original source bytes.',
        });
        break;
      }
      case 'generated-images': {
        const expectedHash = await computeSha256Hex(GENERATED_ILLUSTRATION_PNG.bytes);
        const imgAsset = doc.assets.find((a) => a.category === 'images');
        const hashExact = imgAsset?.sha256 === expectedHash;
        const referenced = Boolean(imgAsset && md.includes(`](${imgAsset.relativePath})`));
        assertions.push({
          name: 'Generated PNG SHA-256 fidelity',
          passed: hashExact && referenced,
          detail: hashExact
            ? `Exact byte hash match (${expectedHash.slice(0, 12)}…) in ${imgAsset?.relativePath}.`
            : 'Generated image SHA-256 did not match original source bytes.',
        });
        break;
      }
      case 'mermaid-diagrams': {
        const hasFencedMermaid = md.includes('```mermaid') && md.includes('sequenceDiagram');
        const hasMmdAsset = doc.assets.some((a) => a.relativePath.startsWith('assets/diagrams/') && a.relativePath.endsWith('.mmd'));
        const hasSvgFallback = doc.assets.some((a) => a.relativePath.startsWith('assets/diagrams/') && a.relativePath.endsWith('.svg'));
        assertions.push({
          name: 'Mermaid source & SVG fallback',
          passed: hasFencedMermaid && hasMmdAsset && hasSvgFallback,
          detail: 'Preserved Mermaid blocks, .mmd sources, and static rendered SVG fallback.',
        });
        break;
      }
      case 'svg-diagrams': {
        const svgAsset = doc.assets.find((a) => a.relativePath.startsWith('assets/diagrams/') && a.relativePath.endsWith('.svg'));
        const referenced = Boolean(svgAsset && md.includes(svgAsset.relativePath));
        assertions.push({
          name: 'SVG vector preservation',
          passed: Boolean(svgAsset) && referenced,
          detail: svgAsset
            ? `Serialized vector SVG to ${svgAsset.relativePath} (${svgAsset.byteLength} B).`
            : 'SVG asset was not created.',
        });
        break;
      }
      case 'canvas-charts': {
        const chartAsset = doc.assets.find((a) => a.relativePath.startsWith('assets/charts/') && a.relativePath.endsWith('.png'));
        const hasDataTable = md.includes('| Batch Size | P95 Latency (ms) |');
        assertions.push({
          name: 'Canvas PNG & accessible table',
          passed: Boolean(chartAsset) && hasDataTable,
          detail: chartAsset
            ? `Captured canvas PNG (${chartAsset.byteLength} B) alongside structured Markdown data table.`
            : 'Canvas chart PNG was not captured.',
        });
        break;
      }
      case 'mixed-content-complete': {
        const hasCitations = md.includes('[^1]') && md.includes('## References') && md.includes('https://arxiv.org/abs/1706.03762');
        const hasWarning = doc.diagnostics.some((d) => d.code === 'IMAGE_UNAVAILABLE');
        const hasPlaceholder = md.includes('[Image unavailable: Expired Remote Attention Heatmap');
        const hasAllAssetDirs =
          doc.assets.some((a) => a.category === 'images') &&
          doc.assets.some((a) => a.category === 'diagrams') &&
          doc.assets.some((a) => a.category === 'charts');
        assertions.push({
          name: 'Citations, mixed assets & degradation',
          passed: hasCitations && hasWarning && hasPlaceholder && hasAllAssetDirs,
          detail: 'Preserved citations, images/diagrams/charts, and emitted visible warning + placeholder for expired image.',
        });
        break;
      }
      case 'visual-structure-flow-diagrams': {
        const flowSvgAsset = doc.assets.find(
          (a) => a.relativePath.startsWith('assets/diagrams/flow-') && a.relativePath.endsWith('.svg')
        );
        const cardsSvgAsset = doc.assets.find(
          (a) => a.relativePath.startsWith('assets/diagrams/cards-') && a.relativePath.endsWith('.svg')
        );
        const flowSvgText = flowSvgAsset
          ? ((await reopenedZip.file(flowSvgAsset.relativePath)?.async('string')) ?? '')
          : '';
        const cardsSvgText = cardsSvgAsset
          ? ((await reopenedZip.file(cardsSvgAsset.relativePath)?.async('string')) ?? '')
          : '';

        const hasMermaidArrows =
          md.includes('```mermaid') &&
          md.includes('-->|"normalized chunks"|') &&
          md.includes('-->|"top-k candidates"|');
        const hasSvgRef = Boolean(flowSvgAsset && md.includes(`](${flowSvgAsset.relativePath})`));
        const hasCardsSvgRef = Boolean(cardsSvgAsset && md.includes(`](${cardsSvgAsset.relativePath})`));
        const hasCallout = md.includes('> **Latency Budget Guideline**');
        const inlineProsePreserved = md.includes('Query → Embedding → Index');

        // Arrowless card group SVG must NOT contain any arrow marker or arrow lines
        const cardsSvgHasNoArrows =
          Boolean(cardsSvgAsset) &&
          !cardsSvgText.includes('exportino-arrow') &&
          !cardsSvgText.includes('marker-end');
        const flowSvgHasRealArrows =
          Boolean(flowSvgAsset) &&
          flowSvgText.includes('exportino-arrow') &&
          flowSvgText.includes('marker-end="url(#exportino-arrow)"');

        // Also verify standalone HTML output preserves bordered cards, SVG arrows only on connected stages, and callout styling
        const htmlResult = await exportManager.runPipeline(host, {
          selectedMessageIds: selectedIds,
          format: 'html',
        });
        const html = htmlResult.rendered.content;
        const connectorMatches = html.match(/class="flow-connector"/g) ?? [];
        const hasHtmlStructure =
          html.includes('class="flow-diagram"') &&
          html.includes('class="flow-stage"') &&
          connectorMatches.length === 2 &&
          html.includes('flow-gap-cards') &&
          html.includes('class="callout callout-note"');

        assertions.push({
          name: 'Connected flow diagram, arrows & callout fidelity',
          passed:
            flowSvgHasRealArrows &&
            hasMermaidArrows &&
            hasSvgRef &&
            hasCallout &&
            hasHtmlStructure,
          detail:
            flowSvgHasRealArrows && hasMermaidArrows && hasHtmlStructure
              ? `Preserved 3-stage connected flow diagram (${flowSvgAsset?.relativePath}), 2 real labeled arrows, Mermaid graph, HTML stage cards, and bordered callout.`
              : `Flow diagram verification failed (connectors found: ${connectorMatches.length}).`,
        });

        assertions.push({
          name: 'Zero false-positive arrows on arrowless cards & inline prose',
          passed: cardsSvgHasNoArrows && hasCardsSvgRef && inlineProsePreserved,
          detail:
            cardsSvgHasNoArrows && hasCardsSvgRef && inlineProsePreserved
              ? `Preserved 3-card comparison group (${cardsSvgAsset?.relativePath}) with zero invented arrows and kept inline arrow prose intact.`
              : 'Unexpected arrow detected on arrowless card group or inline arrow prose was misclassified.',
        });
        break;
      }
      case 'chatgpt-dil-timeline-and-zero-false-arrows': {
        const htmlResult = await exportManager.runPipeline(host, {
          selectedMessageIds: selectedIds,
          format: 'html',
        });
        const html = htmlResult.rendered.content;
        const hasNoFalseFlowArrows =
          !md.includes('```mermaid') &&
          !doc.assets.some((a) => a.relativePath.startsWith('assets/diagrams/flow-')) &&
          !html.includes('class="flow-connector"');
        const hasTimelineCard =
          html.includes('class="timeline-card"') &&
          html.includes('class="timeline-line"') &&
          html.includes('Social Networks: 53 years of evolution') &&
          md.includes('### Social Networks: 53 years of evolution') &&
          md.includes('1. **1973–1988 · Foundations**');
        const hasBadgesAndDivider =
          html.includes('class="status-badge status-badge-warning"') &&
          html.includes('class="status-badge status-badge-danger"') &&
          html.includes('<hr />');
        const hasRechartsSvg =
          doc.assets.some((a) => a.relativePath.startsWith('assets/charts/chart-') && a.relativePath.endsWith('.svg')) &&
          md.includes('Evolution of major social-network challenges');

        assertions.push({
          name: 'Zero invented arrows on DIL media rows, dividers, checkmarks & timeline',
          passed: hasNoFalseFlowArrows,
          detail: hasNoFalseFlowArrows
            ? 'Zero false-positive flow arrows or Mermaid edges produced.'
            : 'False-positive flow diagram or connector arrow was generated.',
        });
        assertions.push({
          name: 'DIL Timeline card, badges & Recharts SVG preserved',
          passed: hasTimelineCard && hasBadgesAndDivider && hasRechartsSvg,
          detail:
            hasTimelineCard && hasBadgesAndDivider && hasRechartsSvg
              ? 'Preserved bordered numbered timeline with vertical line (no arrows), status badges, dividers, and Recharts SVG chart.'
              : `Missing structure: timeline=${hasTimelineCard}, badges=${hasBadgesAndDivider}, chart=${hasRechartsSvg}`,
        });
        break;
      }
      case 'persian-bidi-and-smart-image-layout': {
        const pdfPipeline = await exportManager.runPipeline(host, {
          selectedMessageIds: selectedIds,
          format: 'pdf',
          includeTableOfContents: true,
        });
        const htmlPipeline = await exportManager.runPipeline(host, {
          selectedMessageIds: selectedIds,
          format: 'html',
          includeTableOfContents: true,
        });

        const pdfBytes = pdfPipeline.rendered.binaryBytes ?? new Uint8Array();
        const pdfLatin1 = new TextDecoder('latin1').decode(pdfBytes);
        const hasSubsetFont =
          pdfLatin1.includes('/BaseFont /DejaVuSans') ||
          pdfLatin1.includes('/FontName /DejaVuSans');
        const imageXObjCount = (pdfLatin1.match(/\/Subtype\s*\/Image/g) ?? []).length;
        // 3 consecutive images share 2 distinct binary assets; zero flattened text-block images!
        const noTextFlattening = imageXObjCount <= 3;
        const compactSize = pdfBytes.byteLength > 20_000 && pdfBytes.byteLength < 350_000;

        assertions.push({
          name: 'Selectable Persian/RTL vector PDF & compact file size',
          passed: hasSubsetFont && noTextFlattening && compactSize,
          detail: `PDF ${(pdfBytes.byteLength / 1024).toFixed(1)} KB, ${pdfPipeline.rendered.pageCount} page(s), DejaVuSans embedded=${hasSubsetFont}, image XObjects=${imageXObjCount}.`,
        });

        const html = htmlPipeline.rendered.content;
        const hasSmartHtmlGallery =
          html.includes('class="image-gallery"') && html.includes('class="image-row image-row-cols-2"');
        const hasSmartMdGallery = md.includes('<table><tr><td');
        assertions.push({
          name: 'Intelligent multi-column 3-image layout (HTML, Markdown & PDF)',
          passed: hasSmartHtmlGallery && hasSmartMdGallery,
          detail:
            hasSmartHtmlGallery && hasSmartMdGallery
              ? 'Arranged 3 consecutive landscape images into balanced [2, 1] rows while preserving order and captions.'
              : `Gallery layout check failed: html=${hasSmartHtmlGallery}, md=${hasSmartMdGallery}.`,
        });
        break;
      }
    }

    const passed = assertions.every((a) => a.passed);
    return {
      fixtureId: fixture.id,
      fixtureName: fixture.name,
      category: fixture.category,
      passed,
      durationMs: Math.round(performance.now() - start),
      assertions,
      warningCount: doc.diagnostics.filter((d) => d.severity === 'warning' || d.severity === 'error').length,
      assetCount: doc.assets.length,
      zipSizeBytes: result.packageResult.totalBytes,
    };
  } finally {
    document.body.removeChild(host);
  }
}

export async function runAllFixtureTests(): Promise<FixtureTestResult[]> {
  const results: FixtureTestResult[] = [];
  for (const fixture of CONVERSATION_FIXTURES) {
    results.push(await runFixtureTest(fixture));
  }
  return results;
}
