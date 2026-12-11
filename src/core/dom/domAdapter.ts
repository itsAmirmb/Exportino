import type { MessageRole } from '../model/documentModel';

export interface AdaptedMessageNode {
  id: string;
  index: number;
  role: MessageRole;
  element: HTMLElement;
  contentRoot: HTMLElement;
}

/**
 * DOM Adapter isolates ChatGPT DOM structure specifics from the extraction engine.
 * Supports current chatgpt.com / chat.openai.com selectors and deterministic fallbacks.
 */
export class ChatGptDomAdapter {
  public getConversationId(root: ParentNode, fallbackUrl?: string): string {
    const explicit = root.querySelector<HTMLElement>('[data-conversation-id]');
    if (explicit?.dataset.conversationId?.trim()) {
      return explicit.dataset.conversationId.trim();
    }

    const urlToParse =
      fallbackUrl ?? (typeof window !== 'undefined' ? window.location.href : '');
    const chatPathMatch = urlToParse.match(/\/c\/([a-zA-Z0-9_-]+)/);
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
    if (root instanceof Document && root.title) {
      const cleaned = root.title.replace(/\s*[-|–]\s*ChatGPT\s*$/i, '').trim();
      if (cleaned && cleaned.toLowerCase() !== 'chatgpt' && cleaned.toLowerCase() !== 'new chat') {
        return cleaned;
      }
    }
    return null;
  }

  public getMessageNodes(root: ParentNode): AdaptedMessageNode[] {
    // Strategy 1: Primary ChatGPT attribute [data-message-author-role]
    let candidates = Array.from(root.querySelectorAll<HTMLElement>('[data-message-author-role]'));

    // Strategy 2: Turn articles fallback
    if (candidates.length === 0) {
      candidates = Array.from(root.querySelectorAll<HTMLElement>('article[data-testid^="conversation-turn"]'));
    }

    return candidates.map((el, index) => {
      const rawRole = (
        el.getAttribute('data-message-author-role') ??
        el.querySelector<HTMLElement>('[data-message-author-role]')?.getAttribute('data-message-author-role') ??
        ''
      ).toLowerCase();

      const role: MessageRole =
        rawRole === 'user' ? 'user' : rawRole === 'assistant' ? 'assistant' : 'unknown';

      const id =
        el.getAttribute('data-message-id') ??
        el.id ??
        `msg-${String(index + 1).padStart(3, '0')}`;

      const contentRoot = this.resolveContentRoot(el, role);

      return {
        id,
        index,
        role,
        element: el,
        contentRoot,
      };
    });
  }

  public resolveContentRoot(messageEl: HTMLElement, role: MessageRole): HTMLElement {
    // Assistant responses typically live inside .markdown or .prose
    if (role === 'assistant') {
      const markdownRoot = messageEl.querySelector<HTMLElement>(
        '.markdown, [data-message-content], .prose'
      );
      if (markdownRoot) return markdownRoot;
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
    if (el.hasAttribute('data-chatgpt-chrome') || el.getAttribute('aria-hidden') === 'true') {
      // Exception: KaTeX uses aria-hidden on .katex-html while keeping .katex-mathml intact;
      // the MathExtractor handles .katex at the container level before descending.
      if (el.classList.contains('katex') || el.closest('.katex')) {
        return false;
      }
      if (el.hasAttribute('data-chatgpt-chrome')) {
        return true;
      }
    }
    const tag = el.tagName.toLowerCase();
    if (tag === 'button' || tag === 'nav' || tag === 'footer') {
      return true;
    }
    if (
      el.classList.contains('sr-only') ||
      el.classList.contains('chatgpt-toolbar') ||
      el.classList.contains('copy-code-btn') ||
      el.getAttribute('data-testid') === 'copy-turn-action-button'
    ) {
      return true;
    }
    return false;
  }
}
