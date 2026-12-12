import type { ChatGptDomAdapter } from '../dom/domAdapter';
import type {
  BlockNode,
  CalloutBlockNode,
  CalloutVariant,
  FlowDiagramBlockNode,
  FlowStageNode,
  InlineNode,
} from '../model/documentModel';
import type { AssetManager } from '../packaging/assetManager';

export interface ConnectorInfo {
  isConnector: boolean;
  direction?: 'horizontal' | 'vertical';
  label?: string;
}

export interface FlowSequenceMatch {
  endIndex: number;
  title?: string;
  direction: 'horizontal' | 'vertical';
  stages: Array<{ element: Element; connectorLabel?: string }>;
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
   * Detects whether an element is a visual connector (SVG arrow, Unicode arrow, or CSS divider line)
   * linking adjacent diagram stages or cards.
   */
  public inspectConnector(el: Element): ConnectorInfo {
    const tag = el.tagName.toLowerCase();
    if (tag === 'button' || tag === 'pre' || tag === 'table' || tag === 'ul' || tag === 'ol') {
      return { isConnector: false };
    }
    if (el.closest('button, nav, [data-chatgpt-chrome]')) {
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

    // 1. Pure or lightly-labeled Unicode arrow connector
    if (rawText.length > 0 && rawText.length <= 36) {
      if (HORIZONTAL_ARROW_RE.test(rawText)) {
        return { isConnector: true, direction: 'horizontal' };
      }
      if (VERTICAL_ARROW_RE.test(rawText)) {
        return { isConnector: true, direction: 'vertical' };
      }
      if (ANY_ARROW_RE.test(rawText)) {
        const stripped = rawText.replace(/[→➔➜➝➞⟶⇒⇨▶►↦⟹↓⬇⇩▼▾▽⇓⟱]/g, '').trim();
        // Only treat as labeled connector if text is concise and element has no multi-block prose
        if (stripped.length <= 28 && !el.querySelector('p, ul, ol, h1, h2, h3, h4, table, pre')) {
          const direction = /[↓⬇⇩▼▾▽⇓⟱]/.test(rawText) ? 'vertical' : 'horizontal';
          return {
            isConnector: true,
            direction,
            label: stripped || undefined,
          };
        }
      }
    }

    // 2. Inline SVG arrow connector (optionally accompanied by a short edge label)
    const svg = tag === 'svg' ? el : el.querySelector('svg');
    if (svg && !el.querySelector('table, pre, img, canvas, ul, ol, h1, h2, h3, h4')) {
      const hasComplexContent = rawText.length > 32;
      if (!hasComplexContent) {
        const isSmallOrArrowSvg = this.isArrowLikeSvg(svg) || explicitConnector;
        if (isSmallOrArrowSvg) {
          const direction = this.inferArrowSvgDirection(svg, el);
          const label = rawText.replace(/[→➔➜➝➞⟶⇒⇨▶►↦⟹↓⬇⇩▼▾▽⇓⟱]/g, '').trim();
          return {
            isConnector: true,
            direction,
            label: label && label.length <= 28 ? label : undefined,
          };
        }
      }
    }

    // 3. Explicit connector attribute or pure CSS line divider
    if (explicitConnector && rawText.length <= 32) {
      const cls = el.className?.toString?.() ?? '';
      const direction = /horizontal|right|row/i.test(cls) ? 'horizontal' : 'vertical';
      return {
        isConnector: true,
        direction,
        label: rawText || undefined,
      };
    }

    if (rawText.length === 0 && !el.querySelector('img, svg, canvas, input')) {
      const cssLineDir = this.detectCssConnectorLine(el);
      if (cssLineDir) {
        return { isConnector: true, direction: cssLineDir };
      }
    }

    return { isConnector: false };
  }

  /**
   * Checks whether a container element represents a self-contained connected flow/stage diagram.
   */
  public isFlowDiagramContainer(el: Element, adapter: ChatGptDomAdapter): boolean {
    if (this.isMessageShell(el)) return false;

    const tag = el.tagName.toLowerCase();
    if (!['div', 'section', 'figure', 'article', 'aside'].includes(tag)) return false;
    if (el.querySelector('pre, table')) return false;

    if (
      el.hasAttribute('data-flow-diagram') ||
      el.hasAttribute('data-diagram-flow') ||
      el.hasAttribute('data-pipeline')
    ) {
      return this.collectWrappedFlowChildren(el, adapter).stages.length >= 2;
    }

    const dComp = (el.getAttribute('data-d-component') ?? '').toLowerCase();
    if (
      dComp &&
      (dComp.includes('flow') ||
        dComp.includes('diagram') ||
        dComp.includes('pipeline') ||
        dComp.includes('steps') ||
        dComp.includes('timeline'))
    ) {
      return this.collectWrappedFlowChildren(el, adapter).stages.length >= 2;
    }

    const parsed = this.collectWrappedFlowChildren(el, adapter);
    if (parsed.stages.length < 2) return false;

    // Strongest signal: explicit connectors (SVG arrows / Unicode arrows / CSS connector lines) between stages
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
    if (!this.isCandidateStageElement(firstEl)) return null;

    const stages: Array<{ element: Element; connectorLabel?: string }> = [{ element: firstEl }];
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
      if (this.inspectConnector(nextStageEl).isConnector || !this.isCandidateStageElement(nextStageEl)) {
        break;
      }

      // Attach connector label to the previous stage
      stages[stages.length - 1].connectorLabel = conn.label;
      if (!detectedDir && conn.direction) {
        detectedDir = conn.direction;
      }
      connectorCount += 1;
      stages.push({ element: nextStageEl });
      lastStageIdx = nextIdx;
      cursor = nextIdx + 1;
    }

    if (stages.length < 2 || connectorCount < 1) {
      return null;
    }

    const direction =
      detectedDir ?? this.inferDirectionFromElements(null, stages.map((s) => s.element));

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
      extractBlocksFn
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
      extractBlocksFn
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

    // Exclude wrappers whose sole substantive child is a pre/table/figure/img/svg/flow diagram
    const substantiveChildren = Array.from(el.children).filter(
      (c) => !adapter.isUiChrome(c) && (c.textContent?.trim() || c.querySelector('img, svg, canvas, table, pre'))
    );
    if (substantiveChildren.length === 1) {
      const onlyTag = substantiveChildren[0].tagName.toLowerCase();
      if (['pre', 'table', 'figure', 'img', 'canvas', 'svg'].includes(onlyTag)) {
        return false;
      }
      // If single child is itself a flow diagram or callout, don't double-wrap
      if (!isExplicit && this.isFlowDiagramContainer(substantiveChildren[0], adapter)) {
        return false;
      }
    }

    // Avoid capturing an entire multi-section essay if ChatGPT happens to wrap the whole response
    if (!isExplicit && text.length > 2200) return false;

    // Avoid wrapping containers that themselves contain a flow diagram unless explicit
    if (!isExplicit) {
      for (const child of substantiveChildren) {
        if (this.isFlowDiagramContainer(child, adapter)) return false;
      }
    }

    if (isExplicit) return true;

    // Heuristic: visible card border or distinct tinted box with padding and internal structure
    if (!this.hasVisualCardFrame(el)) return false;

    // Require either a clear heading/title child or >= 2 content blocks so we don't catch random inline wrapper divs
    const hasHeadingOrLead =
      Boolean(el.querySelector(':scope > h1, :scope > h2, :scope > h3, :scope > h4, :scope > h5, :scope > h6, :scope > header')) ||
      this.extractVisualTitleCandidate(el) !== null;
    const hasMultipleChildren = substantiveChildren.length >= 2;

    return hasHeadingOrLead || hasMultipleChildren;
  }

  /**
   * Extracts a visually grouped callout/card into a CalloutBlockNode preserving title and inner blocks.
   */
  public async extractVisualCallout(
    el: Element,
    adapter: ChatGptDomAdapter,
    extractBlocksFn: (container: Element) => Promise<BlockNode[]>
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

    // Also ignore unused adapter param cleanly
    void adapter;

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
    stageRefs: Array<{ element: Element; connectorLabel?: string }>,
    assetManager: AssetManager,
    extractBlocksFn: (container: Element) => Promise<BlockNode[]>
  ): Promise<FlowDiagramBlockNode> {
    const stages: FlowStageNode[] = [];

    for (let i = 0; i < stageRefs.length; i++) {
      const { element, connectorLabel } = stageRefs[i];
      const stage = await this.extractStageNode(element, i, connectorLabel, extractBlocksFn);
      stages.push(stage);
    }

    const flowBase: FlowDiagramBlockNode = {
      type: 'flowDiagram',
      title,
      direction,
      stages,
      assetId: null,
      status: 'preserved',
    };

    const mermaidSource = renderFlowDiagramToMermaid(flowBase);
    const svgString = renderFlowDiagramToSvg(flowBase);
    const svgBytes = new TextEncoder().encode(svgString);

    const stored = await assetManager.registerBytes({
      category: 'diagrams',
      bytes: svgBytes,
      declaredMime: 'image/svg+xml',
      preferredPrefix: 'flow',
      forceExt: 'svg',
      description: title || `Structured ${direction} flow diagram (${stages.length} stages)`,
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
    connectorLabel: string | undefined,
    extractBlocksFn: (container: Element) => Promise<BlockNode[]>
  ): Promise<FlowStageNode> {
    const rawBlocks = await extractBlocksFn(stageEl);

    let badge: string | undefined;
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

    // Extract clear primary stage title
    if (bodyBlocks.length > 0) {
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
      title,
      subtitle,
      blocks: bodyBlocks,
      connectorLabel,
    };
  }

  private collectWrappedFlowChildren(
    container: Element,
    adapter: ChatGptDomAdapter
  ): {
    title?: string;
    direction: 'horizontal' | 'vertical';
    stages: Array<{ element: Element; connectorLabel?: string }>;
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

    const stages: Array<{ element: Element; connectorLabel?: string }> = [];
    let connectorCount = 0;
    let connectorDir: 'horizontal' | 'vertical' | undefined;

    for (const child of workingChildren) {
      if (child.tagName.toLowerCase() === 'svg' && this.isOverlayConnectorSvg(child)) {
        connectorCount += 1;
        continue;
      }
      const conn = this.inspectConnector(child);
      if (conn.isConnector) {
        connectorCount += 1;
        if (!connectorDir && conn.direction) {
          connectorDir = conn.direction;
        }
        if (stages.length > 0 && conn.label && !stages[stages.length - 1].connectorLabel) {
          stages[stages.length - 1].connectorLabel = conn.label;
        }
        continue;
      }

      if (this.isCandidateStageElement(child)) {
        stages.push({ element: child });
      }
    }

    const direction =
      connectorDir ??
      this.inferDirectionFromElements(
        layoutRoot,
        stages.map((s) => s.element)
      );

    return {
      title,
      direction,
      stages,
      connectorCount,
    };
  }

  private isCandidateStageElement(el: Element): boolean {
    const tag = el.tagName.toLowerCase();
    if (['script', 'style', 'br', 'hr', 'button', 'svg', 'pre', 'table'].includes(tag)) {
      return false;
    }
    const text = (el.textContent ?? '').replace(/\s+/g, ' ').trim();
    if (text.length < 2) return false;
    return true;
  }

  private isArrowLikeSvg(svg: Element): boolean {
    const cls = `${svg.className?.toString?.() ?? ''} ${svg.getAttribute('aria-label') ?? ''}`;
    if (/\b(arrow|chevron|connector|flow|next|down|right)\b/i.test(cls)) {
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

    // Small-to-medium vector arrow/connector icons (up to 76px) with vector primitives
    const primitives = svg.querySelectorAll('path, line, polyline, polygon, marker').length;
    if (primitives >= 1 && primitives <= 8 && (w === 0 || (w <= 76 && h <= 76))) {
      return true;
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

    const rect = typeof svg.getBoundingClientRect === 'function' ? svg.getBoundingClientRect() : null;
    if (rect && rect.width > 0 && rect.height > 0) {
      if (rect.width > rect.height * 1.25) return 'horizontal';
      if (rect.height > rect.width * 1.25) return 'vertical';
    }

    return 'vertical';
  }

  private detectCssConnectorLine(el: Element): 'horizontal' | 'vertical' | null {
    const style = getSafeComputedStyle(el);
    const cls = el.className?.toString?.() ?? '';
    if (/\b(w-px|w-0\.5|w-1)\b/.test(cls) && /\b(h-\d|min-h-)\b/.test(cls)) {
      return 'vertical';
    }
    if (/\b(h-px|h-0\.5|h-1)\b/.test(cls) && /\b(w-\d|min-w-)\b/.test(cls)) {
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
    if (rect.width <= 4 && rect.height >= 12 && rect.height <= 80) return 'vertical';
    if (rect.height <= 4 && rect.width >= 12 && rect.width <= 80) return 'horizontal';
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
      el.hasAttribute('data-callout')
    ) {
      return true;
    }

    const inlineStyle = (el as HTMLElement).style;
    if (inlineStyle) {
      const hasInlineBorder =
        Boolean(inlineStyle.border && !/none|0px/i.test(inlineStyle.border)) ||
        Boolean(inlineStyle.borderLeft && !/none|0px/i.test(inlineStyle.borderLeft)) ||
        parseFloat(inlineStyle.borderWidth || '0') >= 1;
      const hasInlineBg =
        Boolean(inlineStyle.backgroundColor && !isTransparentColor(inlineStyle.backgroundColor)) &&
        Boolean(inlineStyle.padding && parseFloat(inlineStyle.padding) >= 6);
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
      if (/^(?:step|stage|phase|tier|layer|part)\s*\d|\b(?:0?[1-9])[.)]\s+\S/i.test(text)) {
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
    const from = `S${i + 1}`;
    const to = `S${i + 2}`;
    const label = flow.stages[i].connectorLabel?.trim();
    if (label) {
      const safeLabel = label.replace(/"/g, "'").replace(/\|/g, '/');
      lines.push(`  ${from} -->|"${safeLabel}"| ${to}`);
    } else {
      lines.push(`  ${from} --> ${to}`);
    }
  }

  return lines.join('\n');
}

/**
 * Synthesizes a clean, self-contained light-theme SVG diagram with bordered stage cards,
 * explicit typographic hierarchy (badge -> bold heading -> subtitle -> body lines),
 * balanced padding, and crisp directional arrowheads.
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

function renderVerticalFlowSvg(flow: FlowDiagramBlockNode): string {
  const outerPad = 24;
  const cardWidth = 580;
  const cardPadX = 20;
  const cardPadY = 16;
  const arrowGap = 44;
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
    connectorLabel?: string;
  }

  const cards: LayoutCard[] = [];
  let cursorY = outerPad + titleHeaderH;

  for (const stage of flow.stages) {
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

    cards.push({
      x: outerPad,
      y: cursorY,
      w: cardWidth,
      h: cardH,
      badge: stage.badge,
      titleLines,
      subtitleLines,
      bodyLines,
      connectorLabel: stage.connectorLabel,
    });

    cursorY += cardH + arrowGap;
  }

  const totalHeight = Math.max(120, cursorY - arrowGap + outerPad);
  const parts: string[] = [];

  parts.push(
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${totalWidth} ${totalHeight}" width="${totalWidth}" height="${totalHeight}" role="img" aria-label="${escapeXml(flow.title || 'Flow diagram')}">`,
    `  <defs>`,
    `    <marker id="exportino-arrow" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">`,
    `      <path d="M 1 1.5 L 9 5 L 1 8.5 z" fill="#475569" />`,
    `    </marker>`,
    `  </defs>`,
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

    // Connecting downward arrow to next card
    if (idx < cards.length - 1) {
      const nextCard = cards[idx + 1];
      const cx = card.x + card.w / 2;
      const y1 = card.y + card.h + 3;
      const y2 = nextCard.y - 5;
      parts.push(
        `  <line x1="${cx}" y1="${y1}" x2="${cx}" y2="${y2}" stroke="#475569" stroke-width="1.75" marker-end="url(#exportino-arrow)" />`
      );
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
  const arrowGap = 44;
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
    connectorLabel?: string;
  }

  const measured = flow.stages.map((stage) => {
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

    return {
      badge: stage.badge,
      titleLines,
      subtitleLines,
      bodyLines,
      connectorLabel: stage.connectorLabel,
      neededH: Math.max(76, cardPadY * 2 + contentH),
    };
  });

  const uniformH = Math.max(...measured.map((m) => m.neededH));
  const cards: HCard[] = measured.map((m, idx) => ({
    x: outerPad + idx * (cardWidth + arrowGap),
    y: outerPad + titleHeaderH,
    w: cardWidth,
    h: uniformH,
    badge: m.badge,
    titleLines: m.titleLines,
    subtitleLines: m.subtitleLines,
    bodyLines: m.bodyLines,
    connectorLabel: m.connectorLabel,
  }));

  const totalWidth = outerPad * 2 + stageCount * cardWidth + (stageCount - 1) * arrowGap;
  const totalHeight = outerPad * 2 + titleHeaderH + uniformH;

  const parts: string[] = [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${totalWidth} ${totalHeight}" width="${totalWidth}" height="${totalHeight}" role="img" aria-label="${escapeXml(flow.title || 'Flow diagram')}">`,
    `  <defs>`,
    `    <marker id="exportino-arrow" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">`,
    `      <path d="M 1 1.5 L 9 5 L 1 8.5 z" fill="#475569" />`,
    `    </marker>`,
    `  </defs>`,
    `  <rect x="0.75" y="0.75" width="${totalWidth - 1.5}" height="${totalHeight - 1.5}" rx="12" fill="#ffffff" stroke="#e2e8f0" stroke-width="1.5" />`,
  ];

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

    if (idx < cards.length - 1) {
      const nextCard = cards[idx + 1];
      const cy = card.y + card.h / 2;
      const x1 = card.x + card.w + 3;
      const x2 = nextCard.x - 5;
      parts.push(
        `  <line x1="${x1}" y1="${cy}" x2="${x2}" y2="${cy}" stroke="#475569" stroke-width="1.75" marker-end="url(#exportino-arrow)" />`
      );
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
      case 'blockquote':
      case 'callout': {
        const inner = blocksToPlainLines(b.children);
        lines.push(...inner);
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
