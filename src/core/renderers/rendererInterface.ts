import type { SemanticDocument } from '../model/documentModel';
import type { TocEntry } from './tocBuilder';

export type OutputFormatId = 'markdown' | 'html' | 'pdf' | 'docx' | 'epub';

export interface RenderOptions {
  /** Optional relative asset path prefix (defaults to empty string, e.g. assets/images/...) */
  assetBasePath?: string;
  /** Optional map of relative asset path -> preview ObjectURL for live browser preview renderers */
  previewAssetUrls?: Record<string, string>;
  /** Include clickable "Original prompt / Original response" links back to ChatGPT (default: false) */
  includeSourceLinks?: boolean;
  /** Include a structured Table of Contents (defaults to true for PDF, false for Markdown/HTML) */
  includeTableOfContents?: boolean;
}

export interface RenderedOutput {
  format: OutputFormatId;
  primaryFilename: string;
  mimeType: string;
  content: string;
  /** Optional binary payload for binary output formats such as PDF */
  binaryBytes?: Uint8Array;
  /** Optional Table of Contents entries (with computed page numbers for paginated formats) */
  tocEntries?: TocEntry[];
  /** Optional total page count for paginated formats such as PDF */
  pageCount?: number;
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
