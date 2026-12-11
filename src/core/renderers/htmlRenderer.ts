import type {
  BlockNode,
  DocumentSection,
  InlineNode,
  SemanticDocument,
  TableBlockNode,
} from '../model/documentModel';
import type { DocumentRenderer, RenderOptions, RenderedOutput } from './rendererInterface';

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

    const bodyParts: string[] = [];
    if (doc.title) {
      bodyParts.push(`<h1>${escapeHtml(doc.title)}</h1>`);
    }
    for (const section of doc.sections) {
      bodyParts.push(this.renderSection(section, assetBase, previewUrls));
    }
    if (doc.references.length > 0) {
      const items = doc.references
        .map(
          (r) =>
            `<li id="ref-${escapeHtml(r.id)}"><a href="${escapeHtml(r.url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(r.title || r.label)}</a></li>`
        )
        .join('\n');
      bodyParts.push(`<section class="references"><h2>References</h2><ol>${items}</ol></section>`);
    }

    const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${escapeHtml(doc.title ?? 'Exported Document')}</title>
  <style>
    body { font-family: Georgia, serif; max-width: 740px; margin: 2.5rem auto; padding: 0 1.25rem; line-height: 1.7; color: #0f172a; }
    h1, h2, h3, h4 { font-family: system-ui, sans-serif; line-height: 1.25; }
    pre { background: #0f172a; color: #f8fafc; padding: 1rem; border-radius: 6px; overflow-x: auto; }
    code { font-family: ui-monospace, monospace; font-size: 0.9em; }
    table { border-collapse: collapse; width: 100%; margin: 1rem 0; }
    th, td { border: 1px solid #cbd5e1; padding: 0.5rem 0.75rem; }
    th { background: #f8fafc; }
    img { max-width: 100%; height: auto; border-radius: 6px; }
    blockquote { margin: 1rem 0; padding: 0.75rem 1rem; background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 6px; }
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
    };
  }

  private renderSection(
    section: DocumentSection,
    assetBase: string,
    previewUrls: Record<string, string>
  ): string {
    const parts: string[] = [];
    if (section.heading) {
      const tag = `h${Math.max(2, Math.min(6, section.level))}`;
      parts.push(`<${tag}>${escapeHtml(section.heading)}</${tag}>`);
    }
    for (const block of section.blocks) {
      parts.push(this.renderBlock(block, assetBase, previewUrls));
    }
    for (const sub of section.subsections) {
      parts.push(this.renderSection(sub, assetBase, previewUrls));
    }
    return `<section data-section-kind="${section.kind}">${parts.join('\n')}</section>`;
  }

  private renderBlock(
    block: BlockNode,
    assetBase: string,
    previewUrls: Record<string, string>
  ): string {
    switch (block.type) {
      case 'heading': {
        const tag = `h${Math.max(2, Math.min(6, block.level))}`;
        return `<${tag}>${this.renderInlines(block.children)}</${tag}>`;
      }
      case 'paragraph':
        return `<p>${this.renderInlines(block.children)}</p>`;
      case 'horizontalRule':
        return '<hr />';
      case 'blockquote':
        return `<blockquote>${block.children.map((c) => this.renderBlock(c, assetBase, previewUrls)).join('\n')}</blockquote>`;
      case 'list': {
        const tag = block.ordered ? 'ol' : 'ul';
        const startAttr = block.ordered && block.start ? ` start="${block.start}"` : '';
        const items = block.items
          .map((item) => `<li>${item.blocks.map((b) => this.renderBlock(b, assetBase, previewUrls)).join('\n')}</li>`)
          .join('\n');
        return `<${tag}${startAttr}>${items}</${tag}>`;
      }
      case 'codeBlock':
        return `<pre><code class="language-${escapeHtml(block.language ?? 'text')}">${escapeHtml(block.code)}</code></pre>`;
      case 'mathBlock':
        return `<div class="math-block">$$${escapeHtml(block.latex)}$$</div>`;
      case 'table':
        return this.renderTable(block);
      case 'image': {
        if (block.status === 'unavailable' || !block.relativePath) {
          return `<blockquote>Image unavailable: ${escapeHtml(block.alt)} — ${escapeHtml(block.warningMessage ?? '')}</blockquote>`;
        }
        const resolved = previewUrls[block.relativePath] ?? `${assetBase}${block.relativePath}`;
        const cap = block.caption ? `<figcaption>${escapeHtml(block.caption)}</figcaption>` : '';
        return `<figure><img src="${escapeHtml(resolved)}" alt="${escapeHtml(block.alt)}" />${cap}</figure>`;
      }
      case 'diagram': {
        const resolved = block.fallbackRelativePath
          ? previewUrls[block.fallbackRelativePath] ?? `${assetBase}${block.fallbackRelativePath}`
          : block.relativePath && !block.source
            ? previewUrls[block.relativePath] ?? `${assetBase}${block.relativePath}`
            : null;
        if (resolved) {
          return `<figure><img src="${escapeHtml(resolved)}" alt="${escapeHtml(block.caption || 'Diagram')}" /></figure>`;
        }
        if (block.source) {
          return `<pre><code class="language-mermaid">${escapeHtml(block.source)}</code></pre>`;
        }
        return `<blockquote>Diagram unavailable: ${escapeHtml(block.caption || block.diagramType)}</blockquote>`;
      }
      case 'chart': {
        const parts: string[] = [];
        if (block.relativePath) {
          const resolved = previewUrls[block.relativePath] ?? `${assetBase}${block.relativePath}`;
          parts.push(`<figure><img src="${escapeHtml(resolved)}" alt="${escapeHtml(block.title || 'Chart')}" /></figure>`);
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
        const align = table.alignments[i];
        const attr = align ? ` style="text-align:${align}"` : '';
        return `<th${attr}>${this.renderInlines(cell.children)}</th>`;
      })
      .join('');
    const trs = table.rows
      .map(
        (row) =>
          `<tr>${row
            .map((cell, i) => {
              const align = table.alignments[i];
              const attr = align ? ` style="text-align:${align}"` : '';
              return `<td${attr}>${this.renderInlines(cell.children)}</td>`;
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
            return `<code>${escapeHtml(node.value)}</code>`;
          case 'inlineMath':
            return `<span class="math-inline">$${escapeHtml(node.latex)}$</span>`;
          case 'link':
            return `<a href="${escapeHtml(node.url)}" target="_blank" rel="noopener noreferrer">${this.renderInlines(node.children)}</a>`;
          case 'footnoteRef':
            return `<sup><a href="#ref-${escapeHtml(node.id)}">[${escapeHtml(node.id)}]</a></sup>`;
          case 'lineBreak':
            return '<br />';
        }
      })
      .join('');
  }
}

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}
