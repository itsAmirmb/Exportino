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
  format?: OutputFormatId;
  zipFilename?: string;
  binaryFetcher?: BinaryFetcher;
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

    options.onProgress?.({
      stage: 'rendering',
      percent: 90,
      detail: `Rendering ${format} output`,
    });

    const renderer = this.getRenderer(format);
    const rendered = renderer.render(semanticDoc);

    options.onProgress?.({
      stage: 'packaging',
      percent: 96,
      detail: 'Building ZIP archive with preserved assets',
    });

    const zipName = options.zipFilename ?? 'chatgpt-export.zip';
    const packageResult = await this.packageBuilder.buildZip(rendered, assetManager, zipName);

    options.onProgress?.({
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
