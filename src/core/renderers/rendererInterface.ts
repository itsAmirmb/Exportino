import type { SemanticDocument } from '../model/documentModel';

export type OutputFormatId = 'markdown' | 'html' | 'pdf' | 'docx' | 'epub';

export interface RenderOptions {
  /** Optional relative asset path prefix (defaults to empty string, e.g. assets/images/...) */
  assetBasePath?: string;
  /** Optional map of relative asset path -> preview ObjectURL for live browser preview renderers */
  previewAssetUrls?: Record<string, string>;
}

export interface RenderedOutput {
  format: OutputFormatId;
  primaryFilename: string;
  mimeType: string;
  content: string;
}

/**
 * Format-independent Renderer Contract.
 * Every future output format (Markdown, HTML, PDF, DOCX, EPUB) implements this
 * interface and consumes only the normalized SemanticDocument model.
 */
export interface DocumentRenderer {
  readonly format: OutputFormatId;
  readonly displayName: string;
  readonly fileExtension: string;
  render(doc: SemanticDocument, options?: RenderOptions): RenderedOutput;
}
