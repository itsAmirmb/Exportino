import type {
  BlockNode,
  DocumentSection,
  ImageBlockNode,
  InlineNode,
  SemanticDocument,
  SourceLinkRef,
  TableBlockNode,
  VectorIconSpec,
  VisualTone,
} from '../model/documentModel';
import { isSafeHttpUrl } from '../navigation/sourceLinks';
import { detectDocumentDirection, detectTextDirection } from './bidiUtils';
import {
  groupBlocksWithImageRuns,
  planImageRows,
  WEB_IMAGE_LAYOUT_DEFAULTS,
} from './imageLayoutPlanner';
import type { DocumentRenderer, RenderOptions, RenderedOutput } from './rendererInterface';
import { buildDocumentToc, type DocumentToc } from './tocBuilder';

/**
 * Secondary Format Renderer demonstrating strict format independence.
 * Consumes the exact same SemanticDocument AST as MarkdownRenderer.
 */
export class HtmlDocumentRenderer implements DocumentRenderer {
  public readonly format = 'html' as const;
  public readonly displayName = 'Standalone HTML';
  public readonly fileExtension = 'html';

  public render(doc: SemanticDocument, options: RenderOptions = {}): RenderedOutput {
    const assetBase = options.assetBasePath ?? '';
    const previewUrls = options.previewAssetUrls ?? {};
    const includeSourceLinks = options.includeSourceLinks === true;
    const includeToc = options.includeTableOfContents === true;
    const isMultiConv = countDistinctSourceConversations(doc.sections) > 1;
    const toc = includeToc ? buildDocumentToc(doc) : null;

    const docDir = detectDocumentDirection(collectHtmlTextSamples(doc));

    const bodyParts: string[] = [];
    if (doc.title) {
      const titleDir = detectTextDirection(doc.title);
      bodyParts.push(`<h1 dir="${titleDir}">${escapeHtml(doc.title)}</h1>`);
    }
    if (toc && toc.entries.length > 0) {
      const tocItems = toc.entries
        .map((entry) => {
          const entryDir = detectTextDirection(entry.title);
          return `<li class="toc-item toc-depth-${entry.depth}" dir="${entryDir}"><a href="#${escapeHtml(entry.id)}"><span class="toc-num">${escapeHtml(entry.number)}</span><span class="toc-title">${escapeHtml(entry.title)}</span></a></li>`;
        })
        .join('\n');
      const tocBreakClass = toc.entries.length >= 8 ? ' toc-break-after' : '';
      bodyParts.push(
        `<nav class="toc${tocBreakClass}" aria-label="Table of contents"><div class="toc-heading">Table of Contents</div><ol class="toc-list">${tocItems}</ol></nav>`
      );
    }
    for (const section of doc.sections) {
      bodyParts.push(
        this.renderSection(section, assetBase, previewUrls, isMultiConv, includeSourceLinks, toc)
      );
    }
    if (doc.references.length > 0) {
      const items = doc.references
        .map(
          (r) =>
            `<li id="ref-${escapeHtml(r.id)}"><a href="${escapeHtml(r.url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(r.title || r.label)}</a></li>`
        )
        .join('\n');
      const refAnchorAttr = toc?.referencesEntry ? ` id="${escapeHtml(toc.referencesEntry.id)}"` : '';
      bodyParts.push(
        `<section class="references"${refAnchorAttr}><h2>References</h2><ol>${items}</ol></section>`
      );
    }

    const html = `<!doctype html>
<html lang="${docDir === 'rtl' ? 'fa' : 'en'}" dir="${docDir}">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${escapeHtml(doc.title ?? 'Exported Document')}</title>
  <style>
    :root { color-scheme: light; }
    * { box-sizing: border-box; }
    body {
      font-family: Georgia, "Times New Roman", serif;
      max-width: 820px;
      margin: 2.75rem auto;
      padding: 0 1.5rem 3rem;
      line-height: 1.72;
      color: #1e293b;
      background: #ffffff;
    }
    h1, h2, h3, h4, h5, h6 {
      font-family: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
      color: #0f172a;
      line-height: 1.28;
      letter-spacing: -0.015em;
    }
    h1 {
      font-size: 2rem;
      font-weight: 750;
      margin: 0 0 1.75rem;
      padding-bottom: 0.85rem;
      border-bottom: 1.5px solid #e2e8f0;
    }
    h2 {
      font-size: 1.35rem;
      font-weight: 700;
      margin: 2.25rem 0 0.85rem;
      padding-bottom: 0.35rem;
      border-bottom: 1px solid #f1f5f9;
    }
    h3 { font-size: 1.12rem; font-weight: 650; margin: 1.6rem 0 0.6rem; color: #1e293b; }
    h4 { font-size: 0.98rem; font-weight: 650; margin: 1.25rem 0 0.45rem; color: #334155; }
    p { margin: 0 0 1rem; }
    ul, ol { margin: 0 0 1.1rem; padding-inline-start: 1.5rem; }
    li { margin-bottom: 0.4rem; }
    li > p:last-child { margin-bottom: 0; }
    hr { border: 0; border-top: 1px solid #e2e8f0; margin: 2rem 0; }
    pre {
      background: #0f172a;
      color: #f8fafc;
      padding: 1rem 1.15rem;
      border-radius: 8px;
      overflow-x: auto;
      margin: 1.15rem 0;
      line-height: 1.55;
      direction: ltr;
      text-align: left;
    }
    code {
      font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      font-size: 0.88em;
      direction: ltr;
      unicode-bidi: isolate;
    }
    p code, li code, td code {
      background: #f1f5f9;
      border: 1px solid #e2e8f0;
      border-radius: 4px;
      padding: 0.1em 0.35em;
      color: #0f172a;
    }
    table {
      border-collapse: collapse;
      width: 100%;
      margin: 1.25rem 0;
      font-family: system-ui, -apple-system, "Segoe UI", sans-serif;
      font-size: 0.92rem;
    }
    th, td { border: 1px solid #cbd5e1; padding: 0.55rem 0.8rem; vertical-align: top; }
    th { background: #f8fafc; font-weight: 600; color: #0f172a; }
    figure { margin: 1.25rem 0; }
    figcaption {
      font-family: system-ui, -apple-system, "Segoe UI", sans-serif;
      font-size: 0.82rem;
      color: #64748b;
      margin-top: 0.45rem;
    }
    img { max-width: 100%; height: auto; border-radius: 8px; border: 1px solid #e2e8f0; }
    img.content-img { max-width: min(100%, 480px); max-height: 400px; width: auto; object-fit: contain; }
    img.diagram-img { max-width: min(100%, 680px); height: auto; }
    .image-gallery { margin: 1.15rem 0; display: flex; flex-direction: column; gap: 0.85rem; }
    .image-row {
      display: flex;
      flex-direction: row;
      align-items: flex-start;
      gap: 0.75rem;
      width: 100%;
    }
    .image-row-item {
      margin: 0;
      min-width: 0;
      display: flex;
      flex-direction: column;
    }
    .image-row-item img.content-img {
      width: 100%;
      max-width: 100%;
      max-height: 320px;
      height: auto;
      display: block;
      object-fit: contain;
    }
    .image-row-cols-3 .image-row-item img.content-img {
      max-height: 265px;
    }
    .image-row-item figcaption {
      margin-top: 0.35rem;
      font-size: 0.78rem;
      line-height: 1.4;
    }
    @media (max-width: 560px) {
      .image-row { flex-direction: column; }
      .image-row-item { flex: none !important; max-width: 100% !important; width: 100%; }
    }
    blockquote {
      margin: 1.2rem 0;
      padding: 0.85rem 1.1rem;
      background: #f8fafc;
      border: 1px solid #e2e8f0;
      border-inline-start: 3.5px solid #94a3b8;
      border-radius: 6px;
      color: #334155;
    }
    blockquote > *:last-child { margin-bottom: 0; }
    .callout {
      margin: 1.35rem 0;
      padding: 1rem 1.2rem;
      border: 1px solid #cbd5e1;
      border-inline-start: 4px solid #0f766e;
      border-radius: 10px;
      background: #f8fafc;
    }
    .callout-warning { border-inline-start-color: #d97706; background: #fffbeb; border-color: #fde68a; }
    .callout-tip { border-inline-start-color: #059669; background: #ecfdf5; border-color: #a7f3d0; }
    .callout-info { border-inline-start-color: #0284c7; background: #f0f9ff; border-color: #bae6fd; }
    .callout-title {
      font-family: system-ui, -apple-system, "Segoe UI", sans-serif;
      font-size: 0.95rem;
      font-weight: 700;
      color: #0f172a;
      margin: 0 0 0.5rem;
    }
    .callout-body > *:last-child { margin-bottom: 0; }
    .flow-diagram {
      margin: 1.65rem 0;
      padding: 1.25rem;
      border: 1.5px solid #e2e8f0;
      border-radius: 12px;
      background: #ffffff;
      font-family: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
    }
    .flow-diagram-title {
      font-size: 1rem;
      font-weight: 700;
      color: #0f172a;
      margin: 0 0 1rem;
      padding-bottom: 0.6rem;
      border-bottom: 1px solid #e2e8f0;
    }
    .flow-track { display: flex; align-items: stretch; }
    .flow-vertical { flex-direction: column; gap: 0; }
    .flow-vertical.flow-gap-cards { gap: 0.75rem; }
    .flow-horizontal { flex-direction: row; flex-wrap: wrap; align-items: stretch; gap: 0.35rem; }
    .flow-horizontal.flow-gap-cards { gap: 0.85rem; }
    .flow-spacer-v { height: 0.75rem; flex-shrink: 0; }
    .flow-spacer-h { width: 0.75rem; flex-shrink: 0; }
    .flow-stage {
      flex: 1 1 180px;
      background: #f8fafc;
      border: 1.25px solid #cbd5e1;
      border-left: 4px solid #0f766e;
      border-radius: 10px;
      padding: 0.9rem 1.05rem;
    }
    .flow-horizontal .flow-stage {
      border-left: 1.25px solid #cbd5e1;
      border-top: 3.5px solid #0f766e;
    }
    .flow-stage-badge {
      font-size: 0.7rem;
      font-weight: 700;
      text-transform: uppercase;
      letter-spacing: 0.06em;
      color: #0f766e;
      margin-bottom: 0.2rem;
    }
    .flow-stage-title {
      font-size: 0.96rem;
      font-weight: 700;
      color: #0f172a;
      line-height: 1.3;
      margin: 0 0 0.25rem;
    }
    .flow-stage-subtitle {
      font-size: 0.82rem;
      font-style: italic;
      color: #475569;
      margin: 0 0 0.45rem;
    }
    .flow-stage-body {
      font-family: Georgia, "Times New Roman", serif;
      font-size: 0.9rem;
      line-height: 1.55;
      color: #334155;
    }
    .flow-stage-body > *:first-child { margin-top: 0.25rem; }
    .flow-stage-body > *:last-child { margin-bottom: 0; }
    .flow-connector {
      display: flex;
      align-items: center;
      justify-content: center;
      gap: 0.45rem;
      color: #475569;
      flex-shrink: 0;
    }
    .flow-vertical .flow-connector { padding: 0.35rem 0; }
    .flow-horizontal .flow-connector { flex-direction: column; padding: 0 0.15rem; }
    .flow-connector-label {
      font-size: 0.72rem;
      font-weight: 600;
      color: #334155;
      background: #f1f5f9;
      border: 1px solid #cbd5e1;
      border-radius: 999px;
      padding: 0.12rem 0.55rem;
      white-space: nowrap;
    }
    .flow-diagram-plain {
      border: none;
      padding: 0;
      background: transparent;
    }
    .flow-stage-styled {
      border-left: 1.25px solid #cbd5e1;
      border-top: 1.25px solid #cbd5e1;
    }
    .flow-horizontal .flow-stage-styled {
      border-left: 1.25px solid #cbd5e1;
      border-top: 1.25px solid #cbd5e1;
    }
    .flow-stage-tinted {
      background: #f1f5f9;
      border-color: transparent;
    }
    .flow-stage-card {
      background: #ffffff;
      border: 1px solid #cbd5e1;
    }
    .flow-stage-plain {
      background: transparent;
      border-color: transparent;
      padding: 0.2rem 0;
    }
    .flow-stage-no-border {
      border-color: transparent !important;
      border-width: 0 !important;
    }
    .flow-stage-center { text-align: center; }
    .flow-stage-end { text-align: end; }
    .flow-stage-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 0.65rem;
      margin-bottom: 0.35rem;
    }
    .flow-stage-header .flow-stage-title { margin: 0; }
    .flow-stage-icon {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      margin-bottom: 0.35rem;
    }
    .visual-box {
      border-radius: 10px;
      padding: 0.7rem 0.85rem;
      margin: 0.6rem 0;
      font-family: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
    }
    .visual-box-tinted { background: #f1f5f9; }
    .visual-box-card { background: #ffffff; border: 1px solid #cbd5e1; }
    .visual-box-plain { background: transparent; padding: 0.15rem 0; margin: 0.35rem 0; }
    .visual-box-bordered { border: 1px solid #cbd5e1; }
    .visual-box-center { text-align: center; }
    .visual-box-end { text-align: end; }
    .visual-box-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 0.55rem;
      margin-bottom: 0.35rem;
    }
    .visual-box-title {
      font-size: 0.92rem;
      font-weight: 700;
      color: #0f172a;
      line-height: 1.3;
    }
    .visual-box-icon {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      margin-bottom: 0.25rem;
    }
    .visual-box > p:last-child,
    .visual-box > .visual-grid:last-child,
    .visual-box > .visual-row:last-child { margin-bottom: 0; }
    .visual-box-swatch {
      display: inline-block;
      padding: 0;
      margin: 0;
      flex-shrink: 0;
    }
    .visual-box img {
      max-width: 100%;
      height: auto;
      display: block;
      margin: 0.35rem auto;
      border: none;
      border-radius: 0;
    }
    .visual-row {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 0.45rem 0.65rem;
      margin: 0.35rem 0;
    }
    .visual-row-between { justify-content: space-between; }
    .visual-row-center { justify-content: center; }
    .visual-row-end { justify-content: flex-end; }
    .visual-row > p { margin: 0; }
    .visual-grid {
      display: grid;
      gap: 0.55rem;
      margin: 0.5rem 0;
    }
    .visual-grid > .visual-box { margin: 0; }
    .visual-grid > p { margin: 0; }
    .p-xs { font-size: 0.78rem; line-height: 1.45; }
    .p-sm { font-size: 0.88rem; line-height: 1.5; }
    .p-muted { color: #64748b; }
    .p-danger { color: #b91c1c; }
    .p-center { text-align: center; }
    .p-end { text-align: end; }
    .timeline-card {
      margin: 1.65rem 0;
      padding: 1.35rem 1.4rem;
      border: 1.5px solid #e2e8f0;
      border-radius: 12px;
      background: #ffffff;
    }
    .timeline-header {
      margin-bottom: 1.1rem;
      padding-bottom: 0.75rem;
      border-bottom: 1px solid #f1f5f9;
    }
    .timeline-title {
      font-family: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
      font-size: 1.1rem;
      font-weight: 700;
      color: #0f172a;
      margin: 0 0 0.25rem;
    }
    .timeline-subtitle {
      font-family: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
      font-size: 0.82rem;
      color: #64748b;
      margin: 0;
    }
    .timeline-list {
      list-style: none;
      margin: 0;
      padding: 0;
    }
    .timeline-item {
      display: flex;
      gap: 0.9rem;
      align-items: stretch;
    }
    .timeline-rail {
      display: flex;
      flex-direction: column;
      align-items: center;
      flex-shrink: 0;
      width: 26px;
    }
    .timeline-marker {
      width: 24px;
      height: 24px;
      border-radius: 999px;
      background: #f1f5f9;
      border: 1.5px solid #cbd5e1;
      color: #0f172a;
      font-family: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
      font-size: 0.74rem;
      font-weight: 700;
      display: flex;
      align-items: center;
      justify-content: center;
      flex-shrink: 0;
    }
    .timeline-dot {
      width: 10px;
      height: 10px;
      margin-top: 6px;
      border-radius: 999px;
      background: #0f766e;
      flex-shrink: 0;
    }
    .timeline-line {
      flex: 1;
      width: 0;
      min-height: 16px;
      margin: 4px 0;
      border-left: 1.5px solid #cbd5e1;
    }
    .timeline-line-dashed {
      border-left-style: dashed;
    }
    .timeline-content {
      flex: 1;
      min-width: 0;
      padding-bottom: 1.15rem;
    }
    .timeline-item:last-child .timeline-content {
      padding-bottom: 0;
    }
    .timeline-item-title {
      font-family: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
      font-size: 0.96rem;
      font-weight: 700;
      color: #0f172a;
      margin: 0 0 0.45rem;
      line-height: 1.35;
    }
    .timeline-item-body > *:last-child {
      margin-bottom: 0;
    }
    .timeline-footer {
      margin-top: 1rem;
      padding-top: 0.75rem;
      border-top: 1px solid #f1f5f9;
      font-family: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
      font-size: 0.8rem;
      color: #64748b;
    }
    .timeline-footer > *:last-child {
      margin-bottom: 0;
    }
    .status-badge {
      display: inline-block;
      font-family: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
      font-size: 0.76rem;
      font-weight: 600;
      line-height: 1.25;
      padding: 0.18rem 0.55rem;
      border-radius: 999px;
      border: 1px solid #cbd5e1;
      background: #f1f5f9;
      color: #334155;
      vertical-align: middle;
    }
    .status-badge-success { background: #ecfdf5; border-color: #a7f3d0; color: #065f46; }
    .status-badge-info { background: #f0f9ff; border-color: #bae6fd; color: #075985; }
    .status-badge-warning { background: #fffbeb; border-color: #fde68a; color: #92400e; }
    .status-badge-danger { background: #fef2f2; border-color: #fecaca; color: #991b1b; }
    .references { margin-top: 2.5rem; padding-top: 1.25rem; border-top: 1.5px solid #e2e8f0; }
    .source-nav {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 0.4rem;
      margin: -0.25rem 0 0.9rem;
      font-family: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
    }
    .source-link {
      display: inline-flex;
      align-items: center;
      gap: 0.3rem;
      padding: 0.16rem 0.5rem;
      border-radius: 5px;
      border: 1px solid #e2e8f0;
      background: #f8fafc;
      color: #475569;
      font-size: 0.72rem;
      font-weight: 500;
      text-decoration: none;
      line-height: 1.35;
      transition: border-color 140ms ease, background-color 140ms ease, color 140ms ease;
    }
    .source-link:hover {
      border-color: #99f6e4;
      background: #f0fdfa;
      color: #0f766e;
    }
    .source-link-role {
      font-weight: 600;
      color: #0f766e;
    }
    .source-link-conv {
      color: #64748b;
      max-width: 240px;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .source-link-sep {
      color: #cbd5e1;
    }
    .toc {
      margin: 1.5rem 0 2.25rem;
      padding: 1.15rem 1.35rem;
      border: 1px solid #e2e8f0;
      border-radius: 10px;
      background: #f8fafc;
      font-family: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
    }
    .toc-heading {
      font-size: 0.78rem;
      font-weight: 700;
      letter-spacing: 0.06em;
      text-transform: uppercase;
      color: #475569;
      margin: 0 0 0.75rem;
    }
    .toc-list {
      list-style: none;
      margin: 0;
      padding: 0;
    }
    .toc-item { margin: 0.28rem 0; }
    .toc-item a {
      display: flex;
      align-items: baseline;
      gap: 0.55rem;
      text-decoration: none;
      color: #0f172a;
      font-size: 0.9rem;
      line-height: 1.45;
    }
    .toc-item a:hover .toc-title { color: #0f766e; text-decoration: underline; }
    .toc-num {
      font-size: 0.78rem;
      font-weight: 600;
      color: #0f766e;
      min-width: 1.75rem;
      font-variant-numeric: tabular-nums;
    }
    .toc-depth-0 a { font-weight: 600; }
    .toc-depth-1 { padding-inline-start: 1.25rem; }
    .toc-depth-1 a { color: #334155; font-size: 0.86rem; }
    .toc-depth-2 { padding-inline-start: 2.4rem; }
    .toc-depth-2 a { color: #475569; font-size: 0.82rem; }
    @media print {
      body { margin: 0; max-width: none; padding: 0; }
      .toc { break-inside: avoid; }
      .toc-break-after { break-after: page; }
      h2, h3, h4 { break-after: avoid; }
      pre, table, figure, .image-row, .callout, .timeline-card, .flow-diagram, .visual-box, .visual-grid {
        break-inside: avoid;
        page-break-inside: avoid;
      }
    }
  </style>
</head>
<body>
${bodyParts.join('\n')}
</body>
</html>`;

    return {
      format: this.format,
      primaryFilename: 'document.html',
      mimeType: 'text/html;charset=utf-8',
      content: html,
      tocEntries: toc?.entries,
    };
  }

  private renderSection(
    section: DocumentSection,
    assetBase: string,
    previewUrls: Record<string, string>,
    isMultiConv: boolean,
    includeSourceLinks: boolean,
    toc: DocumentToc | null
  ): string {
    const parts: string[] = [];
    const sectionToc = toc?.sectionEntryMap.get(section.id);
    const sectionIdAttr = sectionToc ? ` id="${escapeHtml(sectionToc.id)}"` : '';
    if (section.heading) {
      const tag = `h${Math.max(2, Math.min(6, section.level))}`;
      const hDir = detectTextDirection(section.heading);
      parts.push(`<${tag} dir="${hDir}">${escapeHtml(section.heading)}</${tag}>`);
    }
    if (includeSourceLinks) {
      const sourceNavHtml = this.renderSourceNav(section.sources, isMultiConv);
      if (sourceNavHtml) {
        parts.push(sourceNavHtml);
      }
    }
    parts.push(
      this.renderBlockSequence(section.blocks, assetBase, previewUrls, 760, {
        sectionId: section.id,
        toc,
      })
    );
    for (const sub of section.subsections) {
      parts.push(this.renderSection(sub, assetBase, previewUrls, isMultiConv, includeSourceLinks, toc));
    }
    return `<section${sectionIdAttr} data-section-kind="${section.kind}">${parts.join('\n')}</section>`;
  }

  private renderBlockSequence(
    blocks: BlockNode[],
    assetBase: string,
    previewUrls: Record<string, string>,
    availableWidth: number,
    tocContext?: { sectionId: string; toc: DocumentToc | null }
  ): string {
    const grouped = groupBlocksWithImageRuns(blocks);
    const out: string[] = [];

    for (const item of grouped) {
      if (item.kind === 'imageRun') {
        out.push(this.renderImageRun(item.images, assetBase, previewUrls, availableWidth));
        continue;
      }

      const block = item.block;
      const blockToc = tocContext?.toc?.blockHeadingEntryMap.get(
        `${tocContext.sectionId}::block-${item.originalIndex}`
      );
      if (block.type === 'heading' && blockToc) {
        const tag = `h${Math.max(2, Math.min(6, block.level))}`;
        const hDir = detectTextDirection(extractInlinePlain(block.children));
        out.push(
          `<${tag} id="${escapeHtml(blockToc.id)}" dir="${hDir}">${this.renderInlines(block.children)}</${tag}>`
        );
      } else {
        out.push(this.renderBlock(block, assetBase, previewUrls));
      }
    }

    return out.join('\n');
  }

  private renderImageRun(
    images: ImageBlockNode[],
    assetBase: string,
    previewUrls: Record<string, string>,
    availableWidth: number
  ): string {
    if (images.length === 1) {
      return this.renderSingleImageFigure(images[0], assetBase, previewUrls);
    }

    const rows = planImageRows(
      images.map((img, index) => ({
        index,
        width: img.width ?? img.displayWidth ?? 640,
        height: img.height ?? img.displayHeight ?? 420,
        displayWidth: img.displayWidth,
        displayHeight: img.displayHeight,
        caption: img.caption && img.caption !== img.alt ? img.caption : undefined,
      })),
      {
        ...WEB_IMAGE_LAYOUT_DEFAULTS,
        availableWidth,
      }
    );

    const hasMultiCol = rows.some((r) => r.columns >= 2);
    if (!hasMultiCol) {
      return images
        .map((img) => this.renderSingleImageFigure(img, assetBase, previewUrls))
        .join('\n');
    }

    const rowHtml = rows.map((row) => {
      if (row.columns === 1) {
        return this.renderSingleImageFigure(images[row.items[0].index], assetBase, previewUrls);
      }

      const cellsHtml = row.items
        .map((cell) => {
          const img = images[cell.index];
          const resolved =
            previewUrls[img.relativePath!] ?? `${assetBase}${img.relativePath!}`;
          const cap =
            img.caption && img.caption !== img.alt
              ? `<figcaption${detectTextDirection(img.caption) === 'rtl' ? ' dir="rtl"' : ''}>${escapeHtml(img.caption)}</figcaption>`
              : '';
          const maxW = Math.round(cell.drawWidth);
          return `<figure class="image-row-item" style="flex: ${cell.flexWeight.toFixed(3)} 1 0%; max-width: ${maxW}px;"><img class="content-img" src="${escapeHtml(resolved)}" alt="${escapeHtml(img.alt)}" />${cap}</figure>`;
        })
        .join('\n');

      return `<div class="image-row image-row-cols-${row.columns}">${cellsHtml}</div>`;
    });

    return `<div class="image-gallery">${rowHtml.join('\n')}</div>`;
  }

  private renderSingleImageFigure(
    block: ImageBlockNode,
    assetBase: string,
    previewUrls: Record<string, string>
  ): string {
    if (block.status === 'unavailable' || !block.relativePath) {
      return `<blockquote>Image unavailable: ${escapeHtml(block.alt)} — ${escapeHtml(block.warningMessage ?? '')}</blockquote>`;
    }
    const resolved = previewUrls[block.relativePath] ?? `${assetBase}${block.relativePath}`;
    const cap =
      block.caption && block.caption !== block.alt
        ? `<figcaption${detectTextDirection(block.caption) === 'rtl' ? ' dir="rtl"' : ''}>${escapeHtml(block.caption)}</figcaption>`
        : '';
    const targetW = block.displayWidth
      ? Math.round(Math.min(480, Math.max(48, block.displayWidth)))
      : block.width
        ? Math.round(Math.min(480, Math.max(48, block.width)))
        : undefined;
    const widthAttr = targetW ? ` width="${targetW}"` : '';
    return `<figure><img class="content-img" src="${escapeHtml(resolved)}" alt="${escapeHtml(block.alt)}"${widthAttr} />${cap}</figure>`;
  }

  private renderSourceNav(
    sources: SourceLinkRef[] | undefined,
    isMultiConv: boolean
  ): string | null {
    if (!sources || sources.length === 0) return null;
    const seen = new Set<string>();
    const arrowIcon = `<svg width="11" height="11" viewBox="0 0 12 12" fill="none" aria-hidden="true"><path d="M3.5 8.5L8.5 3.5M8.5 3.5H4.5M8.5 3.5V7.5" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
    const links: string[] = [];

    for (const ref of sources) {
      if (!ref.deepLinkUrl || !isSafeHttpUrl(ref.deepLinkUrl)) continue;
      if (seen.has(ref.deepLinkUrl)) continue;
      seen.add(ref.deepLinkUrl);

      const roleWord =
        ref.role === 'user' ? 'Prompt' : ref.role === 'assistant' ? 'Response' : 'Message';
      const labelHtml =
        isMultiConv && ref.conversationTitle
          ? `<span class="source-link-role">${escapeHtml(roleWord)}</span><span class="source-link-sep">·</span><span class="source-link-conv">${escapeHtml(ref.conversationTitle)}</span>`
          : `<span>Original ${escapeHtml(roleWord.toLowerCase())}</span>`;
      const titleAttr = ref.conversationTitle
        ? `Open original ${roleWord.toLowerCase()} in ChatGPT (${ref.conversationTitle})`
        : `Open original ${roleWord.toLowerCase()} in ChatGPT`;

      links.push(
        `<a class="source-link" href="${escapeHtml(ref.deepLinkUrl)}" target="_blank" rel="noopener noreferrer" title="${escapeHtml(titleAttr)}" data-source-role="${escapeHtml(ref.role)}" data-source-message-id="${escapeHtml(ref.messageId)}" data-source-conversation-id="${escapeHtml(ref.conversationId)}">${labelHtml}${arrowIcon}</a>`
      );
    }

    if (links.length === 0) return null;
    return `<div class="source-nav" aria-label="Original ChatGPT source">${links.join('')}</div>`;
  }

  private renderBlock(
    block: BlockNode,
    assetBase: string,
    previewUrls: Record<string, string>
  ): string {
    switch (block.type) {
      case 'heading': {
        const tag = `h${Math.max(2, Math.min(6, block.level))}`;
        const dir = detectTextDirection(extractInlinePlain(block.children));
        return `<${tag} dir="${dir}">${this.renderInlines(block.children)}</${tag}>`;
      }
      case 'paragraph': {
        const dir = detectTextDirection(extractInlinePlain(block.children));
        const classes: string[] = [];
        if (block.size === 'xs') classes.push('p-xs');
        else if (block.size === 'sm') classes.push('p-sm');
        if (block.tone === 'muted') classes.push('p-muted');
        else if (block.tone === 'danger') classes.push('p-danger');
        if (block.align === 'center') classes.push('p-center');
        else if (block.align === 'end') classes.push('p-end');
        const clsAttr = classes.length > 0 ? ` class="${classes.join(' ')}"` : '';
        return `<p dir="${dir}"${clsAttr}>${this.renderInlines(block.children)}</p>`;
      }
      case 'horizontalRule':
        return '<hr />';
      case 'blockquote': {
        const dir = detectTextDirection(extractBlocksPlain(block.children));
        return `<blockquote dir="${dir}">${this.renderBlockSequence(block.children, assetBase, previewUrls, 690)}</blockquote>`;
      }
      case 'callout': {
        const dir = detectTextDirection(`${block.title ?? ''} ${extractBlocksPlain(block.children)}`);
        const titleHtml = block.title
          ? `<div class="callout-title">${escapeHtml(block.title)}</div>`
          : '';
        const bodyHtml = this.renderBlockSequence(block.children, assetBase, previewUrls, 680);
        const recreated = `<aside class="callout callout-${escapeHtml(block.variant)}" dir="${dir}">${titleHtml}<div class="callout-body">${bodyHtml}</div></aside>`;
        if (block.snapshotRelativePath) {
          const resolved = previewUrls[block.snapshotRelativePath] ?? `${assetBase}${block.snapshotRelativePath}`;
          const cap = block.title ? `<figcaption>${escapeHtml(block.title)}</figcaption>` : '';
          return `<figure class="flow-diagram"><img class="diagram-img" src="${escapeHtml(resolved)}" alt="${escapeHtml(block.title || 'Visual card')}" />${cap}<details class="snapshot-structured"><summary>Recreated card structure</summary>${recreated}</details></figure>`;
        }
        return recreated;
      }
      case 'list': {
        const tag = block.ordered ? 'ol' : 'ul';
        const startAttr = block.ordered && block.start ? ` start="${block.start}"` : '';
        const listDir = detectTextDirection(block.items.map((i) => extractBlocksPlain(i.blocks)).join(' '));
        const items = block.items
          .map((item) => {
            const itemDir = detectTextDirection(extractBlocksPlain(item.blocks));
            return `<li dir="${itemDir}">${this.renderBlockSequence(item.blocks, assetBase, previewUrls, 700)}</li>`;
          })
          .join('\n');
        return `<${tag}${startAttr} dir="${listDir}">${items}</${tag}>`;
      }
      case 'codeBlock':
        return `<pre dir="ltr"><code class="language-${escapeHtml(block.language ?? 'text')}">${escapeHtml(block.code)}</code></pre>`;
      case 'mathBlock':
        return `<div class="math-block" dir="ltr">$$${escapeHtml(block.latex)}$$</div>`;
      case 'table':
        return this.renderTable(block);
      case 'image':
        return this.renderSingleImageFigure(block, assetBase, previewUrls);
      case 'diagram': {
        const resolved = block.fallbackRelativePath
          ? previewUrls[block.fallbackRelativePath] ?? `${assetBase}${block.fallbackRelativePath}`
          : block.relativePath && !block.source
            ? previewUrls[block.relativePath] ?? `${assetBase}${block.relativePath}`
            : null;
        if (resolved) {
          const cap = block.caption ? `<figcaption>${escapeHtml(block.caption)}</figcaption>` : '';
          return `<figure><img class="diagram-img" src="${escapeHtml(resolved)}" alt="${escapeHtml(block.caption || 'Diagram')}" />${cap}</figure>`;
        }
        if (block.source) {
          return `<pre><code class="language-mermaid">${escapeHtml(block.source)}</code></pre>`;
        }
        return `<blockquote>Diagram unavailable: ${escapeHtml(block.caption || block.diagramType)}</blockquote>`;
      }
      case 'flowDiagram': {
        const isHorizontal = block.direction === 'horizontal' && block.stages.length <= 4;
        const hasAnyConnector = block.stages.some(
          (s, i) => i < block.stages.length - 1 && (s.connectorAfter === 'arrow' || s.connectorAfter === 'line')
        );
        const titleHtml = block.title
          ? `<figcaption class="flow-diagram-title" dir="${detectTextDirection(block.title)}">${escapeHtml(block.title)}</figcaption>`
          : '';
        const arrowSvg = isHorizontal
          ? `<svg width="28" height="16" viewBox="0 0 28 16" fill="none" aria-hidden="true"><line x1="2" y1="8" x2="21" y2="8" stroke="#475569" stroke-width="1.75" /><path d="M18 3.5L25 8L18 12.5" stroke="#475569" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" /></svg>`
          : `<svg width="16" height="28" viewBox="0 0 16 28" fill="none" aria-hidden="true"><line x1="8" y1="2" x2="8" y2="21" stroke="#475569" stroke-width="1.75" /><path d="M3.5 18L8 25L12.5 18" stroke="#475569" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" /></svg>`;
        const lineSvg = isHorizontal
          ? `<svg width="24" height="16" viewBox="0 0 24 16" fill="none" aria-hidden="true"><line x1="2" y1="8" x2="22" y2="8" stroke="#94a3b8" stroke-width="1.5" /></svg>`
          : `<svg width="16" height="24" viewBox="0 0 16 24" fill="none" aria-hidden="true"><line x1="8" y1="2" x2="8" y2="22" stroke="#94a3b8" stroke-width="1.5" /></svg>`;

        const itemsHtml = block.stages
          .map((stage, idx) => {
            const hasExplicitStyle =
              stage.surface !== undefined ||
              stage.hasBorder !== undefined ||
              stage.borderColorRgb !== undefined ||
              stage.borderTone !== undefined ||
              stage.align !== undefined ||
              stage.icon !== undefined ||
              stage.headerBadge !== undefined;

            const stageClasses = ['flow-stage'];
            if (hasExplicitStyle) {
              stageClasses.push('flow-stage-styled');
              if (stage.surface === 'tinted') stageClasses.push('flow-stage-tinted');
              else if (stage.surface === 'card') stageClasses.push('flow-stage-card');
              else if (stage.surface === 'plain') stageClasses.push('flow-stage-plain');
              if (stage.hasBorder === false && !stage.borderColorRgb) {
                stageClasses.push('flow-stage-no-border');
              }
              if (stage.align === 'center') stageClasses.push('flow-stage-center');
              else if (stage.align === 'end') stageClasses.push('flow-stage-end');
            }

            const borderColor = resolveBorderColorCss(stage.borderColorRgb, stage.borderTone);
            const styleAttr = borderColor ? ` style="border: 1.25px solid ${borderColor};"` : '';

            const stageDir = detectTextDirection(
              `${stage.title} ${stage.subtitle ?? ''} ${extractBlocksPlain(stage.blocks)}`
            );
            const badge = stage.badge
              ? `<div class="flow-stage-badge">${escapeHtml(stage.badge)}</div>`
              : '';
            const iconHtml = stage.icon
              ? `<div class="flow-stage-icon">${renderVectorIconSvg(stage.icon)}</div>`
              : '';
            const titleEl = stage.title
              ? `<div class="flow-stage-title">${escapeHtml(stage.title)}</div>`
              : '';
            const headerHtml = stage.headerBadge
              ? `<div class="flow-stage-header" dir="${stageDir}">${titleEl}<span class="status-badge status-badge-${escapeHtml(stage.headerBadge.tone)}">${escapeHtml(stage.headerBadge.text)}</span></div>`
              : titleEl;
            const subtitle = stage.subtitle
              ? `<div class="flow-stage-subtitle">${escapeHtml(stage.subtitle)}</div>`
              : '';
            const body =
              stage.blocks.length > 0
                ? `<div class="flow-stage-body">${this.renderBlockSequence(stage.blocks, assetBase, previewUrls, isHorizontal ? 340 : 660)}</div>`
                : '';
            const stageHtml = `<div class="${stageClasses.join(' ')}" dir="${stageDir}"${styleAttr}>${badge}${iconHtml}${headerHtml}${subtitle}${body}</div>`;
            if (idx < block.stages.length - 1) {
              if (stage.connectorAfter === 'arrow' || stage.connectorAfter === 'line') {
                const labelHtml = stage.connectorLabel
                  ? `<span class="flow-connector-label">${escapeHtml(stage.connectorLabel)}</span>`
                  : '';
                const graphic = stage.connectorAfter === 'arrow' ? arrowSvg : lineSvg;
                return `${stageHtml}<div class="flow-connector">${labelHtml}${graphic}</div>`;
              }
              if (hasAnyConnector) {
                return `${stageHtml}<div class="${isHorizontal ? 'flow-spacer-h' : 'flow-spacer-v'}" aria-hidden="true"></div>`;
              }
            }
            return stageHtml;
          })
          .join('\n');

        const trackClasses = [
          'flow-track',
          isHorizontal ? 'flow-horizontal' : 'flow-vertical',
          !hasAnyConnector ? 'flow-gap-cards' : '',
        ]
          .filter(Boolean)
          .join(' ');
        const figureClasses = block.outerFramed === false ? 'flow-diagram flow-diagram-plain' : 'flow-diagram';
        const figDir = detectTextDirection(
          `${block.title ?? ''} ${block.stages.map((s) => `${s.title} ${extractBlocksPlain(s.blocks)}`).join(' ')}`
        );
        return `<figure class="${figureClasses}" dir="${figDir}">${titleHtml}<div class="${trackClasses}">${itemsHtml}</div></figure>`;
      }
      case 'visualBox': {
        if (
          block.children.length === 0 &&
          !block.title &&
          !block.badge &&
          !block.icon &&
          block.widthPx &&
          block.heightPx &&
          block.fillColorRgb
        ) {
          const [r, g, b] = block.fillColorRgb;
          const radius = block.borderRadiusPx !== undefined ? `${block.borderRadiusPx}px` : '2px';
          return `<span class="visual-box-swatch" aria-hidden="true" style="width:${block.widthPx}px;height:${block.heightPx}px;border-radius:${radius};background-color:rgb(${r}, ${g}, ${b});"></span>`;
        }
        const boxClasses = ['visual-box'];
        if (block.surface === 'tinted') boxClasses.push('visual-box-tinted');
        else if (block.surface === 'card') boxClasses.push('visual-box-card');
        else if (block.surface === 'plain') boxClasses.push('visual-box-plain');
        if (block.hasBorder) boxClasses.push('visual-box-bordered');
        if (block.align === 'center') boxClasses.push('visual-box-center');
        else if (block.align === 'end') boxClasses.push('visual-box-end');

        const borderColor = resolveBorderColorCss(block.borderColorRgb, block.borderTone);
        const styleAttr =
          block.hasBorder || borderColor
            ? ` style="border: 1.25px solid ${borderColor ?? '#cbd5e1'};"`
            : '';
        const boxDir = detectTextDirection(`${block.title ?? ''} ${extractBlocksPlain(block.children)}`);
        const iconHtml = block.icon
          ? `<div class="visual-box-icon">${renderVectorIconSvg(block.icon)}</div>`
          : '';
        let headerHtml = '';
        if (block.title || block.badge) {
          const titleEl = block.title
            ? `<div class="visual-box-title">${escapeHtml(block.title)}</div>`
            : '';
          const badgeEl = block.badge
            ? `<span class="status-badge status-badge-${escapeHtml(block.badge.tone)}">${escapeHtml(block.badge.text)}</span>`
            : '';
          headerHtml =
            block.title && block.badge
              ? `<div class="visual-box-header">${titleEl}${badgeEl}</div>`
              : `${titleEl}${badgeEl}`;
        }
        const bodyHtml = this.renderBlockSequence(block.children, assetBase, previewUrls, 640);
        return `<div class="${boxClasses.join(' ')}" dir="${boxDir}"${styleAttr}>${iconHtml}${headerHtml}${bodyHtml}</div>`;
      }
      case 'visualRow': {
        const rowClasses = ['visual-row'];
        if (block.justify === 'between') rowClasses.push('visual-row-between');
        else if (block.justify === 'center') rowClasses.push('visual-row-center');
        else if (block.justify === 'end') rowClasses.push('visual-row-end');
        const rowDir = detectTextDirection(extractBlocksPlain(block.items));
        const itemsHtml = block.items
          .map((item) => this.renderBlock(item, assetBase, previewUrls))
          .join('\n');
        return `<div class="${rowClasses.join(' ')}" dir="${rowDir}">${itemsHtml}</div>`;
      }
      case 'visualGrid': {
        const cols = Math.max(1, Math.min(6, Math.round(block.columns || 2)));
        const gridDir = detectTextDirection(extractBlocksPlain(block.items));
        const itemsHtml = block.items
          .map((item) => this.renderBlock(item, assetBase, previewUrls))
          .join('\n');
        return `<div class="visual-grid" dir="${gridDir}" style="grid-template-columns: repeat(${cols}, minmax(0, 1fr));">${itemsHtml}</div>`;
      }
      case 'timeline': {
        const headerParts: string[] = [];
        if (block.title) {
          headerParts.push(`<div class="timeline-title">${escapeHtml(block.title)}</div>`);
        }
        if (block.subtitle) {
          headerParts.push(`<div class="timeline-subtitle">${escapeHtml(block.subtitle)}</div>`);
        }
        const headerHtml =
          headerParts.length > 0 ? `<div class="timeline-header">${headerParts.join('')}</div>` : '';

        const lineClass =
          block.connector === 'dashed' ? 'timeline-line timeline-line-dashed' : 'timeline-line';

        const itemsHtml = block.items
          .map((item, idx) => {
            const isLast = idx === block.items.length - 1;
            const markerHtml = block.ordered
              ? `<div class="timeline-marker">${escapeHtml(item.marker || String(idx + 1))}</div>`
              : `<div class="timeline-dot"></div>`;
            const stemHtml =
              !isLast && block.connector !== 'none'
                ? `<div class="${lineClass}" aria-hidden="true"></div>`
                : '';
            const titleHtml = item.title
              ? `<div class="timeline-item-title">${escapeHtml(item.title)}</div>`
              : '';
            const bodyHtml = this.renderBlockSequence(item.blocks, assetBase, previewUrls, 650);
            return `<li class="timeline-item"><div class="timeline-rail">${markerHtml}${stemHtml}</div><div class="timeline-content">${titleHtml}<div class="timeline-item-body">${bodyHtml}</div></div></li>`;
          })
          .join('\n');

        const footerHtml =
          block.footerBlocks && block.footerBlocks.length > 0
            ? `<div class="timeline-footer">${this.renderBlockSequence(block.footerBlocks, assetBase, previewUrls, 650)}</div>`
            : '';

        return `<section class="timeline-card">${headerHtml}<ol class="timeline-list">${itemsHtml}</ol>${footerHtml}</section>`;
      }
      case 'chart': {
        const parts: string[] = [];
        if (block.relativePath) {
          const resolved = previewUrls[block.relativePath] ?? `${assetBase}${block.relativePath}`;
          const capParts = [block.title, block.description].filter(Boolean);
          const cap =
            capParts.length > 0
              ? `<figcaption>${capParts.map((c) => escapeHtml(c!)).join(' — ')}</figcaption>`
              : '';
          parts.push(`<figure><img src="${escapeHtml(resolved)}" alt="${escapeHtml(block.title || 'Chart')}" />${cap}</figure>`);
        }
        if (block.dataTable) {
          parts.push(this.renderTable(block.dataTable));
        }
        return parts.join('\n');
      }
      case 'placeholder':
        return `<blockquote>Unextracted ${escapeHtml(block.originalType)}: ${escapeHtml(block.reason)}</blockquote>`;
    }
  }

  private renderTable(table: TableBlockNode): string {
    const ths = table.headers
      .map((cell, i) => {
        const dir = detectTextDirection(extractInlinePlain(cell.children));
        const align = table.alignments[i] ?? (dir === 'rtl' ? 'right' : 'left');
        const attr = align ? ` style="text-align:${align}"` : '';
        return `<th dir="${dir}"${attr}>${this.renderInlines(cell.children)}</th>`;
      })
      .join('');
    const trs = table.rows
      .map(
        (row) =>
          `<tr>${row
            .map((cell, i) => {
              const dir = detectTextDirection(extractInlinePlain(cell.children));
              const align = table.alignments[i] ?? (dir === 'rtl' ? 'right' : 'left');
              const attr = align ? ` style="text-align:${align}"` : '';
              return `<td dir="${dir}"${attr}>${this.renderInlines(cell.children)}</td>`;
            })
            .join('')}</tr>`
      )
      .join('\n');
    return `<table><thead><tr>${ths}</tr></thead><tbody>${trs}</tbody></table>`;
  }

  private renderInlines(nodes: InlineNode[]): string {
    return nodes
      .map((node) => {
        switch (node.type) {
          case 'text':
            return escapeHtml(node.value);
          case 'strong':
            return `<strong>${this.renderInlines(node.children)}</strong>`;
          case 'emphasis':
            return `<em>${this.renderInlines(node.children)}</em>`;
          case 'underline':
            return `<u>${this.renderInlines(node.children)}</u>`;
          case 'strikethrough':
            return `<del>${this.renderInlines(node.children)}</del>`;
          case 'inlineCode':
            return `<code dir="ltr">${escapeHtml(node.value)}</code>`;
          case 'inlineMath':
            return `<span class="math-inline" dir="ltr">$${escapeHtml(node.latex)}$</span>`;
          case 'link': {
            const inner = this.renderInlines(node.children);
            const display = inner.trim() ? inner : escapeHtml(node.title || node.url);
            if (!node.url) return display;
            return `<a href="${escapeHtml(node.url)}" target="_blank" rel="noopener noreferrer">${display}</a>`;
          }
          case 'footnoteRef':
            return `<sup><a href="#ref-${escapeHtml(node.id)}">[${escapeHtml(node.id)}]</a></sup>`;
          case 'badge':
            return `<span class="status-badge status-badge-${escapeHtml(node.tone)}">${escapeHtml(node.text)}</span>`;
          case 'lineBreak':
            return '<br />';
        }
      })
      .join('');
  }
}

function extractInlinePlain(nodes: InlineNode[]): string {
  return nodes
    .map((n) => {
      switch (n.type) {
        case 'text':
        case 'inlineCode':
          return n.value;
        case 'inlineMath':
          return n.latex;
        case 'badge':
          return n.text;
        case 'strong':
        case 'emphasis':
        case 'underline':
        case 'strikethrough':
        case 'link':
          return extractInlinePlain(n.children);
        case 'footnoteRef':
          return '';
        case 'lineBreak':
          return ' ';
      }
    })
    .join('');
}

function extractBlocksPlain(blocks: BlockNode[]): string {
  return blocks
    .map((b) => {
      if (b.type === 'paragraph' || b.type === 'heading') return extractInlinePlain(b.children);
      if (b.type === 'blockquote' || b.type === 'callout') return extractBlocksPlain(b.children);
      if (b.type === 'visualBox') return `${b.title ?? ''} ${extractBlocksPlain(b.children)}`;
      if (b.type === 'visualRow' || b.type === 'visualGrid') return extractBlocksPlain(b.items);
      if (b.type === 'list') return b.items.map((i) => extractBlocksPlain(i.blocks)).join(' ');
      return '';
    })
    .filter(Boolean)
    .join(' ');
}

function collectHtmlTextSamples(doc: SemanticDocument): string[] {
  const samples: string[] = [];
  if (doc.title) samples.push(doc.title);
  const walk = (sections: DocumentSection[]) => {
    for (const s of sections) {
      if (s.heading) samples.push(s.heading);
      const txt = extractBlocksPlain(s.blocks);
      if (txt) samples.push(txt.slice(0, 300));
      if (samples.length >= 16) return;
      if (s.subsections.length > 0) walk(s.subsections);
    }
  };
  walk(doc.sections);
  return samples;
}

function countDistinctSourceConversations(sections: DocumentSection[]): number {
  const keys = new Set<string>();
  const walk = (items: DocumentSection[]) => {
    for (const s of items) {
      if (s.sources) {
        for (const src of s.sources) {
          const key = src.conversationId || src.conversationUrl;
          if (key) keys.add(key);
        }
      }
      if (s.subsections.length > 0) {
        walk(s.subsections);
      }
    }
  };
  walk(sections);
  return keys.size;
}

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function clampByte(n: number): number {
  return Math.max(0, Math.min(255, Math.round(n)));
}

function resolveToneColorHex(tone: VisualTone | undefined): string | null {
  switch (tone) {
    case 'success':
      return '#16a34a';
    case 'danger':
      return '#dc2626';
    case 'warning':
      return '#d97706';
    case 'info':
      return '#0284c7';
    default:
      return null;
  }
}

function resolveBorderColorCss(
  rgb: [number, number, number] | undefined,
  tone: VisualTone | undefined
): string | null {
  if (rgb) {
    return `rgb(${clampByte(rgb[0])}, ${clampByte(rgb[1])}, ${clampByte(rgb[2])})`;
  }
  return resolveToneColorHex(tone);
}

function resolveIconColorCss(icon: VectorIconSpec): string {
  if (icon.colorRgb) {
    return `rgb(${clampByte(icon.colorRgb[0])}, ${clampByte(icon.colorRgb[1])}, ${clampByte(icon.colorRgb[2])})`;
  }
  return resolveToneColorHex(icon.tone) ?? '#334155';
}

function renderVectorIconSvg(icon: VectorIconSpec): string {
  const size = Math.max(14, Math.min(36, Math.round(icon.sizePx ?? 20)));
  const color = resolveIconColorCss(icon);
  const shapes: string[] = [];

  for (const p of icon.paths) {
    const attrs = [`d="${escapeHtml(p.d)}"`];
    if (p.fillRule) attrs.push(`fill-rule="${escapeHtml(p.fillRule)}"`);
    if (p.clipRule) attrs.push(`clip-rule="${escapeHtml(p.clipRule)}"`);
    if (p.stroke) {
      attrs.push('fill="none"', `stroke="${escapeHtml(color)}"`);
      if (p.strokeWidth) attrs.push(`stroke-width="${Number(p.strokeWidth) || 1.75}"`);
      attrs.push('stroke-linecap="round"', 'stroke-linejoin="round"');
    } else {
      attrs.push(`fill="${escapeHtml(color)}"`);
    }
    shapes.push(`<path ${attrs.join(' ')} />`);
  }

  for (const c of icon.circles ?? []) {
    const attrs = [`cx="${Number(c.cx)}"`, `cy="${Number(c.cy)}"`, `r="${Number(c.r)}"`];
    if (c.stroke) {
      attrs.push('fill="none"', `stroke="${escapeHtml(color)}"`, `stroke-width="${Number(c.strokeWidth) || 1.75}"`);
    } else {
      attrs.push(`fill="${escapeHtml(color)}"`);
    }
    shapes.push(`<circle ${attrs.join(' ')} />`);
  }

  for (const r of icon.rects ?? []) {
    const attrs = [
      `x="${Number(r.x)}"`,
      `y="${Number(r.y)}"`,
      `width="${Number(r.width)}"`,
      `height="${Number(r.height)}"`,
    ];
    if (r.rx !== undefined) attrs.push(`rx="${Number(r.rx)}"`);
    if (r.stroke) {
      attrs.push('fill="none"', `stroke="${escapeHtml(color)}"`, `stroke-width="${Number(r.strokeWidth) || 1.75}"`);
    } else {
      attrs.push(`fill="${escapeHtml(color)}"`);
    }
    shapes.push(`<rect ${attrs.join(' ')} />`);
  }

  for (const l of icon.lines ?? []) {
    shapes.push(
      `<line x1="${Number(l.x1)}" y1="${Number(l.y1)}" x2="${Number(l.x2)}" y2="${Number(l.y2)}" stroke="${escapeHtml(color)}" stroke-width="${Number(l.strokeWidth) || 1.75}" stroke-linecap="round" />`
    );
  }

  for (const pg of icon.polygons ?? []) {
    const attrs = [`points="${escapeHtml(pg.points)}"`];
    if (pg.stroke) {
      attrs.push('fill="none"', `stroke="${escapeHtml(color)}"`, 'stroke-width="1.75"', 'stroke-linejoin="round"');
    } else {
      attrs.push(`fill="${escapeHtml(color)}"`);
    }
    shapes.push(`<polygon ${attrs.join(' ')} />`);
  }

  for (const pl of icon.polylines ?? []) {
    shapes.push(
      `<polyline points="${escapeHtml(pl.points)}" fill="none" stroke="${escapeHtml(color)}" stroke-width="${Number(pl.strokeWidth) || 1.75}" stroke-linecap="round" stroke-linejoin="round" />`
    );
  }

  return `<svg width="${size}" height="${size}" viewBox="${escapeHtml(icon.viewBox || '0 0 24 24')}" fill="none" aria-hidden="true">${shapes.join('')}</svg>`;
}
