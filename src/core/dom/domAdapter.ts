import type { MessageRole } from '../model/documentModel';

export interface AdaptedMessageNode {
  id: string;
  index: number;
  role: MessageRole;
  element: HTMLElement;
  contentRoot: HTMLElement;
}

const TURN_ROLE_SELECTOR =
  'section[data-turn="user"], section[data-turn="assistant"], article[data-turn="user"], article[data-turn="assistant"], [data-turn="user"], [data-turn="assistant"]';

const TURN_CONTAINER_SELECTOR =
  '[data-testid^="conversation-turn-"], section[data-turn-id], article[data-turn-id], [data-turn-id]';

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
 * Uses a resilient multi-strategy detection chain covering legacy and current (2025/2026)
 * chatgpt.com / chat.openai.com DOM structures, including:
 *   1. [data-message-author-role="user" | "assistant"]
 *   2. section[data-turn="user" | "assistant"] / article[data-turn]
 *   3. [data-testid^="conversation-turn-"] / [data-turn-id]
 *   4. Semantic <main> article/section fallback with role inference
 */
export class ChatGptDomAdapter {
  public getConversationId(root: ParentNode, fallbackUrl?: string): string {
    const explicit = root.querySelector<HTMLElement>('[data-conversation-id]');
    if (explicit?.dataset.conversationId?.trim()) {
      return explicit.dataset.conversationId.trim();
    }

    const urlToParse =
      fallbackUrl ?? (typeof window !== 'undefined' ? window.location.href : '');
    const chatPathMatch = urlToParse.match(/\/(?:c|g\/[^/]+\/c|share)\/([a-zA-Z0-9_-]+)/);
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
    const explicit = root.querySelector<HTMLElement>('[data-conversation-title]');
    if (explicit?.dataset.conversationTitle?.trim()) {
      return explicit.dataset.conversationTitle.trim();
    }
    if (explicit?.textContent?.trim()) {
      return explicit.textContent.trim();
    }

    // Check active conversation item in ChatGPT's navigation sidebar if present
    const activeNavItem = root.querySelector<HTMLElement>('nav a[aria-current="page"]');
    const navText = activeNavItem?.textContent?.trim();
    if (navText && navText.length >= 2 && navText.toLowerCase() !== 'new chat') {
      return navText;
    }

    if (root instanceof Document && root.title) {
      const cleaned = root.title.replace(/\s*[-|–]\s*ChatGPT\s*$/i, '').trim();
      if (cleaned && cleaned.toLowerCase() !== 'chatgpt' && cleaned.toLowerCase() !== 'new chat') {
        return cleaned;
      }
    }
    return null;
  }

  public getMessageNodes(root: ParentNode): AdaptedMessageNode[] {
    const searchRoot = this.resolveThreadScope(root);
    let candidates: HTMLElement[] = [];

    // Strategy 1: Explicit [data-message-author-role="user" | "assistant"]
    const roleNodes = Array.from(
      searchRoot.querySelectorAll<HTMLElement>(
        '[data-message-author-role="user"], [data-message-author-role="assistant"]'
      )
    ).filter((el) => !this.isInsideExcludedRegion(el));

    if (roleNodes.length > 0) {
      candidates = this.deduplicateNested(roleNodes);
    }

    // Strategy 2: Modern ChatGPT <section data-turn="user|assistant"> / <article data-turn="...">
    if (candidates.length === 0) {
      const turnRoleNodes = Array.from(
        searchRoot.querySelectorAll<HTMLElement>(TURN_ROLE_SELECTOR)
      ).filter((el) => !this.isInsideExcludedRegion(el));

      if (turnRoleNodes.length > 0) {
        candidates = this.deduplicateNested(turnRoleNodes);
      }
    }

    // Strategy 3: Turn containers ([data-testid^="conversation-turn-"], [data-turn-id])
    if (candidates.length === 0) {
      const turnContainers = Array.from(
        searchRoot.querySelectorAll<HTMLElement>(TURN_CONTAINER_SELECTOR)
      ).filter((el) => !this.isInsideExcludedRegion(el) && this.hasMeaningfulContent(el));

      if (turnContainers.length > 0) {
        candidates = this.deduplicateNested(turnContainers);
      }
    }

    // Strategy 4: Structural fallback for semantic <article> / <section> turns inside <main>
    if (candidates.length === 0) {
      const structural = Array.from(
        searchRoot.querySelectorAll<HTMLElement>('article, section')
      ).filter((el) => {
        if (this.isInsideExcludedRegion(el)) return false;
        if (el.querySelector('textarea, form, [contenteditable="true"]')) return false;
        return this.looksLikeMessageTurn(el);
      });

      if (structural.length > 0) {
        candidates = this.deduplicateNested(structural);
      }
    }

    // Ensure exact DOM document order
    candidates.sort((a, b) => {
      if (a === b) return 0;
      const pos = a.compareDocumentPosition(b);
      if (pos & Node.DOCUMENT_POSITION_FOLLOWING) return -1;
      if (pos & Node.DOCUMENT_POSITION_PRECEDING) return 1;
      return 0;
    });

    const usedIds = new Set<string>();

    return candidates.map((el, index) => {
      const role = this.inferRole(el);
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

  private resolveThreadScope(root: ParentNode): ParentNode {
    // On live ChatGPT pages, scoping to <main> avoids false positives from sidebar history or modals
    if (root instanceof Document) {
      const main = root.querySelector('main');
      if (main) return main;
    }
    return root;
  }

  private isInsideExcludedRegion(el: HTMLElement): boolean {
    return Boolean(
      el.closest('nav, aside, header, footer, form, [role="dialog"], [data-chatgpt-chrome]')
    );
  }

  /**
   * Removes elements that are ancestors or descendants of another matched candidate
   * (prefers the innermost message node when a turn wrapper wraps a role element).
   */
  private deduplicateNested(elements: HTMLElement[]): HTMLElement[] {
    return elements.filter(
      (el) => !elements.some((other) => other !== el && el.contains(other))
    );
  }

  private hasMeaningfulContent(el: HTMLElement): boolean {
    if (el.querySelector('img, svg, canvas, table, pre, .katex, math')) {
      return true;
    }
    const clone = el.cloneNode(true) as HTMLElement;
    clone.querySelectorAll('button, .sr-only, [data-chatgpt-chrome], style, script').forEach((n) => n.remove());
    return (clone.textContent ?? '').trim().length > 0;
  }

  private looksLikeMessageTurn(el: HTMLElement): boolean {
    if (el.querySelector('.markdown, .prose, [data-message-content], .whitespace-pre-wrap')) {
      return true;
    }
    const srHeading = el.querySelector('h5, h6, .sr-only');
    const srText = (srHeading?.textContent ?? '').trim().toLowerCase();
    if (srText.startsWith('you said') || srText.startsWith('chatgpt said')) {
      return true;
    }
    return false;
  }

  private inferRole(el: HTMLElement): MessageRole {
    // 1. Explicit data-message-author-role on element, descendant, or immediate ancestor
    const rawAuthorRole = (
      el.getAttribute('data-message-author-role') ??
      el.querySelector<HTMLElement>('[data-message-author-role]')?.getAttribute('data-message-author-role') ??
      el.closest<HTMLElement>('[data-message-author-role]')?.getAttribute('data-message-author-role') ??
      ''
    ).toLowerCase();
    if (rawAuthorRole === 'user') return 'user';
    if (rawAuthorRole === 'assistant') return 'assistant';

    // 2. Modern ChatGPT data-turn attribute ("user" | "assistant")
    const rawTurnRole = (
      el.getAttribute('data-turn') ??
      el.querySelector<HTMLElement>('[data-turn]')?.getAttribute('data-turn') ??
      el.closest<HTMLElement>('[data-turn]')?.getAttribute('data-turn') ??
      ''
    ).toLowerCase();
    if (rawTurnRole === 'user') return 'user';
    if (rawTurnRole === 'assistant') return 'assistant';

    // 3. data-testid markers
    if (el.matches('[data-testid*="user-message"]') || el.querySelector('[data-testid*="user-message"]')) {
      return 'user';
    }
    if (
      el.matches('[data-testid*="assistant-message"]') ||
      el.querySelector('[data-testid*="assistant-message"]')
    ) {
      return 'assistant';
    }

    // 4. Screen-reader turn headings used by ChatGPT ("You said:" / "ChatGPT said:")
    const srHeadings = Array.from(el.querySelectorAll('h5, h6, .sr-only'));
    for (const h of srHeadings) {
      const text = (h.textContent ?? '').trim().toLowerCase();
      if (text.startsWith('you said')) return 'user';
      if (text.startsWith('chatgpt said') || text.startsWith('assistant said')) return 'assistant';
    }

    // 5. Structural heuristic: ChatGPT renders assistant answers in .markdown / .prose
    if (el.querySelector('.markdown, .prose')) {
      return 'assistant';
    }
    if (el.querySelector('.whitespace-pre-wrap')) {
      return 'user';
    }

    return 'unknown';
  }

  private resolveStableMessageId(el: HTMLElement, index: number): string {
    const candidates = [
      el.getAttribute('data-message-id'),
      el.querySelector<HTMLElement>('[data-message-id]')?.getAttribute('data-message-id'),
      el.getAttribute('data-turn-id'),
      el.closest<HTMLElement>('[data-turn-id]')?.getAttribute('data-turn-id'),
      el.getAttribute('data-testid')?.startsWith('conversation-turn-')
        ? el.getAttribute('data-testid')
        : null,
      el.closest<HTMLElement>('[data-testid^="conversation-turn-"]')?.getAttribute('data-testid'),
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
    if (tag === 'button' || tag === 'nav' || tag === 'footer' || tag === 'textarea' || tag === 'input') {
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
