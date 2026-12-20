import type { ChatGptDomAdapter } from '../dom/domAdapter';
import type { DiagnosticsCollector } from '../model/diagnostics';
import type {
  BlockNode,
  InlineNode,
  ListItemNode,
  MessageRole,
  ReferenceEntry,
} from '../model/documentModel';
import type { AssetManager } from '../packaging/assetManager';
import { ChartExtractor } from './chartExtractor';
import { CodeExtractor } from './codeExtractor';
import { DiagramExtractor } from './diagramExtractor';
import { ImageExtractor } from './imageExtractor';
import { LinkExtractor } from './linkExtractor';
import { MathExtractor } from './mathExtractor';
import { TableExtractor } from './tableExtractor';
import { VisualStructureExtractor } from './visualStructureExtractor';

export interface ExtractionContext {
  messageId: string;
  role: MessageRole;
  adapter: ChatGptDomAdapter;
  assetManager: AssetManager;
  diagnostics: DiagnosticsCollector;
  references: ReferenceEntry[];
  linkExtractor: LinkExtractor;
}

export class TextExtractor {
  private mathExtractor = new MathExtractor();
  private codeExtractor = new CodeExtractor();
  private tableExtractor = new TableExtractor();
  private imageExtractor = new ImageExtractor();
  private diagramExtractor = new DiagramExtractor();
  private chartExtractor = new ChartExtractor();
  private visualExtractor = new VisualStructureExtractor();

  public async extractBlocks(container: Element, ctx: ExtractionContext): Promise<BlockNode[]> {
    const blocks: BlockNode[] = [];
    let pendingInline: InlineNode[] = [];

    const flushInline = () => {
      const cleaned = this.normalizeInlineNodes(pendingInline);
      if (cleaned.length > 0) {
        blocks.push({ type: 'paragraph', children: cleaned });
      }
      pendingInline = [];
    };

    const childNodes = Array.from(container.childNodes);
    for (let i = 0; i < childNodes.length; i++) {
      const child = childNodes[i];
      if (child.nodeType === Node.TEXT_NODE) {
        const text = child.textContent ?? '';
        if (text.trim().length > 0 || pendingInline.length > 0) {
          pendingInline.push({ type: 'text', value: text.replace(/\s+/g, ' ') });
        }
        continue;
      }

      if (child.nodeType !== Node.ELEMENT_NODE) continue;
      const el = child as Element;
      if (ctx.adapter.isUiChrome(el)) continue;

      // Detect unwrapped contiguous connector-linked flow sequences (e.g. [Stage] -> [Arrow] -> [Stage])
      const flowSequence = this.visualExtractor.matchContiguousFlowSequence(
        childNodes,
        i,
        ctx.adapter
      );
      if (flowSequence) {
        flushInline();
        blocks.push(
          await this.visualExtractor.extractFlowSequence(
            flowSequence,
            ctx.assetManager,
            (innerEl) => this.extractBlocks(innerEl, ctx)
          )
        );
        i = flowSequence.endIndex;
        continue;
      }

      const tag = el.tagName.toLowerCase();

      // Specialized ChatGPT DIL visual primitives (dividers, titles, standalone badges)
      if (this.visualExtractor.isVisualDivider(el)) {
        flushInline();
        blocks.push({ type: 'horizontalRule' });
        continue;
      }

      const dilTitleLevel = this.visualExtractor.getVisualTitleLevel(el);
      if (dilTitleLevel !== null) {
        flushInline();
        const children = this.normalizeInlineNodes(this.extractInlineNodes(el, ctx));
        if (children.length > 0) {
          blocks.push({ type: 'heading', level: dilTitleLevel, children });
        }
        continue;
      }

      const standaloneBadge = this.visualExtractor.extractVisualBadge(el);
      if (standaloneBadge) {
        flushInline();
        blocks.push({ type: 'paragraph', children: [standaloneBadge] });
        continue;
      }

      // Specialized block elements first
      if (this.chartExtractor.isChartElement(el)) {
        flushInline();
        blocks.push(await this.chartExtractor.extract(el, ctx.assetManager, ctx.diagnostics, ctx.messageId));
        continue;
      }

      if (this.diagramExtractor.isDiagramContainer(el)) {
        flushInline();
        blocks.push(
          await this.diagramExtractor.extractContainer(el, ctx.assetManager, ctx.diagnostics, ctx.messageId)
        );
        continue;
      }

      if (this.visualExtractor.isTimelineContainer(el, ctx.adapter)) {
        flushInline();
        blocks.push(
          await this.visualExtractor.extractTimeline(el, ctx.adapter, (innerEl) =>
            this.extractBlocks(innerEl, ctx)
          )
        );
        continue;
      }

      if (this.visualExtractor.isFlowDiagramContainer(el, ctx.adapter)) {
        flushInline();
        blocks.push(
          await this.visualExtractor.extractFlowDiagramContainer(
            el,
            ctx.adapter,
            ctx.assetManager,
            (innerEl) => this.extractBlocks(innerEl, ctx)
          )
        );
        continue;
      }

      if (this.mathExtractor.isMathElement(el) && this.mathExtractor.isBlockMath(el)) {
        flushInline();
        blocks.push(this.mathExtractor.extractBlock(el, ctx.diagnostics, ctx.messageId));
        continue;
      }

      if (tag === 'pre') {
        flushInline();
        if (this.codeExtractor.isMermaidCodeBlock(el)) {
          blocks.push(await this.diagramExtractor.extractMermaidFromPre(el, ctx.assetManager));
        } else {
          blocks.push(this.codeExtractor.extractBlock(el));
        }
        continue;
      }

      if (tag === 'table') {
        flushInline();
        blocks.push(
          this.tableExtractor.extract(
            el as HTMLTableElement,
            (cell) => this.normalizeInlineNodes(this.extractInlineNodes(cell, ctx)),
            ctx.diagnostics,
            ctx.messageId
          )
        );
        continue;
      }

      if (tag === 'figure') {
        flushInline();
        const caption = el.querySelector('figcaption')?.textContent?.trim();
        const figChart = el.querySelector('canvas, [data-chart]');
        const figDiagram = el.querySelector('[data-mermaid-container], [data-diagram], svg');
        const figImg = el.querySelector('img');
        if (figChart) {
          blocks.push(
            await this.chartExtractor.extract(figChart, ctx.assetManager, ctx.diagnostics, ctx.messageId, caption)
          );
        } else if (figDiagram && this.diagramExtractor.isDiagramContainer(figDiagram)) {
          blocks.push(
            await this.diagramExtractor.extractContainer(
              figDiagram,
              ctx.assetManager,
              ctx.diagnostics,
              ctx.messageId,
              caption
            )
          );
        } else if (figImg) {
          blocks.push(
            await this.imageExtractor.extract(
              figImg as HTMLImageElement,
              ctx.role,
              ctx.assetManager,
              ctx.diagnostics,
              ctx.messageId,
              caption
            )
          );
        } else {
          const nested = await this.extractBlocks(el, ctx);
          blocks.push(...nested);
        }
        continue;
      }

      if (tag === 'img') {
        flushInline();
        blocks.push(
          await this.imageExtractor.extract(
            el as HTMLImageElement,
            ctx.role,
            ctx.assetManager,
            ctx.diagnostics,
            ctx.messageId
          )
        );
        continue;
      }

      if (tag === 'picture') {
        const picImg = el.querySelector('img');
        if (picImg) {
          flushInline();
          blocks.push(
            await this.imageExtractor.extract(
              picImg as HTMLImageElement,
              ctx.role,
              ctx.assetManager,
              ctx.diagnostics,
              ctx.messageId
            )
          );
          continue;
        }
      }

      if (tag === 'a' && el.querySelector('img, picture')) {
        flushInline();
        const nestedImgs = Array.from(el.querySelectorAll('img'));
        for (const nestedImg of nestedImgs) {
          blocks.push(
            await this.imageExtractor.extract(
              nestedImg as HTMLImageElement,
              ctx.role,
              ctx.assetManager,
              ctx.diagnostics,
              ctx.messageId
            )
          );
        }
        const textOnlyClone = el.cloneNode(true) as HTMLElement;
        textOnlyClone.querySelectorAll('img, picture, svg').forEach((n) => n.remove());
        if ((textOnlyClone.textContent ?? '').trim().length > 0) {
          const linkNode = ctx.linkExtractor.extractLink(
            el as HTMLAnchorElement,
            (anchor) => this.extractInlineNodes(anchor, ctx),
            ctx.diagnostics,
            ctx.messageId,
            ctx.references
          );
          pendingInline.push(linkNode);
          flushInline();
        }
        continue;
      }

      if (/^h[1-6]$/.test(tag)) {
        flushInline();
        const level = Number(tag[1]) as 1 | 2 | 3 | 4 | 5 | 6;
        const children = this.normalizeInlineNodes(this.extractInlineNodes(el, ctx));
        if (children.length > 0) {
          blocks.push({ type: 'heading', level, children });
        }
        continue;
      }

      if (tag === 'hr') {
        flushInline();
        blocks.push({ type: 'horizontalRule' });
        continue;
      }

      if (tag === 'blockquote') {
        flushInline();
        const children = await this.extractBlocks(el, ctx);
        if (children.length > 0) {
          blocks.push({ type: 'blockquote', children });
        }
        continue;
      }

      if (tag === 'ul' || tag === 'ol') {
        flushInline();
        const ordered = tag === 'ol';
        const startAttr = ordered ? parseInt(el.getAttribute('start') ?? '', 10) : NaN;
        const items: ListItemNode[] = [];
        for (const li of Array.from(el.children)) {
          if (li.tagName.toLowerCase() !== 'li') continue;
          const liBlocks = await this.extractBlocks(li, ctx);
          if (liBlocks.length > 0) {
            items.push({ blocks: liBlocks });
          }
        }
        if (items.length > 0) {
          blocks.push({
            type: 'list',
            ordered,
            start: ordered && !Number.isNaN(startAttr) && startAttr !== 1 ? startAttr : undefined,
            items,
          });
        }
        continue;
      }

      if (tag === 'p') {
        flushInline();
        // Check if paragraph wraps a standalone media/math block
        const onlyChild = el.children.length === 1 && el.childNodes.length === 1 ? el.children[0] : null;
        if (onlyChild && onlyChild.tagName.toLowerCase() === 'img') {
          blocks.push(
            await this.imageExtractor.extract(
              onlyChild as HTMLImageElement,
              ctx.role,
              ctx.assetManager,
              ctx.diagnostics,
              ctx.messageId
            )
          );
          continue;
        }
        if (onlyChild && this.mathExtractor.isMathElement(onlyChild) && this.mathExtractor.isBlockMath(onlyChild)) {
          blocks.push(this.mathExtractor.extractBlock(onlyChild, ctx.diagnostics, ctx.messageId));
          continue;
        }

        // If paragraph contains mixed images and text, split cleanly so images keep their exact relative position
        if (el.querySelector('img, picture')) {
          const splitBlocks = await this.extractBlocks(el, ctx);
          blocks.push(...splitBlocks);
          continue;
        }

        const inlineChildren = this.normalizeInlineNodes(this.extractInlineNodes(el, ctx));
        if (inlineChildren.length > 0) {
          const pMeta = this.visualExtractor.extractParagraphVisualMeta(el);
          blocks.push({ type: 'paragraph', children: inlineChildren, ...pMeta });
        }
        continue;
      }

      if (tag === 'aside' || tag === 'div' || tag === 'section' || tag === 'article' || tag === 'main') {
        flushInline();
        if (this.visualExtractor.isVisualGrid(el, ctx.adapter)) {
          blocks.push(
            await this.visualExtractor.extractVisualGrid(el, ctx.adapter, (innerEl) =>
              this.extractBlocks(innerEl, ctx)
            )
          );
          continue;
        }
        if (this.visualExtractor.isVisualRow(el, ctx.adapter)) {
          blocks.push(
            await this.visualExtractor.extractVisualRow(el, ctx.adapter, (innerEl) =>
              this.extractBlocks(innerEl, ctx)
            )
          );
          continue;
        }
        if (this.visualExtractor.isVisualBox(el, ctx.adapter)) {
          blocks.push(
            await this.visualExtractor.extractVisualBox(el, ctx.adapter, (innerEl) =>
              this.extractBlocks(innerEl, ctx)
            )
          );
          continue;
        }
        if (this.visualExtractor.isVisualCallout(el, ctx.adapter)) {
          blocks.push(
            await this.visualExtractor.extractVisualCallout(
              el,
              ctx.adapter,
              (innerEl) => this.extractBlocks(innerEl, ctx),
              ctx.assetManager
            )
          );
          continue;
        }
        const nested = await this.extractBlocks(el, ctx);
        blocks.push(...nested);
        continue;
      }

      // If an inline wrapper (e.g. <span>) contains an embedded image/picture, descend into it
      // in block mode so the image is preserved in exact relative order alongside surrounding text.
      if (el.querySelector('img, picture')) {
        flushInline();
        const nested = await this.extractBlocks(el, ctx);
        blocks.push(...nested);
        continue;
      }

      // Otherwise treat as inline element contributing to current paragraph
      const inlineNodes = this.extractInlineFromNode(el, ctx);
      pendingInline.push(...inlineNodes);
    }

    flushInline();
    return blocks;
  }

  public extractInlineNodes(el: Element, ctx: ExtractionContext): InlineNode[] {
    const nodes: InlineNode[] = [];
    const blockSeparatingTags = new Set([
      'p',
      'div',
      'li',
      'h1',
      'h2',
      'h3',
      'h4',
      'h5',
      'h6',
      'blockquote',
      'pre',
      'ul',
      'ol',
    ]);

    for (const child of Array.from(el.childNodes)) {
      const childTag =
        child.nodeType === Node.ELEMENT_NODE ? (child as Element).tagName.toLowerCase() : '';
      const extracted = this.extractInlineFromNode(child, ctx);
      if (extracted.length === 0) continue;

      if (
        childTag &&
        blockSeparatingTags.has(childTag) &&
        nodes.length > 0 &&
        nodes[nodes.length - 1].type !== 'lineBreak'
      ) {
        nodes.push({ type: 'lineBreak' });
      }
      if (childTag === 'li') {
        nodes.push({ type: 'text', value: '• ' });
      }
      nodes.push(...extracted);
    }
    return nodes;
  }

  private extractInlineFromNode(node: Node, ctx: ExtractionContext): InlineNode[] {
    if (node.nodeType === Node.TEXT_NODE) {
      const value = (node.textContent ?? '').replace(/\s+/g, ' ');
      return value ? [{ type: 'text', value }] : [];
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return [];
    const el = node as Element;
    if (ctx.adapter.isUiChrome(el)) return [];

    if (this.mathExtractor.isMathElement(el)) {
      return [this.mathExtractor.extractInline(el, ctx.diagnostics, ctx.messageId)];
    }

    const inlineBadge = this.visualExtractor.extractVisualBadge(el);
    if (inlineBadge) {
      return [inlineBadge];
    }

    const tag = el.tagName.toLowerCase();
    if (tag === 'br') {
      return [{ type: 'lineBreak' }];
    }
    if (tag === 'code') {
      return [this.codeExtractor.extractInline(el)];
    }
    if (tag === 'strong' || tag === 'b') {
      const children = this.extractInlineNodes(el, ctx);
      return children.length > 0 ? [{ type: 'strong', children }] : [];
    }
    if (tag === 'em' || tag === 'i') {
      const children = this.extractInlineNodes(el, ctx);
      return children.length > 0 ? [{ type: 'emphasis', children }] : [];
    }
    if (tag === 'u' || (el as HTMLElement).style?.textDecoration?.includes('underline')) {
      const children = this.extractInlineNodes(el, ctx);
      return children.length > 0 ? [{ type: 'underline', children }] : [];
    }
    if (tag === 'del' || tag === 's') {
      const children = this.extractInlineNodes(el, ctx);
      return children.length > 0 ? [{ type: 'strikethrough', children }] : [];
    }
    if (tag === 'a') {
      return [
        ctx.linkExtractor.extractLink(
          el as HTMLAnchorElement,
          (anchor) => this.extractInlineNodes(anchor, ctx),
          ctx.diagnostics,
          ctx.messageId,
          ctx.references
        ),
      ];
    }
    if (tag === 'img') {
      const alt = el.getAttribute('alt')?.trim();
      return alt ? [{ type: 'text', value: alt }] : [];
    }

    return this.extractInlineNodes(el, ctx);
  }

  private normalizeInlineNodes(nodes: InlineNode[]): InlineNode[] {
    const merged: InlineNode[] = [];
    for (const node of nodes) {
      if (node.type === 'text') {
        if (!node.value) continue;
        const prev = merged[merged.length - 1];
        if (prev && prev.type === 'text') {
          prev.value = `${prev.value}${node.value}`.replace(/\s{2,}/g, ' ');
        } else {
          merged.push({ type: 'text', value: node.value });
        }
      } else {
        merged.push(node);
      }
    }

    const first = merged[0];
    if (first && first.type === 'text') {
      first.value = first.value.trimStart();
      if (!first.value) merged.shift();
    }
    const last = merged[merged.length - 1];
    if (last && last.type === 'text') {
      last.value = last.value.trimEnd();
      if (!last.value) merged.pop();
    }
    return merged;
  }
}
