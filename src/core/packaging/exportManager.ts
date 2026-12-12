import type { CollectionStore } from '../collection/collectionStore';
import type { CollectedMessageItem } from '../collection/collectionTypes';
import { prepareMultiSourceMerge } from '../collection/multiSourceMerger';
import { ContentExtractionEngine } from '../extraction/extractionEngine';
import type { ExtractionProgressEvent, SemanticDocument } from '../model/documentModel';
import { DocumentOrganizer } from '../organizer/documentOrganizer';
import { HtmlDocumentRenderer } from '../renderers/htmlRenderer';
import { MarkdownRenderer } from '../renderers/markdownRenderer';
import type { DocumentRenderer, OutputFormatId, RenderedOutput } from '../renderers/rendererInterface';
import { AssetManager, type BinaryFetcher } from './assetManager';
import { PackageBuilder, type BuiltPackage } from './packageBuilder';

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
  binaryFetcher?: BinaryFetcher;
  onProgress?: (event: ExtractionProgressEvent) => void;
}

export interface CollectionMergeOptions {
  format?: OutputFormatId;
  zipFilename?: string;
  onProgress?: (event: ExtractionProgressEvent) => void;
}

export class ExportManager {
  private extractionEngine = new ContentExtractionEngine();
  private organizer = new DocumentOrganizer();
  private packageBuilder = new PackageBuilder();
  private renderers = new Map<OutputFormatId, DocumentRenderer>();

  constructor() {
    this.registerRenderer(new MarkdownRenderer());
    this.registerRenderer(new HtmlDocumentRenderer());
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

    return this.renderAndPackage(semanticDoc, assetManager, format, options.zipFilename, options.onProgress);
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

    return this.renderAndPackage(
      semanticDoc,
      assetManager,
      format,
      options.zipFilename ?? 'exportino-merged.zip',
      options.onProgress
    );
  }

  private async renderAndPackage(
    semanticDoc: SemanticDocument,
    assetManager: AssetManager,
    format: OutputFormatId,
    zipFilename = 'chatgpt-export.zip',
    onProgress?: (event: ExtractionProgressEvent) => void
  ): Promise<PipelineRunResult> {
    onProgress?.({
      stage: 'rendering',
      percent: 88,
      detail: `Rendering ${format} output`,
    });

    const renderer = this.getRenderer(format);
    const rendered = renderer.render(semanticDoc);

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
