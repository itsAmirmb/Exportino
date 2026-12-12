import type {
  BlockNode,
  DocumentSection,
  InlineNode,
  SemanticDocument,
  TableAlignment,
  TableBlockNode,
} from '../model/documentModel';
import type { DocumentRenderer, RenderOptions, RenderedOutput } from './rendererInterface';

export class MarkdownRenderer implements DocumentRenderer {
  public readonly format = 'markdown' as const;
  public readonly displayName = 'Markdown';
  public readonly fileExtension = 'md';

  public render(doc: SemanticDocument, options: RenderOptions = {}): RenderedOutput {
    const assetBase = options.assetBasePath ?? '';
    const chunks: string[] = [];

    if (doc.title) {
      chunks.push(`# ${doc.title}`);
    }

    for (const section of doc.sections) {
      const rendered = this.renderSection(section, assetBase);
      if (rendered.trim()) {
        chunks.push(rendered);
      }
    }

    if (doc.references.length > 0) {
      const refLines = doc.references.map((ref) => {
        const titlePart = ref.title && ref.title !== ref.url ? `${ref.title} — ` : '';
        return `[^${ref.id}]: ${titlePart}${ref.url}`;
      });
      chunks.push(`## References\n\n${refLines.join('\n')}`);
    }

    const content = `${chunks.join('\n\n').replace(/\n{3,}/g, '\n\n').trim()}\n`;

    return {
      format: this.format,
      primaryFilename: 'document.md',
      mimeType: 'text/markdown;charset=utf-8',
      content,
    };
  }

  private renderSection(section: DocumentSection, assetBase: string): string {
    const parts: string[] = [];

    if (section.heading) {
      const hashes = '#'.repeat(Math.max(2, Math.min(6, section.level)));
      parts.push(`${hashes} ${section.heading}`);
    }

    for (const block of section.blocks) {
      const rendered = this.renderBlock(block, assetBase);
      if (rendered.trim()) {
        parts.push(rendered);
      }
    }

    for (const sub of section.subsections) {
      const renderedSub = this.renderSection(sub, assetBase);
      if (renderedSub.trim()) {
        parts.push(renderedSub);
      }
    }

    return parts.join('\n\n');
  }

  private renderBlock(block: BlockNode, assetBase: string, indent = ''): string {
    switch (block.type) {
      case 'heading': {
        const hashes = '#'.repeat(Math.max(2, Math.min(6, block.level)));
        return `${indent}${hashes} ${this.renderInlines(block.children)}`;
      }
      case 'paragraph': {
        return `${indent}${this.renderInlines(block.children)}`;
      }
      case 'horizontalRule': {
        return `${indent}---`;
      }
      case 'blockquote': {
        const inner = block.children
          .map((child) => this.renderBlock(child, assetBase, ''))
          .filter(Boolean)
          .join('\n\n');
        return inner
          .split('\n')
          .map((line) => (line.trim() ? `${indent}> ${line}` : `${indent}>`))
          .join('\n');
      }
      case 'list': {
        const start = block.start ?? 1;
        return block.items
          .map((item, idx) => {
            const marker = block.ordered ? `${start + idx}. ` : '- ';
            const childIndent = `${indent}${' '.repeat(marker.length)}`;
            const renderedBlocks = item.blocks.map((child, childIdx) => {
              if (childIdx === 0 && child.type === 'paragraph') {
                return `${indent}${marker}${this.renderInlines(child.children)}`;
              }
              if (childIdx === 0) {
                const raw = this.renderBlock(child, assetBase, '');
                const lines = raw.split('\n');
                return lines
                  .map((l, li) => (li === 0 ? `${indent}${marker}${l}` : `${childIndent}${l}`))
                  .join('\n');
              }
              if (child.type === 'list') {
                return this.renderBlock(child, assetBase, childIndent);
              }
              return this.renderBlock(child, assetBase, childIndent);
            });
            return renderedBlocks.join('\n');
          })
          .join('\n');
      }
      case 'codeBlock': {
        const fence = this.chooseFence(block.code);
        const lang = block.language ?? '';
        const header = block.filename ? `${indent}<!-- file: ${block.filename} -->\n` : '';
        const codeLines = block.code
          .split('\n')
          .map((l) => `${indent}${l}`)
          .join('\n');
        return `${header}${indent}${fence}${lang}\n${codeLines}\n${indent}${fence}`;
      }
      case 'mathBlock': {
        if (block.degraded && !block.latex) {
          return `${indent}> [Mathematical expression unavailable: ${block.fallbackText ?? 'unreadable equation'}]`;
        }
        const latexLines = block.latex
          .split('\n')
          .map((l) => `${indent}${l}`)
          .join('\n');
        return `${indent}$$\n${latexLines}\n${indent}$$`;
      }
      case 'table': {
        return this.renderTable(block, indent);
      }
      case 'image': {
        if (block.status === 'unavailable' || !block.relativePath) {
          const reason = block.warningMessage || 'Original image source could not be retrieved.';
          return `${indent}> [Image unavailable: ${block.alt} — ${reason}]`;
        }
        const imgPath = `${assetBase}${block.relativePath}`;
        const altEscaped = block.alt.replace(/[\[\]]/g, '\\$&');
        const imgMd = `${indent}![${altEscaped}](${imgPath})`;
        if (block.caption && block.caption !== block.alt) {
          return `${imgMd}\n${indent}*${block.caption}*`;
        }
        return imgMd;
      }
      case 'diagram': {
        const parts: string[] = [];
        if (block.source) {
          const fence = this.chooseFence(block.source);
          parts.push(`${indent}${fence}mermaid\n${block.source}\n${indent}${fence}`);
          if (block.fallbackRelativePath) {
            const label = block.caption || 'Rendered diagram';
            parts.push(`${indent}![${label}](${assetBase}${block.fallbackRelativePath})`);
          }
        } else if (block.relativePath) {
          const label = block.caption || `${block.diagramType} diagram`;
          parts.push(`${indent}![${label}](${assetBase}${block.relativePath})`);
        } else {
          parts.push(
            `${indent}> [Diagram unavailable: ${block.caption || block.diagramType} — ${block.warningMessage || 'source inaccessible'}]`
          );
        }
        if (block.caption && !block.fallbackRelativePath && block.source) {
          parts.push(`${indent}*${block.caption}*`);
        }
        return parts.join('\n\n');
      }
      case 'flowDiagram': {
        const parts: string[] = [];
        const hasRealConnectors = block.stages.some(
          (s, i) => i < block.stages.length - 1 && (s.connectorAfter === 'arrow' || s.connectorAfter === 'line')
        );
        const label = block.title || (hasRealConnectors ? 'Structured flow diagram' : 'Visual card group');
        if (block.relativePath) {
          parts.push(`${indent}![${label.replace(/[\[\]]/g, '\\$&')}](${assetBase}${block.relativePath})`);
        }
        if (block.mermaidSource) {
          const fence = this.chooseFence(block.mermaidSource);
          const mermaidIndented = block.mermaidSource
            .split('\n')
            .map((l) => `${indent}${l}`)
            .join('\n');
          parts.push(`${indent}${fence}mermaid\n${mermaidIndented}\n${indent}${fence}`);
        } else if (!block.relativePath && block.stages.length > 0) {
          const arrow = block.direction === 'horizontal' ? '→' : '↓';
          const fallbackLines = block.stages.map((s, idx) => {
            const heading = s.badge ? `${s.badge} — ${s.title}` : s.title;
            const body = s.blocks
              .map((b) => this.renderBlock(b, assetBase, ''))
              .filter(Boolean)
              .join(' ');
            const line = `${indent}${idx + 1}. **${heading}**${body ? `: ${body}` : ''}`;
            if (idx < block.stages.length - 1 && (s.connectorAfter === 'arrow' || s.connectorAfter === 'line')) {
              const glyph = s.connectorAfter === 'arrow' ? arrow : '│';
              const edge = s.connectorLabel ? ` ${glyph} *(${s.connectorLabel})*` : ` ${glyph}`;
              return `${line}\n${indent}   ${edge}`;
            }
            return line;
          });
          parts.push(fallbackLines.join('\n'));
        }
        return parts.join('\n\n');
      }
      case 'callout': {
        const innerParts: string[] = [];
        if (block.title) {
          innerParts.push(`**${block.title}**`);
        }
        for (const child of block.children) {
          const rendered = this.renderBlock(child, assetBase, '');
          if (rendered.trim()) innerParts.push(rendered);
        }
        const combined = innerParts.join('\n\n');
        return combined
          .split('\n')
          .map((line) => (line.trim() ? `${indent}> ${line}` : `${indent}>`))
          .join('\n');
      }
      case 'chart': {
        const parts: string[] = [];
        const label = block.title || 'Chart visualization';
        if (block.relativePath) {
          parts.push(`${indent}![${label}](${assetBase}${block.relativePath})`);
        } else {
          parts.push(
            `${indent}> [Chart visual unavailable: ${label} — ${block.warningMessage || 'canvas could not be exported'}]`
          );
        }
        if (block.dataTable) {
          parts.push(this.renderTable(block.dataTable, indent));
        }
        return parts.join('\n\n');
      }
      case 'placeholder': {
        return `${indent}> [Unextracted ${block.originalType}: ${block.reason}]`;
      }
    }
  }

  private renderTable(table: TableBlockNode, indent = ''): string {
    const colCount = Math.max(
      table.headers.length,
      ...table.rows.map((r) => r.length),
      1
    );

    const headerCells = Array.from({ length: colCount }, (_, idx) => {
      const cell = table.headers[idx];
      return cell ? this.escapeTableCell(this.renderInlines(cell.children)) : '';
    });

    const alignRow = Array.from({ length: colCount }, (_, idx) =>
      this.alignmentMarker(table.alignments[idx] ?? null)
    );

    const bodyRows = table.rows.map((row) =>
      Array.from({ length: colCount }, (_, idx) => {
        const cell = row[idx];
        return cell ? this.escapeTableCell(this.renderInlines(cell.children)) : '';
      })
    );

    const lines = [
      `${indent}| ${headerCells.join(' | ')} |`,
      `${indent}| ${alignRow.join(' | ')} |`,
      ...bodyRows.map((row) => `${indent}| ${row.join(' | ')} |`),
    ];

    return lines.join('\n');
  }

  private alignmentMarker(align: TableAlignment): string {
    if (align === 'left') return ':---';
    if (align === 'center') return ':---:';
    if (align === 'right') return '---:';
    return '---';
  }

  private escapeTableCell(value: string): string {
    return value.replace(/\|/g, '\\|').replace(/\n/g, '<br>');
  }

  private renderInlines(nodes: InlineNode[]): string {
    return nodes.map((n) => this.renderInline(n)).join('');
  }

  private renderInline(node: InlineNode): string {
    switch (node.type) {
      case 'text':
        return node.value;
      case 'strong':
        return `**${this.renderInlines(node.children)}**`;
      case 'emphasis':
        return `*${this.renderInlines(node.children)}*`;
      case 'underline':
        return `<u>${this.renderInlines(node.children)}</u>`;
      case 'strikethrough':
        return `~~${this.renderInlines(node.children)}~~`;
      case 'inlineCode': {
        if (node.value.includes('`')) {
          return `\`\` ${node.value} \`\``;
        }
        return `\`${node.value}\``;
      }
      case 'inlineMath': {
        return `$${node.latex}$`;
      }
      case 'link': {
        const label = this.renderInlines(node.children) || node.url;
        if (!node.url) return label;
        const titlePart = node.title ? ` "${node.title.replace(/"/g, '\\"')}"` : '';
        return `[${label}](${node.url}${titlePart})`;
      }
      case 'footnoteRef':
        return `[^${node.id}]`;
      case 'lineBreak':
        return '  \n';
    }
  }

  private chooseFence(code: string): string {
    const matches = code.match(/`{3,}/g);
    if (!matches) return '```';
    const maxRun = Math.max(...matches.map((m) => m.length));
    return '`'.repeat(maxRun + 1);
  }
}
