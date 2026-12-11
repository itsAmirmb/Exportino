import type { MessageRole } from '../model/documentModel';

export interface AdaptedMessageNode {
  id: string;
  index: number;
  role: MessageRole;
  element: HTMLElement;
  contentRoot: HTMLElement;
}

export interface DetectionDiagnostics {
  strategy:
    | 'author-role'
    | 'turn-role'
    | 'turn-or-message-id'
    | 'semantic-section'
    | 'content-anchored'
    | 'toolbar-siblings'
    | 'none';
  scope: 'main' | 'document';
  detectedCount: number;
  mainCount: number;
  hasThreadId: boolean;
}

const AUTHOR_ROLE_SELECTOR =
  '[data-message-author-role="user" i], [data-message-author-role="assistant" i]';

const TURN_ROLE_SELECTOR = '[data-turn="user" i], [data-turn="assistant" i]';

const TURN_OR_MESSAGE_CONTAINER_SELECTOR = [
  '[data-testid*="conversation-turn" i]',
  '[data-turn-id]',
  '[data-message-id]',
  '[data-testid="user-message" i]',
  '[data-testid="assistant-message" i]',
].join(', ');

const ASSISTANT_CONTENT_ANCHOR_SELECTOR =
  '.markdown, .prose, [data-message-content]';

const USER_CONTENT_ANCHOR_SELECTOR =
  '.whitespace-pre-wrap, .user-message-bubble-color, [data-multiline]';

const CHROME_TESTID_PATTERNS = [
  'action-button',
  'copy-turn-action-button',
  'good-response-turn-action-button',
  'bad-response-turn-action-button',
  'voice-play-turn-action-button',
  'regenerate-turn-action-button',
  'turn-action',
];

/**
 * DOM Adapter isolates ChatGPT DOM structure specifics from the extraction engine.
 *
 * Uses a resilient, multi-scope, 6-tier detection pipeline covering legacy and current
 * chatgpt.com / chat.openai.com layouts (including Canvas/split views, Projects,
 * multiple <main> regions, attribute-less <div> threads, and open Shadow DOM):
 *   1. [data-message-author-role="user" | "assistant"]
 *   2. [data-turn="user" | "assistant"]
 *   3. [data-testid*="conversation-turn"] / [data-turn-id] / [data-message-id] / user/assistant testids
 *   4. Semantic <article> / <section> turns
 *   5. Content-anchored discovery (.markdown/.prose + .whitespace-pre-wrap) for plain <div> layouts
 *   6. Toolbar / speaker-heading sibling discovery when classes and data attributes are obfuscated
 */
export class ChatGptDomAdapter {
  private lastDiagnostics: DetectionDiagnostics = {
    strategy: 'none',
    scope: 'document',
    detectedCount: 0,
    mainCount: 0,
    hasThreadId: false,
  };

  public getLastDiagnostics(): DetectionDiagnostics {
    return { ...this.lastDiagnostics };
  }

  public getConversationId(root: ParentNode, fallbackUrl?: string): string {
    const explicit = this.queryFirstDeep(root, '[data-conversation-id]');
    if (explicit?.dataset.conversationId?.trim()) {
      return explicit.dataset.conversationId.trim();
    }

    const urlToParse =
      fallbackUrl ?? (typeof window !== 'undefined' ? window.location.href : '');
    const chatPathMatch = urlToParse.match(
      /\/(?:c|g\/[^/]+\/c|share|project\/[^/]+\/c)\/([a-zA-Z0-9_-]+)/
    );
    if (chatPathMatch?.[1]) {
      return `conv-${chatPathMatch[1]}`;
    }

    const title = this.getConversationTitle(root);
    if (title) {
      const slug = title
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 48);
      if (slug) return `conv-${slug}`;
    }

    return 'conv-untitled';
  }

  public getConversationTitle(root: ParentNode): string | null {
    const explicit = this.queryFirstDeep(
      root,
      '[data-conversation-title], [data-testid="conversation-title"]'
    );
    if (explicit?.dataset.conversationTitle?.trim()) {
      return explicit.dataset.conversationTitle.trim();
    }
    if (explicit?.textContent?.trim()) {
      return explicit.textContent.trim();
    }

    // Check active conversation item in ChatGPT's navigation sidebar if present
    const activeNavItem = this.queryFirstDeep(root, 'nav a[aria-current="page"]');
    const navText = activeNavItem?.textContent?.trim();
    if (navText && navText.length >= 2 && navText.toLowerCase() !== 'new chat') {
      return navText;
    }

    if (this.isDocumentNode(root) && root.title) {
      const cleaned = root.title.replace(/\s*[-|–]\s*ChatGPT\s*$/i, '').trim();
      if (
        cleaned &&
        cleaned.toLowerCase() !== 'chatgpt' &&
        cleaned.toLowerCase() !== 'new chat'
      ) {
        return cleaned;
      }
    }
    return null;
  }

  public getMessageNodes(root: ParentNode): AdaptedMessageNode[] {
    const isDoc = this.isDocumentNode(root);
    const mainScopes = isDoc
      ? this.queryAllDeep(root, 'main, [role="main"], #thread').filter(
          (el) => !this.isHiddenElement(el)
        )
      : [];

    // Try dedicated thread/main scopes first; pick the scope with the richest match.
    let bestMatch: {
      elements: HTMLElement[];
      strategy: DetectionDiagnostics['strategy'];
      scope: DetectionDiagnostics['scope'];
    } = { elements: [], strategy: 'none', scope: 'document' };

    for (const scopeEl of mainScopes) {
      const attempt = this.detectWithinScope(scopeEl);
      if (attempt.elements.length > bestMatch.elements.length) {
        bestMatch = { ...attempt, scope: 'main' };
      }
    }

    // Automatic fallback: if <main> scopes were absent, empty, or missed split-view/Canvas/dialog
    // threads, search the full root document (including open Shadow DOM & accessible iframes).
    if (bestMatch.elements.length === 0) {
      const fullAttempt = this.detectWithinScope(root);
      if (fullAttempt.elements.length > 0) {
        bestMatch = { ...fullAttempt, scope: 'document' };
      }
    }

    // Ensure exact DOM document order
    const candidates = [...bestMatch.elements].sort((a, b) => this.compareDomOrder(a, b));

    this.lastDiagnostics = {
      strategy: bestMatch.strategy,
      scope: bestMatch.scope,
      detectedCount: candidates.length,
      mainCount: mainScopes.length,
      hasThreadId: Boolean(isDoc && this.queryFirstDeep(root, '#thread')),
    };

    const usedIds = new Set<string>();
    const rawRoles = candidates.map((el) => this.inferRole(el));

    // If a turn is 'unknown' but sits directly next to an identified turn in an alternating thread,
    // infer the opposite role only when adjacent context is unambiguous.
    const resolvedRoles = rawRoles.map((role, idx) => {
      if (role !== 'unknown') return role;
      const prev = idx > 0 ? rawRoles[idx - 1] : 'unknown';
      const next = idx < rawRoles.length - 1 ? rawRoles[idx + 1] : 'unknown';
      if (prev === 'user' && (next === 'user' || next === 'unknown')) return 'assistant';
      if (prev === 'assistant' && (next === 'assistant' || next === 'unknown')) return 'user';
      if (prev === 'unknown' && next === 'assistant') return 'user';
      if (prev === 'unknown' && next === 'user') return 'assistant';
      return 'unknown';
    });

    return candidates.map((el, index) => {
      const role = resolvedRoles[index];
      const baseId = this.resolveStableMessageId(el, index);
      let uniqueId = baseId;
      let suffix = 2;
      while (usedIds.has(uniqueId)) {
        uniqueId = `${baseId}-${suffix}`;
        suffix += 1;
      }
      usedIds.add(uniqueId);

      const contentRoot = this.resolveContentRoot(el, role);

      return {
        id: uniqueId,
        index,
        role,
        element: el,
        contentRoot,
      };
    });
  }

  private detectWithinScope(searchRoot: ParentNode): {
    elements: HTMLElement[];
    strategy: DetectionDiagnostics['strategy'];
  } {
    // Strategy 1: Explicit [data-message-author-role="user" | "assistant"]
    const roleNodes = this.queryAllDeep(searchRoot, AUTHOR_ROLE_SELECTOR).filter(
      (el) => !this.isHardExcluded(el) && this.hasMeaningfulContent(el)
    );
    if (roleNodes.length > 0) {
      return {
        elements: this.deduplicateKeepInnermost(roleNodes),
        strategy: 'author-role',
      };
    }

    // Strategy 2: Modern ChatGPT [data-turn="user" | "assistant"]
    const turnRoleNodes = this.queryAllDeep(searchRoot, TURN_ROLE_SELECTOR).filter(
      (el) => !this.isHardExcluded(el) && this.hasMeaningfulContent(el)
    );
    if (turnRoleNodes.length > 0) {
      return {
        elements: this.deduplicateKeepInnermost(turnRoleNodes),
        strategy: 'turn-role',
      };
    }

    // Strategy 3: Turn & message ID containers ([data-testid*="conversation-turn"], [data-turn-id], [data-message-id], ...)
    const turnContainers = this.queryAllDeep(
      searchRoot,
      TURN_OR_MESSAGE_CONTAINER_SELECTOR
    ).filter((el) => !this.isHardExcluded(el) && this.hasMeaningfulContent(el));
    if (turnContainers.length > 0) {
      return {
        elements: this.deduplicateKeepInnermost(turnContainers),
        strategy: 'turn-or-message-id',
      };
    }

    // Strategy 4: Semantic <article> / <section> turns
    const structural = this.queryAllDeep(searchRoot, 'article, section').filter((el) => {
      if (this.isHeuristicExcluded(el)) return false;
      if (this.containsPromptComposer(el)) return false;
      return this.looksLikeMessageTurn(el) && this.hasMeaningfulContent(el);
    });
    if (structural.length > 0) {
      // Keep outermost turn-level article/section so nested citation/card sections inside a response aren't split
      return {
        elements: this.deduplicateKeepOutermost(structural),
        strategy: 'semantic-section',
      };
    }

    // Strategy 5: Content-anchored discovery (works on plain <div> layouts with zero data-* attributes)
    const anchored = this.detectByContentAnchors(searchRoot);
    if (anchored.length > 0) {
      return {
        elements: anchored,
        strategy: 'content-anchored',
      };
    }

    // Strategy 6: Toolbar / speaker-heading sibling discovery (resilient against full class & attribute obfuscation)
    const toolbarTurns = this.detectByTurnToolbars(searchRoot);
    if (toolbarTurns.length > 0) {
      return {
        elements: toolbarTurns,
        strategy: 'toolbar-siblings',
      };
    }

    return { elements: [], strategy: 'none' };
  }

  /**
   * Strategy 5: Finds message bodies via stable content classes (.markdown / .prose for assistant,
   * .whitespace-pre-wrap / user-message for prompts), filtering out code blocks & prompt composers,
   * then lifts each body to its own non-overlapping turn container.
   */
  private detectByContentAnchors(searchRoot: ParentNode): HTMLElement[] {
    const assistantAnchors = this.queryAllDeep(
      searchRoot,
      ASSISTANT_CONTENT_ANCHOR_SELECTOR
    ).filter(
      (el) =>
        !this.isHeuristicExcluded(el) &&
        !this.containsPromptComposer(el) &&
        this.hasMeaningfulContent(el)
    );

    const dedupedAssistant = this.deduplicateKeepOutermost(assistantAnchors);

    const userAnchors = this.queryAllDeep(searchRoot, USER_CONTENT_ANCHOR_SELECTOR).filter(
      (el) => {
        if (this.isHeuristicExcluded(el)) return false;
        if (this.containsPromptComposer(el)) return false;
        // Ignore code blocks or whitespace-pre-wrap spans inside assistant markdown bodies
        if (el.closest('pre, code, .markdown, .prose')) return false;
        if (dedupedAssistant.some((a) => a.contains(el) || el.contains(a))) return false;
        return this.hasMeaningfulContent(el);
      }
    );

    const dedupedUser = this.deduplicateKeepOutermost(userAnchors);
    const allAnchors = [...dedupedAssistant, ...dedupedUser];
    if (allAnchors.length === 0) return [];

    // Lift each anchor up to its nearest exclusive turn wrapper (never merging two anchors)
    const lifted = allAnchors.map((anchor) => {
      let current: HTMLElement = anchor;
      let steps = 0;
      while (steps < 5 && current.parentElement && current.parentElement !== searchRoot) {
        const parent = current.parentElement;
        const parentTag = parent.tagName.toLowerCase();
        if (parentTag === 'main' || parentTag === 'body' || parentTag === 'html') break;
        if (this.containsPromptComposer(parent)) break;
        const containedAnchorCount = allAnchors.filter((other) => parent.contains(other)).length;
        if (containedAnchorCount > 1) break;
        current = parent;
        steps += 1;
      }
      return current;
    });

    return this.deduplicateKeepOutermost(lifted);
  }

  /**
   * Strategy 6: Even if OpenAI strips data attributes AND renames .markdown/.whitespace-pre-wrap,
   * each assistant turn still renders an action toolbar (Copy / Good / Bad / Regenerate) and lives
   * as a direct sibling inside the scrollable conversation list container.
   */
  private detectByTurnToolbars(searchRoot: ParentNode): HTMLElement[] {
    const toolbarTriggers = this.queryAllDeep(
      searchRoot,
      [
        '[data-testid*="copy-turn"]',
        '[data-testid*="good-response"]',
        '[data-testid*="bad-response"]',
        '[data-testid*="turn-action"]',
        'button[aria-label="Copy" i]',
      ].join(', ')
    ).filter((el) => !this.isHeuristicExcluded(el) && !el.closest('pre, code'));

    if (toolbarTriggers.length === 0) return [];

    // Walk up from each toolbar button to find a shared conversation list container
    const listCandidateCounts = new Map<HTMLElement, number>();
    for (const trigger of toolbarTriggers) {
      let node: HTMLElement | null = trigger.parentElement;
      let depth = 0;
      while (node && depth < 10) {
        const tag = node.tagName.toLowerCase();
        if (tag === 'body' || tag === 'html') break;
        if (node.children.length >= 2) {
          listCandidateCounts.set(node, (listCandidateCounts.get(node) ?? 0) + 1);
        }
        node = node.parentElement;
        depth += 1;
      }
    }

    let bestList: HTMLElement | null = null;
    let bestScore = 0;
    for (const [container, hitCount] of listCandidateCounts.entries()) {
      if (hitCount > bestScore && container.children.length <= 500) {
        bestScore = hitCount;
        bestList = container;
      }
    }

    if (!bestList) return [];

    return Array.from(bestList.children).filter((child): child is HTMLElement => {
      if (!(child instanceof HTMLElement)) return false;
      if (this.isHeuristicExcluded(child)) return false;
      if (this.containsPromptComposer(child)) return false;
      return this.hasMeaningfulContent(child);
    });
  }

  /**
   * Deep query across light DOM, open Shadow DOM roots, and accessible same-origin iframes.
   */
  private queryAllDeep(root: ParentNode, selector: string): HTMLElement[] {
    const results: HTMLElement[] = [];
    const seen = new Set<HTMLElement>();

    const visit = (node: ParentNode) => {
      try {
        const matches = node.querySelectorAll<HTMLElement>(selector);
        for (const el of matches) {
          if (!seen.has(el)) {
            seen.add(el);
            results.push(el);
          }
        }
      } catch {
        // Ignore selector errors on exotic nodes
      }

      // Traverse open Shadow DOM roots and accessible same-origin iframes if present
      const allElements = node.querySelectorAll('*');
      for (const el of allElements) {
        if (el.shadowRoot) {
          visit(el.shadowRoot);
        }
        if (el.tagName === 'IFRAME') {
          try {
            const iframeDoc = (el as HTMLIFrameElement).contentDocument;
            if (iframeDoc) visit(iframeDoc);
          } catch {
            // Cross-origin iframe — safely ignore
          }
        }
      }
    };

    visit(root);
    return results;
  }

  private queryFirstDeep(root: ParentNode, selector: string): HTMLElement | null {
    try {
      const direct = root.querySelector<HTMLElement>(selector);
      if (direct) return direct;
    } catch {
      // Fallback to deep search
    }
    const all = this.queryAllDeep(root, selector);
    return all[0] ?? null;
  }

  private isDocumentNode(node: ParentNode): node is Document {
    return (node as Node).nodeType === 9;
  }

  private isHiddenElement(el: HTMLElement): boolean {
    if (el.hidden || el.getAttribute('aria-hidden') === 'true') return true;
    if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
      try {
        const style = window.getComputedStyle(el);
        if (style.display === 'none' || style.visibility === 'hidden') {
          return true;
        }
      } catch {
        // Ignore detached elements
      }
    }
    return false;
  }

  private containsPromptComposer(el: HTMLElement): boolean {
    return Boolean(
      el.querySelector(
        '#prompt-textarea, textarea[data-id], [data-testid="send-button"], [data-testid="composer-speech-button"], form textarea, form [contenteditable="true"]'
      )
    );
  }

  private isInsidePromptComposer(el: HTMLElement): boolean {
    if (el.closest('#prompt-textarea, [contenteditable="true"], textarea')) {
      return true;
    }
    const form = el.closest('form');
    if (form && this.containsPromptComposer(form)) {
      return true;
    }
    return false;
  }

  /**
   * Minimal exclusion for explicit ChatGPT message attributes so Canvas/split views (<aside>)
   * or modal previews ([role="dialog"]) are never accidentally discarded.
   */
  private isHardExcluded(el: HTMLElement): boolean {
    if (el.closest('nav, [data-chatgpt-chrome]')) return true;
    if (this.isInsidePromptComposer(el)) return true;
    return false;
  }

  /**
   * Stricter exclusion for generic/content-anchored fallback strategies so navigation chrome,
   * sidebars, headers, footers, and prompt inputs are never mistaken for messages.
   */
  private isHeuristicExcluded(el: HTMLElement): boolean {
    if (
      el.closest(
        'nav, header, footer, [data-chatgpt-chrome], [data-testid*="sidebar" i], [data-testid*="history" i]'
      )
    ) {
      return true;
    }
    if (this.isInsidePromptComposer(el)) return true;
    return false;
  }

  /**
   * Prefers innermost matched nodes (e.g. keeps [data-message-author-role] inside a turn wrapper).
   */
  private deduplicateKeepInnermost(elements: HTMLElement[]): HTMLElement[] {
    return elements.filter(
      (el) => !elements.some((other) => other !== el && el.contains(other))
    );
  }

  /**
   * Prefers outermost matched containers (e.g. keeps turn container rather than nested sub-cards).
   */
  private deduplicateKeepOutermost(elements: HTMLElement[]): HTMLElement[] {
    return elements.filter(
      (el) => !elements.some((other) => other !== el && other.contains(el))
    );
  }

  private compareDomOrder(a: HTMLElement, b: HTMLElement): number {
    if (a === b) return 0;
    const pos = a.compareDocumentPosition(b);
    if (pos & Node.DOCUMENT_POSITION_FOLLOWING) return -1;
    if (pos & Node.DOCUMENT_POSITION_PRECEDING) return 1;
    return 0;
  }

  private hasMeaningfulContent(el: HTMLElement): boolean {
    if (el.querySelector('img, svg[data-diagram], figure svg, canvas, table, pre, .katex, math')) {
      return true;
    }
    const clone = el.cloneNode(true) as HTMLElement;
    clone
      .querySelectorAll('button, .sr-only, [data-chatgpt-chrome], [role="toolbar"], style, script')
      .forEach((n) => n.remove());
    clone.querySelectorAll('h5, h6').forEach((h) => {
      const txt = (h.textContent ?? '').trim().toLowerCase();
      if (txt === 'you said:' || txt === 'chatgpt said:' || txt === 'assistant said:') {
        h.remove();
      }
    });
    return (clone.textContent ?? '').trim().length > 0;
  }

  private looksLikeMessageTurn(el: HTMLElement): boolean {
    if (
      el.querySelector(
        '.markdown, .prose, [data-message-content], .whitespace-pre-wrap, .user-message-bubble-color'
      )
    ) {
      return true;
    }
    if (
      el.querySelector(
        '[data-testid*="copy-turn"], [data-testid*="good-response"], [data-testid*="turn-action"]'
      )
    ) {
      return true;
    }
    const srHeadings = el.querySelectorAll('h5, h6, .sr-only');
    for (const h of srHeadings) {
      const srText = (h.textContent ?? '').trim().toLowerCase();
      if (
        srText.startsWith('you said') ||
        srText.startsWith('chatgpt said') ||
        srText.startsWith('assistant said')
      ) {
        return true;
      }
    }
    return false;
  }

  public getTurnNumber(el: HTMLElement): number | null {
    const testId =
      el.getAttribute('data-testid') ??
      el.closest<HTMLElement>('[data-testid*="conversation-turn" i]')?.getAttribute('data-testid') ??
      el.querySelector<HTMLElement>('[data-testid*="conversation-turn" i]')?.getAttribute('data-testid');
    if (!testId) return null;
    const match = testId.match(/conversation-turn-(\d+)/i);
    if (!match) return null;
    const parsed = parseInt(match[1], 10);
    return Number.isNaN(parsed) ? null : parsed;
  }

  public inferRole(el: HTMLElement): MessageRole {
    // 1. Element's own explicit attributes first (highest precision)
    const selfAuthorRole = (el.getAttribute('data-message-author-role') ?? '').trim().toLowerCase();
    if (selfAuthorRole === 'user') return 'user';
    if (selfAuthorRole === 'assistant') return 'assistant';

    const selfTurnRole = (el.getAttribute('data-turn') ?? '').trim().toLowerCase();
    if (selfTurnRole === 'user') return 'user';
    if (selfTurnRole === 'assistant') return 'assistant';

    // 2. Explicit data-message-author-role or data-turn on direct descendant or ancestor
    //    (only trusted when unambiguous inside this node)
    const descendantAuthorRoles = new Set(
      Array.from(el.querySelectorAll<HTMLElement>('[data-message-author-role]'))
        .map((n) => (n.getAttribute('data-message-author-role') ?? '').trim().toLowerCase())
        .filter((r) => r === 'user' || r === 'assistant')
    );
    if (descendantAuthorRoles.size === 1) {
      return descendantAuthorRoles.has('assistant') ? 'assistant' : 'user';
    }

    const ancestorAuthorRole = (
      el.closest<HTMLElement>('[data-message-author-role]')?.getAttribute('data-message-author-role') ??
      ''
    )
      .trim()
      .toLowerCase();
    if (ancestorAuthorRole === 'user') return 'user';
    if (ancestorAuthorRole === 'assistant') return 'assistant';

    const descendantTurnRoles = new Set(
      Array.from(el.querySelectorAll<HTMLElement>('[data-turn]'))
        .map((n) => (n.getAttribute('data-turn') ?? '').trim().toLowerCase())
        .filter((r) => r === 'user' || r === 'assistant')
    );
    if (descendantTurnRoles.size === 1) {
      return descendantTurnRoles.has('assistant') ? 'assistant' : 'user';
    }

    const ancestorTurnRole = (
      el.closest<HTMLElement>('[data-turn]')?.getAttribute('data-turn') ?? ''
    )
      .trim()
      .toLowerCase();
    if (ancestorTurnRole === 'user') return 'user';
    if (ancestorTurnRole === 'assistant') return 'assistant';

    // 3. Explicit data-testid markers (check assistant & user distinctly, never fuzzy Tailwind class substrings!)
    const hasAssistantTestId =
      el.matches('[data-testid="assistant-message" i], [data-testid*="assistant-message" i]') ||
      Boolean(
        el.querySelector(
          '[data-testid="assistant-message" i], [data-testid*="assistant-message" i], [data-testid*="good-response" i], [data-testid*="bad-response" i], [data-testid*="regenerate" i], [data-testid*="model-switcher" i]'
        )
      );
    const hasUserTestId =
      el.matches('[data-testid="user-message" i], [data-testid*="user-message" i]') ||
      Boolean(el.querySelector('[data-testid="user-message" i], [data-testid*="user-message" i]'));

    if (hasAssistantTestId && !hasUserTestId) return 'assistant';
    if (hasUserTestId && !hasAssistantTestId) return 'user';

    // 4. Screen-reader turn headings used by ChatGPT ("You said:" / "ChatGPT said:")
    const srHeadings = Array.from(el.querySelectorAll('h5, h6, .sr-only'));
    for (const h of srHeadings) {
      const text = (h.textContent ?? '').trim().toLowerCase();
      if (text.startsWith('chatgpt said') || text.startsWith('assistant said')) return 'assistant';
      if (text.startsWith('you said')) return 'user';
    }

    // 5. Exclusive structural signals:
    //    ChatGPT renders assistant responses inside exact .markdown / .prose / .agent-turn containers.
    //    NOTE: Never use [class*="user-message"] because ChatGPT Tailwind utilities like
    //    `max-w-(--user-message-width)` / `[--user-message-width:70%]` appear on assistant turns too!
    if (
      el.matches('.markdown, .prose, .agent-turn') ||
      Boolean(el.querySelector('.markdown, .prose, .agent-turn'))
    ) {
      return 'assistant';
    }
    if (
      el.matches('.user-message-bubble-color, .whitespace-pre-wrap, [data-multiline]') ||
      Boolean(
        el.querySelector('.user-message-bubble-color, .whitespace-pre-wrap, [data-multiline]')
      )
    ) {
      return 'user';
    }

    return 'unknown';
  }

  private resolveStableMessageId(el: HTMLElement, index: number): string {
    const testIdSelf = el.getAttribute('data-testid');
    const candidates = [
      el.getAttribute('data-message-id'),
      el.querySelector<HTMLElement>('[data-message-id]')?.getAttribute('data-message-id'),
      el.closest<HTMLElement>('[data-message-id]')?.getAttribute('data-message-id'),
      el.getAttribute('data-turn-id'),
      el.closest<HTMLElement>('[data-turn-id]')?.getAttribute('data-turn-id'),
      testIdSelf && /conversation-turn/i.test(testIdSelf) ? testIdSelf : null,
      el
        .closest<HTMLElement>('[data-testid*="conversation-turn" i]')
        ?.getAttribute('data-testid'),
      el.id || null, // IMPORTANT: empty string "" must be treated as absent
    ];

    for (const candidate of candidates) {
      const trimmed = candidate?.trim();
      if (trimmed) return trimmed;
    }

    return `msg-${String(index + 1).padStart(3, '0')}`;
  }

  public resolveContentRoot(messageEl: HTMLElement, role: MessageRole): HTMLElement {
    // Assistant responses typically live inside .markdown or .prose.
    // Only narrow when there is a single markdown container and no sibling media outside it.
    if (role === 'assistant') {
      if (messageEl.matches('.markdown, [data-message-content], .prose')) {
        return messageEl;
      }
      const markdownRoots = Array.from(
        messageEl.querySelectorAll<HTMLElement>('.markdown, [data-message-content], .prose')
      );
      if (markdownRoots.length === 1) {
        const single = markdownRoots[0];
        const allMediaCount = messageEl.querySelectorAll('img, canvas, svg[data-diagram]').length;
        const innerMediaCount = single.querySelectorAll('img, canvas, svg[data-diagram]').length;
        if (allMediaCount === innerMediaCount) {
          return single;
        }
      }
    }

    // User messages may contain both uploaded attachments and text body
    const explicitBody = messageEl.querySelector<HTMLElement>('[data-message-content]');
    if (explicitBody) return explicitBody;

    return messageEl;
  }

  /**
   * Determines whether an element is ChatGPT UI chrome that must be ignored during extraction.
   */
  public isUiChrome(el: Element): boolean {
    if (el.hasAttribute('data-chatgpt-chrome')) {
      return true;
    }
    const tag = el.tagName.toLowerCase();
    if (
      tag === 'button' ||
      tag === 'nav' ||
      tag === 'footer' ||
      tag === 'textarea' ||
      tag === 'input'
    ) {
      return true;
    }
    if (el.getAttribute('role') === 'toolbar' || el.getAttribute('role') === 'status') {
      return true;
    }
    if (
      el.classList.contains('sr-only') ||
      el.classList.contains('chatgpt-toolbar') ||
      el.classList.contains('copy-code-btn')
    ) {
      return true;
    }
    // Strip ChatGPT's hidden/accessible turn speaker labels ("You said:" / "ChatGPT said:")
    if (tag === 'h5' || tag === 'h6') {
      const label = (el.textContent ?? '').trim().toLowerCase();
      if (label === 'you said:' || label === 'chatgpt said:' || label === 'assistant said:') {
        return true;
      }
    }
    const testId = el.getAttribute('data-testid')?.toLowerCase() ?? '';
    if (testId && CHROME_TESTID_PATTERNS.some((p) => testId.includes(p))) {
      return true;
    }
    return false;
  }
}
