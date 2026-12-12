import type { MessageRole } from '../model/documentModel';
import type { ParsedSourceTarget } from '../navigation/sourceLinks';
import { ConversationHydrator } from './conversationHydrator';
import { ChatGptDomAdapter, type AdaptedMessageNode } from './domAdapter';

const HIGHLIGHT_STYLE_ID = 'exportino-source-highlight-style';
const HIGHLIGHT_CLASS = 'exportino-located-message';
const BADGE_ATTR = 'data-exportino-locate-badge';

function normalizeForMatch(text: string): string {
  return text.replace(/\s+/g, ' ').trim().toLowerCase();
}

function extractCleanNodeText(el: HTMLElement): string {
  const clone = el.cloneNode(true) as HTMLElement;
  clone
    .querySelectorAll(
      'button, .sr-only, [data-chatgpt-chrome], [data-markdown-copy="exclude"], .turn-action-controls, [hidden], [role="toolbar"], [role="separator"], style, script, h4[data-conversation-role], h5[data-conversation-role], h6[data-conversation-role]'
    )
    .forEach((n) => n.remove());
  return normalizeForMatch(clone.textContent ?? '');
}

/**
 * Locates, scrolls to (including across virtualized ChatGPT conversations), and visually highlights
 * any original user prompt or assistant response referenced by an Exportino deep-link or Side Panel action.
 */
export class SourceNavigator {
  private clearTimer: number | null = null;
  private activeElement: HTMLElement | null = null;
  private activeBadge: HTMLElement | null = null;
  private activeNavigationToken = 0;
  private navigating = false;

  constructor(
    private adapter: ChatGptDomAdapter = new ChatGptDomAdapter(),
    private hydrator: ConversationHydrator = new ConversationHydrator(adapter)
  ) {}

  public isNavigating(): boolean {
    return this.navigating;
  }

  public async navigateToTarget(
    root: ParentNode,
    target: ParsedSourceTarget,
    options: { maxWaitMs?: number; maxSteps?: number; maxDurationMs?: number } = {}
  ): Promise<{ found: boolean; matchedBy?: 'id' | 'snippet' | 'index'; role?: MessageRole }> {
    const token = ++this.activeNavigationToken;
    const maxWaitMs = options.maxWaitMs ?? 10000;
    const maxSteps = options.maxSteps ?? 400;
    const maxDurationMs = options.maxDurationMs ?? 20_000;
    const mountDeadline = Date.now() + maxWaitMs;

    this.navigating = true;
    try {
      // Step 1: Wait until at least one conversation turn is mounted (handles fresh tab opens / SPA load)
      let nodes = this.adapter.getMessageNodes(root);
      while (nodes.length === 0 && Date.now() < mountDeadline) {
        if (token !== this.activeNavigationToken) return { found: false };
        await this.delay(220);
        nodes = this.adapter.getMessageNodes(root);
      }
      if (token !== this.activeNavigationToken) return { found: false };

      // Step 2: Try immediate match against currently mounted turns
      const immediate = this.matchMountedNode(root, nodes, target);
      if (immediate) {
        this.scrollAndHighlight(root, immediate.node.element, immediate.node.role);
        return { found: true, matchedBy: immediate.matchedBy, role: immediate.node.role };
      }

      // Step 3: Target may be off-screen in a very large or dynamically loaded virtualized thread.
      // Run a guided top-to-bottom search that adapts to dynamic scrollHeight growth until settled.
      const scrollContainer = this.hydrator.findScrollContainer(root, nodes[0]?.element ?? null);
      if (scrollContainer && scrollContainer.scrollHeight > scrollContainer.clientHeight + 24) {
        const originalBehavior = scrollContainer.style.scrollBehavior;
        const searchDeadline = Date.now() + maxDurationMs;
        try {
          scrollContainer.style.scrollBehavior = 'auto';
          this.hydrator.scrollContainerTo(scrollContainer, 0);
          await this.delay(180);

          let cursor = scrollContainer.scrollTop;
          let bottomStableChecks = 0;

          for (let step = 0; step < maxSteps && Date.now() < searchDeadline; step++) {
            if (token !== this.activeNavigationToken) return { found: false };

            const currentNodes = this.adapter.getMessageNodes(root);
            const match = this.matchMountedNode(root, currentNodes, target);
            if (match) {
              scrollContainer.style.scrollBehavior = originalBehavior;
              this.scrollAndHighlight(root, match.node.element, match.node.role);
              return { found: true, matchedBy: match.matchedBy, role: match.node.role };
            }

            const viewportHeight = Math.max(320, scrollContainer.clientHeight);
            const stepPx = Math.max(260, Math.floor(viewportHeight * 0.72));
            const maxScrollTop = Math.max(0, scrollContainer.scrollHeight - viewportHeight);

            if (scrollContainer.scrollTop >= maxScrollTop - 8 || cursor >= maxScrollTop - 8) {
              // Wait briefly to see if additional content dynamically appends at the end
              this.hydrator.scrollContainerTo(scrollContainer, maxScrollTop);
              await this.delay(220);
              if (token !== this.activeNavigationToken) return { found: false };

              const settledMax = Math.max(
                0,
                scrollContainer.scrollHeight - Math.max(320, scrollContainer.clientHeight)
              );
              if (settledMax > maxScrollTop + 8) {
                bottomStableChecks = 0;
                cursor = scrollContainer.scrollTop;
                continue;
              }
              bottomStableChecks += 1;
              if (bottomStableChecks >= 2) {
                break;
              }
              continue;
            }

            bottomStableChecks = 0;
            cursor = Math.min(Math.max(cursor, scrollContainer.scrollTop) + stepPx, maxScrollTop);
            this.hydrator.scrollContainerTo(scrollContainer, cursor);
            await this.delay(140);
          }
        } finally {
          scrollContainer.style.scrollBehavior = originalBehavior;
        }
      }

      // Step 4: Final fallback check by index/role if still not matched by ID/snippet
      const finalNodes = this.adapter.getMessageNodes(root);
      const fallback = this.matchByIndexFallback(finalNodes, target);
      if (fallback) {
        this.scrollAndHighlight(root, fallback.element, fallback.role);
        return { found: true, matchedBy: 'index', role: fallback.role };
      }

      return { found: false };
    } finally {
      if (token === this.activeNavigationToken) {
        this.navigating = false;
      }
    }
  }

  public matchMountedNode(
    root: ParentNode,
    nodes: AdaptedMessageNode[],
    target: ParsedSourceTarget
  ): { node: AdaptedMessageNode; matchedBy: 'id' | 'snippet' | 'index' } | null {
    // Tier 1: Exact adapted message ID match (prefers matching role if specified)
    const exactIdNodes = nodes.filter((n) => n.id === target.messageId);
    if (exactIdNodes.length > 0) {
      const roleMatch = target.role
        ? exactIdNodes.find((n) => n.role === target.role)
        : exactIdNodes[0];
      return { node: roleMatch ?? exactIdNodes[0], matchedBy: 'id' };
    }

    // Tier 1b: Direct DOM attribute match on live tree (in case ID prefix/suffix shifted)
    if (target.messageId && !/^msg-\d+$/.test(target.messageId)) {
      const escaped = this.escapeAttrValue(target.messageId);
      const attrMatch = root.querySelector<HTMLElement>(
        `[data-message-id="${escaped}"], [data-accepted-prompt-id="${escaped}"], [data-response-body="${escaped}"], [data-chatgpt-search-unit-key="${escaped}"], [data-content-search-unit-key="${escaped}"], [data-turn-id="${escaped}"]`
      );
      if (attrMatch) {
        const mapped = nodes.find(
          (n) => n.element === attrMatch || n.element.contains(attrMatch) || attrMatch.contains(n.element)
        );
        if (mapped && (!target.role || mapped.role === target.role || mapped.role === 'unknown')) {
          return { node: mapped, matchedBy: 'id' };
        }
      }
    }

    // Tier 2: Normalized text snippet match (strictly respecting role when known!)
    const targetSnippet = target.snippet ? normalizeForMatch(target.snippet) : '';
    if (targetSnippet.length >= 12) {
      const roleFiltered = target.role
        ? nodes.filter((n) => n.role === target.role || n.role === 'unknown')
        : nodes;
      const pool = roleFiltered.length > 0 ? roleFiltered : nodes;

      let bestNode: AdaptedMessageNode | null = null;
      let bestScore = 0;

      for (const node of pool) {
        const text = extractCleanNodeText(node.contentRoot);
        if (!text) continue;

        let score = 0;
        if (text.startsWith(targetSnippet)) {
          score = 100;
        } else if (text.includes(targetSnippet)) {
          score = 85;
        } else {
          // Compare leading 40-char prefix for slight markdown/whitespace variations
          const shortPrefix = targetSnippet.slice(0, Math.min(40, targetSnippet.length));
          if (shortPrefix.length >= 12 && text.includes(shortPrefix)) {
            score = 70;
          }
        }

        if (score > 0 && typeof target.index === 'number') {
          // Slightly prefer candidates closest to original index if duplicate short prompts exist (e.g., "Continue")
          const dist = Math.abs(node.index - target.index);
          score += Math.max(0, 10 - dist);
        }

        if (score > bestScore) {
          bestScore = score;
          bestNode = node;
        }
      }

      if (bestNode && bestScore >= 70) {
        return { node: bestNode, matchedBy: 'snippet' };
      }
    }

    return null;
  }

  private matchByIndexFallback(
    nodes: AdaptedMessageNode[],
    target: ParsedSourceTarget
  ): AdaptedMessageNode | null {
    if (typeof target.index !== 'number' || nodes.length === 0) return null;
    const direct = nodes[target.index];
    if (direct && (!target.role || direct.role === target.role)) {
      return direct;
    }
    if (target.role) {
      const sameRole = nodes.filter((n) => n.role === target.role);
      const nearest = sameRole.sort(
        (a, b) => Math.abs(a.index - target.index!) - Math.abs(b.index - target.index!)
      )[0];
      if (nearest) return nearest;
    }
    return direct ?? null;
  }

  public scrollAndHighlight(root: ParentNode, element: HTMLElement, role: MessageRole): void {
    this.clearHighlight();
    this.ensureHighlightStyles();

    // Smoothly center the target message in the viewport
    try {
      element.scrollIntoView({ behavior: 'smooth', block: 'center', inline: 'nearest' });
    } catch {
      const scroller = this.hydrator.findScrollContainer(root, element);
      if (scroller) {
        const rect = element.getBoundingClientRect();
        const scrollerRect = scroller.getBoundingClientRect();
        const targetTop =
          scroller.scrollTop + (rect.top - scrollerRect.top) - Math.max(80, scroller.clientHeight * 0.25);
        this.hydrator.scrollContainerTo(scroller, targetTop);
      }
    }

    element.classList.add(HIGHLIGHT_CLASS);
    this.activeElement = element;

    // Attach a sleek, unobtrusive indicator badge so the target turn is immediately identifiable
    const badge = document.createElement('div');
    badge.setAttribute(BADGE_ATTR, 'true');
    badge.setAttribute('data-chatgpt-chrome', 'true');
    badge.className = 'exportino-locate-badge';
    const labelText =
      role === 'user'
        ? 'Exportino · Original Prompt'
        : role === 'assistant'
          ? 'Exportino · Original Response'
          : 'Exportino · Original Message';
    badge.textContent = labelText;
    badge.title = 'Click to dismiss highlight';
    badge.addEventListener('click', () => this.clearHighlight(), { once: true });

    const prevPos = window.getComputedStyle(element).position;
    if (prevPos === 'static') {
      element.dataset.exportinoPrevPos = 'static';
      element.style.position = 'relative';
    }
    element.appendChild(badge);
    this.activeBadge = badge;

    this.clearTimer = window.setTimeout(() => {
      this.clearHighlight();
    }, 6000);
  }

  public clearHighlight(): void {
    if (this.clearTimer !== null) {
      window.clearTimeout(this.clearTimer);
      this.clearTimer = null;
    }
    if (this.activeBadge) {
      this.activeBadge.remove();
      this.activeBadge = null;
    }
    if (this.activeElement) {
      this.activeElement.classList.remove(HIGHLIGHT_CLASS);
      if (this.activeElement.dataset.exportinoPrevPos === 'static') {
        this.activeElement.style.position = '';
        delete this.activeElement.dataset.exportinoPrevPos;
      }
      this.activeElement = null;
    }
  }

  private ensureHighlightStyles(): void {
    if (typeof document === 'undefined') return;
    if (document.getElementById(HIGHLIGHT_STYLE_ID)) return;

    const style = document.createElement('style');
    style.id = HIGHLIGHT_STYLE_ID;
    style.textContent = `
      @keyframes exportinoPulseRing {
        0% {
          box-shadow: 0 0 0 0 rgba(15, 118, 110, 0.55);
        }
        50% {
          box-shadow: 0 0 0 8px rgba(15, 118, 110, 0.16);
        }
        100% {
          box-shadow: 0 0 0 3px rgba(15, 118, 110, 0.45);
        }
      }
      .${HIGHLIGHT_CLASS} {
        outline: 2.5px solid #0f766e !important;
        outline-offset: 6px !important;
        border-radius: 12px !important;
        background-color: rgba(15, 118, 110, 0.08) !important;
        animation: exportinoPulseRing 1.1s ease-out 2 !important;
        transition: background-color 0.4s ease, outline-color 0.4s ease !important;
      }
      .exportino-locate-badge {
        position: absolute;
        top: -14px;
        right: 12px;
        z-index: 2147483000;
        padding: 3px 10px;
        border-radius: 999px;
        background: #0f766e;
        color: #ffffff;
        font-family: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
        font-size: 11px;
        font-weight: 600;
        letter-spacing: 0.01em;
        line-height: 1.4;
        box-shadow: 0 4px 12px rgba(15, 23, 42, 0.22);
        cursor: pointer;
        user-select: none;
        pointer-events: auto;
      }
      .exportino-locate-badge:hover {
        background: #115e59;
      }
    `;
    (document.head || document.documentElement).appendChild(style);
  }

  private escapeAttrValue(value: string): string {
    return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  }

  private delay(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
}
