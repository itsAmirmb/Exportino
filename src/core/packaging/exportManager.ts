import type { CollectionStore } from '../collection/collectionStore';
import type { CollectedMessageItem } from '../collection/collectionTypes';
import { prepareMultiSourceMerge } from '../collection/multiSourceMerger';
import { ContentExtractionEngine } from '../extraction/extractionEngine';
import type { ExtractionProgressEvent, SemanticDocument } from '../model/documentModel';
import { DocumentOrganizer } from '../organizer/documentOrganizer';
import { HtmlDocumentRenderer } from '../renderers/htmlRenderer';
import { MarkdownRenderer } from '../renderers/markdownRenderer';
import { generatePdfDocument, PdfDocumentRenderer } from '../renderers/pdfRenderer';
import type {
  DocumentRenderer,
  OutputFormatId,
  RenderedOutput,
  RenderOptions,
} from '../renderers/rendererInterface';
import { AssetManager, type BinaryFetcher } from './assetManager';
import { PackageBuilder, type BuiltPackage, type BuiltZipEntry } from './packageBuilder';

export interface PipelineRunResult {
  document: SemanticDocument;
  rendered: RenderedOutput;
  assetManager: AssetManager;
  packageResult: BuiltPackage;
}

export interface PipelineRunOptions {
  selectedMessageIds: string[];
  conversationUrl?: string;
  format?: OutputFormatId;
  zipFilename?: string;
  /** Include clickable "Original prompt / Original response" links in output (default: false) */
  includeSourceLinks?: boolean;
  /** Include Table of Contents (defaults to true for PDF, false for Markdown/HTML) */
  includeTableOfContents?: boolean;
  binaryFetcher?: BinaryFetcher;
  onProgress?: (event: ExtractionProgressEvent) => void;
}

export interface CollectionMergeOptions {
  format?: OutputFormatId;
  zipFilename?: string;
  /** Include clickable "Original prompt / Original response" links in output (default: false) */
  includeSourceLinks?: boolean;
  /** Include Table of Contents (defaults to true for PDF, false for Markdown/HTML) */
  includeTableOfContents?: boolean;
  onProgress?: (event: ExtractionProgressEvent) => void;
}

function toPdfFilename(rawFilename: string): string {
  if (/\.pdf$/i.test(rawFilename)) return rawFilename;
  if (/\.zip$/i.test(rawFilename)) return rawFilename.replace(/\.zip$/i, '.pdf');
  return `${rawFilename}.pdf`;
}

export class ExportManager {
  private extractionEngine = new ContentExtractionEngine();
  private organizer = new DocumentOrganizer();
  private packageBuilder = new PackageBuilder();
  private renderers = new Map<OutputFormatId, DocumentRenderer>();

  constructor() {
    this.registerRenderer(new MarkdownRenderer());
    this.registerRenderer(new HtmlDocumentRenderer());
    this.registerRenderer(new PdfDocumentRenderer());
  }

  public registerRenderer(renderer: DocumentRenderer): void {
    this.renderers.set(renderer.format, renderer);
  }

  public getRenderer(format: OutputFormatId): DocumentRenderer {
    const renderer = this.renderers.get(format);
    if (!renderer) {
      throw new Error(`No renderer registered for format "${format}".`);
    }
    return renderer;
  }

  public listSupportedFormats(): Array<{ format: OutputFormatId; displayName: string; fileExtension: string }> {
    return Array.from(this.renderers.values()).map((r) => ({
      format: r.format,
      displayName: r.displayName,
      fileExtension: r.fileExtension,
    }));
  }

  public async runPipeline(
    domRoot: ParentNode,
    options: PipelineRunOptions
  ): Promise<PipelineRunResult> {
    const format = options.format ?? 'markdown';
    const assetManager = new AssetManager(options.binaryFetcher);

    const extracted = await this.extractionEngine.extract(domRoot, {
      selectedMessageIds: options.selectedMessageIds,
      conversationUrl: options.conversationUrl,
      assetManager,
      onProgress: options.onProgress,
    });

    options.onProgress?.({
      stage: 'organizing',
      percent: 80,
      detail: 'Organizing semantic document structure',
    });

    const semanticDoc = this.organizer.organize({
      conversationTitle: extracted.conversationTitle,
      messages: extracted.messages,
      references: extracted.references,
      assets: assetManager.getAllMetadata(),
      diagnostics: extracted.diagnostics,
    });

    const renderOptions: RenderOptions = {
      includeSourceLinks: options.includeSourceLinks === true,
      includeTableOfContents:
        options.includeTableOfContents !== undefined
          ? options.includeTableOfContents
          : format === 'pdf',
    };

    return this.renderAndPackage(
      semanticDoc,
      assetManager,
      format,
      renderOptions,
      options.zipFilename,
      options.onProgress
    );
  }

  /**
   * Executes the multi-conversation merge through the exact same DocumentOrganizer,
   * format-independent DocumentRenderer, and PackageBuilder pipeline.
   */
  public async runCollectionPipeline(
    items: CollectedMessageItem[],
    store: CollectionStore,
    options: CollectionMergeOptions = {}
  ): Promise<PipelineRunResult> {
    const format = options.format ?? 'markdown';

    options.onProgress?.({
      stage: 'resolving_assets',
      percent: 35,
      detail: `Rehydrating collected content and binary assets from ${items.length} message(s)`,
    });

    const { organizeInput, assetManager } = await prepareMultiSourceMerge(items, store);

    options.onProgress?.({
      stage: 'organizing',
      percent: 72,
      detail: 'Organizing unified multi-conversation document',
    });

    const semanticDoc = this.organizer.organize(organizeInput);
    const renderOptions: RenderOptions = {
      includeSourceLinks: options.includeSourceLinks === true,
      includeTableOfContents:
        options.includeTableOfContents !== undefined
          ? options.includeTableOfContents
          : format === 'pdf',
    };

    return this.renderAndPackage(
      semanticDoc,
      assetManager,
      format,
      renderOptions,
      options.zipFilename ?? 'exportino-merged.zip',
      options.onProgress
    );
  }

  /**
   * Re-renders and packages a user-edited SemanticDocument while reusing all preserved
   * binary assets so Markdown, HTML, PDF, and Table of Contents stay 100% in sync.
   */
  public async renderEditedDocument(
    editedDoc: SemanticDocument,
    assetManager: AssetManager,
    options: {
      format: OutputFormatId;
      zipFilename?: string;
      includeSourceLinks?: boolean;
      includeTableOfContents?: boolean;
      onProgress?: (event: ExtractionProgressEvent) => void;
    }
  ): Promise<PipelineRunResult> {
    const renderOptions: RenderOptions = {
      includeSourceLinks: options.includeSourceLinks === true,
      includeTableOfContents:
        options.includeTableOfContents !== undefined
          ? options.includeTableOfContents
          : options.format === 'pdf',
    };

    return this.renderAndPackage(
      editedDoc,
      assetManager,
      options.format,
      renderOptions,
      options.zipFilename ?? (options.format === 'pdf' ? 'exportino-export.pdf' : 'exportino-export.zip'),
      options.onProgress
    );
  }

  private async renderAndPackage(
    semanticDoc: SemanticDocument,
    assetManager: AssetManager,
    format: OutputFormatId,
    renderOptions: RenderOptions,
    zipFilename = 'chatgpt-export.zip',
    onProgress?: (event: ExtractionProgressEvent) => void
  ): Promise<PipelineRunResult> {
    if (format === 'pdf') {
      onProgress?.({
        stage: 'rendering',
        percent: 88,
        detail: 'Laying out PDF with Table of Contents',
      });

      const pdfResult = await generatePdfDocument(semanticDoc, assetManager, {
        ...renderOptions,
        onProgress,
      });
      const rendered: RenderedOutput = {
        format: 'pdf',
        primaryFilename: 'document.pdf',
        mimeType: 'application/pdf',
        content: pdfResult.summaryText,
        binaryBytes: pdfResult.bytes,
        tocEntries: pdfResult.tocEntries,
        pageCount: pdfResult.pageCount,
      };

      onProgress?.({
        stage: 'packaging',
        percent: 96,
        detail: 'Finalizing standalone PDF document',
      });

      const pdfFilename = toPdfFilename(zipFilename);
      const entries: BuiltZipEntry[] = [
        {
          path: 'document.pdf',
          byteLength: pdfResult.bytes.byteLength,
          mimeType: 'application/pdf',
        },
        ...assetManager.getAllAssets().map((stored) => ({
          path: `embedded:${stored.metadata.relativePath}`,
          byteLength: stored.bytes.byteLength,
          mimeType: stored.metadata.mimeType,
          sha256: stored.metadata.sha256,
        })),
      ];

      const packageResult: BuiltPackage = {
        filename: pdfFilename,
        blob: pdfResult.blob,
        entries,
        totalBytes: pdfResult.blob.size,
      };

      onProgress?.({
        stage: 'complete',
        percent: 100,
        detail: `PDF ready (${pdfResult.pageCount} ${pdfResult.pageCount === 1 ? 'page' : 'pages'})`,
      });

      return {
        document: semanticDoc,
        rendered,
        assetManager,
        packageResult,
      };
    }

    onProgress?.({
      stage: 'rendering',
      percent: 88,
      detail: `Rendering ${format} output`,
    });

    const renderer = this.getRenderer(format);
    const rendered = renderer.render(semanticDoc, renderOptions);

    onProgress?.({
      stage: 'packaging',
      percent: 96,
      detail: 'Building ZIP archive with preserved assets',
    });

    const packageResult = await this.packageBuilder.buildZip(rendered, assetManager, zipFilename);

    onProgress?.({
      stage: 'complete',
      percent: 100,
      detail: 'Export ready',
    });

    return {
      document: semanticDoc,
      rendered,
      assetManager,
      packageResult,
    };
  }

  public triggerBrowserDownload(blob: Blob, filename: string): void {
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = filename;
    anchor.style.display = 'none';
    document.body.appendChild(anchor);
    anchor.click();
    document.body.removeChild(anchor);
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  }
}
