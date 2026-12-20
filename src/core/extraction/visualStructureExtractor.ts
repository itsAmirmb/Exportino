import type { ChatGptDomAdapter } from '../dom/domAdapter';
import type {
  BadgeNode,
  BadgeTone,
  BlockNode,
  CalloutBlockNode,
  CalloutVariant,
  FlowDiagramBlockNode,
  FlowStageNode,
  InlineNode,
  TimelineBlockNode,
  TimelineItemNode,
  VectorIconPath,
  VectorIconSpec,
  VisualAlign,
  VisualBoxBlockNode,
  VisualGridBlockNode,
  VisualRowBlockNode,
  VisualTone,
} from '../model/documentModel';
import type { AssetManager } from '../packaging/assetManager';

export type ConnectorKind = 'arrow' | 'line' | 'none';

export interface ConnectorInfo {
  isConnector: boolean;
  kind?: 'arrow' | 'line';
  direction?: 'horizontal' | 'vertical';
  label?: string;
}

interface StageElementRef {
  element: Element;
  connectorAfter?: ConnectorKind;
  connectorLabel?: string;
}

export interface FlowSequenceMatch {
  endIndex: number;
  title?: string;
  direction: 'horizontal' | 'vertical';
  stages: StageElementRef[];
}

const MESSAGE_SHELL_SELECTOR = [
  '[data-message-author-role]',
  '[data-response-body]',
  '[data-user-message-bubble]',
  '[data-chatgpt-assistant-response]',
  '[data-virtualized-turn]',
  '[data-turn-key]',
  '[data-chatgpt-search-unit-key]',
  '[data-content-search-unit-key]',
  '[data-dil-response]',
  '.markdown',
  '.prose',
].join(', ');

const HORIZONTAL_ARROW_RE = /^[→➔➜➝➞⟶⇒⇨▶►↦⟹]+$/;
const VERTICAL_ARROW_RE = /^[↓⬇⇩▼▾▽⇓⟱]+$/;
const ANY_ARROW_RE = /[→➔➜➝➞⟶⇒⇨▶►↦⟹↓⬇⇩▼▾▽⇓⟱]/;

const STEP_BADGE_RE = /^(?:step|stage|phase|part|tier|layer|level)\s*#?\s*\d+[a-z]?$|^(?:0?\d)[.)]?$/i;

export class VisualStructureExtractor {
  /**
   * Detects ChatGPT DIL visual dividers (<divider color="subtle"/>) and semantic separators
   * so they are preserved as horizontal rules and NEVER mistaken for flow connectors.
   */
  public isVisualDivider(el: Element): boolean {
    const tag = el.tagName.toLowerCase();
    if (tag === 'hr') return true;
    const dComp = (el.getAttribute('data-d-component') ?? '').toLowerCase();
    if (dComp === 'divider' || dComp === 'separator') return true;
    if (el.getAttribute('role') === 'separator') {
      const text = (el.textContent ?? '').trim();
      if (text.length === 0 && !el.querySelector('img, svg, canvas, button')) return true;
    }
    return false;
  }

  /**
   * Detects ChatGPT DIL <title size="xl|lg|md|sm"> elements rendered as non-heading tags.
   */
  public getVisualTitleLevel(el: Element): 2 | 3 | 4 | null {
    const dComp = (el.getAttribute('data-d-component') ?? '').toLowerCase();
    if (dComp !== 'title' && dComp !== 'heading') return null;
    const size = (
      el.getAttribute('data-size') ||
      el.getAttribute('data-d-size') ||
      el.getAttribute('size') ||
      ''
    ).toLowerCase();
    if (size === 'xl' || size === '2xl' || size === 'lg') return 2;
    if (size === 'md') return 3;
    if (size === 'sm' || size === 'xs') return 4;
    return 3;
  }

  /**
   * Detects ChatGPT DIL <badge color="success|info|warning|danger"> status pills.
   */
  public extractVisualBadge(el: Element): BadgeNode | null {
    const dComp = (el.getAttribute('data-d-component') ?? '').toLowerCase();
    const isExplicitBadge =
      dComp === 'badge' ||
      dComp === 'status-badge' ||
      el.hasAttribute('data-badge') ||
      el.hasAttribute('data-status-badge');
    if (!isExplicitBadge) return null;
    if (el.querySelector('p, ul, ol, table, pre, img, canvas, h1, h2, h3, h4, h5, h6')) return null;

    const text = (el.textContent ?? '').replace(/\s+/g, ' ').trim();
    if (!text || text.length > 80) return null;

    const colorHint = `${el.getAttribute('data-color') ?? ''} ${el.getAttribute('data-d-color') ?? ''} ${el.getAttribute('color') ?? ''} ${el.getAttribute('data-variant') ?? ''} ${el.className?.toString?.() ?? ''}`.toLowerCase();
    let tone: BadgeTone = 'neutral';
    if (/\b(danger|error|red|destructive|critical|unsolved)\b/.test(colorHint)) {
      tone = 'danger';
    } else if (/\b(warning|warn|amber|yellow|orange|caution)\b/.test(colorHint)) {
      tone = 'warning';
    } else if (/\b(success|green|emerald|positive|solved)\b/.test(colorHint)) {
      tone = 'success';
    } else if (/\b(info|blue|sky|cyan|teal)\b/.test(colorHint)) {
      tone = 'info';
    }
    return { type: 'badge', text, tone };
  }

  /**
   * Detects ChatGPT DIL multi-column grids (<div data-d-component="grid">) or CSS grid containers
   * with >= 2 columns that do not wrap media tables, code blocks, or charts.
   */
  public isVisualGrid(el: Element, adapter: ChatGptDomAdapter): boolean {
    if (this.isMessageShell(el)) return false;
    const tag = el.tagName.toLowerCase();
    if (!['div', 'section', 'ul', 'ol'].includes(tag)) return false;
    if (el.querySelector('pre, table, canvas, .recharts-wrapper, .recharts-responsive-container')) {
      return false;
    }
    const dComp = (el.getAttribute('data-d-component') ?? '').toLowerCase();
    if (dComp === 'grid') {
      const children = Array.from(el.children).filter((c) => !adapter.isUiChrome(c));
      return children.length >= 2;
    }
    const cols = parseGridColumns(el);
    if (cols >= 2) {
      const children = Array.from(el.children).filter((c) => !adapter.isUiChrome(c));
      return children.length >= 2 && !el.querySelector('img');
    }
    return false;
  }

  /**
   * Extracts a multi-column grid into a VisualGridBlockNode, unwrapping grid-item shells.
   */
  public async extractVisualGrid(
    el: Element,
    adapter: ChatGptDomAdapter,
    extractBlocksFn: (container: Element) => Promise<BlockNode[]>
  ): Promise<VisualGridBlockNode> {
    const rawCols = parseGridColumns(el);
    const children = Array.from(el.children).filter((c) => !adapter.isUiChrome(c));
    const columns = rawCols >= 2 ? Math.min(rawCols, 6) : Math.min(Math.max(children.length, 2), 4);
    const items: BlockNode[] = [];

    for (const child of children) {
      const childDComp = (child.getAttribute('data-d-component') ?? '').toLowerCase();
      if (childDComp === 'grid-item') {
        const inner = await extractBlocksFn(child);
        if (inner.length === 1) {
          items.push(inner[0]);
        } else if (inner.length > 1) {
          items.push({ type: 'visualBox', surface: 'plain', children: inner });
        }
        continue;
      }

      if (this.isVisualBox(child, adapter)) {
        items.push(await this.extractVisualBox(child, adapter, extractBlocksFn));
        continue;
      }

      const extracted = await extractBlocksFn(child);
      if (extracted.length === 1) {
        items.push(extracted[0]);
      } else if (extracted.length > 1) {
        items.push({ type: 'visualBox', surface: 'plain', children: extracted });
      }
    }

    return {
      type: 'visualGrid',
      columns,
      items,
    };
  }

  /**
   * Detects ChatGPT DIL horizontal rows (<div data-d-component="row">) carrying inline headers
   * like title + status badge. Strictly skips media rows containing <img>, tables, code, or charts
   * so existing image-text layouts unwrap cleanly.
   */
  public isVisualRow(el: Element, adapter: ChatGptDomAdapter): boolean {
    if (this.isMessageShell(el)) return false;
    const tag = el.tagName.toLowerCase();
    if (!['div', 'header', 'section'].includes(tag)) return false;
    const dComp = (el.getAttribute('data-d-component') ?? '').toLowerCase();
    if (dComp !== 'row') return false;
    if (
      el.querySelector(
        'img, picture, table, pre, canvas, .recharts-wrapper, .recharts-responsive-container, ul, ol'
      )
    ) {
      return false;
    }
    const children = Array.from(el.children).filter((c) => !adapter.isUiChrome(c));
    if (children.length < 2 || children.length > 6) return false;
    const justify = (el.getAttribute('data-d-justify') ?? '').toLowerCase();
    const hasBadge = Boolean(el.querySelector('[data-d-component="badge"], [data-badge], [data-status-badge]'));
    const hasIcon = children.some((c) => {
      const s = c.tagName.toLowerCase() === 'svg' ? c : c.querySelector(':scope > svg');
      return Boolean(s && !this.isArrowLikeSvg(s));
    });
    const hasSwatchDot = children.some((c) => Boolean(extractSwatchDot(c)));
    return justify === 'between' || justify === 'center' || justify === 'end' || hasBadge || hasIcon || hasSwatchDot;
  }

  /**
   * Extracts a DIL horizontal row into a VisualRowBlockNode.
   */
  public async extractVisualRow(
    el: Element,
    adapter: ChatGptDomAdapter,
    extractBlocksFn: (container: Element) => Promise<BlockNode[]>
  ): Promise<VisualRowBlockNode> {
    const justifyRaw = (el.getAttribute('data-d-justify') ?? '').toLowerCase();
    const justify: VisualRowBlockNode['justify'] =
      justifyRaw === 'between' || justifyRaw === 'center' || justifyRaw === 'end' || justifyRaw === 'start'
        ? justifyRaw
        : 'start';
    const alignRaw = (el.getAttribute('data-d-align') ?? '').toLowerCase();
    const align: VisualAlign | undefined =
      alignRaw === 'center' || alignRaw === 'end' || alignRaw === 'start' ? alignRaw : undefined;

    const items: BlockNode[] = [];
    for (const child of Array.from(el.children)) {
      if (adapter.isUiChrome(child)) continue;
      const swatch = extractSwatchDot(child);
      if (swatch) {
        items.push(swatch);
        continue;
      }
      const badge = this.extractVisualBadge(child);
      if (badge) {
        items.push({ type: 'paragraph', children: [badge] });
        continue;
      }
      const tag = child.tagName.toLowerCase();
      if (tag === 'p' || this.getVisualTitleLevel(child) !== null || /^h[1-6]$/.test(tag)) {
        // Extract paragraph/heading via parent container semantics
        const wrapperBlocks = await extractBlocksFn(child);
        if (wrapperBlocks.length === 1) {
          const only = wrapperBlocks[0];
          if (only.type === 'paragraph') {
            const meta = this.extractParagraphVisualMeta(child);
            items.push({ ...only, ...meta });
          } else {
            items.push(only);
          }
        } else if (wrapperBlocks.length > 0) {
          items.push(...wrapperBlocks);
        } else {
          const txt = (child.textContent ?? '').replace(/\s+/g, ' ').trim();
          if (txt) {
            const meta = this.extractParagraphVisualMeta(child);
            items.push({ type: 'paragraph', children: [{ type: 'text', value: txt }], ...meta });
          }
        }
        continue;
      }

      if (this.isVisualBox(child, adapter)) {
        items.push(await this.extractVisualBox(child, adapter, extractBlocksFn));
        continue;
      }

      const nested = await extractBlocksFn(child);
      items.push(...nested);
    }

    return {
      type: 'visualRow',
      justify,
      align,
      items,
    };
  }

  /**
   * Detects structured ChatGPT DIL boxes (bordered, tinted surface, or icon+label tiles,
   * including short labels like "فایل‌ها" or "Registry"). Excludes explicit semantic callouts,
   * timelines, charts, arrow-only connectors, and unstyled plain wrappers.
   */
  public isVisualBox(el: Element, adapter: ChatGptDomAdapter): boolean {
    if (this.isMessageShell(el)) return false;
    const tag = el.tagName.toLowerCase();
    if (!['div', 'section'].includes(tag)) return false;

    // Never intercept explicit semantic callouts/notes
    if (
      el.getAttribute('role') === 'note' ||
      el.hasAttribute('data-callout') ||
      /\b(callout|admonition|info-box|note-box|tip-box|warning-box|summary-card)\b/i.test(
        el.className?.toString?.() ?? ''
      )
    ) {
      return false;
    }

    if (el.querySelector('pre, table, canvas, .recharts-wrapper, .recharts-responsive-container')) {
      return false;
    }
    const nestedImgs = Array.from(el.querySelectorAll('img'));
    if (nestedImgs.length >= 1 && !nestedImgs.every((img) => isSvgImageElement(img))) {
      return false;
    }
    if (this.isTimelineContainer(el, adapter) || this.isFlowDiagramContainer(el, adapter)) {
      return false;
    }
    if (this.inspectConnector(el).isConnector) {
      return false;
    }

    const dComp = (el.getAttribute('data-d-component') ?? '').toLowerCase();
    if (dComp !== 'box') return false;

    const meta = parseVisualBoxMeta(el);
    const hasLeadingIcon = Boolean(this.findLeadingNonArrowIcon(el));
    const hasNestedStructure = Boolean(
      el.querySelector(
        '[data-d-component="grid"], [data-d-component="row"], [data-d-component="badge"], [data-d-component="icon"]'
      )
    );
    const hasStyleSignal = Boolean(meta.hasBorder || meta.surface === 'tinted' || hasLeadingIcon || hasNestedStructure);
    if (!hasStyleSignal) return false;

    const text = (el.textContent ?? '').replace(/\s+/g, ' ').trim();
    if (!text && !hasLeadingIcon) return false;
    if (text.length > 2200) return false;

    return true;
  }

  /**
   * Extracts a structured DIL box into a VisualBoxBlockNode preserving border color,
   * surface fill, alignment, optional leading icon, optional header row (title + badge), and nested blocks.
   */
  public async extractVisualBox(
    el: Element,
    _adapter: ChatGptDomAdapter,
    extractBlocksFn: (container: Element) => Promise<BlockNode[]>
  ): Promise<VisualBoxBlockNode> {
    const meta = parseVisualBoxMeta(el);
    const icon = this.findLeadingNonArrowIcon(el);
    const rawBlocks = await extractBlocksFn(el);

    let title: string | undefined;
    let badge: BadgeNode | undefined;
    let children = [...rawBlocks];

    // Promote leading visualRow [title, badge] into structured box header
    if (children.length > 0 && children[0].type === 'visualRow') {
      const header = extractHeaderFromRow(children[0]);
      if (header) {
        title = header.title;
        badge = header.badge;
        children = children.slice(1);
      }
    }

    const swatch = extractSwatchDot(el);
    if (swatch) return swatch;

    return {
      type: 'visualBox',
      surface: meta.surface,
      hasBorder: meta.hasBorder,
      borderTone: meta.borderTone,
      borderColorRgb: meta.borderColorRgb,
      align: meta.align,
      icon,
      title,
      badge,
      widthPx: meta.widthPx,
      heightPx: meta.heightPx,
      fillColorRgb: meta.fillColorRgb,
      borderRadiusPx: meta.borderRadiusPx,
      children,
    };
  }

  /**
   * Extracts subtle typography metadata (size, muted/danger tone, alignment) from DIL text nodes.
   */
  public extractParagraphVisualMeta(el: Element): {
    size?: 'xs' | 'sm' | 'md';
    tone?: 'default' | 'muted' | 'danger';
    align?: VisualAlign;
  } {
    const meta: {
      size?: 'xs' | 'sm' | 'md';
      tone?: 'default' | 'muted' | 'danger';
      align?: VisualAlign;
    } = {};

    const sizeAttr = (
      el.getAttribute('data-d-size') ||
      el.getAttribute('data-size') ||
      ''
    ).toLowerCase();
    if (sizeAttr === 'xs') meta.size = 'xs';
    else if (sizeAttr === 'sm') meta.size = 'sm';

    const rawStyle = el.getAttribute('style') ?? '';
    const colorAttr = (el.getAttribute('data-color') || el.getAttribute('data-d-color') || '').toLowerCase();
    const colorHint = `${rawStyle} ${colorAttr}`.toLowerCase();
    if (
      /--color-text-danger|--color-danger|\btext-danger\b|\btext-red\b|\bdanger\b/.test(colorHint)
    ) {
      meta.tone = 'danger';
    } else if (
      /--color-text-secondary|--color-text-muted|--color-text-tertiary|\bsecondary\b|\bmuted\b/.test(
        colorHint
      )
    ) {
      meta.tone = 'muted';
    }

    const alignAttr = (el.getAttribute('data-d-align') || '').toLowerCase();
    if (alignAttr === 'center' || /text-align\s*:\s*center/i.test(rawStyle)) {
      meta.align = 'center';
    } else if (alignAttr === 'end' || /text-align\s*:\s*right/i.test(rawStyle)) {
      meta.align = 'end';
    } else if (alignAttr === 'start') {
      meta.align = 'start';
    }

    return meta;
  }

  private findLeadingNonArrowIcon(el: Element): VectorIconSpec | undefined {
    for (const child of Array.from(el.children)) {
      const tag = child.tagName.toLowerCase();
      if (tag === 'svg') {
        if (!this.isArrowLikeSvg(child)) {
          return extractVectorIconFromElement(child) ?? undefined;
        }
        return undefined;
      }
      // If first meaningful child is text/heading/row/grid/box, stop looking
      if ((child.textContent ?? '').trim().length > 0) {
        return undefined;
      }
      // Check single empty wrapper containing an icon svg
      const innerSvg = child.querySelector(':scope > svg');
      if (innerSvg && !this.isArrowLikeSvg(innerSvg) && (child.textContent ?? '').trim().length === 0) {
        return extractVectorIconFromElement(innerSvg) ?? undefined;
      }
    }
    return undefined;
  }

  /**
   * Detects whether an element is a genuine visual connector (SVG arrow, Unicode arrow, or CSS stem line)
   * linking adjacent diagram stages or cards. Strictly rejects dividers, badges, chart legends,
   * prose lines, and non-arrow UI icons (checkmarks, external-link arrows, etc.).
   */
  public inspectConnector(el: Element): ConnectorInfo {
    const tag = el.tagName.toLowerCase();
    if (
      tag === 'a' ||
      tag === 'button' ||
      tag === 'pre' ||
      tag === 'table' ||
      tag === 'ul' ||
      tag === 'ol' ||
      tag === 'img' ||
      tag === 'input' ||
      tag === 'select' ||
      tag === 'textarea' ||
      tag === 'hr'
    ) {
      return { isConnector: false };
    }
    if (this.isVisualDivider(el)) {
      return { isConnector: false };
    }
    const dComp = (el.getAttribute('data-d-component') ?? '').toLowerCase();
    if (
      dComp === 'divider' ||
      dComp === 'badge' ||
      dComp === 'title' ||
      dComp === 'text' ||
      dComp === 'list' ||
      dComp === 'list-item' ||
      dComp === 'table' ||
      dComp === 'image'
    ) {
      return { isConnector: false };
    }
    if (
      el.closest(
        'a, button, nav, [data-chatgpt-chrome], [data-d-component="badge"], [data-cite], .recharts-wrapper, .recharts-legend-wrapper'
      )
    ) {
      return { isConnector: false };
    }

    const explicitConnector =
      el.hasAttribute('data-connector') ||
      el.hasAttribute('data-arrow') ||
      el.hasAttribute('data-flow-arrow') ||
      /\b(connector|flow-arrow|stage-arrow|step-arrow|arrow-connector)\b/i.test(
        `${el.className?.toString?.() ?? ''} ${el.getAttribute('aria-label') ?? ''}`
      );

    const rawText = (el.textContent ?? '').replace(/\s+/g, ' ').trim();

    // 1. Pure or edge-anchored Unicode arrow connector (never prose paragraphs like "→ Privacy violations.")
    if (rawText.length > 0 && rawText.length <= 36) {
      if (HORIZONTAL_ARROW_RE.test(rawText)) {
        return { isConnector: true, kind: 'arrow', direction: 'horizontal' };
      }
      if (VERTICAL_ARROW_RE.test(rawText)) {
        return { isConnector: true, kind: 'arrow', direction: 'vertical' };
      }
      // On prose <p> tags, only pure arrow glyphs above are connectors — never text-bearing paragraphs
      if (tag !== 'p' && ANY_ARROW_RE.test(rawText)) {
        const edgeStripped = rawText
          .replace(/^[→➔➜➝➞⟶⇒⇨▶►↦⟹↓⬇⇩▼▾▽⇓⟱\s]+|[→➔➜➝➞⟶⇒⇨▶►↦⟹↓⬇⇩▼▾▽⇓⟱\s]+$/g, '')
          .trim();
        const hadEdgeArrow = edgeStripped !== rawText;
        const hasInteriorArrow = ANY_ARROW_RE.test(edgeStripped);
        const hasSentencePunctuation = /[.?!:;]/.test(edgeStripped);
        if (
          hadEdgeArrow &&
          !hasInteriorArrow &&
          !hasSentencePunctuation &&
          edgeStripped.length <= 20 &&
          !el.querySelector('p, ul, ol, h1, h2, h3, h4, h5, h6, table, pre, a, button')
        ) {
          const direction = /[↓⬇⇩▼▾▽⇓⟱]/.test(rawText) ? 'vertical' : 'horizontal';
          return {
            isConnector: true,
            kind: 'arrow',
            direction,
            label: edgeStripped || undefined,
          };
        }
      }
    }

    // 2. Inline SVG arrow connector (optionally accompanied by a short non-sentence edge label)
    const svg = tag === 'svg' ? el : el.querySelector('svg');
    if (
      svg &&
      !el.querySelector('table, pre, img, canvas, ul, ol, h1, h2, h3, h4, h5, h6, a, button') &&
      !svg.closest('.recharts-wrapper, .recharts-legend-wrapper')
    ) {
      const hasComplexContent = rawText.length > 24 || /[.?!]/.test(rawText);
      if (!hasComplexContent) {
        const isSmallOrArrowSvg = this.isArrowLikeSvg(svg) || explicitConnector;
        if (isSmallOrArrowSvg) {
          const direction = this.inferArrowSvgDirection(svg, el);
          const label = rawText.replace(/[→➔➜➝➞⟶⇒⇨▶►↦⟹↓⬇⇩▼▾▽⇓⟱]/g, '').trim();
          return {
            isConnector: true,
            kind: 'arrow',
            direction,
            label: label && label.length <= 24 ? label : undefined,
          };
        }
      }
    }

    // 3. Explicit connector attribute or short axis-aligned CSS stem line
    if (explicitConnector && rawText.length <= 28) {
      const cls = el.className?.toString?.() ?? '';
      const direction = /horizontal|right|row/i.test(cls) ? 'horizontal' : 'vertical';
      const isLineOnly = /\b(line|divider|stem)\b/i.test(cls) && !/\b(arrow|chevron)\b/i.test(cls);
      return {
        isConnector: true,
        kind: isLineOnly ? 'line' : 'arrow',
        direction,
        label: rawText || undefined,
      };
    }

    if (rawText.length === 0 && !el.querySelector('img, svg, canvas, input')) {
      const cssLineDir = this.detectCssConnectorLine(el);
      if (cssLineDir) {
        return { isConnector: true, kind: 'line', direction: cssLineDir };
      }
    }

    return { isConnector: false };
  }

  /**
   * Detects ChatGPT DIL timeline cards (<box border> wrapping <title> + <list connector="solid">)
   * as well as standalone connected vertical stepper/timeline lists — preserving their vertical
   * rail line, numbered markers, and rich nested content with ZERO fabricated arrows.
   */
  public isTimelineContainer(el: Element, adapter: ChatGptDomAdapter): boolean {
    if (this.isMessageShell(el)) return false;
    const tag = el.tagName.toLowerCase();
    if (!['div', 'section', 'article', 'aside', 'ol', 'ul'].includes(tag)) return false;
    if (el.querySelector('pre, table, canvas, .recharts-wrapper')) return false;

    return this.inspectTimelineStructure(el, adapter) !== null;
  }

  /**
   * Extracts a detected timeline card or connected vertical list into a TimelineBlockNode.
   */
  public async extractTimeline(
    el: Element,
    adapter: ChatGptDomAdapter,
    extractBlocksFn: (container: Element) => Promise<BlockNode[]>
  ): Promise<TimelineBlockNode> {
    const parsed = this.inspectTimelineStructure(el, adapter);
    if (!parsed) {
      const fallback = await extractBlocksFn(el);
      return {
        type: 'timeline',
        connector: 'solid',
        ordered: true,
        items: [{ blocks: fallback }],
      };
    }

    const items: TimelineItemNode[] = [];
    for (let i = 0; i < parsed.itemElements.length; i++) {
      const itemEl = parsed.itemElements[i];
      const { marker, contentRoot } = this.splitTimelineItemMarker(itemEl, i, parsed.ordered);
      const rawBlocks = await extractBlocksFn(contentRoot);

      // Promote leading heading or standalone bold first paragraph to the timeline item title
      let title: string | undefined;
      let bodyBlocks = rawBlocks;
      if (bodyBlocks.length > 0) {
        const first = bodyBlocks[0];
        if (first.type === 'heading') {
          title = inlineNodesToPlainText(first.children).trim();
          bodyBlocks = bodyBlocks.slice(1);
        } else if (
          first.type === 'paragraph' &&
          first.children.length === 1 &&
          first.children[0].type === 'strong'
        ) {
          const candidate = inlineNodesToPlainText(first.children).trim();
          if (candidate.length > 0 && candidate.length <= 120) {
            title = candidate;
            bodyBlocks = bodyBlocks.slice(1);
          }
        }
      }

      items.push({
        marker,
        title,
        blocks: bodyBlocks,
      });
    }

    const footerBlocks: BlockNode[] = [];
    for (const footerEl of parsed.footerElements) {
      const extracted = await extractBlocksFn(footerEl);
      footerBlocks.push(...extracted);
    }

    return {
      type: 'timeline',
      title: parsed.title,
      subtitle: parsed.subtitle,
      connector: parsed.connector,
      ordered: parsed.ordered,
      items,
      footerBlocks: footerBlocks.length > 0 ? footerBlocks : undefined,
    };
  }

  /**
   * Checks whether a container element represents a self-contained connected flow/stage diagram.
   */
  public isFlowDiagramContainer(el: Element, adapter: ChatGptDomAdapter): boolean {
    if (this.isMessageShell(el)) return false;

    const tag = el.tagName.toLowerCase();
    if (!['div', 'section', 'figure', 'article', 'aside'].includes(tag)) return false;
    if (el.querySelector('pre, table')) return false;
    if (this.isTimelineContainer(el, adapter)) return false;

    const isExplicitFlow =
      el.hasAttribute('data-flow-diagram') ||
      el.hasAttribute('data-diagram-flow') ||
      el.hasAttribute('data-pipeline');

    if (isExplicitFlow) {
      return this.collectWrappedFlowChildren(el, adapter).stages.length >= 2;
    }

    // Never absorb rich media lists (<AsyncImage> rows) or interactive charts into synthesized vector flow boxes
    if (el.querySelector('img, canvas, .recharts-wrapper, .recharts-responsive-container')) {
      return false;
    }

    const dComp = (el.getAttribute('data-d-component') ?? '').toLowerCase();
    if (
      dComp &&
      (dComp.includes('flow') ||
        dComp.includes('diagram') ||
        dComp.includes('pipeline') ||
        dComp.includes('steps'))
    ) {
      return this.collectWrappedFlowChildren(el, adapter).stages.length >= 2;
    }

    const parsed = this.collectWrappedFlowChildren(el, adapter);
    if (parsed.stages.length < 2) return false;

    // Strongest signal: explicit axis-aligned connectors (SVG arrows / Unicode arrows / aligned stem lines) between stages
    if (parsed.connectorCount >= 1) {
      return true;
    }

    // Secondary signal: a dedicated horizontal or vertical group of 2+ bordered visual stage cards
    // with sequential step badges or an SVG connector overlay
    const framedCount = parsed.stages.filter((s) => this.hasVisualCardFrame(s.element)).length;
    if (framedCount >= 2 && framedCount >= Math.ceil(parsed.stages.length * 0.75)) {
      const hasSequentialBadges = this.hasSequentialStageMarkers(parsed.stages.map((s) => s.element));
      const hasOverlaySvg = Array.from(el.children).some(
        (c) => c.tagName.toLowerCase() === 'svg' && this.isOverlayConnectorSvg(c)
      );
      const isHorizontalStrip = parsed.direction === 'horizontal' && parsed.stages.length <= 6;
      if (hasSequentialBadges || hasOverlaySvg || isHorizontalStrip) {
        return true;
      }
    }

    return false;
  }

  /**
   * Detects a contiguous run of [stage, connector, stage, ...] directly inside a parent container's
   * child list (when ChatGPT renders connected cards/arrows without an extra wrapper div).
   */
  public matchContiguousFlowSequence(
    children: ChildNode[],
    startIndex: number,
    adapter: ChatGptDomAdapter
  ): FlowSequenceMatch | null {
    const startNode = children[startIndex];
    if (!startNode || startNode.nodeType !== Node.ELEMENT_NODE) return null;
    const firstEl = startNode as Element;
    if (adapter.isUiChrome(firstEl)) return null;
    if (this.inspectConnector(firstEl).isConnector) return null;
    if (!this.isUnwrappedFlowStageCandidate(firstEl)) return null;

    const stages: StageElementRef[] = [{ element: firstEl, connectorAfter: 'none' }];
    let lastStageIdx = startIndex;
    let connectorCount = 0;
    let detectedDir: 'horizontal' | 'vertical' | undefined;

    let cursor = startIndex + 1;
    while (cursor < children.length) {
      // Skip whitespace text nodes and UI chrome
      const node = children[cursor];
      if (node.nodeType === Node.TEXT_NODE) {
        if ((node.textContent ?? '').trim().length === 0) {
          cursor += 1;
          continue;
        }
        break;
      }
      if (node.nodeType !== Node.ELEMENT_NODE) {
        cursor += 1;
        continue;
      }
      const el = node as Element;
      if (adapter.isUiChrome(el)) {
        cursor += 1;
        continue;
      }

      const conn = this.inspectConnector(el);
      if (!conn.isConnector) break;

      // Look ahead for the next stage element after this connector
      let nextIdx = cursor + 1;
      while (nextIdx < children.length) {
        const cand = children[nextIdx];
        if (cand.nodeType === Node.TEXT_NODE && (cand.textContent ?? '').trim().length === 0) {
          nextIdx += 1;
          continue;
        }
        if (cand.nodeType === Node.ELEMENT_NODE && adapter.isUiChrome(cand as Element)) {
          nextIdx += 1;
          continue;
        }
        break;
      }

      if (nextIdx >= children.length || children[nextIdx].nodeType !== Node.ELEMENT_NODE) {
        break;
      }
      const nextStageEl = children[nextIdx] as Element;
      if (
        this.inspectConnector(nextStageEl).isConnector ||
        !this.isUnwrappedFlowStageCandidate(nextStageEl)
      ) {
        break;
      }

      const prevStageEl = stages[stages.length - 1].element;
      // Plain CSS lines (no arrowhead) only link framed visual cards AND must align with their layout axis
      if (conn.kind === 'line') {
        if (!this.hasVisualCardFrame(prevStageEl) || !this.hasVisualCardFrame(nextStageEl)) {
          break;
        }
        const pairDir = this.inferDirectionFromElements(prevStageEl.parentElement, [
          prevStageEl,
          nextStageEl,
        ]);
        if (conn.direction && conn.direction !== pairDir) {
          break;
        }
      }

      // Attach connector kind & optional label strictly to the preceding stage
      stages[stages.length - 1].connectorAfter = conn.kind ?? 'arrow';
      stages[stages.length - 1].connectorLabel = conn.label;
      if (!detectedDir && conn.direction) {
        detectedDir = conn.direction;
      }
      connectorCount += 1;
      stages.push({ element: nextStageEl, connectorAfter: 'none' });
      lastStageIdx = nextIdx;
      cursor = nextIdx + 1;
    }

    if (stages.length < 2 || connectorCount < 1) {
      return null;
    }

    const direction =
      detectedDir ??
      this.inferDirectionFromElements(firstEl.parentElement, stages.map((s) => s.element));

    return {
      endIndex: lastStageIdx,
      direction,
      stages,
    };
  }

  /**
   * Extracts a wrapped flow diagram container into a structured FlowDiagramBlockNode
   * with a crisp synthesized standalone SVG asset and portable Mermaid source.
   */
  public async extractFlowDiagramContainer(
    el: Element,
    adapter: ChatGptDomAdapter,
    assetManager: AssetManager,
    extractBlocksFn: (container: Element) => Promise<BlockNode[]>
  ): Promise<FlowDiagramBlockNode> {
    const parsed = this.collectWrappedFlowChildren(el, adapter);
    return this.buildFlowDiagramNode(
      parsed.title,
      parsed.direction,
      parsed.stages,
      assetManager,
      extractBlocksFn,
      this.hasVisualCardFrame(el)
    );
  }

  /**
   * Extracts a matched contiguous sequence of stage elements into a FlowDiagramBlockNode.
   */
  public async extractFlowSequence(
    match: FlowSequenceMatch,
    assetManager: AssetManager,
    extractBlocksFn: (container: Element) => Promise<BlockNode[]>
  ): Promise<FlowDiagramBlockNode> {
    return this.buildFlowDiagramNode(
      match.title,
      match.direction,
      match.stages,
      assetManager,
      extractBlocksFn,
      false
    );
  }

  /**
   * Detects visually framed callouts / bordered summary cards / visual groups
   * (excluding message shells, pure code/table wrappers, and flow diagrams).
   */
  public isVisualCallout(el: Element, adapter: ChatGptDomAdapter): boolean {
    if (this.isMessageShell(el)) return false;
    const tag = el.tagName.toLowerCase();
    if (!['aside', 'div', 'section'].includes(tag)) return false;

    const text = (el.textContent ?? '').replace(/\s+/g, ' ').trim();
    if (text.length < 12) return false;

    // Explicit semantic callout / card markers
    const isExplicit =
      tag === 'aside' ||
      el.getAttribute('role') === 'note' ||
      el.hasAttribute('data-callout') ||
      el.hasAttribute('data-card') ||
      el.hasAttribute('data-visual-group') ||
      /\b(callout|admonition|info-box|note-box|tip-box|warning-box|summary-card)\b/i.test(
        el.className?.toString?.() ?? ''
      );

    // Exclude wrappers whose sole substantive child is a pre/table/figure/img/svg/flow diagram/chart/timeline
    const substantiveChildren = Array.from(el.children).filter(
      (c) => !adapter.isUiChrome(c) && (c.textContent?.trim() || c.querySelector('img, svg, canvas, table, pre'))
    );
    if (substantiveChildren.length === 1) {
      const onlyTag = substantiveChildren[0].tagName.toLowerCase();
      if (['pre', 'table', 'figure', 'img', 'canvas', 'svg'].includes(onlyTag)) {
        return false;
      }
      // If single child is itself a flow diagram, timeline, or callout, don't double-wrap
      if (
        !isExplicit &&
        (this.isFlowDiagramContainer(substantiveChildren[0], adapter) ||
          this.isTimelineContainer(substantiveChildren[0], adapter))
      ) {
        return false;
      }
    }

    // Never swallow interactive chart cards or multi-image media-row sections into generic callouts
    if (
      !isExplicit &&
      (el.querySelector('.recharts-wrapper, .recharts-responsive-container, [data-chart], canvas') ||
        this.isTimelineContainer(el, adapter))
    ) {
      return false;
    }
    if (!isExplicit && el.querySelectorAll('img').length >= 2) {
      return false;
    }

    // Avoid capturing an entire multi-section essay if ChatGPT happens to wrap the whole response
    if (!isExplicit && text.length > 2200) return false;

    // Avoid wrapping containers that themselves contain a flow diagram or timeline unless explicit
    if (!isExplicit) {
      for (const child of substantiveChildren) {
        if (
          this.isFlowDiagramContainer(child, adapter) ||
          this.isTimelineContainer(child, adapter)
        ) {
          return false;
        }
      }
    }

    if (isExplicit) return true;

    // Heuristic: visible card border or distinct tinted box with padding and internal structure
    if (!this.hasVisualCardFrame(el)) return false;

    // Require either a clear heading/title child or >= 2 content blocks so we don't catch random inline wrapper divs
    const hasHeadingOrLead =
      Boolean(el.querySelector(':scope > h1, :scope > h2, :scope > h3, :scope > h4, :scope > h5, :scope > h6, :scope > header, :scope > [data-d-component="title"]')) ||
      this.extractVisualTitleCandidate(el) !== null;
    const hasMultipleChildren = substantiveChildren.length >= 2;

    return hasHeadingOrLead || hasMultipleChildren;
  }

  /**
   * Extracts a visually grouped callout/card into a CalloutBlockNode preserving title and inner blocks.
   */
  public async extractVisualCallout(
    el: Element,
    _adapter: ChatGptDomAdapter,
    extractBlocksFn: (container: Element) => Promise<BlockNode[]>,
    _assetManager?: AssetManager
  ): Promise<CalloutBlockNode> {
    const variant = this.inferCalloutVariant(el);
    let title =
      el.getAttribute('data-callout-title')?.trim() ||
      el.getAttribute('data-card-title')?.trim() ||
      undefined;

    const children = await extractBlocksFn(el);

    // Promote leading heading or prominent bold-only first paragraph into structured card title
    let bodyBlocks = children;
    if (!title && bodyBlocks.length > 0) {
      const first = bodyBlocks[0];
      if (first.type === 'heading') {
        title = inlineNodesToPlainText(first.children).trim();
        bodyBlocks = bodyBlocks.slice(1);
      } else if (
        first.type === 'paragraph' &&
        bodyBlocks.length >= 2 &&
        first.children.length === 1 &&
        first.children[0].type === 'strong'
      ) {
        const candidate = inlineNodesToPlainText(first.children).trim();
        if (candidate.length > 0 && candidate.length <= 90) {
          title = candidate;
          bodyBlocks = bodyBlocks.slice(1);
        }
      }
    }

    // Fallback: inspect DOM directly for a visually styled non-heading title element
    if (!title && bodyBlocks.length >= 2) {
      const domTitle = this.extractVisualTitleCandidate(el);
      if (domTitle && bodyBlocks[0].type === 'paragraph') {
        const firstText = inlineNodesToPlainText(bodyBlocks[0].children).trim();
        if (firstText === domTitle) {
          title = domTitle;
          bodyBlocks = bodyBlocks.slice(1);
        }
      }
    }

    // Keep at least one block if promoting title emptied the card
    if (bodyBlocks.length === 0 && children.length > 0) {
      bodyBlocks = children;
      title = undefined;
    }

    return {
      type: 'callout',
      title,
      variant,
      children: bodyBlocks,
    };
  }

  // ─── Internal Flow Diagram Extraction & Synthesis ──────────────────────────

  private async buildFlowDiagramNode(
    title: string | undefined,
    direction: 'horizontal' | 'vertical',
    stageRefs: StageElementRef[],
    assetManager: AssetManager,
    extractBlocksFn: (container: Element) => Promise<BlockNode[]>,
    outerFramed?: boolean
  ): Promise<FlowDiagramBlockNode> {
    const stages: FlowStageNode[] = [];

    for (let i = 0; i < stageRefs.length; i++) {
      const { element, connectorAfter, connectorLabel } = stageRefs[i];
      const stage = await this.extractStageNode(
        element,
        i,
        i < stageRefs.length - 1 ? connectorAfter ?? 'none' : 'none',
        i < stageRefs.length - 1 ? connectorLabel : undefined,
        extractBlocksFn
      );
      stages.push(stage);
    }

    const flowBase: FlowDiagramBlockNode = {
      type: 'flowDiagram',
      title,
      direction,
      outerFramed: outerFramed || undefined,
      stages,
      assetId: null,
      status: 'preserved',
    };

    const hasRealConnectors = stages.some(
      (s, i) => i < stages.length - 1 && (s.connectorAfter === 'arrow' || s.connectorAfter === 'line')
    );

    // Only synthesize Mermaid flowchart edges when genuine connectors exist between stages
    const mermaidSource = hasRealConnectors ? renderFlowDiagramToMermaid(flowBase) : undefined;
    const svgString = renderFlowDiagramToSvg(flowBase);
    const svgBytes = new TextEncoder().encode(svgString);

    const stored = await assetManager.registerBytes({
      category: 'diagrams',
      bytes: svgBytes,
      declaredMime: 'image/svg+xml',
      preferredPrefix: hasRealConnectors ? 'flow' : 'cards',
      forceExt: 'svg',
      description:
        title ||
        (hasRealConnectors
          ? `Structured ${direction} flow diagram (${stages.length} stages)`
          : `Structured ${direction} card group (${stages.length} cards)`),
    });

    return {
      ...flowBase,
      mermaidSource,
      assetId: stored.id,
      relativePath: stored.relativePath,
      status: 'preserved',
    };
  }

  private async extractStageNode(
    stageEl: Element,
    index: number,
    connectorAfter: ConnectorKind,
    connectorLabel: string | undefined,
    extractBlocksFn: (container: Element) => Promise<BlockNode[]>
  ): Promise<FlowStageNode> {
    const rawBlocks = await extractBlocksFn(stageEl);
    const visualMeta = parseVisualBoxMeta(stageEl);
    const icon = this.findLeadingNonArrowIcon(stageEl);

    let badge: string | undefined;
    let headerBadge: BadgeNode | undefined;
    let title = '';
    let subtitle: string | undefined;
    let bodyBlocks = [...rawBlocks];

    // Check if the first block is a short step/stage badge (e.g. "Step 1", "Stage 02", "01")
    if (bodyBlocks.length >= 2 && bodyBlocks[0].type === 'paragraph') {
      const firstPlain = inlineNodesToPlainText(bodyBlocks[0].children).trim();
      if (firstPlain.length <= 22 && STEP_BADGE_RE.test(firstPlain)) {
        badge = firstPlain;
        bodyBlocks = bodyBlocks.slice(1);
      }
    }

    // Promote leading DIL header row (title + status pill badge) into stage title + headerBadge
    if (!title && bodyBlocks.length > 0 && bodyBlocks[0].type === 'visualRow') {
      const rowHeader = extractHeaderFromRow(bodyBlocks[0]);
      if (rowHeader) {
        title = rowHeader.title;
        headerBadge = rowHeader.badge;
        bodyBlocks = bodyBlocks.slice(1);
      }
    }

    // Extract clear primary stage title
    if (!title && bodyBlocks.length > 0) {
      const first = bodyBlocks[0];
      if (first.type === 'heading') {
        title = inlineNodesToPlainText(first.children).trim();
        bodyBlocks = bodyBlocks.slice(1);
      } else if (first.type === 'paragraph') {
        const plain = inlineNodesToPlainText(first.children).trim();
        const isBoldLeadOnly =
          first.children.length === 1 && first.children[0].type === 'strong';
        const domVisualTitle = this.extractVisualTitleCandidate(stageEl);

        if (isBoldLeadOnly && plain.length <= 100) {
          title = plain;
          bodyBlocks = bodyBlocks.slice(1);
        } else if (domVisualTitle && plain === domVisualTitle && bodyBlocks.length >= 2) {
          title = domVisualTitle;
          bodyBlocks = bodyBlocks.slice(1);
        } else if (
          first.children.length >= 2 &&
          first.children[0].type === 'strong' &&
          bodyBlocks.length === 1
        ) {
          // Pattern: "<p><strong>Stage Name:</strong> description text...</p>"
          const lead = inlineNodesToPlainText(first.children[0].children)
            .replace(/[:\-–—]\s*$/, '')
            .trim();
          const rest = first.children.slice(1);
          const restPlain = inlineNodesToPlainText(rest).replace(/^[:\-–—\s]+/, '').trim();
          if (lead && lead.length <= 80 && restPlain) {
            title = lead;
            bodyBlocks = [{ type: 'paragraph', children: [{ type: 'text', value: restPlain }] }];
          } else {
            title = plain;
            bodyBlocks = bodyBlocks.slice(1);
          }
        } else if (plain.length <= 85 && bodyBlocks.length >= 2) {
          title = plain;
          bodyBlocks = bodyBlocks.slice(1);
        } else if (bodyBlocks.length === 1) {
          // Single short paragraph inside a diagram node
          const colonIdx = plain.indexOf(': ');
          if (colonIdx > 2 && colonIdx <= 60) {
            title = plain.slice(0, colonIdx).trim();
            const rest = plain.slice(colonIdx + 2).trim();
            bodyBlocks = rest
              ? [{ type: 'paragraph', children: [{ type: 'text', value: rest }] }]
              : [];
          } else {
            title = plain;
            bodyBlocks = [];
          }
        }
      }
    }

    // Optional short subtitle if first remaining block is emphasized/italic or very short metadata tag
    if (bodyBlocks.length >= 2 && bodyBlocks[0].type === 'paragraph') {
      const candidate = bodyBlocks[0];
      const plain = inlineNodesToPlainText(candidate.children).trim();
      const isEmOnly = candidate.children.length === 1 && candidate.children[0].type === 'emphasis';
      if (isEmOnly && plain.length <= 70) {
        subtitle = plain;
        bodyBlocks = bodyBlocks.slice(1);
      }
    }

    if (!title) {
      title = badge || `Stage ${index + 1}`;
      if (badge === title) badge = undefined;
    }

    return {
      id: `stage-${index + 1}`,
      badge,
      headerBadge,
      title,
      subtitle,
      blocks: bodyBlocks,
      connectorAfter,
      connectorLabel,
      surface: visualMeta.surface,
      hasBorder: visualMeta.hasBorder,
      borderTone: visualMeta.borderTone,
      borderColorRgb: visualMeta.borderColorRgb,
      align: visualMeta.align,
      icon,
    };
  }

  private collectWrappedFlowChildren(
    container: Element,
    adapter: ChatGptDomAdapter
  ): {
    title?: string;
    direction: 'horizontal' | 'vertical';
    stages: StageElementRef[];
    connectorCount: number;
  } {
    let title =
      container.getAttribute('data-diagram-title')?.trim() ||
      container.getAttribute('data-flow-title')?.trim() ||
      container.querySelector(':scope > figcaption')?.textContent?.trim() ||
      undefined;

    const rawChildren = Array.from(container.children).filter(
      (c) => !adapter.isUiChrome(c) && c.tagName.toLowerCase() !== 'figcaption'
    );

    let workingChildren = rawChildren;

    // If first child is a heading/title banner followed by a single inner layout wrapper, unwrap the layout wrapper
    if (workingChildren.length >= 2) {
      const firstTag = workingChildren[0].tagName.toLowerCase();
      const firstText = (workingChildren[0].textContent ?? '').replace(/\s+/g, ' ').trim();
      const firstIsTitle =
        /^h[1-6]$/.test(firstTag) ||
        firstTag === 'header' ||
        (firstText.length > 0 &&
          firstText.length <= 90 &&
          !this.hasVisualCardFrame(workingChildren[0]) &&
          !this.inspectConnector(workingChildren[0]).isConnector &&
          workingChildren.length === 2);

      if (firstIsTitle) {
        if (!title) title = firstText;
        workingChildren = workingChildren.slice(1);
      }
    }

    // If a single inner flex/grid child holds all the stages + connectors, inspect that inner track
    let layoutRoot: Element = container;
    if (
      workingChildren.length === 1 &&
      ['div', 'section', 'ol', 'ul'].includes(workingChildren[0].tagName.toLowerCase()) &&
      workingChildren[0].children.length >= 2
    ) {
      layoutRoot = workingChildren[0];
      workingChildren = Array.from(layoutRoot.children).filter((c) => !adapter.isUiChrome(c));
    }

    const stages: StageElementRef[] = [];
    const stageConnectorDirs: Array<'horizontal' | 'vertical' | undefined> = [];
    let connectorCount = 0;
    let connectorDir: 'horizontal' | 'vertical' | undefined;
    let overlayConnectorKind: 'arrow' | 'line' | null = null;
    let pendingConnector: {
      kind: 'arrow' | 'line';
      direction?: 'horizontal' | 'vertical';
      label?: string;
    } | null = null;

    for (const child of workingChildren) {
      if (child.tagName.toLowerCase() === 'svg' && this.isOverlayConnectorSvg(child)) {
        const hasArrowhead = Boolean(
          child.querySelector('marker, [marker-end], [marker-start], polygon')
        );
        overlayConnectorKind = hasArrowhead ? 'arrow' : 'line';
        continue;
      }
      const conn = this.inspectConnector(child);
      if (conn.isConnector) {
        // Only record a connector when it sits after an already-seen stage;
        // ignore leading icons before Stage 1 and wait for a following stage before committing.
        if (stages.length > 0) {
          const prevLabel: string | undefined = pendingConnector ? pendingConnector.label : undefined;
          pendingConnector = {
            kind: conn.kind ?? 'arrow',
            direction: conn.direction,
            label: conn.label ?? prevLabel,
          };
          if (!connectorDir && conn.direction && conn.kind === 'arrow') {
            connectorDir = conn.direction;
          }
        }
        continue;
      }

      if (this.isCandidateStageElement(child)) {
        if (pendingConnector && stages.length > 0) {
          stages[stages.length - 1].connectorAfter = pendingConnector.kind;
          stages[stages.length - 1].connectorLabel = pendingConnector.label;
          stageConnectorDirs[stages.length - 1] = pendingConnector.direction;
          connectorCount += 1;
          pendingConnector = null;
        }
        stages.push({ element: child, connectorAfter: 'none' });
        stageConnectorDirs.push(undefined);
      }
    }

    const direction =
      connectorDir ??
      this.inferDirectionFromElements(
        layoutRoot,
        stages.map((s) => s.element)
      );

    // Axis-alignment guard: a plain CSS line perpendicular to the stage layout direction
    // (e.g., a horizontal divider between stacked rows or vertical divider between columns)
    // is a separator rule, NEVER a flow connector.
    if (connectorCount > 0) {
      let validConnectors = 0;
      for (let i = 0; i < stages.length - 1; i++) {
        const kind = stages[i].connectorAfter;
        const cDir = stageConnectorDirs[i];
        if (kind === 'line' && cDir && cDir !== direction) {
          stages[i].connectorAfter = 'none';
          stages[i].connectorLabel = undefined;
        } else if (kind === 'arrow' || kind === 'line') {
          validConnectors += 1;
        }
      }
      connectorCount = validConnectors;
    }

    // If an absolute-positioned SVG connector overlay spanned the cards, propagate its connector type
    if (connectorCount === 0 && overlayConnectorKind && stages.length >= 2) {
      for (let i = 0; i < stages.length - 1; i++) {
        stages[i].connectorAfter = overlayConnectorKind;
      }
      connectorCount = stages.length - 1;
    }

    return {
      title,
      direction,
      stages,
      connectorCount,
    };
  }

  private inspectTimelineStructure(
    el: Element,
    adapter: ChatGptDomAdapter
  ): {
    title?: string;
    subtitle?: string;
    connector: 'solid' | 'dashed' | 'none';
    ordered: boolean;
    itemElements: Element[];
    footerElements: Element[];
  } | null {
    // Case A: Element itself is a connected vertical list (e.g., ChatGPT DIL <list connector="solid" marker="number">)
    const directList = this.matchConnectedListElement(el, adapter);
    if (directList) {
      return {
        connector: directList.connector,
        ordered: directList.ordered,
        itemElements: directList.itemElements,
        footerElements: [],
      };
    }

    // Case B: Card/box wrapper (<box border radius="lg">) containing header + connected list + optional footer
    const children = Array.from(el.children).filter((c) => !adapter.isUiChrome(c));
    if (children.length < 1 || children.length > 6) return null;

    let listIdx = -1;
    let matchedList: {
      connector: 'solid' | 'dashed' | 'none';
      ordered: boolean;
      itemElements: Element[];
    } | null = null;

    for (let i = 0; i < children.length; i++) {
      const m = this.matchConnectedListElement(children[i], adapter);
      if (m) {
        listIdx = i;
        matchedList = m;
        break;
      }
    }

    if (!matchedList || listIdx === -1) return null;

    let title =
      el.getAttribute('data-timeline-title')?.trim() ||
      el.getAttribute('data-card-title')?.trim() ||
      undefined;
    let subtitle: string | undefined;

    for (let i = 0; i < listIdx; i++) {
      const headerEl = children[i];
      const txt = (headerEl.textContent ?? '').replace(/\s+/g, ' ').trim();
      if (!txt) continue;
      if (!title) {
        title = txt;
      } else if (!subtitle && txt.length <= 160) {
        subtitle = txt;
      }
    }

    const footerElements = children
      .slice(listIdx + 1)
      .filter((c) => (c.textContent ?? '').trim().length > 0);

    return {
      title,
      subtitle,
      connector: matchedList.connector,
      ordered: matchedList.ordered,
      itemElements: matchedList.itemElements,
      footerElements,
    };
  }

  private matchConnectedListElement(
    el: Element,
    adapter: ChatGptDomAdapter
  ): {
    connector: 'solid' | 'dashed' | 'none';
    ordered: boolean;
    itemElements: Element[];
  } | null {
    const dComp = (el.getAttribute('data-d-component') ?? '').toLowerCase();
    const connectorAttr = (
      el.getAttribute('data-connector') ||
      el.getAttribute('data-d-connector') ||
      el.getAttribute('connector') ||
      ''
    ).toLowerCase();
    const markerAttr = (
      el.getAttribute('data-marker') ||
      el.getAttribute('data-d-marker') ||
      el.getAttribute('marker') ||
      ''
    ).toLowerCase();
    const hasExplicitTimelineAttr =
      el.hasAttribute('data-timeline') ||
      dComp === 'timeline' ||
      (dComp === 'list' && (connectorAttr === 'solid' || connectorAttr === 'dashed')) ||
      connectorAttr === 'solid' ||
      connectorAttr === 'dashed';

    const rawItems = Array.from(el.children).filter(
      (c) =>
        !adapter.isUiChrome(c) &&
        !this.isVisualDivider(c) &&
        (c.textContent ?? '').trim().length > 0
    );

    if (rawItems.length < 2) return null;

    if (hasExplicitTimelineAttr) {
      const ordered =
        el.tagName.toLowerCase() === 'ol' ||
        markerAttr === 'number' ||
        markerAttr === 'decimal' ||
        markerAttr === 'ordered' ||
        this.itemsHaveNumberedMarkers(rawItems);
      return {
        connector: connectorAttr === 'dashed' ? 'dashed' : 'solid',
        ordered,
        itemElements: rawItems,
      };
    }

    // Heuristic: vertical stepper / timeline rendered without data-connector attribute,
    // where >= 2 consecutive items each have a left rail containing a small numeric/dot marker + vertical stem line
    let railMatches = 0;
    for (const item of rawItems) {
      if (this.hasTimelineItemRail(item)) {
        railMatches += 1;
      }
    }
    if (railMatches >= 2 && railMatches >= Math.floor(rawItems.length * 0.6)) {
      return {
        connector: 'solid',
        ordered: this.itemsHaveNumberedMarkers(rawItems) || el.tagName.toLowerCase() === 'ol',
        itemElements: rawItems,
      };
    }

    return null;
  }

  private hasTimelineItemRail(itemEl: Element): boolean {
    const children = Array.from(itemEl.children);
    if (children.length < 2) return false;
    const first = children[0];
    const firstText = (first.textContent ?? '').trim();
    const isShortMarker = firstText.length <= 4 && (/^\d{1,2}$/.test(firstText) || firstText === '');
    if (!isShortMarker) return false;

    // Look for a vertical stem line element inside the marker rail column
    const railLines = Array.from(first.querySelectorAll('div, span')).some((child) => {
      const cls = child.className?.toString?.() ?? '';
      if (/\b(w-px|w-0\.5|w-\[1px\]|w-\[2px\]|border-l)\b/.test(cls)) return true;
      const st = getSafeComputedStyle(child);
      if (st) {
        const rect = typeof child.getBoundingClientRect === 'function' ? child.getBoundingClientRect() : null;
        if (rect && rect.width <= 4 && rect.height >= 10 && !isTransparentColor(st.backgroundColor)) {
          return true;
        }
      }
      return false;
    });
    return railLines;
  }

  private itemsHaveNumberedMarkers(items: Element[]): boolean {
    let numbered = 0;
    for (let i = 0; i < items.length; i++) {
      const firstChild = items[i].firstElementChild;
      const txt = (firstChild?.textContent ?? '').trim();
      if (/^\d{1,2}$/.test(txt)) {
        numbered += 1;
      }
    }
    return numbered >= 2;
  }

  private splitTimelineItemMarker(
    itemEl: Element,
    index: number,
    ordered: boolean
  ): { marker?: string; contentRoot: Element } {
    const children = Array.from(itemEl.children);
    if (children.length >= 2) {
      const first = children[0];
      const firstText = (first.textContent ?? '').trim();
      const firstIsRail =
        (firstText.length <= 4 && (/^\d{1,2}$/.test(firstText) || firstText === '')) &&
        !first.querySelector('ul, ol, table, pre, img, h1, h2, h3, h4, h5, h6');
      if (firstIsRail && children.length === 2) {
        return {
          marker: /^\d{1,2}$/.test(firstText) ? firstText : ordered ? String(index + 1) : undefined,
          contentRoot: children[1],
        };
      }
    }
    return {
      marker: ordered ? String(index + 1) : undefined,
      contentRoot: itemEl,
    };
  }

  private isCandidateStageElement(el: Element): boolean {
    const tag = el.tagName.toLowerCase();
    if (['script', 'style', 'br', 'hr', 'button', 'svg', 'pre', 'table'].includes(tag)) {
      return false;
    }
    if (this.isVisualDivider(el)) return false;
    const text = (el.textContent ?? '').replace(/\s+/g, ' ').trim();
    if (text.length < 2) return false;
    return true;
  }

  private isUnwrappedFlowStageCandidate(el: Element): boolean {
    if (!this.isCandidateStageElement(el)) return false;
    const tag = el.tagName.toLowerCase();
    // Never swallow rich media, tables, code blocks, or charts into unwrapped flow sequences
    if (el.querySelector('img, table, pre, canvas, .recharts-wrapper')) {
      return false;
    }
    if (this.hasVisualCardFrame(el)) return true;
    // Unframed headings, lists, blockquotes, and long prose paragraphs are document flow, NOT diagram boxes
    if (['h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'ul', 'ol', 'blockquote'].includes(tag)) {
      return false;
    }
    const text = (el.textContent ?? '').replace(/\s+/g, ' ').trim();
    if (tag === 'p' && text.length > 220) {
      return false;
    }
    return true;
  }

  private isArrowLikeSvg(svg: Element): boolean {
    const cls = `${svg.className?.toString?.() ?? ''} ${svg.getAttribute('aria-label') ?? ''} ${svg.getAttribute('data-icon') ?? ''}`;
    // Reject explicitly decorative, external-link, or UI action icon classes FIRST
    if (
      /\b(check|plus|minus|close|times|external|open|share|north-east|up-right|star|info|warn|alert|sparkle|logo|avatar|favicon|badge|globe|search|copy|link|quote|bookmark|flag|calendar|clock|user|file|doc|shield|lock|eye|heart|thumb|menu|dots|edit|trash)\b/i.test(
        cls
      )
    ) {
      return false;
    }
    if (/\b(flow-arrow|stage-arrow|step-arrow|arrow-connector|connector-arrow|arrow-down|arrow-right|arrow-left|arrow-up)\b/i.test(cls)) {
      return true;
    }
    if (/\b(arrow)\b/i.test(cls) && !/\b(up-right|external|back|return|undo|redo)\b/i.test(cls)) {
      return true;
    }
    // Reject icons containing circles, ellipses, rectangles, text, or embedded images
    // (badges, info circles, checkmarks-in-circles, thumbnails, numbered markers)
    if (svg.querySelector('circle, ellipse, rect, text, image')) {
      return false;
    }
    // Explicit SVG arrowhead markers are unambiguous connectors
    if (svg.querySelector('marker, [marker-end], [marker-start]')) {
      return true;
    }

    const rect = typeof svg.getBoundingClientRect === 'function' ? svg.getBoundingClientRect() : null;
    const widthAttr = parseFloat(svg.getAttribute('width') ?? '0');
    const heightAttr = parseFloat(svg.getAttribute('height') ?? '0');
    let vbW = 0;
    let vbH = 0;
    const vb = svg.getAttribute('viewBox');
    if (vb) {
      const parts = vb.trim().split(/[\s,]+/).map(Number);
      if (parts.length === 4) {
        vbW = parts[2];
        vbH = parts[3];
      }
    }
    const w = Math.max(rect?.width ?? 0, widthAttr, vbW);
    const h = Math.max(rect?.height ?? 0, heightAttr, vbH);
    if (w > 64 || h > 64) {
      return false;
    }

    const lines = Array.from(svg.querySelectorAll('line'));
    const paths = Array.from(svg.querySelectorAll('path'));
    const polygons = Array.from(svg.querySelectorAll('polygon'));
    const polylines = Array.from(svg.querySelectorAll('polyline'));
    const totalPrimitives = lines.length + paths.length + polygons.length + polylines.length;

    if (totalPrimitives === 0 || totalPrimitives > 4) {
      return false;
    }

    // Classic shaft (<line>) + arrowhead (<path> / <polygon> / <polyline>):
    // Require the shaft line to be strictly horizontal or vertical (rejects diagonal X / ↗ icons)
    if (lines.length >= 1 && (paths.length >= 1 || polygons.length >= 1 || polylines.length >= 1)) {
      const hasAxisAlignedShaft = lines.some((line) => {
        const x1 = parseFloat(line.getAttribute('x1') ?? '0');
        const y1 = parseFloat(line.getAttribute('y1') ?? '0');
        const x2 = parseFloat(line.getAttribute('x2') ?? '0');
        const y2 = parseFloat(line.getAttribute('y2') ?? '0');
        const dx = Math.abs(x2 - x1);
        const dy = Math.abs(y2 - y1);
        return (dx >= 4 && dy <= 1.5) || (dy >= 4 && dx <= 1.5);
      });
      if (hasAxisAlignedShaft) {
        return true;
      }
      return false;
    }

    // Closed arrowhead triangle (<polygon>)
    if (polygons.length === 1 && totalPrimitives <= 2) {
      return true;
    }

    // Single/multi-<path> arrow: require EITHER a multi-subpath shaft+head (>= 2 'M' commands across paths,
    // or >= 2 paths where one is a straight H/V shaft) OR a closed arrow shape (Z with >= 5 segments),
    // including ChatGPT DIL filled rounded-cap arrow icons (e.g. `M...a1 1 0 0 1...l-5-5...V6...v9.586...Z`).
    // Strictly rejects checkmarks, gears, folders, databases, refresh, and trash icons!
    if (paths.length >= 1 && paths.length <= 2 && totalPrimitives <= 3) {
      const validPaths = paths.every((p) => {
        const d = (p.getAttribute('d') ?? '').trim();
        if (!d || d.length > 350) return false;
        const curveCommands = d.match(/[cCsSqQtT]/g)?.length ?? 0;
        if (curveCommands > 1 || !/[lLhHvV]/.test(d)) return false;
        if (/[aA]/.test(d)) {
          // Only allow small rounded-cap arcs (radius <= 2.2) characteristic of filled UI arrow icons
          const arcRe = /[aA]\s*([-+]?\d*\.?\d+)[,\s]+([-+]?\d*\.?\d+)/g;
          let m: RegExpExecArray | null;
          let arcCount = 0;
          while ((m = arcRe.exec(d)) !== null) {
            arcCount += 1;
            const rx = Math.abs(parseFloat(m[1]));
            const ry = Math.abs(parseFloat(m[2]));
            if (rx > 2.2 || ry > 2.2 || arcCount > 6) return false;
          }
          // Rounded-cap filled arrow must be closed, single-path, single-subpath, and have a true axis shaft
          if (paths.length !== 1 || !/[zZ]\s*$/.test(d)) return false;
          if ((d.match(/[mM]/g) ?? []).length !== 1) return false;
          if (!/[hHvV]\s*[-+]?\d/.test(d) && !this.pathHasAxisAlignedShaft(d)) return false;
          if ((d.match(/[lL]/g) ?? []).length < 3) return false;
        }
        return true;
      });
      if (!validPaths) return false;

      const combinedD = paths.map((p) => (p.getAttribute('d') ?? '').trim()).join(' ');
      const subpathCount = (combinedD.match(/[mM]/g) ?? []).length;
      const hasAxisShaft = /[hHvV]\s*[-+]?\d/.test(combinedD) || this.pathHasAxisAlignedShaft(combinedD);
      const isClosedMultiVertex =
        /[zZ]/.test(combinedD) && (combinedD.match(/[lLhHvV]/g) ?? []).length >= 5;

      if ((subpathCount >= 2 && hasAxisShaft) || isClosedMultiVertex) {
        return true;
      }
    }

    return false;
  }

  private pathHasAxisAlignedShaft(d: string): boolean {
    const segRe = /[mM]\s*([-+]?\d*\.?\d+)[,\s]+([-+]?\d*\.?\d+)\s*[lL]\s*([-+]?\d*\.?\d+)[,\s]+([-+]?\d*\.?\d+)/g;
    let m: RegExpExecArray | null;
    while ((m = segRe.exec(d)) !== null) {
      const x1 = parseFloat(m[1]);
      const y1 = parseFloat(m[2]);
      const x2 = parseFloat(m[3]);
      const y2 = parseFloat(m[4]);
      const dx = Math.abs(x2 - x1);
      const dy = Math.abs(y2 - y1);
      if ((dx >= 4 && dy <= 1.5) || (dy >= 4 && dx <= 1.5)) {
        return true;
      }
    }
    return false;
  }

  private isOverlayConnectorSvg(svg: Element): boolean {
    const style = getSafeComputedStyle(svg);
    const pos = style?.position || (svg as HTMLElement).style?.position || '';
    const hasMarkersOrLines = svg.querySelectorAll('line, path, polyline, marker').length >= 1;
    return pos === 'absolute' && hasMarkersOrLines;
  }

  private inferArrowSvgDirection(svg: Element, wrapper: Element): 'horizontal' | 'vertical' {
    const hints = `${svg.className?.toString?.() ?? ''} ${wrapper.className?.toString?.() ?? ''} ${svg.getAttribute('aria-label') ?? ''} ${wrapper.getAttribute('data-direction') ?? ''}`.toLowerCase();
    if (hints.includes('down') || hints.includes('vertical') || hints.includes('rotate-90')) {
      return 'vertical';
    }
    if (hints.includes('right') || hints.includes('horizontal')) {
      return 'horizontal';
    }

    // Inspect path/line coordinates when available
    const line = svg.querySelector('line');
    if (line) {
      const x1 = parseFloat(line.getAttribute('x1') ?? '0');
      const y1 = parseFloat(line.getAttribute('y1') ?? '0');
      const x2 = parseFloat(line.getAttribute('x2') ?? '0');
      const y2 = parseFloat(line.getAttribute('y2') ?? '0');
      if (Math.abs(x2 - x1) > Math.abs(y2 - y1)) return 'horizontal';
      if (Math.abs(y2 - y1) > Math.abs(x2 - x1)) return 'vertical';
    }

    // Check filled single-path arrow shaft orientation (V/v => vertical, H/h => horizontal)
    const pathEl = svg.querySelector('path');
    if (pathEl) {
      const d = pathEl.getAttribute('d') ?? '';
      const hasVertShaft = /[vV]\s*[-+]?\d/.test(d);
      const hasHorizShaft = /[hH]\s*[-+]?\d/.test(d);
      if (hasVertShaft && !hasHorizShaft) return 'vertical';
      if (hasHorizShaft && !hasVertShaft) return 'horizontal';
    }

    const rect = typeof svg.getBoundingClientRect === 'function' ? svg.getBoundingClientRect() : null;
    if (rect && rect.width > 0 && rect.height > 0) {
      if (rect.width > rect.height * 1.25) return 'horizontal';
      if (rect.height > rect.width * 1.25) return 'vertical';
    }

    return 'vertical';
  }

  private detectCssConnectorLine(el: Element): 'horizontal' | 'vertical' | null {
    if (this.isVisualDivider(el)) return null;
    const style = getSafeComputedStyle(el);
    const cls = el.className?.toString?.() ?? '';
    // Reject full-width horizontal rules / section dividers
    if (/\b(w-full|w-screen|divider|separator)\b/i.test(cls)) return null;
    if (/\b(w-px|w-0\.5|w-1)\b/.test(cls) && /\b(h-\d|min-h-)\b/.test(cls)) {
      return 'vertical';
    }
    if (/\b(h-px|h-0\.5|h-1)\b/.test(cls) && /\b(w-[2-9]|w-1[0-6]|min-w-)\b/.test(cls)) {
      return 'horizontal';
    }
    if (!style) return null;
    const rect = typeof el.getBoundingClientRect === 'function' ? el.getBoundingClientRect() : null;
    if (!rect || (rect.width === 0 && rect.height === 0)) return null;
    const hasInk =
      !isTransparentColor(style.backgroundColor) ||
      parseFloat(style.borderLeftWidth) > 0 ||
      parseFloat(style.borderTopWidth) > 0;
    if (!hasInk) return null;
    if (rect.width <= 4 && rect.height >= 12 && rect.height <= 64) return 'vertical';
    if (rect.height <= 4 && rect.width >= 12 && rect.width <= 64) {
      // Reject wide horizontal rules spanning a large fraction of the parent width
      const parentRect =
        el.parentElement && typeof el.parentElement.getBoundingClientRect === 'function'
          ? el.parentElement.getBoundingClientRect()
          : null;
      if (parentRect && parentRect.width > 0 && rect.width > parentRect.width * 0.4) {
        return null;
      }
      return 'horizontal';
    }
    return null;
  }

  private inferDirectionFromElements(
    layoutRoot: Element | null,
    stageEls: Element[]
  ): 'horizontal' | 'vertical' {
    if (layoutRoot) {
      const explicitDir = (
        layoutRoot.getAttribute('data-direction') ||
        layoutRoot.getAttribute('data-d-direction') ||
        ''
      ).toLowerCase();
      if (explicitDir === 'horizontal' || explicitDir === 'row') return 'horizontal';
      if (explicitDir === 'vertical' || explicitDir === 'column') return 'vertical';

      const cls = layoutRoot.className?.toString?.() ?? '';
      if (/\b(flex-row|grid-cols-[2-6])\b/.test(cls) && !/\bflex-col\b/.test(cls)) {
        return 'horizontal';
      }
      if (/\bflex-col\b/.test(cls)) return 'vertical';

      const style = getSafeComputedStyle(layoutRoot);
      if (style) {
        if (style.display.includes('flex')) {
          if (style.flexDirection.startsWith('row')) return 'horizontal';
          if (style.flexDirection.startsWith('column')) return 'vertical';
        }
        if (style.display.includes('grid')) {
          const cols = style.gridTemplateColumns.trim().split(/\s+/).filter(Boolean);
          if (cols.length >= 2 && cols[0] !== 'none') return 'horizontal';
        }
      }
    }

    if (stageEls.length >= 2) {
      const r0 =
        typeof stageEls[0].getBoundingClientRect === 'function'
          ? stageEls[0].getBoundingClientRect()
          : null;
      const r1 =
        typeof stageEls[1].getBoundingClientRect === 'function'
          ? stageEls[1].getBoundingClientRect()
          : null;
      if (r0 && r1 && (r0.width > 0 || r0.height > 0) && (r1.width > 0 || r1.height > 0)) {
        const dx = Math.abs(r1.left - r0.left);
        const dy = Math.abs(r1.top - r0.top);
        if (dx > dy * 1.25 && dx > 20) return 'horizontal';
        if (dy > dx * 1.25 && dy > 10) return 'vertical';
      }
    }

    return 'vertical';
  }

  private hasVisualCardFrame(el: Element): boolean {
    if (
      el.hasAttribute('data-stage') ||
      el.hasAttribute('data-node') ||
      el.hasAttribute('data-card') ||
      el.hasAttribute('data-callout') ||
      el.hasAttribute('data-d-has-border')
    ) {
      return true;
    }

    const rawStyle = el.getAttribute('style') ?? '';
    const inlineStyle = (el as HTMLElement).style;
    const hasRawBorder = /(?:^|;)\s*border(?:-(?:top|right|bottom|left))?\s*:\s*(?!none\b|0(?:px)?\b)/i.test(
      rawStyle
    );
    const hasRawPadding = /(?:^|;)\s*padding(?:-(?:block|inline|top|right|bottom|left))?\s*:/i.test(
      rawStyle
    );
    const bgMatch = rawStyle.match(/(?:^|;)\s*background(?:-color)?\s*:\s*([^;]+)/i);
    const hasRawBg = Boolean(bgMatch && !isTransparentColor(bgMatch[1]));

    if (hasRawBorder || (hasRawBg && hasRawPadding)) {
      return true;
    }

    if (inlineStyle) {
      const hasInlineBorder =
        Boolean(inlineStyle.border && !/none|0px/i.test(inlineStyle.border)) ||
        Boolean(inlineStyle.borderLeft && !/none|0px/i.test(inlineStyle.borderLeft)) ||
        parseFloat(inlineStyle.borderWidth || '0') >= 1;
      const hasInlinePadding =
        (Boolean(inlineStyle.padding) && parseFloat(inlineStyle.padding) >= 6) ||
        Boolean(inlineStyle.paddingBlock) ||
        Boolean(inlineStyle.paddingInline);
      const hasInlineBg =
        Boolean(inlineStyle.backgroundColor && !isTransparentColor(inlineStyle.backgroundColor)) &&
        hasInlinePadding;
      if (hasInlineBorder || hasInlineBg) return true;
    }

    const cls = el.className?.toString?.() ?? '';
    const hasBorderClass =
      /\b(border|border-[24]|border-l-[24]|ring-1|ring-2|stage-card|flow-card|diagram-node|callout)\b/.test(
        cls
      );
    const hasRoundedOrPad = /\b(rounded|p-\d|px-\d|py-\d)\b/.test(cls);
    if (hasBorderClass && hasRoundedOrPad) return true;

    const style = getSafeComputedStyle(el);
    if (style) {
      const bw = Math.max(
        parseFloat(style.borderTopWidth) || 0,
        parseFloat(style.borderLeftWidth) || 0,
        parseFloat(style.borderBottomWidth) || 0,
        parseFloat(style.borderRightWidth) || 0
      );
      const hasBorderColor =
        !isTransparentColor(style.borderTopColor) || !isTransparentColor(style.borderLeftColor);
      const hasBorderStyle =
        style.borderTopStyle !== 'none' || style.borderLeftStyle !== 'none';
      if (bw >= 1 && hasBorderColor && hasBorderStyle) {
        return true;
      }

      const pad = Math.max(
        parseFloat(style.paddingTop) || 0,
        parseFloat(style.paddingLeft) || 0
      );
      const hasBg = !isTransparentColor(style.backgroundColor);
      if (hasBg && pad >= 8) {
        const parentStyle = el.parentElement ? getSafeComputedStyle(el.parentElement) : null;
        if (!parentStyle || parentStyle.backgroundColor !== style.backgroundColor) {
          return true;
        }
      }
    }

    return false;
  }

  private hasSequentialStageMarkers(els: Element[]): boolean {
    let matches = 0;
    for (const el of els) {
      const text = (el.textContent ?? '').replace(/\s+/g, ' ').trim();
      if (/^(?:step|stage|phase|tier|layer|part)\s*#?\s*\d+\b|^(?:0?[1-9])[.)]\s+\S/i.test(text)) {
        matches += 1;
      }
    }
    return matches >= 2;
  }

  private extractVisualTitleCandidate(container: Element): string | null {
    const firstChild = Array.from(container.children).find(
      (c) => (c.textContent ?? '').trim().length > 0
    );
    if (!firstChild) return null;
    const tag = firstChild.tagName.toLowerCase();
    const text = (firstChild.textContent ?? '').replace(/\s+/g, ' ').trim();
    if (!text || text.length > 90) return null;

    if (/^h[1-6]$/.test(tag)) return text;

    const cls = firstChild.className?.toString?.() ?? '';
    if (/\b(font-bold|font-semibold|title|heading|card-title|stage-title)\b/i.test(cls)) {
      return text;
    }

    const style = getSafeComputedStyle(firstChild);
    if (style) {
      const weight = parseInt(style.fontWeight, 10);
      if ((!Number.isNaN(weight) && weight >= 600) || style.fontWeight === 'bold') {
        return text;
      }
    }

    return null;
  }

  private inferCalloutVariant(el: Element): CalloutVariant {
    const hint = `${el.getAttribute('data-callout') ?? ''} ${el.getAttribute('data-variant') ?? ''} ${el.className?.toString?.() ?? ''}`.toLowerCase();
    if (hint.includes('warn') || hint.includes('caution') || hint.includes('danger') || hint.includes('amber')) {
      return 'warning';
    }
    if (hint.includes('tip') || hint.includes('success') || hint.includes('emerald') || hint.includes('green')) {
      return 'tip';
    }
    if (hint.includes('info') || hint.includes('blue') || hint.includes('sky')) {
      return 'info';
    }
    if (hint.includes('note') || el.getAttribute('role') === 'note' || el.tagName.toLowerCase() === 'aside') {
      return 'note';
    }
    return 'card';
  }

  private isMessageShell(el: Element): boolean {
    if (el.matches(MESSAGE_SHELL_SELECTOR)) return true;
    return false;
  }
}

// ─── Deterministic Vector SVG & Mermaid Synthesis ────────────────────────────

export function renderFlowDiagramToMermaid(flow: FlowDiagramBlockNode): string {
  const dir = flow.direction === 'horizontal' && flow.stages.length <= 5 ? 'LR' : 'TD';
  const lines: string[] = [`flowchart ${dir}`];

  flow.stages.forEach((stage, idx) => {
    const nodeId = `S${idx + 1}`;
    const bodySummary = summarizeBlocksForMermaid(stage.blocks);
    const titlePart = stage.badge ? `${stage.badge}: ${stage.title}` : stage.title;
    const rawLabel = bodySummary ? `${titlePart}<br/>${bodySummary}` : titlePart;
    const escaped = rawLabel.replace(/"/g, "'").replace(/\r?\n/g, '<br/>');
    lines.push(`  ${nodeId}["${escaped}"]`);
  });

  for (let i = 0; i < flow.stages.length - 1; i++) {
    const conn = flow.stages[i].connectorAfter;
    if (conn !== 'arrow' && conn !== 'line') {
      continue;
    }
    const from = `S${i + 1}`;
    const to = `S${i + 2}`;
    const edgeOp = conn === 'line' ? '---' : '-->';
    const label = flow.stages[i].connectorLabel?.trim();
    if (label) {
      const safeLabel = label.replace(/"/g, "'").replace(/\|/g, '/');
      lines.push(`  ${from} ${edgeOp}|"${safeLabel}"| ${to}`);
    } else {
      lines.push(`  ${from} ${edgeOp} ${to}`);
    }
  }

  return lines.join('\n');
}

/**
 * Synthesizes a clean, self-contained light-theme SVG diagram with bordered stage cards,
 * explicit typographic hierarchy (badge -> bold heading -> subtitle -> body lines),
 * balanced padding, and directional arrowheads ONLY where connectors actually existed.
 */
export function renderFlowDiagramToSvg(flow: FlowDiagramBlockNode): string {
  const stageCount = flow.stages.length;
  // Choose horizontal layout only when requested AND readable (<= 4 compact stages)
  const avgBodyLen =
    stageCount > 0
      ? flow.stages.reduce((acc, s) => acc + blocksToPlainLines(s.blocks).join(' ').length, 0) /
        stageCount
      : 0;
  const useHorizontal =
    flow.direction === 'horizontal' && stageCount >= 2 && stageCount <= 4 && avgBodyLen <= 140;

  if (useHorizontal) {
    return renderHorizontalFlowSvg(flow);
  }
  return renderVerticalFlowSvg(flow);
}

function gapForConnector(connectorAfter?: ConnectorKind): number {
  return connectorAfter === 'arrow' || connectorAfter === 'line' ? 44 : 16;
}

function renderVerticalFlowSvg(flow: FlowDiagramBlockNode): string {
  const outerPad = 24;
  const cardWidth = 580;
  const cardPadX = 20;
  const cardPadY = 16;
  const titleHeaderH = flow.title ? 40 : 0;
  const totalWidth = cardWidth + outerPad * 2;

  interface LayoutCard {
    x: number;
    y: number;
    w: number;
    h: number;
    badge?: string;
    titleLines: string[];
    subtitleLines: string[];
    bodyLines: string[];
    connectorAfter?: ConnectorKind;
    connectorLabel?: string;
  }

  const cards: LayoutCard[] = [];
  let cursorY = outerPad + titleHeaderH;
  let lastGap = 0;

  flow.stages.forEach((stage, idx) => {
    const titleLines = wrapText(stage.title, 54);
    const subtitleLines = stage.subtitle ? wrapText(stage.subtitle, 64) : [];
    const rawBody = blocksToPlainLines(stage.blocks);
    const bodyLines: string[] = [];
    for (const line of rawBody) {
      const wrapped = wrapText(line, 68);
      bodyLines.push(...wrapped);
    }

    let contentH = 0;
    if (stage.badge) contentH += 18;
    contentH += titleLines.length * 21;
    if (subtitleLines.length > 0) contentH += 4 + subtitleLines.length * 16;
    if (bodyLines.length > 0) contentH += 8 + bodyLines.length * 18;

    const cardH = Math.max(58, cardPadY * 2 + contentH);
    const connAfter: ConnectorKind = idx < flow.stages.length - 1 ? stage.connectorAfter ?? 'none' : 'none';

    cards.push({
      x: outerPad,
      y: cursorY,
      w: cardWidth,
      h: cardH,
      badge: stage.badge,
      titleLines,
      subtitleLines,
      bodyLines,
      connectorAfter: connAfter,
      connectorLabel: connAfter !== 'none' ? stage.connectorLabel : undefined,
    });

    lastGap = idx < flow.stages.length - 1 ? gapForConnector(connAfter) : 0;
    cursorY += cardH + lastGap;
  });

  const totalHeight = Math.max(120, cursorY + outerPad);
  const hasArrowMarker = cards.some((c) => c.connectorAfter === 'arrow');
  const parts: string[] = [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${totalWidth} ${totalHeight}" width="${totalWidth}" height="${totalHeight}" role="img" aria-label="${escapeXml(flow.title || (hasArrowMarker ? 'Flow diagram' : 'Visual card group'))}">`,
  ];

  if (hasArrowMarker) {
    parts.push(
      `  <defs>`,
      `    <marker id="exportino-arrow" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">`,
      `      <path d="M 1 1.5 L 9 5 L 1 8.5 z" fill="#475569" />`,
      `    </marker>`,
      `  </defs>`
    );
  }

  parts.push(
    `  <rect x="0.75" y="0.75" width="${totalWidth - 1.5}" height="${totalHeight - 1.5}" rx="12" fill="#ffffff" stroke="#e2e8f0" stroke-width="1.5" />`
  );

  if (flow.title) {
    parts.push(
      `  <text x="${outerPad}" y="${outerPad + 18}" font-family="system-ui, -apple-system, Segoe UI, Roboto, sans-serif" font-size="16" font-weight="700" fill="#0f172a">${escapeXml(flow.title)}</text>`,
      `  <line x1="${outerPad}" y1="${outerPad + 28}" x2="${totalWidth - outerPad}" y2="${outerPad + 28}" stroke="#e2e8f0" stroke-width="1" />`
    );
  }

  cards.forEach((card, idx) => {
    // Card container with crisp border + left accent bar
    parts.push(
      `  <g>`,
      `    <rect x="${card.x}" y="${card.y}" width="${card.w}" height="${card.h}" rx="10" fill="#f8fafc" stroke="#cbd5e1" stroke-width="1.25" />`,
      `    <rect x="${card.x}" y="${card.y + 8}" width="4" height="${card.h - 16}" rx="2" fill="#0f766e" />`
    );

    let textY = card.y + cardPadY;
    const textX = card.x + cardPadX;

    if (card.badge) {
      textY += 11;
      parts.push(
        `    <text x="${textX}" y="${textY}" font-family="system-ui, -apple-system, Segoe UI, Roboto, sans-serif" font-size="10.5" font-weight="700" letter-spacing="0.06em" fill="#0f766e">${escapeXml(card.badge.toUpperCase())}</text>`
      );
      textY += 7;
    }

    for (const line of card.titleLines) {
      textY += 16;
      parts.push(
        `    <text x="${textX}" y="${textY}" font-family="system-ui, -apple-system, Segoe UI, Roboto, sans-serif" font-size="14.5" font-weight="700" fill="#0f172a">${escapeXml(line)}</text>`
      );
      textY += 5;
    }

    if (card.subtitleLines.length > 0) {
      textY += 3;
      for (const line of card.subtitleLines) {
        textY += 13;
        parts.push(
          `    <text x="${textX}" y="${textY}" font-family="system-ui, -apple-system, Segoe UI, Roboto, sans-serif" font-size="12" font-style="italic" fill="#475569">${escapeXml(line)}</text>`
        );
        textY += 3;
      }
    }

    if (card.bodyLines.length > 0) {
      textY += 6;
      for (const line of card.bodyLines) {
        textY += 14;
        parts.push(
          `    <text x="${textX}" y="${textY}" font-family="system-ui, -apple-system, Segoe UI, Roboto, sans-serif" font-size="12.5" font-weight="400" fill="#334155">${escapeXml(line)}</text>`
        );
        textY += 4;
      }
    }

    parts.push(`  </g>`);

    // Render downward connector ONLY when an arrow or line actually existed between this card and the next
    if (idx < cards.length - 1 && (card.connectorAfter === 'arrow' || card.connectorAfter === 'line')) {
      const nextCard = cards[idx + 1];
      const cx = card.x + card.w / 2;
      const y1 = card.y + card.h + 3;
      const y2 = nextCard.y - (card.connectorAfter === 'arrow' ? 5 : 3);
      if (card.connectorAfter === 'arrow') {
        parts.push(
          `  <line x1="${cx}" y1="${y1}" x2="${cx}" y2="${y2}" stroke="#475569" stroke-width="1.75" marker-end="url(#exportino-arrow)" />`
        );
      } else {
        parts.push(
          `  <line x1="${cx}" y1="${y1}" x2="${cx}" y2="${y2}" stroke="#94a3b8" stroke-width="1.5" />`
        );
      }
      if (card.connectorLabel) {
        const midY = (y1 + y2) / 2;
        const pillW = Math.min(240, Math.max(64, card.connectorLabel.length * 7 + 18));
        parts.push(
          `  <rect x="${cx + 10}" y="${midY - 10}" width="${pillW}" height="20" rx="10" fill="#f1f5f9" stroke="#cbd5e1" stroke-width="1" />`,
          `  <text x="${cx + 10 + pillW / 2}" y="${midY + 4}" text-anchor="middle" font-family="system-ui, -apple-system, Segoe UI, Roboto, sans-serif" font-size="11" font-weight="600" fill="#334155">${escapeXml(card.connectorLabel)}</text>`
        );
      }
    }
  });

  parts.push(`</svg>`);
  return `${parts.join('\n')}\n`;
}

function renderHorizontalFlowSvg(flow: FlowDiagramBlockNode): string {
  const outerPad = 24;
  const stageCount = flow.stages.length;
  const cardWidth = stageCount <= 2 ? 270 : stageCount === 3 ? 220 : 190;
  const cardPadX = 15;
  const cardPadY = 14;
  const titleHeaderH = flow.title ? 40 : 0;

  const charsPerTitleLine = Math.max(18, Math.floor((cardWidth - cardPadX * 2) / 8.2));
  const charsPerBodyLine = Math.max(22, Math.floor((cardWidth - cardPadX * 2) / 6.9));

  interface HCard {
    x: number;
    y: number;
    w: number;
    h: number;
    badge?: string;
    titleLines: string[];
    subtitleLines: string[];
    bodyLines: string[];
    connectorAfter?: ConnectorKind;
    connectorLabel?: string;
  }

  const measured = flow.stages.map((stage, idx) => {
    const titleLines = wrapText(stage.title, charsPerTitleLine);
    const subtitleLines = stage.subtitle ? wrapText(stage.subtitle, charsPerBodyLine) : [];
    const bodyLines: string[] = [];
    for (const line of blocksToPlainLines(stage.blocks)) {
      bodyLines.push(...wrapText(line, charsPerBodyLine));
    }

    let contentH = 0;
    if (stage.badge) contentH += 17;
    contentH += titleLines.length * 19;
    if (subtitleLines.length > 0) contentH += 4 + subtitleLines.length * 15;
    if (bodyLines.length > 0) contentH += 8 + bodyLines.length * 17;

    const connAfter: ConnectorKind = idx < stageCount - 1 ? stage.connectorAfter ?? 'none' : 'none';

    return {
      badge: stage.badge,
      titleLines,
      subtitleLines,
      bodyLines,
      connectorAfter: connAfter,
      connectorLabel: connAfter !== 'none' ? stage.connectorLabel : undefined,
      neededH: Math.max(76, cardPadY * 2 + contentH),
    };
  });

  const uniformH = Math.max(...measured.map((m) => m.neededH));
  const cards: HCard[] = [];
  let cursorX = outerPad;

  measured.forEach((m, idx) => {
    cards.push({
      x: cursorX,
      y: outerPad + titleHeaderH,
      w: cardWidth,
      h: uniformH,
      badge: m.badge,
      titleLines: m.titleLines,
      subtitleLines: m.subtitleLines,
      bodyLines: m.bodyLines,
      connectorAfter: m.connectorAfter,
      connectorLabel: m.connectorLabel,
    });
    const gap = idx < stageCount - 1 ? gapForConnector(m.connectorAfter) : 0;
    cursorX += cardWidth + gap;
  });

  const totalWidth = cursorX + outerPad;
  const totalHeight = outerPad * 2 + titleHeaderH + uniformH;
  const hasArrowMarker = cards.some((c) => c.connectorAfter === 'arrow');

  const parts: string[] = [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${totalWidth} ${totalHeight}" width="${totalWidth}" height="${totalHeight}" role="img" aria-label="${escapeXml(flow.title || (hasArrowMarker ? 'Flow diagram' : 'Visual card group'))}">`,
  ];

  if (hasArrowMarker) {
    parts.push(
      `  <defs>`,
      `    <marker id="exportino-arrow" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">`,
      `      <path d="M 1 1.5 L 9 5 L 1 8.5 z" fill="#475569" />`,
      `    </marker>`,
      `  </defs>`
    );
  }

  parts.push(
    `  <rect x="0.75" y="0.75" width="${totalWidth - 1.5}" height="${totalHeight - 1.5}" rx="12" fill="#ffffff" stroke="#e2e8f0" stroke-width="1.5" />`
  );

  if (flow.title) {
    parts.push(
      `  <text x="${outerPad}" y="${outerPad + 18}" font-family="system-ui, -apple-system, Segoe UI, Roboto, sans-serif" font-size="16" font-weight="700" fill="#0f172a">${escapeXml(flow.title)}</text>`,
      `  <line x1="${outerPad}" y1="${outerPad + 28}" x2="${totalWidth - outerPad}" y2="${outerPad + 28}" stroke="#e2e8f0" stroke-width="1" />`
    );
  }

  cards.forEach((card, idx) => {
    parts.push(
      `  <g>`,
      `    <rect x="${card.x}" y="${card.y}" width="${card.w}" height="${card.h}" rx="10" fill="#f8fafc" stroke="#cbd5e1" stroke-width="1.25" />`,
      `    <rect x="${card.x + 10}" y="${card.y}" width="${card.w - 20}" height="3.5" rx="2" fill="#0f766e" />`
    );

    let textY = card.y + cardPadY + 2;
    const textX = card.x + cardPadX;

    if (card.badge) {
      textY += 10;
      parts.push(
        `    <text x="${textX}" y="${textY}" font-family="system-ui, -apple-system, Segoe UI, Roboto, sans-serif" font-size="10" font-weight="700" letter-spacing="0.06em" fill="#0f766e">${escapeXml(card.badge.toUpperCase())}</text>`
      );
      textY += 7;
    }

    for (const line of card.titleLines) {
      textY += 15;
      parts.push(
        `    <text x="${textX}" y="${textY}" font-family="system-ui, -apple-system, Segoe UI, Roboto, sans-serif" font-size="13.5" font-weight="700" fill="#0f172a">${escapeXml(line)}</text>`
      );
      textY += 4;
    }

    if (card.subtitleLines.length > 0) {
      textY += 3;
      for (const line of card.subtitleLines) {
        textY += 12;
        parts.push(
          `    <text x="${textX}" y="${textY}" font-family="system-ui, -apple-system, Segoe UI, Roboto, sans-serif" font-size="11.5" font-style="italic" fill="#475569">${escapeXml(line)}</text>`
        );
        textY += 3;
      }
    }

    if (card.bodyLines.length > 0) {
      textY += 6;
      for (const line of card.bodyLines) {
        textY += 13;
        parts.push(
          `    <text x="${textX}" y="${textY}" font-family="system-ui, -apple-system, Segoe UI, Roboto, sans-serif" font-size="12" font-weight="400" fill="#334155">${escapeXml(line)}</text>`
        );
        textY += 4;
      }
    }

    parts.push(`  </g>`);

    // Render horizontal connector ONLY when an arrow or line actually existed between this card and the next
    if (idx < cards.length - 1 && (card.connectorAfter === 'arrow' || card.connectorAfter === 'line')) {
      const nextCard = cards[idx + 1];
      const cy = card.y + card.h / 2;
      const x1 = card.x + card.w + 3;
      const x2 = nextCard.x - (card.connectorAfter === 'arrow' ? 5 : 3);
      if (card.connectorAfter === 'arrow') {
        parts.push(
          `  <line x1="${x1}" y1="${cy}" x2="${x2}" y2="${cy}" stroke="#475569" stroke-width="1.75" marker-end="url(#exportino-arrow)" />`
        );
      } else {
        parts.push(
          `  <line x1="${x1}" y1="${cy}" x2="${x2}" y2="${cy}" stroke="#94a3b8" stroke-width="1.5" />`
        );
      }
      if (card.connectorLabel) {
        const midX = (x1 + x2) / 2;
        parts.push(
          `  <text x="${midX}" y="${cy - 8}" text-anchor="middle" font-family="system-ui, -apple-system, Segoe UI, Roboto, sans-serif" font-size="10.5" font-weight="600" fill="#475569">${escapeXml(card.connectorLabel)}</text>`
        );
      }
    }
  });

  parts.push(`</svg>`);
  return `${parts.join('\n')}\n`;
}

// ─── Text & Style Helpers ────────────────────────────────────────────────────

function getSafeComputedStyle(el: Element): CSSStyleDeclaration | null {
  try {
    const win = el.ownerDocument?.defaultView;
    if (!win || typeof win.getComputedStyle !== 'function') return null;
    return win.getComputedStyle(el);
  } catch {
    return null;
  }
}

function isTransparentColor(color: string | null | undefined): boolean {
  if (!color) return true;
  const c = color.trim().toLowerCase();
  return c === '' || c === 'transparent' || c === 'rgba(0, 0, 0, 0)' || c === 'rgba(0,0,0,0)';
}

function inlineNodesToPlainText(nodes: InlineNode[]): string {
  return nodes
    .map((n) => {
      switch (n.type) {
        case 'text':
        case 'inlineCode':
          return n.value;
        case 'inlineMath':
          return n.fallbackText ?? n.latex;
        case 'strong':
        case 'emphasis':
        case 'underline':
        case 'strikethrough':
        case 'link':
          return inlineNodesToPlainText(n.children);
        case 'footnoteRef':
          return '';
        case 'badge':
          return n.text;
        case 'lineBreak':
          return ' ';
      }
    })
    .join('');
}

function blocksToPlainLines(blocks: BlockNode[]): string[] {
  const lines: string[] = [];
  for (const b of blocks) {
    switch (b.type) {
      case 'heading':
      case 'paragraph': {
        const txt = inlineNodesToPlainText(b.children).replace(/\s+/g, ' ').trim();
        if (txt) lines.push(txt);
        break;
      }
      case 'list': {
        b.items.forEach((item, idx) => {
          const itemText = blocksToPlainLines(item.blocks).join(' ').trim();
          if (itemText) {
            const prefix = b.ordered ? `${(b.start ?? 1) + idx}. ` : '• ';
            lines.push(`${prefix}${itemText}`);
          }
        });
        break;
      }
      case 'timeline': {
        b.items.forEach((item, idx) => {
          const heading = item.title ? `${item.title}: ` : '';
          const body = blocksToPlainLines(item.blocks).join(' ').trim();
          const prefix = item.marker ? `${item.marker}. ` : `${idx + 1}. `;
          if (heading || body) lines.push(`${prefix}${heading}${body}`.trim());
        });
        break;
      }
      case 'blockquote':
      case 'callout':
      case 'visualBox': {
        if (b.type === 'visualBox' && (b.title || b.badge)) {
          const head = [b.title, b.badge ? `[${b.badge.text}]` : ''].filter(Boolean).join(' ');
          if (head) lines.push(head);
        }
        const inner = blocksToPlainLines(b.children);
        lines.push(...inner);
        break;
      }
      case 'visualRow': {
        const parts = blocksToPlainLines(b.items);
        if (parts.length > 0) lines.push(parts.join(' · '));
        break;
      }
      case 'visualGrid': {
        const parts = blocksToPlainLines(b.items);
        lines.push(...parts);
        break;
      }
      case 'codeBlock': {
        const firstLine = b.code.split('\n')[0]?.trim();
        if (firstLine) lines.push(firstLine);
        break;
      }
      case 'mathBlock': {
        const expr = (b.fallbackText || b.latex).trim();
        if (expr) lines.push(expr);
        break;
      }
      default:
        break;
    }
  }
  return lines;
}

// ─── DIL Visual Box / Grid / Icon Parsing Helpers ────────────────────────────

function extractHeaderFromRow(row: VisualRowBlockNode): { title: string; badge?: BadgeNode } | null {
  if (row.items.length < 2) return null;
  let title: string | undefined;
  let badge: BadgeNode | undefined;

  for (const item of row.items) {
    if (item.type === 'paragraph' && item.children.length === 1 && item.children[0].type === 'badge') {
      if (!badge) badge = item.children[0];
      else return null;
    } else if (item.type === 'heading' || item.type === 'paragraph') {
      const txt = inlineNodesToPlainText(item.children).replace(/\s+/g, ' ').trim();
      if (!txt) continue;
      if (!title) title = txt;
      else return null;
    } else {
      return null;
    }
  }

  if (!title) return null;
  return { title, badge };
}

function parseGridColumns(el: Element): number {
  const rawStyle = el.getAttribute('style') ?? '';
  const matchRepeat = rawStyle.match(/grid-template-columns\s*:\s*repeat\(\s*(\d+)/i);
  if (matchRepeat) {
    return parseInt(matchRepeat[1], 10) || 0;
  }
  const matchList = rawStyle.match(/grid-template-columns\s*:\s*([^;]+)/i);
  if (matchList) {
    const val = matchList[1].trim();
    if (val && val !== 'none') {
      const tracks = val.split(/\s+(?![^()]*\))/).filter(Boolean);
      if (tracks.length >= 2) return tracks.length;
    }
  }
  const cls = el.className?.toString?.() ?? '';
  const clsMatch = cls.match(/\bgrid-cols-(\d+)\b/);
  if (clsMatch) {
    return parseInt(clsMatch[1], 10) || 0;
  }
  const style = getSafeComputedStyle(el);
  if (style && style.display.includes('grid') && style.gridTemplateColumns) {
    const computed = style.gridTemplateColumns.trim();
    if (computed && computed !== 'none') {
      const tracks = computed.split(/\s+(?![^()]*\))/).filter(Boolean);
      if (tracks.length >= 2) return tracks.length;
    }
  }
  return 0;
}

function parseColorToRgb(raw: string | null | undefined): [number, number, number] | undefined {
  if (!raw) return undefined;
  const s = raw.trim().toLowerCase();

  // CSS custom property semantic fallbacks
  if (s.includes('--color-text-danger') || s.includes('--color-danger')) return [220, 38, 38];
  if (s.includes('--color-text-success') || s.includes('--color-success')) return [22, 163, 74];
  if (s.includes('--color-text-warning') || s.includes('--color-warning')) return [217, 119, 6];
  if (s.includes('--color-text-info') || s.includes('--color-info')) return [37, 99, 235];
  if (s.includes('--color-text-secondary') || s.includes('--color-text-muted')) return [100, 116, 139];

  const rgbMatch = s.match(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/);
  if (rgbMatch) {
    return [
      Math.min(255, parseInt(rgbMatch[1], 10)),
      Math.min(255, parseInt(rgbMatch[2], 10)),
      Math.min(255, parseInt(rgbMatch[3], 10)),
    ];
  }

  const hexMatch = s.match(/#([0-9a-f]{3}|[0-9a-f]{6})\b/);
  if (hexMatch) {
    const hex = hexMatch[1];
    if (hex.length === 3) {
      return [
        parseInt(hex[0] + hex[0], 16),
        parseInt(hex[1] + hex[1], 16),
        parseInt(hex[2] + hex[2], 16),
      ];
    }
    return [
      parseInt(hex.slice(0, 2), 16),
      parseInt(hex.slice(2, 4), 16),
      parseInt(hex.slice(4, 6), 16),
    ];
  }

  return undefined;
}

function classifyColorTone(rgb?: [number, number, number], hint?: string): VisualTone {
  const h = (hint ?? '').toLowerCase();
  if (/\b(danger|error|destructive|red|critical)\b/.test(h)) return 'danger';
  if (/\b(success|emerald|green|positive)\b/.test(h)) return 'success';
  if (/\b(warning|warn|amber|yellow|orange|caution)\b/.test(h)) return 'warning';
  if (/\b(info|blue|sky|cyan|teal)\b/.test(h)) return 'info';

  if (rgb) {
    const [r, g, b] = rgb;
    const max = Math.max(r, g, b);
    const min = Math.min(r, g, b);
    if (max - min >= 40) {
      if (g > r + 35 && g >= b + 20) return 'success';
      if (r > g + 55 && r > b + 55) return 'danger';
      if (r > 180 && g > 110 && b < 90) return 'warning';
      if (b > r + 40 && b >= g) return 'info';
    }
  }
  return 'neutral';
}

function isSvgImageElement(img: Element): boolean {
  if ((img.getAttribute('data-d-component') ?? '').toLowerCase() === 'svg') return true;
  const src = (img.getAttribute('src') ?? '').trim().toLowerCase();
  return src.startsWith('data:image/svg+xml');
}

function parseStylePx(rawStyle: string, propName: string): number | undefined {
  const m = rawStyle.match(new RegExp(`(?:^|;)\\s*${propName}\\s*:\\s*([\\d.]+)\\s*px`, 'i'));
  if (!m) return undefined;
  const val = parseFloat(m[1]);
  return Number.isFinite(val) && val > 0 ? val : undefined;
}

function extractSwatchDot(el: Element): VisualBoxBlockNode | null {
  if (el.children.length > 0) return null;
  if ((el.textContent ?? '').trim().length > 0) return null;
  const rawStyle = el.getAttribute('style') ?? '';
  const widthPx = parseStylePx(rawStyle, 'width');
  const heightPx = parseStylePx(rawStyle, 'height');
  if (!widthPx || !heightPx || widthPx > 28 || heightPx > 28) return null;

  const bgMatch = rawStyle.match(/(?:^|;)\s*background(?:-color)?\s*:\s*([^;]+)/i);
  const smoothingMatch = rawStyle.match(/--smoothing-background-color\s*:\s*([^;]+)/i);
  const fillColorRgb =
    parseColorToRgb(bgMatch?.[1]) ?? parseColorToRgb(smoothingMatch?.[1]);
  if (!fillColorRgb) return null;

  const borderRadiusPx = parseStylePx(rawStyle, 'border-radius');
  return {
    type: 'visualBox',
    surface: 'plain',
    widthPx,
    heightPx,
    fillColorRgb,
    borderRadiusPx,
    children: [],
  };
}

function parseVisualBoxMeta(el: Element): {
  surface?: 'plain' | 'tinted' | 'card';
  hasBorder?: boolean;
  borderTone?: VisualTone;
  borderColorRgb?: [number, number, number];
  align?: VisualAlign;
  widthPx?: number;
  heightPx?: number;
  fillColorRgb?: [number, number, number];
  borderRadiusPx?: number;
} {
  const rawStyle = el.getAttribute('style') ?? '';
  const alignAttr = (el.getAttribute('data-d-align') ?? '').toLowerCase();
  const variantAttr = (el.getAttribute('data-d-variant') ?? '').toLowerCase();
  const cls = el.className?.toString?.() ?? '';

  const align: VisualAlign | undefined =
    alignAttr === 'center' || /\b(items-center|text-center)\b/.test(cls) || /text-align\s*:\s*center/i.test(rawStyle)
      ? 'center'
      : alignAttr === 'end' || /text-align\s*:\s*right/i.test(rawStyle)
        ? 'end'
        : alignAttr === 'start'
          ? 'start'
          : undefined;

  const borderMatch = rawStyle.match(/(?:^|;)\s*border\s*:\s*([^;]+)/i);
  const borderVal = borderMatch?.[1]?.trim() ?? '';
  const hasStyleBorder = Boolean(borderVal && !/^(none|0(px)?)\b/i.test(borderVal));
  const hasBorderAttr = el.hasAttribute('data-d-has-border');
  const hasBorderClass = /\b(border|border-[24]|ring-1|ring-2)\b/.test(cls);

  let hasBorder = hasBorderAttr || hasStyleBorder || hasBorderClass;
  let borderColorRgb: [number, number, number] | undefined;
  let borderTone: VisualTone | undefined;

  if (hasBorder) {
    borderColorRgb = parseColorToRgb(borderVal);
    if (!borderColorRgb) {
      const bcMatch = rawStyle.match(/(?:^|;)\s*border-color\s*:\s*([^;]+)/i);
      borderColorRgb = parseColorToRgb(bcMatch?.[1]);
    }
    if (!borderColorRgb) {
      const st = getSafeComputedStyle(el);
      if (st && st.borderTopStyle !== 'none' && parseFloat(st.borderTopWidth) >= 1) {
        borderColorRgb = parseColorToRgb(st.borderTopColor);
      } else if (!hasBorderAttr && !hasStyleBorder && !hasBorderClass) {
        hasBorder = false;
      }
    }
    const tone = classifyColorTone(borderColorRgb, `${borderVal} ${cls}`);
    if (tone !== 'neutral') {
      borderTone = tone;
    } else if (borderColorRgb) {
      // Skip default light slate/gray border RGB so renderer uses crisp neutral token
      const [r, g, b] = borderColorRgb;
      if (Math.max(r, g, b) - Math.min(r, g, b) < 20) {
        borderColorRgb = undefined;
      }
    }
  }

  const bgMatch = rawStyle.match(/(?:^|;)\s*background(?:-color)?\s*:\s*([^;]+)/i);
  const bgVal = bgMatch?.[1]?.trim() ?? '';
  const fillColorRgb =
    bgVal && !isTransparentColor(bgVal)
      ? parseColorToRgb(bgVal)
      : undefined;
  const hasRawTintedBg =
    Boolean(bgVal) &&
    !isTransparentColor(bgVal) &&
    !/^(#fff|#ffffff|rgb\(\s*255\s*,\s*255\s*,\s*255\s*\)|white)$/i.test(bgVal);
  const hasBgVarTint = /--color-surface-(?:secondary|tertiary|subtle)|--color-bg-(?:secondary|muted)/i.test(bgVal);
  const hasBgClassTint = /\b(bg-slate-(?:50|100)|bg-gray-(?:50|100)|bg-zinc-(?:50|100)|bg-neutral-(?:50|100)|bg-muted)\b/.test(
    cls
  );
  const isTinted = hasBgVarTint || hasRawTintedBg || hasBgClassTint || variantAttr === 'subtle' || variantAttr === 'soft';

  let surface: 'plain' | 'tinted' | 'card' | undefined;
  if (isTinted) {
    surface = 'tinted';
  } else if (hasBorder) {
    surface = 'card';
  } else if (variantAttr === 'transparent') {
    surface = 'plain';
  }

  const widthPx = parseStylePx(rawStyle, 'width');
  const heightPx = parseStylePx(rawStyle, 'height');
  const borderRadiusPx = parseStylePx(rawStyle, 'border-radius');

  return {
    surface,
    hasBorder: hasBorder || undefined,
    borderTone,
    borderColorRgb,
    align,
    widthPx: widthPx && widthPx <= 48 ? widthPx : undefined,
    heightPx: heightPx && heightPx <= 48 ? heightPx : undefined,
    fillColorRgb,
    borderRadiusPx,
  };
}

function extractVectorIconFromElement(svg: Element): VectorIconSpec | null {
  if (svg.tagName.toLowerCase() !== 'svg') return null;
  if (svg.querySelector('text, image, foreignObject')) return null;

  const rawStyle = svg.getAttribute('style') ?? '';
  const viewBox = svg.getAttribute('viewBox') || '0 0 24 24';

  const fsMatch = rawStyle.match(/font-size\s*:\s*([\d.]+)\s*px/i);
  const widthAttr = parseFloat(svg.getAttribute('width') ?? '');
  const heightAttr = parseFloat(svg.getAttribute('height') ?? '');
  const sizePx = fsMatch
    ? Math.max(10, Math.min(40, parseFloat(fsMatch[1])))
    : !Number.isNaN(widthAttr) && widthAttr >= 8 && widthAttr <= 40
      ? widthAttr
      : !Number.isNaN(heightAttr) && heightAttr >= 8 && heightAttr <= 40
        ? heightAttr
        : 20;

  const colorMatch = rawStyle.match(/(?:^|;)\s*color\s*:\s*([^;]+)/i);
  const rawColor = colorMatch?.[1]?.trim() || svg.getAttribute('color') || '';
  const colorRgb = parseColorToRgb(rawColor);
  const tone = classifyColorTone(colorRgb, rawColor);

  const svgFill = (svg.getAttribute('fill') ?? '').toLowerCase();
  const svgStroke = (svg.getAttribute('stroke') ?? '').toLowerCase();
  const defaultStrokeMode = svgFill === 'none' && svgStroke !== 'none';

  const paths: VectorIconPath[] = [];
  for (const p of Array.from(svg.querySelectorAll('path'))) {
    const d = (p.getAttribute('d') ?? '').trim();
    if (!d) continue;
    const fillAttr = (p.getAttribute('fill') ?? '').toLowerCase();
    const strokeAttr = (p.getAttribute('stroke') ?? '').toLowerCase();
    const isStroke =
      fillAttr === 'none' || (defaultStrokeMode && !fillAttr) || Boolean(strokeAttr && strokeAttr !== 'none' && !fillAttr);
    const sw = parseFloat(p.getAttribute('stroke-width') ?? '');
    const fr = (p.getAttribute('fill-rule') ?? '').toLowerCase();
    const cr = (p.getAttribute('clip-rule') ?? '').toLowerCase();
    paths.push({
      d,
      fillRule: fr === 'evenodd' ? 'evenodd' : fr === 'nonzero' ? 'nonzero' : undefined,
      clipRule: cr === 'evenodd' ? 'evenodd' : cr === 'nonzero' ? 'nonzero' : undefined,
      stroke: isStroke || undefined,
      strokeWidth: !Number.isNaN(sw) && sw > 0 ? sw : undefined,
    });
  }

  const circles: NonNullable<VectorIconSpec['circles']> = [];
  for (const c of Array.from(svg.querySelectorAll('circle'))) {
    const cx = parseFloat(c.getAttribute('cx') ?? '0');
    const cy = parseFloat(c.getAttribute('cy') ?? '0');
    const r = parseFloat(c.getAttribute('r') ?? '0');
    if (r <= 0) continue;
    const isStroke = (c.getAttribute('fill') ?? '').toLowerCase() === 'none' || defaultStrokeMode;
    const sw = parseFloat(c.getAttribute('stroke-width') ?? '');
    circles.push({ cx, cy, r, stroke: isStroke || undefined, strokeWidth: !Number.isNaN(sw) && sw > 0 ? sw : undefined });
  }

  const rects: NonNullable<VectorIconSpec['rects']> = [];
  for (const rc of Array.from(svg.querySelectorAll('rect'))) {
    const x = parseFloat(rc.getAttribute('x') ?? '0');
    const y = parseFloat(rc.getAttribute('y') ?? '0');
    const width = parseFloat(rc.getAttribute('width') ?? '0');
    const height = parseFloat(rc.getAttribute('height') ?? '0');
    if (width <= 0 || height <= 0) continue;
    const rx = parseFloat(rc.getAttribute('rx') ?? '');
    const isStroke = (rc.getAttribute('fill') ?? '').toLowerCase() === 'none' || defaultStrokeMode;
    const sw = parseFloat(rc.getAttribute('stroke-width') ?? '');
    rects.push({
      x,
      y,
      width,
      height,
      rx: !Number.isNaN(rx) && rx > 0 ? rx : undefined,
      stroke: isStroke || undefined,
      strokeWidth: !Number.isNaN(sw) && sw > 0 ? sw : undefined,
    });
  }

  const lines: NonNullable<VectorIconSpec['lines']> = [];
  for (const l of Array.from(svg.querySelectorAll('line'))) {
    const x1 = parseFloat(l.getAttribute('x1') ?? '0');
    const y1 = parseFloat(l.getAttribute('y1') ?? '0');
    const x2 = parseFloat(l.getAttribute('x2') ?? '0');
    const y2 = parseFloat(l.getAttribute('y2') ?? '0');
    const sw = parseFloat(l.getAttribute('stroke-width') ?? '');
    lines.push({ x1, y1, x2, y2, strokeWidth: !Number.isNaN(sw) && sw > 0 ? sw : undefined });
  }

  const polygons: NonNullable<VectorIconSpec['polygons']> = [];
  for (const pg of Array.from(svg.querySelectorAll('polygon'))) {
    const points = (pg.getAttribute('points') ?? '').trim();
    if (!points) continue;
    const isStroke = (pg.getAttribute('fill') ?? '').toLowerCase() === 'none' || defaultStrokeMode;
    polygons.push({ points, stroke: isStroke || undefined });
  }

  const polylines: NonNullable<VectorIconSpec['polylines']> = [];
  for (const pl of Array.from(svg.querySelectorAll('polyline'))) {
    const points = (pl.getAttribute('points') ?? '').trim();
    if (!points) continue;
    const sw = parseFloat(pl.getAttribute('stroke-width') ?? '');
    polylines.push({ points, strokeWidth: !Number.isNaN(sw) && sw > 0 ? sw : undefined });
  }

  if (
    paths.length === 0 &&
    circles.length === 0 &&
    rects.length === 0 &&
    lines.length === 0 &&
    polygons.length === 0 &&
    polylines.length === 0
  ) {
    return null;
  }

  return {
    viewBox,
    paths,
    circles: circles.length > 0 ? circles : undefined,
    rects: rects.length > 0 ? rects : undefined,
    lines: lines.length > 0 ? lines : undefined,
    polygons: polygons.length > 0 ? polygons : undefined,
    polylines: polylines.length > 0 ? polylines : undefined,
    sizePx,
    tone,
    colorRgb,
  };
}

function summarizeBlocksForMermaid(blocks: BlockNode[]): string {
  const lines = blocksToPlainLines(blocks);
  if (lines.length === 0) return '';
  const combined = lines.slice(0, 3).join(' · ');
  return combined.length > 110 ? `${combined.slice(0, 107).trimEnd()}...` : combined;
}

function wrapText(text: string, maxChars: number): string[] {
  const cleaned = text.replace(/\s+/g, ' ').trim();
  if (!cleaned) return [];
  if (cleaned.length <= maxChars) return [cleaned];

  const words = cleaned.split(' ');
  const lines: string[] = [];
  let current = '';

  for (const word of words) {
    if (!current) {
      current = word;
    } else if (current.length + 1 + word.length <= maxChars) {
      current = `${current} ${word}`;
    } else {
      lines.push(current);
      current = word;
    }
  }
  if (current) lines.push(current);
  return lines;
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}
