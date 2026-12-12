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
    | 'hybrid-rescued'
    | 'none';
  scope: 'main' | 'document';
  detectedCount: number;
  userCount: number;
  assistantCount: number;
  mainCount: number;
  hasThreadId: boolean;
}

const AUTHOR_ROLE_SELECTOR = '[data-message-author-role]';

const TURN_ROLE_SELECTOR = '[data-turn]';

const TURN_CONTAINER_SELECTOR = [
  '[data-testid*="conversation-turn" i]',
  '[data-turn-id]',
  '[data-testid="user-message" i]',
  '[data-testid="assistant-message" i]',
].join(', ');

const ASSISTANT_CONTENT_ANCHOR_SELECTOR =
  '.markdown, .prose, .agent-turn, [data-message-content]';

const USER_CONTENT_ANCHOR_SELECTOR =
  '.user-message-bubble-color, .whitespace-pre-wrap, [data-multiline]';

const CHROME_TESTID_PATTERNS = [
  'action-button',
  'copy-turn-action-button',
  'good-response-turn-action-button',
  'bad-response-turn-action-button',
  'voice-play-turn-action-button',
  'regenerate-turn-action-button',
  'turn-action',
];

const ASSISTANT_ROLE_VALUES = new Set(['assistant', 'model', 'chatgpt']);

interface CandidateSet {
  strategy: DetectionDiagnostics['strategy'];
  tierPriority: number;
  isExplicitTier: boolean;
  elements: HTMLElement[];
  userCount: number;
  assistantCount: number;
  unknownCount: number;
}

/**
 * DOM Adapter isolates ChatGPT DOM structure specifics from the extraction engine.
 *
 * Uses a resilient, multi-scope, non-short-circuiting detection pipeline designed for
 * both modern (2025/2026 `data-turn` / `data-turn-id` / `conversation-turn-*`) and
 * legacy (`data-message-author-role`) chatgpt.com / chat.openai.com DOMs:
 *
 *  - Evaluates all structural strategies instead of short-circuiting on a single-role
 *    match (preventing user-only `data-message-author-role="user"` matches from dropping
 *    assistant turns that use `data-turn="assistant"` or `.markdown`).
 *  - Splits any composite container that wraps both a user prompt and an assistant response.
 *  - Rescues non-overlapping assistant/user turns in hybrid conversations (e.g., Canvas,
 *    Search, Deep Research, or Reasoning turns lacking legacy attributes).
 */
export class ChatGptDomAdapter {
  private lastDiagnostics: DetectionDiagnostics = {
    strategy: 'none',
    scope: 'document',
    detectedCount: 0,
    userCount: 0,
    assistantCount: 0,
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

    let bestMatch: {
      candidate: CandidateSet | null;
      scope: DetectionDiagnostics['scope'];
    } = { candidate: null, scope: 'document' };

    for (const scopeEl of mainScopes) {
      const attempt = this.detectWithinScope(scopeEl);
      if (attempt && this.isBetterCandidateSet(attempt, bestMatch.candidate)) {
        bestMatch = { candidate: attempt, scope: 'main' };
      }
    }

    // Fallback to full root if <main> scopes found nothing OR only found one role (e.g., split-view
    // Canvas or modal assistant panel outside <main>).
    const mainHasBothRoles = Boolean(
      bestMatch.candidate &&
        bestMatch.candidate.userCount > 0 &&
        bestMatch.candidate.assistantCount > 0
    );
    if (!bestMatch.candidate || !mainHasBothRoles) {
      const fullAttempt = this.detectWithinScope(root);
      if (fullAttempt && this.isBetterCandidateSet(fullAttempt, bestMatch.candidate)) {
        bestMatch = { candidate: fullAttempt, scope: 'document' };
      }
    }

    const candidates = bestMatch.candidate
      ? [...bestMatch.candidate.elements].sort((a, b) => this.compareDomOrder(a, b))
      : [];

    const usedIds = new Set<string>();
    const rawRoles = candidates.map((el) => this.inferRole(el));

    // If a turn is 'unknown' but sits directly next to an identified turn in an alternating thread,
    // infer the opposite role when adjacent context is unambiguous.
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

    const userCount = resolvedRoles.filter((r) => r === 'user').length;
    const assistantCount = resolvedRoles.filter((r) => r === 'assistant').length;

    this.lastDiagnostics = {
      strategy: bestMatch.candidate?.strategy ?? 'none',
      scope: bestMatch.scope,
      detectedCount: candidates.length,
      userCount,
      assistantCount,
      mainCount: mainScopes.length,
      hasThreadId: Boolean(isDoc && this.queryFirstDeep(root, '#thread')),
    };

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

  /**
   * Evaluates structural strategies without prematurely short-circuiting on a single-role match,
   * picks the best complete candidate set, and performs a non-overlapping rescue pass for hybrid
   * threads where some turns use newer DOM wrappers without legacy attributes.
   */
  private detectWithinScope(searchRoot: ParentNode): CandidateSet | null {
    const sets: CandidateSet[] = [];

    // Tier 1: Modern ChatGPT [data-turn="user" | "assistant"]
    const rawTurnRoleNodes = this.queryAllDeep(searchRoot, TURN_ROLE_SELECTOR).filter((el) => {
      const val = (el.getAttribute('data-turn') ?? '').trim().toLowerCase();
      if (val !== 'user' && !ASSISTANT_ROLE_VALUES.has(val)) return false;
      return !this.isHardExcluded(el) && this.hasMeaningfulContent(el);
    });
    const turnRoleElements = this.normalizeTurnElements(
      this.deduplicateKeepOutermost(rawTurnRoleNodes)
    );
    if (turnRoleElements.length > 0) {
      sets.push(this.buildCandidateSet('turn-role', 6, true, turnRoleElements));
    }

    // Tier 2: Explicit [data-message-author-role="user" | "assistant" | "model"]
    const rawAuthorRoleNodes = this.queryAllDeep(searchRoot, AUTHOR_ROLE_SELECTOR).filter((el) => {
      const val = (el.getAttribute('data-message-author-role') ?? '').trim().toLowerCase();
      if (val !== 'user' && !ASSISTANT_ROLE_VALUES.has(val)) return false;
      return !this.isHardExcluded(el) && this.hasMeaningfulContent(el);
    });
    const authorRoleElements = this.normalizeTurnElements(
      this.deduplicateKeepInnermost(rawAuthorRoleNodes)
    );
    if (authorRoleElements.length > 0) {
      sets.push(this.buildCandidateSet('author-role', 6, true, authorRoleElements));
    }

    // Tier 3: Turn containers ([data-testid*="conversation-turn"], [data-turn-id], user/assistant testids)
    const rawTurnContainers = this.queryAllDeep(searchRoot, TURN_CONTAINER_SELECTOR).filter(
      (el) => !this.isHardExcluded(el) && !this.containsPromptComposer(el) && this.hasMeaningfulContent(el)
    );
    const turnContainerElements = this.normalizeTurnElements(
      this.deduplicateKeepOutermost(rawTurnContainers)
    );
    if (turnContainerElements.length > 0) {
      sets.push(this.buildCandidateSet('turn-or-message-id', 5, true, turnContainerElements));
    }

    // Tier 4: Semantic <article> / <section> turns
    const rawStructural = this.queryAllDeep(searchRoot, 'article, section').filter((el) => {
      if (this.isHeuristicExcluded(el)) return false;
      if (this.containsPromptComposer(el)) return false;
      return this.looksLikeMessageTurn(el) && this.hasMeaningfulContent(el);
    });
    const structuralElements = this.normalizeTurnElements(
      this.deduplicateKeepOutermost(rawStructural)
    );
    if (structuralElements.length > 0) {
      sets.push(this.buildCandidateSet('semantic-section', 4, false, structuralElements));
    }

    // Check if an explicit tier already gives a strong two-role conversation.
    // Still compute content-anchored when no explicit tier has both roles (or to rescue missing responses).
    const bestSoFar = sets.reduce<CandidateSet | null>(
      (best, next) => (this.isBetterCandidateSet(next, best) ? next : best),
      null
    );

    const needsFallbackOrRescue =
      !bestSoFar ||
      bestSoFar.assistantCount === 0 ||
      bestSoFar.userCount === 0 ||
      !bestSoFar.isExplicitTier;

    let anchoredSet: CandidateSet | null = null;
    if (needsFallbackOrRescue) {
      const anchored = this.normalizeTurnElements(this.detectByContentAnchors(searchRoot));
      if (anchored.length > 0) {
        anchoredSet = this.buildCandidateSet('content-anchored', 3, false, anchored);
        sets.push(anchoredSet);
      }
    }

    if (sets.length === 0) {
      const toolbarTurns = this.normalizeTurnElements(this.detectByTurnToolbars(searchRoot));
      if (toolbarTurns.length > 0) {
        sets.push(this.buildCandidateSet('toolbar-siblings', 2, false, toolbarTurns));
      }
    }

    let winner: CandidateSet | null = null;
    for (const set of sets) {
      if (this.isBetterCandidateSet(set, winner)) {
        winner = set;
      }
    }
    if (!winner) return null;

    // Non-overlapping rescue pass:
    // In hybrid threads (e.g., user prompts carry data-message-author-role="user" while some or all
    // assistant responses use data-turn="assistant", conversation-turn, or .markdown), rescue any
    // disjoint message nodes from the other candidate sets that don't overlap with winner.elements.
    const rescued = [...winner.elements];
    let addedAny = false;

    const rescueSources = sets.filter((s) => s !== winner);
    if (!anchoredSet && (winner.assistantCount === 0 || winner.userCount === 0)) {
      const anchored = this.normalizeTurnElements(this.detectByContentAnchors(searchRoot));
      if (anchored.length > 0) {
        rescueSources.push(this.buildCandidateSet('content-anchored', 3, false, anchored));
      }
    }

    for (const source of rescueSources) {
      for (const candidateEl of source.elements) {
        const overlapsExisting = rescued.some(
          (existing) =>
            existing === candidateEl ||
            existing.contains(candidateEl) ||
            candidateEl.contains(existing)
        );
        if (overlapsExisting) continue;

        const role = this.inferRole(candidateEl);
        if (role === 'unknown') continue;
        if (!source.isExplicitTier && this.isHeuristicExcluded(candidateEl)) continue;
        if (this.containsPromptComposer(candidateEl)) continue;
        if (!this.hasMeaningfulContent(candidateEl)) continue;

        rescued.push(candidateEl);
        addedAny = true;
      }
    }

    if (!addedAny) {
      return winner;
    }

    const mergedElements = rescued.sort((a, b) => this.compareDomOrder(a, b));
    return this.buildCandidateSet('hybrid-rescued', winner.tierPriority, winner.isExplicitTier, mergedElements);
  }

  private buildCandidateSet(
    strategy: DetectionDiagnostics['strategy'],
    tierPriority: number,
    isExplicitTier: boolean,
    elements: HTMLElement[]
  ): CandidateSet {
    let userCount = 0;
    let assistantCount = 0;
    let unknownCount = 0;

    for (const el of elements) {
      const role = this.inferRole(el);
      if (role === 'user') userCount += 1;
      else if (role === 'assistant') assistantCount += 1;
      else unknownCount += 1;
    }

    return {
      strategy,
      tierPriority,
      isExplicitTier,
      elements,
      userCount,
      assistantCount,
      unknownCount,
    };
  }

  /**
   * Decides whether candidate set `next` is strictly better than `current`.
   *
   * Core invariant:
   *  1. A set detecting BOTH user prompts AND assistant responses ALWAYS beats a single-role set
   *     (preventing user-only matches from dropping assistant responses!).
   *  2. Between explicit two-role sets (e.g., `turn-role` vs `author-role` vs `turn-or-message-id`),
   *     prefer higher coverage of known-role turns, breaking ties by tierPriority.
   *  3. A heuristic set (`semantic-section` / `content-anchored`) does NOT override a complete
   *     explicit two-role set merely by fragmenting an assistant turn into multiple `.markdown` blocks.
   */
  private isBetterCandidateSet(next: CandidateSet, current: CandidateSet | null): boolean {
    if (!current) return true;

    const nextHasBoth = next.userCount > 0 && next.assistantCount > 0;
    const currHasBoth = current.userCount > 0 && current.assistantCount > 0;

    if (nextHasBoth !== currHasBoth) {
      return nextHasBoth;
    }

    // If current is already an explicit two-role set and next is heuristic, keep current
    // (any genuinely disjoint turns will be picked up by the hybrid rescue pass).
    if (currHasBoth && current.isExplicitTier && !next.isExplicitTier) {
      return false;
    }
    if (nextHasBoth && next.isExplicitTier && !current.isExplicitTier) {
      return true;
    }

    const nextKnown = next.userCount + next.assistantCount;
    const currKnown = current.userCount + current.assistantCount;
    if (nextKnown !== currKnown) {
      return nextKnown > currKnown;
    }

    if (next.elements.length !== current.elements.length) {
      return next.elements.length > current.elements.length;
    }

    return next.tierPriority > current.tierPriority;
  }

  /**
   * Splits any composite container that accidentally wraps BOTH a user prompt and an assistant
   * response into its separate message nodes, then sorts in exact DOM order.
   */
  private normalizeTurnElements(elements: HTMLElement[]): HTMLElement[] {
    const expanded: HTMLElement[] = [];
    for (const el of elements) {
      expanded.push(...this.splitCompositeTurnIfNeeded(el));
    }

    const deduped: HTMLElement[] = [];
    for (const el of expanded) {
      if (!deduped.includes(el)) {
        deduped.push(el);
      }
    }
    return deduped.sort((a, b) => this.compareDomOrder(a, b));
  }

  private splitCompositeTurnIfNeeded(el: HTMLElement): HTMLElement[] {
    // 1. Check for distinct nested [data-message-author-role] nodes of both roles
    const nestedAuthorNodes = Array.from(
      el.querySelectorAll<HTMLElement>(AUTHOR_ROLE_SELECTOR)
    ).filter((n) => {
      if (n === el) return false;
      const role = this.normalizeRoleToken(n.getAttribute('data-message-author-role'));
      return role !== 'unknown' && !this.isHardExcluded(n) && this.hasMeaningfulContent(n);
    });
    if (nestedAuthorNodes.length >= 2) {
      const inner = this.deduplicateKeepInnermost(nestedAuthorNodes);
      const roles = new Set(inner.map((n) => this.normalizeRoleToken(n.getAttribute('data-message-author-role'))));
      if (roles.has('user') && roles.has('assistant')) {
        return inner.sort((a, b) => this.compareDomOrder(a, b));
      }
    }

    // 2. Check for distinct nested [data-turn] nodes of both roles
    const nestedTurnNodes = Array.from(el.querySelectorAll<HTMLElement>(TURN_ROLE_SELECTOR)).filter(
      (n) => {
        if (n === el) return false;
        const role = this.normalizeRoleToken(n.getAttribute('data-turn'));
        return role !== 'unknown' && !this.isHardExcluded(n) && this.hasMeaningfulContent(n);
      }
    );
    if (nestedTurnNodes.length >= 2) {
      const inner = this.deduplicateKeepOutermost(nestedTurnNodes);
      const roles = new Set(inner.map((n) => this.normalizeRoleToken(n.getAttribute('data-turn'))));
      if (roles.has('user') && roles.has('assistant')) {
        return inner.sort((a, b) => this.compareDomOrder(a, b));
      }
    }

    // 3. Check if a single wrapper contains BOTH a user message block AND an assistant markdown block
    //    (e.g., paired prompt+response turn wrapper without data-message-author-role on assistant)
    const assistantBlocks = this.deduplicateKeepOutermost(
      Array.from(
        el.querySelectorAll<HTMLElement>(
          '[data-testid*="assistant-message" i], [data-message-author-role="assistant" i], [data-turn="assistant" i], .markdown, .prose, .agent-turn'
        )
      ).filter((n) => n !== el && !this.isHardExcluded(n) && this.hasMeaningfulContent(n))
    );

    const userBlocks = this.deduplicateKeepOutermost(
      Array.from(
        el.querySelectorAll<HTMLElement>(
          '[data-testid*="user-message" i], [data-message-author-role="user" i], [data-turn="user" i], .user-message-bubble-color'
        )
      ).filter(
        (n) =>
          n !== el &&
          !this.isHardExcluded(n) &&
          !n.closest('pre, code, .markdown, .prose, .agent-turn') &&
          !assistantBlocks.some((a) => a.contains(n) || n.contains(a)) &&
          this.hasMeaningfulContent(n)
      )
    );

    if (userBlocks.length > 0 && assistantBlocks.length > 0) {
      const allParts = [...userBlocks, ...assistantBlocks];
      const lifted = allParts.map((part) => {
        let curr = part;
        while (curr.parentElement && curr.parentElement !== el) {
          const parent = curr.parentElement;
          const containedCount = allParts.filter((other) => parent.contains(other)).length;
          if (containedCount > 1) break;
          curr = parent;
        }
        return curr;
      });
      return this.deduplicateKeepOutermost(lifted).sort((a, b) => this.compareDomOrder(a, b));
    }

    return [el];
  }

  /**
   * Finds message bodies via stable content classes (.markdown / .prose / .agent-turn for assistant,
   * .whitespace-pre-wrap / .user-message-bubble-color for prompts), filtering out code blocks & prompt
   * composers, then lifts each body to its own non-overlapping turn container.
   */
  private detectByContentAnchors(searchRoot: ParentNode): HTMLElement[] {
    const assistantAnchors = this.queryAllDeep(
      searchRoot,
      ASSISTANT_CONTENT_ANCHOR_SELECTOR
    ).filter(
      (el) =>
        !this.isHeuristicExcluded(el) &&
        !this.containsPromptComposer(el) &&
        !el.closest('[data-message-author-role="user" i], [data-turn="user" i], .user-message-bubble-color') &&
        this.hasMeaningfulContent(el)
    );

    const dedupedAssistant = this.deduplicateKeepOutermost(assistantAnchors);

    const userAnchors = this.queryAllDeep(searchRoot, USER_CONTENT_ANCHOR_SELECTOR).filter(
      (el) => {
        if (this.isHeuristicExcluded(el)) return false;
        if (this.containsPromptComposer(el)) return false;
        // Ignore code blocks or whitespace-pre-wrap spans inside assistant markdown bodies
        if (el.closest('pre, code, .markdown, .prose, .agent-turn')) return false;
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
      while (steps < 6 && current.parentElement && current.parentElement !== searchRoot) {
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
   * Last-resort fallback: Even if OpenAI strips data attributes AND renames .markdown/.whitespace-pre-wrap,
   * each assistant turn still renders an action toolbar (Copy / Good / Bad / Regenerate) and lives
   * as a sibling inside the scrollable conversation list container.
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
        'button[aria-label="Good response" i]',
        'button[aria-label="Bad response" i]',
      ].join(', ')
    ).filter((el) => !this.isHeuristicExcluded(el) && !el.closest('pre, code'));

    if (toolbarTriggers.length === 0) return [];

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

  private isHardExcluded(el: HTMLElement): boolean {
    if (el.closest('nav, [data-chatgpt-chrome]')) return true;
    if (this.isInsidePromptComposer(el)) return true;
    return false;
  }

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

  private deduplicateKeepInnermost(elements: HTMLElement[]): HTMLElement[] {
    return elements.filter(
      (el) => !elements.some((other) => other !== el && el.contains(other))
    );
  }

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

  private extractNonChromeTextLength(el: HTMLElement): number {
    const clone = el.cloneNode(true) as HTMLElement;
    clone
      .querySelectorAll('button, .sr-only, [data-chatgpt-chrome], [role="toolbar"], style, script')
      .forEach((n) => n.remove());
    clone.querySelectorAll('h4, h5, h6').forEach((h) => {
      const txt = (h.textContent ?? '').trim().toLowerCase();
      if (txt === 'you said:' || txt === 'chatgpt said:' || txt === 'assistant said:') {
        h.remove();
      }
    });
    return (clone.textContent ?? '').trim().length;
  }

  private hasMeaningfulContent(el: HTMLElement): boolean {
    if (
      el.querySelector(
        'img, picture, svg[data-diagram], figure svg, canvas, table, pre, .katex, math, [data-chart]'
      )
    ) {
      return true;
    }
    return this.extractNonChromeTextLength(el) > 0;
  }

  private looksLikeMessageTurn(el: HTMLElement): boolean {
    if (
      el.querySelector(
        '.markdown, .prose, .agent-turn, [data-message-content], .whitespace-pre-wrap, .user-message-bubble-color'
      )
    ) {
      return true;
    }
    if (
      el.querySelector(
        '[data-testid*="copy-turn"], [data-testid*="good-response"], [data-testid*="bad-response"], [data-testid*="turn-action"], button[aria-label="Good response" i], button[aria-label="Bad response" i]'
      )
    ) {
      return true;
    }
    const srHeadings = el.querySelectorAll('h4, h5, h6, .sr-only');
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

  private normalizeRoleToken(raw: string | null | undefined): MessageRole {
    const normalized = (raw ?? '').trim().toLowerCase();
    if (normalized === 'user') return 'user';
    if (ASSISTANT_ROLE_VALUES.has(normalized)) return 'assistant';
    return 'unknown';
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
    const selfAuthorRole = this.normalizeRoleToken(el.getAttribute('data-message-author-role'));
    if (selfAuthorRole !== 'unknown') return selfAuthorRole;

    const selfTurnRole = this.normalizeRoleToken(el.getAttribute('data-turn'));
    if (selfTurnRole !== 'unknown') return selfTurnRole;

    // 2. Explicit descendant or ancestor [data-message-author-role] / [data-turn]
    //    (trusted only when unambiguous inside this node / ancestor)
    const descendantAuthorRoles = new Set(
      Array.from(el.querySelectorAll<HTMLElement>('[data-message-author-role]'))
        .map((n) => this.normalizeRoleToken(n.getAttribute('data-message-author-role')))
        .filter((r): r is 'user' | 'assistant' => r !== 'unknown')
    );
    if (descendantAuthorRoles.size === 1) {
      return descendantAuthorRoles.has('assistant') ? 'assistant' : 'user';
    }

    const ancestorAuthorEl = el.closest<HTMLElement>('[data-message-author-role]');
    if (ancestorAuthorEl) {
      const ancestorRole = this.normalizeRoleToken(
        ancestorAuthorEl.getAttribute('data-message-author-role')
      );
      if (ancestorRole !== 'unknown') return ancestorRole;
    }

    const descendantTurnRoles = new Set(
      Array.from(el.querySelectorAll<HTMLElement>('[data-turn]'))
        .map((n) => this.normalizeRoleToken(n.getAttribute('data-turn')))
        .filter((r): r is 'user' | 'assistant' => r !== 'unknown')
    );
    if (descendantTurnRoles.size === 1) {
      return descendantTurnRoles.has('assistant') ? 'assistant' : 'user';
    }

    const ancestorTurnEl = el.closest<HTMLElement>('[data-turn]');
    if (ancestorTurnEl) {
      const ancestorTurnRole = this.normalizeRoleToken(ancestorTurnEl.getAttribute('data-turn'));
      if (ancestorTurnRole !== 'unknown') return ancestorTurnRole;
    }

    // 3. Explicit data-testid & exclusive action-button aria-labels
    //    (never fuzzy Tailwind class substrings like [class*="user-message"]!)
    const hasAssistantMarker =
      el.matches('[data-testid="assistant-message" i], [data-testid*="assistant-message" i]') ||
      Boolean(
        el.querySelector(
          [
            '[data-testid="assistant-message" i]',
            '[data-testid*="assistant-message" i]',
            '[data-testid*="good-response" i]',
            '[data-testid*="bad-response" i]',
            '[data-testid*="regenerate" i]',
            '[data-testid*="model-switcher" i]',
            '[data-testid*="voice-play" i]',
            'button[aria-label="Good response" i]',
            'button[aria-label="Bad response" i]',
            'button[aria-label="Read aloud" i]',
            'button[aria-label="Switch model" i]',
          ].join(', ')
        )
      );
    const hasUserMarker =
      el.matches('[data-testid="user-message" i], [data-testid*="user-message" i]') ||
      Boolean(
        el.querySelector(
          '[data-testid="user-message" i], [data-testid*="user-message" i], button[aria-label="Edit message" i]'
        )
      );

    if (hasAssistantMarker && !hasUserMarker) return 'assistant';
    if (hasUserMarker && !hasAssistantMarker) return 'user';

    // 4. Screen-reader turn headings used by ChatGPT ("You said:" / "ChatGPT said:")
    const srHeadings = Array.from(el.querySelectorAll('h4, h5, h6, .sr-only'));
    for (const h of srHeadings) {
      const text = (h.textContent ?? '').trim().toLowerCase();
      if (text.startsWith('chatgpt said') || text.startsWith('assistant said')) return 'assistant';
      if (text.startsWith('you said')) return 'user';
    }

    // 5. Exclusive structural content signals:
    //    Assistant responses render inside .markdown / .prose / .agent-turn containers.
    //    NOTE: Never match [class*="user-message"] because ChatGPT Tailwind utilities like
    //    `max-w-(--user-message-width)` / `[--user-message-width:70%]` appear on assistant turns too!
    if (
      el.matches('.markdown, .prose, .agent-turn') ||
      Boolean(el.querySelector('.markdown, .prose, .agent-turn'))
    ) {
      return 'assistant';
    }

    if (
      el.matches('.user-message-bubble-color, [data-multiline]') ||
      Boolean(el.querySelector('.user-message-bubble-color, [data-multiline]'))
    ) {
      return 'user';
    }

    // Only treat .whitespace-pre-wrap as a user-prompt signal when NOT inside a code block
    const preWrapNodes = el.matches('.whitespace-pre-wrap')
      ? [el]
      : Array.from(el.querySelectorAll<HTMLElement>('.whitespace-pre-wrap'));
    if (preWrapNodes.some((n) => !n.closest('pre, code, .markdown, .prose'))) {
      return 'user';
    }

    return 'unknown';
  }

  private resolveStableMessageId(el: HTMLElement, index: number): string {
    const testIdSelf = el.getAttribute('data-testid');
    const candidates = [
      el.getAttribute('data-message-id'),
      el.getAttribute('data-turn-id'),
      el.querySelector<HTMLElement>('[data-message-id]')?.getAttribute('data-message-id'),
      el.closest<HTMLElement>('[data-message-id]')?.getAttribute('data-message-id'),
      el.closest<HTMLElement>('[data-turn-id]')?.getAttribute('data-turn-id'),
      testIdSelf && /conversation-turn/i.test(testIdSelf) ? testIdSelf : null,
      el
        .closest<HTMLElement>('[data-testid*="conversation-turn" i]')
        ?.getAttribute('data-testid'),
      el.id || null,
    ];

    for (const candidate of candidates) {
      const trimmed = candidate?.trim();
      if (trimmed) return trimmed;
    }

    return `msg-${String(index + 1).padStart(3, '0')}`;
  }

  public resolveContentRoot(messageEl: HTMLElement, role: MessageRole): HTMLElement {
    if (role === 'assistant') {
      if (messageEl.matches('.markdown, [data-message-content], .prose')) {
        return messageEl;
      }
      const markdownRoots = this.deduplicateKeepOutermost(
        Array.from(
          messageEl.querySelectorAll<HTMLElement>('.markdown, [data-message-content], .prose')
        )
      );
      if (markdownRoots.length === 1) {
        const single = markdownRoots[0];
        const allMediaCount = messageEl.querySelectorAll(
          'img, picture, canvas, svg[data-diagram], figure svg'
        ).length;
        const innerMediaCount = single.querySelectorAll(
          'img, picture, canvas, svg[data-diagram], figure svg'
        ).length;
        const totalTextLen = this.extractNonChromeTextLength(messageEl);
        const innerTextLen = this.extractNonChromeTextLength(single);

        if (
          allMediaCount === innerMediaCount &&
          (totalTextLen === 0 || innerTextLen >= totalTextLen * 0.7)
        ) {
          return single;
        }
      }
    }

    const explicitBodies = this.deduplicateKeepOutermost(
      Array.from(messageEl.querySelectorAll<HTMLElement>('[data-message-content]'))
    );
    if (explicitBodies.length === 1) {
      return explicitBodies[0];
    }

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
    if (tag === 'h4' || tag === 'h5' || tag === 'h6') {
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
