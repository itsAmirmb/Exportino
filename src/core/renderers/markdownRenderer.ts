import type {
  BlockNode,
  DocumentSection,
  ImageBlockNode,
  InlineNode,
  SemanticDocument,
  SourceLinkRef,
  TableAlignment,
  TableBlockNode,
} from '../model/documentModel';
import { isSafeHttpUrl } from '../navigation/sourceLinks';
import {
  applyMarkdownRtl,
  detectTextDirection,
  isolateLtrRunsInRtl,
  type TextDirection,
} from './bidiUtils';
import {
  groupBlocksWithImageRuns,
  planImageRows,
  WEB_IMAGE_LAYOUT_DEFAULTS,
} from './imageLayoutPlanner';
import type { DocumentRenderer, RenderOptions, RenderedOutput } from './rendererInterface';
import { buildDocumentToc, type DocumentToc } from './tocBuilder';

export class MarkdownRenderer implements DocumentRenderer {
  public readonly format = 'markdown' as const;
  public readonly displayName = 'Markdown';
  public readonly fileExtension = 'md';

  public render(doc: SemanticDocument, options: RenderOptions = {}): RenderedOutput {
    const assetBase = options.assetBasePath ?? '';
    const includeSourceLinks = options.includeSourceLinks === true;
    const includeToc = options.includeTableOfContents === true;
    const isMultiConv = countDistinctSourceConversations(doc.sections) > 1;
    const chunks: string[] = [];

    if (doc.title) {
      const titleDir = detectTextDirection(doc.title);
      const formattedTitle =
        titleDir === 'rtl'
          ? applyMarkdownRtl(isolateLtrRunsInRtl(doc.title), 'rtl')
          : doc.title;
      chunks.push(`# ${formattedTitle}`);
    }

    const toc = includeToc ? buildDocumentToc(doc) : null;
    if (toc && toc.entries.length > 0) {
      const tocLines = toc.entries.map((entry) => {
        const indent = '  '.repeat(entry.depth);
        const dir = detectTextDirection(entry.title);
        const displayTitle =
          dir === 'rtl' ? isolateLtrRunsInRtl(entry.title) : entry.title;
        const safeLabel = escapeMarkdownLinkLabel(`${entry.number}. ${displayTitle}`);
        const link = `[${safeLabel}](#${entry.id})`;
        return `${indent}- ${applyMarkdownRtl(link, dir)}`;
      });
      chunks.push(`## Table of Contents\n\n${tocLines.join('\n')}`);
    }

    for (const section of doc.sections) {
      const rendered = this.renderSection(
        section,
        assetBase,
        isMultiConv,
        includeSourceLinks,
        toc
      );
      if (rendered.trim()) {
        chunks.push(rendered);
      }
    }

    if (doc.references.length > 0) {
      const refLines = doc.references.map((ref) => {
        const titlePart = ref.title && ref.title !== ref.url ? `${ref.title} — ` : '';
        return `[^${ref.id}]: ${titlePart}${ref.url}`;
      });
      const refAnchor = toc?.referencesEntry
        ? `<a id="${escapeHtmlAttr(toc.referencesEntry.id)}"></a>\n\n`
        : '';
      chunks.push(`${refAnchor}## References\n\n${refLines.join('\n')}`);
    }

    const content = `${chunks.join('\n\n').replace(/\n{3,}/g, '\n\n').trim()}\n`;

    return {
      format: this.format,
      primaryFilename: 'document.md',
      mimeType: 'text/markdown;charset=utf-8',
      content,
      tocEntries: toc?.entries,
    };
  }

  private renderSection(
    section: DocumentSection,
    assetBase: string,
    isMultiConv: boolean,
    includeSourceLinks: boolean,
    toc: DocumentToc | null
  ): string {
    const parts: string[] = [];
    const secTocEntry = toc?.sectionEntryMap.get(section.id);

    if (section.heading) {
      const hashes = '#'.repeat(Math.max(2, Math.min(6, section.level)));
      const dir = detectTextDirection(section.heading);
      const formattedHeading =
        dir === 'rtl'
          ? applyMarkdownRtl(isolateLtrRunsInRtl(section.heading), 'rtl')
          : section.heading;
      if (secTocEntry) {
        parts.push(`<a id="${escapeHtmlAttr(secTocEntry.id)}"></a>`);
      }
      parts.push(`${hashes} ${formattedHeading}`);
    } else if (secTocEntry) {
      // Fallback headingless section referenced by TOC: emit anchor directly before section content
      parts.push(`<a id="${escapeHtmlAttr(secTocEntry.id)}"></a>`);
    }

    if (includeSourceLinks) {
      const sourceLine = this.renderSourceLinks(section.sources, isMultiConv);
      if (sourceLine) {
        parts.push(sourceLine);
      }
    }

    const renderedBlocks = this.renderBlockSequence(section.blocks, assetBase, '', 760, {
      sectionId: section.id,
      toc,
    });
    if (renderedBlocks.trim()) {
      parts.push(renderedBlocks);
    }

    for (const sub of section.subsections) {
      const renderedSub = this.renderSection(
        sub,
        assetBase,
        isMultiConv,
        includeSourceLinks,
        toc
      );
      if (renderedSub.trim()) {
        parts.push(renderedSub);
      }
    }

    return parts.join('\n\n');
  }

  private renderSourceLinks(
    sources: SourceLinkRef[] | undefined,
    isMultiConv: boolean
  ): string | null {
    if (!sources || sources.length === 0) return null;
    const seen = new Set<string>();
    const links: string[] = [];

    for (const ref of sources) {
      if (!ref.deepLinkUrl || !isSafeHttpUrl(ref.deepLinkUrl)) continue;
      if (seen.has(ref.deepLinkUrl)) continue;
      seen.add(ref.deepLinkUrl);

      const roleWord =
        ref.role === 'user' ? 'Prompt' : ref.role === 'assistant' ? 'Response' : 'Message';
      const baseLabel =
        isMultiConv && ref.conversationTitle
          ? `${roleWord} — ${ref.conversationTitle} ↗`
          : `Original ${roleWord.toLowerCase()} ↗`;
      const escapedLabel = escapeMarkdownLinkLabel(baseLabel);
      links.push(`[${escapedLabel}](${ref.deepLinkUrl})`);
    }

    if (links.length === 0) return null;
    return `*${links.join(' · ')}*`;
  }

  private renderBlockSequence(
    blocks: BlockNode[],
    assetBase: string,
    indent = '',
    availableWidth = 760,
    tocContext?: { sectionId: string; toc: DocumentToc | null }
  ): string {
    const grouped = groupBlocksWithImageRuns(blocks);
    const out: string[] = [];

    for (const item of grouped) {
      if (item.kind === 'imageRun') {
        const renderedRun = this.renderImageRun(item.images, assetBase, indent, availableWidth);
        if (renderedRun.trim()) out.push(renderedRun);
        continue;
      }

      const blockTocEntry = tocContext?.toc?.blockHeadingEntryMap.get(
        `${tocContext.sectionId}::block-${item.originalIndex}`
      );
      if (blockTocEntry) {
        out.push(`${indent}<a id="${escapeHtmlAttr(blockTocEntry.id)}"></a>`);
      }
      const rendered = this.renderBlock(item.block, assetBase, indent);
      if (rendered.trim()) {
        out.push(rendered);
      }
    }

    return out.join('\n\n');
  }

  private renderImageRun(
    images: ImageBlockNode[],
    assetBase: string,
    indent: string,
    availableWidth: number
  ): string {
    if (images.length === 1) {
      return this.renderBlock(images[0], assetBase, indent);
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

    const chunks: string[] = [];
    for (const row of rows) {
      if (row.columns === 1) {
        chunks.push(this.renderBlock(images[row.items[0].index], assetBase, indent));
        continue;
      }

      const rowHasCaptions = row.items.some((cell) => {
        const img = images[cell.index];
        return Boolean(img.caption && img.caption !== img.alt);
      });

      if (rowHasCaptions) {
        const tds = row.items
          .map((cell) => {
            const img = images[cell.index];
            const imgPath = `${assetBase}${img.relativePath!}`;
            const w = Math.round(cell.drawWidth);
            const cap =
              img.caption && img.caption !== img.alt
                ? `<br /><em>${escapeHtmlAttr(img.caption)}</em>`
                : '';
            return `<td valign="top"><img src="${escapeHtmlAttr(imgPath)}" alt="${escapeHtmlAttr(img.alt)}" width="${w}" />${cap}</td>`;
          })
          .join('');
        chunks.push(`${indent}<table><tr>${tds}</tr></table>`);
      } else {
        const imgs = row.items
          .map((cell) => {
            const img = images[cell.index];
            const imgPath = `${assetBase}${img.relativePath!}`;
            const w = Math.round(cell.drawWidth);
            return `<img src="${escapeHtmlAttr(imgPath)}" alt="${escapeHtmlAttr(img.alt)}" width="${w}" />`;
          })
          .join(' ');
        chunks.push(`${indent}<p>${imgs}</p>`);
      }
    }

    return chunks.join('\n\n');
  }

  private renderBlock(block: BlockNode, assetBase: string, indent = ''): string {
    switch (block.type) {
      case 'heading': {
        const hashes = '#'.repeat(Math.max(2, Math.min(6, block.level)));
        const plain = extractInlinesPlainText(block.children);
        const dir = detectTextDirection(plain);
        const body = applyMarkdownRtl(this.renderInlines(block.children, dir), dir);
        return `${indent}${hashes} ${body}`;
      }
      case 'paragraph': {
        const plain = extractInlinesPlainText(block.children);
        const dir = detectTextDirection(plain);
        const body = applyMarkdownRtl(this.renderInlines(block.children, dir), dir);
        return `${indent}${body}`;
      }
      case 'horizontalRule': {
        return `${indent}---`;
      }
      case 'blockquote': {
        const inner = this.renderBlockSequence(block.children, assetBase, '', 680);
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
                const plain = extractInlinesPlainText(child.children);
                const dir = detectTextDirection(plain);
                const body = applyMarkdownRtl(this.renderInlines(child.children, dir), dir);
                return `${indent}${marker}${body}`;
              }
              if (childIdx === 0) {
                const raw = this.renderBlock(child, assetBase, '');
                const lines = raw.split('\n');
                return lines
                  .map((l, li) => (li === 0 ? `${indent}${marker}${l}` : `${childIndent}${l}`))
                  .join('\n');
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
        const targetWidth = computeMarkdownImageWidth({
          displayWidth: block.displayWidth,
          naturalWidth: block.width,
          naturalHeight: block.height,
          isDiagramOrChart: false,
        });
        const imgMd = `${indent}<img src="${escapeHtmlAttr(imgPath)}" alt="${escapeHtmlAttr(block.alt)}" width="${targetWidth}" />`;
        if (block.caption && block.caption !== block.alt) {
          const capDir = detectTextDirection(block.caption);
          const capText =
            capDir === 'rtl' ? isolateLtrRunsInRtl(block.caption) : block.caption;
          return `${imgMd}\n${indent}${applyMarkdownRtl(`*${capText}*`, capDir)}`;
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
            parts.push(
              `${indent}<img src="${escapeHtmlAttr(`${assetBase}${block.fallbackRelativePath}`)}" alt="${escapeHtmlAttr(label)}" width="620" />`
            );
          }
        } else if (block.relativePath) {
          const label = block.caption || `${block.diagramType} diagram`;
          parts.push(
            `${indent}<img src="${escapeHtmlAttr(`${assetBase}${block.relativePath}`)}" alt="${escapeHtmlAttr(label)}" width="620" />`
          );
        } else {
          parts.push(
            `${indent}> [Diagram unavailable: ${block.caption || block.diagramType} — ${block.warningMessage || 'source inaccessible'}]`
          );
        }
        if (block.caption && !block.fallbackRelativePath && block.source) {
          const capDir = detectTextDirection(block.caption);
          const capText =
            capDir === 'rtl' ? isolateLtrRunsInRtl(block.caption) : block.caption;
          parts.push(`${indent}${applyMarkdownRtl(`*${capText}*`, capDir)}`);
        }
        return parts.join('\n\n');
      }
      case 'flowDiagram': {
        const parts: string[] = [];
        const hasRealConnectors = block.stages.some(
          (s, i) =>
            i < block.stages.length - 1 &&
            (s.connectorAfter === 'arrow' || s.connectorAfter === 'line')
        );
        const label =
          block.title || (hasRealConnectors ? 'Structured flow diagram' : 'Visual card group');
        if (block.relativePath) {
          parts.push(
            `${indent}<img src="${escapeHtmlAttr(`${assetBase}${block.relativePath}`)}" alt="${escapeHtmlAttr(label)}" width="640" />`
          );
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
            const baseHeading = s.badge ? `${s.badge} — ${s.title}` : s.title;
            const heading = s.headerBadge
              ? `${baseHeading} [${s.headerBadge.text}]`
              : baseHeading;
            const body = s.blocks
              .map((b) => this.renderBlock(b, assetBase, ''))
              .filter(Boolean)
              .join(' ');
            const dir = detectTextDirection(`${heading} ${body}`);
            const fmtHeading = dir === 'rtl' ? isolateLtrRunsInRtl(heading) : heading;
            const itemContent = applyMarkdownRtl(`**${fmtHeading}**${body ? `: ${body}` : ''}`, dir);
            const line = `${indent}${idx + 1}. ${itemContent}`;
            if (
              idx < block.stages.length - 1 &&
              (s.connectorAfter === 'arrow' || s.connectorAfter === 'line')
            ) {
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
      case 'timeline': {
        const innerParts: string[] = [];
        if (block.title) {
          const dir = detectTextDirection(block.title);
          const titleText =
            dir === 'rtl' ? applyMarkdownRtl(isolateLtrRunsInRtl(block.title), 'rtl') : block.title;
          innerParts.push(`### ${titleText}`);
        }
        if (block.subtitle) {
          const dir = detectTextDirection(block.subtitle);
          const subText = dir === 'rtl' ? isolateLtrRunsInRtl(block.subtitle) : block.subtitle;
          innerParts.push(applyMarkdownRtl(`*${subText}*`, dir));
        }
        const renderedItems = block.items.map((item, idx) => {
          const marker = block.ordered ? `${item.marker || idx + 1}. ` : '- ';
          const childIndent = ' '.repeat(marker.length);
          const itemLines: string[] = [];
          if (item.title) {
            const dir = detectTextDirection(item.title);
            const fmtTitle = dir === 'rtl' ? isolateLtrRunsInRtl(item.title) : item.title;
            itemLines.push(`${marker}${applyMarkdownRtl(`**${fmtTitle}**`, dir)}`);
          }
          item.blocks.forEach((child, childIdx) => {
            const rendered = this.renderBlock(child, assetBase, '');
            if (!rendered.trim()) return;
            const split = rendered.split('\n');
            if (!item.title && childIdx === 0) {
              itemLines.push(
                split.map((l, li) => (li === 0 ? `${marker}${l}` : `${childIndent}${l}`)).join('\n')
              );
            } else {
              itemLines.push(split.map((l) => `${childIndent}${l}`).join('\n'));
            }
          });
          return itemLines.join('\n\n');
        });
        if (renderedItems.length > 0) {
          innerParts.push(renderedItems.join('\n\n'));
        }
        if (block.footerBlocks && block.footerBlocks.length > 0) {
          const footerText = block.footerBlocks
            .map((b) => this.renderBlock(b, assetBase, ''))
            .filter((s) => s.trim().length > 0)
            .join('\n\n');
          if (footerText) {
            innerParts.push(footerText);
          }
        }
        if (indent) {
          return innerParts
            .join('\n\n')
            .split('\n')
            .map((l) => (l.trim() ? `${indent}${l}` : ''))
            .join('\n');
        }
        return innerParts.join('\n\n');
      }
      case 'callout': {
        const innerParts: string[] = [];
        if (block.title) {
          const dir = detectTextDirection(block.title);
          const fmtTitle = dir === 'rtl' ? isolateLtrRunsInRtl(block.title) : block.title;
          innerParts.push(applyMarkdownRtl(`**${fmtTitle}**`, dir));
        }
        const renderedChildren = this.renderBlockSequence(block.children, assetBase, '', 680);
        if (renderedChildren.trim()) innerParts.push(renderedChildren);
        const combined = innerParts.join('\n\n');
        if (block.snapshotRelativePath) {
          const label = block.title || 'Visual card';
          return [
            `${indent}<img src="${escapeHtmlAttr(`${assetBase}${block.snapshotRelativePath}`)}" alt="${escapeHtmlAttr(label)}" width="640" />`,
            combined
              ? `${indent}<details>\n${indent}<summary>Recreated card text</summary>\n\n${combined}\n\n${indent}</details>`
              : '',
          ]
            .filter(Boolean)
            .join('\n\n');
        }
        return combined
          .split('\n')
          .map((line) => (line.trim() ? `${indent}> ${line}` : `${indent}>`))
          .join('\n');
      }
      case 'visualBox': {
        if (block.children.length === 0 && !block.title && !block.badge && block.widthPx && block.heightPx) {
          return '';
        }
        const innerParts: string[] = [];
        if (block.title || block.badge) {
          const titlePart = block.title ? `**${block.title}**` : '';
          const badgePart = block.badge ? `\`${block.badge.text}\`` : '';
          const headerText = [titlePart, badgePart].filter(Boolean).join(' ');
          const dir = detectTextDirection(`${block.title ?? ''} ${block.badge?.text ?? ''}`);
          innerParts.push(
            applyMarkdownRtl(dir === 'rtl' ? isolateLtrRunsInRtl(headerText) : headerText, dir)
          );
        }
        const body = this.renderBlockSequence(block.children, assetBase, '', 680);
        if (body.trim()) innerParts.push(body);
        const combined = innerParts.join('\n\n');
        if (!combined) return '';
        if (!indent) return combined;
        return combined
          .split('\n')
          .map((line) => (line.trim() ? `${indent}${line}` : ''))
          .join('\n');
      }
      case 'visualRow': {
        const rendered = block.items
          .map((item) => this.renderBlock(item, assetBase, '').replace(/\n+/g, ' ').trim())
          .filter(Boolean);
        if (rendered.length === 0) return '';
        const sep = block.justify === 'between' ? ' — ' : ' · ';
        const line = rendered.join(sep);
        const dir = detectTextDirection(line);
        return `${indent}${applyMarkdownRtl(line, dir)}`;
      }
      case 'visualGrid': {
        const rendered = block.items
          .map((item) => {
            const raw = this.renderBlock(item, assetBase, '').replace(/\n+/g, ' ').trim();
            return raw ? `${indent}- ${raw}` : '';
          })
          .filter(Boolean);
        return rendered.join('\n');
      }
      case 'chart': {
        const parts: string[] = [];
        const label = block.title || 'Chart visualization';
        if (block.relativePath) {
          parts.push(
            `${indent}<img src="${escapeHtmlAttr(`${assetBase}${block.relativePath}`)}" alt="${escapeHtmlAttr(label)}" width="620" />`
          );
        } else {
          parts.push(
            `${indent}> [Chart visual unavailable: ${label} — ${block.warningMessage || 'canvas could not be exported'}]`
          );
        }
        if (block.description) {
          const dir = detectTextDirection(block.description);
          const descText =
            dir === 'rtl' ? isolateLtrRunsInRtl(block.description) : block.description;
          parts.push(`${indent}${applyMarkdownRtl(`*${descText}*`, dir)}`);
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

    const renderCell = (children: InlineNode[]): string => {
      const plain = extractInlinesPlainText(children);
      const dir = detectTextDirection(plain);
      const rendered = this.renderInlines(children, dir);
      return this.escapeTableCell(applyMarkdownRtl(rendered, dir));
    };

    const headerCells = Array.from({ length: colCount }, (_, idx) => {
      const cell = table.headers[idx];
      return cell ? renderCell(cell.children) : '';
    });

    const alignRow = Array.from({ length: colCount }, (_, idx) =>
      this.alignmentMarker(table.alignments[idx] ?? null)
    );

    const bodyRows = table.rows.map((row) =>
      Array.from({ length: colCount }, (_, idx) => {
        const cell = row[idx];
        return cell ? renderCell(cell.children) : '';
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

  private renderInlines(nodes: InlineNode[], direction: TextDirection = 'ltr'): string {
    return nodes.map((n) => this.renderInline(n, direction)).join('');
  }

  private renderInline(node: InlineNode, direction: TextDirection = 'ltr'): string {
    switch (node.type) {
      case 'text':
        return direction === 'rtl' ? isolateLtrRunsInRtl(node.value) : node.value;
      case 'strong':
        return `**${this.renderInlines(node.children, direction)}**`;
      case 'emphasis':
        return `*${this.renderInlines(node.children, direction)}*`;
      case 'underline':
        return `<u>${this.renderInlines(node.children, direction)}</u>`;
      case 'strikethrough':
        return `~~${this.renderInlines(node.children, direction)}~~`;
      case 'inlineCode': {
        // Never alter characters inside inline code spans
        if (node.value.includes('`')) {
          return `\`\` ${node.value} \`\``;
        }
        return `\`${node.value}\``;
      }
      case 'inlineMath': {
        return `$${node.latex}$`;
      }
      case 'link': {
        const renderedChildren = this.renderInlines(node.children, direction);
        const label = renderedChildren.trim() ? renderedChildren : node.title || node.url;
        if (!node.url) return label;
        const safeLabel = escapeMarkdownLinkLabel(label);
        const titlePart = node.title ? ` "${node.title.replace(/"/g, '\\"')}"` : '';
        return `[${safeLabel}](${node.url}${titlePart})`;
      }
      case 'footnoteRef':
        return `[^${node.id}]`;
      case 'badge': {
        const badgeText = direction === 'rtl' ? isolateLtrRunsInRtl(node.text) : node.text;
        return `**${badgeText}**`;
      }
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

function extractInlinesPlainText(nodes: InlineNode[]): string {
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
          return extractInlinesPlainText(n.children);
        case 'link': {
          const text = extractInlinesPlainText(n.children);
          return text || n.title || '';
        }
        case 'footnoteRef':
          return '';
        case 'lineBreak':
          return ' ';
      }
    })
    .join('');
}

function escapeMarkdownLinkLabel(label: string): string {
  // Escape unescaped `[` and `]` outside inline code backticks so Markdown links never break
  let out = '';
  let inCode = false;
  for (let i = 0; i < label.length; i++) {
    const ch = label[i];
    if (ch === '`') {
      inCode = !inCode;
      out += ch;
    } else if (!inCode && (ch === '[' || ch === ']') && label[i - 1] !== '\\') {
      out += `\\${ch}`;
    } else {
      out += ch;
    }
  }
  return out;
}

function escapeHtmlAttr(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function computeMarkdownImageWidth(opts: {
  displayWidth?: number;
  naturalWidth?: number;
  naturalHeight?: number;
  isDiagramOrChart: boolean;
}): number {
  const maxCap = opts.isDiagramOrChart ? 640 : 460;
  if (opts.displayWidth && opts.displayWidth >= 32) {
    return Math.round(Math.min(maxCap, Math.max(48, opts.displayWidth)));
  }
  if (opts.naturalWidth && opts.naturalWidth >= 32) {
    // Tall or square high-resolution images (e.g. 1024x1024 DALL-E) look best slightly narrower
    const isTallOrSquareHighRes =
      !opts.isDiagramOrChart &&
      opts.naturalWidth >= 700 &&
      opts.naturalHeight !== undefined &&
      opts.naturalHeight >= opts.naturalWidth * 0.85;
    const cap = isTallOrSquareHighRes ? 400 : maxCap;
    return Math.round(Math.min(cap, Math.max(48, opts.naturalWidth)));
  }
  return opts.isDiagramOrChart ? 600 : 440;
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
