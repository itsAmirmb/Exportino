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
    | 'search-unit'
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

/**
 * 2026 ChatGPT virtualized-turn DOM message units:
 * User units carry `data-chatgpt-search-unit-key="...:user"` / `data-accepted-prompt-id` / `data-user-message-bubble="true"`.
 * Assistant units carry `data-chatgpt-search-unit-key="...:assistant"` / `data-chatgpt-assistant-response` / `data-final-response` / `data-response-body`.
 */
const SEARCH_UNIT_SELECTOR = [
  '[data-chatgpt-search-unit-key]',
  '[data-content-search-unit-key]',
  '[data-chatgpt-assistant-response]',
  '[data-final-response]',
  '[data-accepted-prompt-id]',
  '[data-response-body]',
  '[data-user-message-bubble="true"]',
].join(', ');

const AUTHOR_ROLE_SELECTOR = '[data-message-author-role]';

const TURN_ROLE_SELECTOR = '[data-turn]';

const TURN_CONTAINER_SELECTOR = [
  '[data-testid*="conversation-turn" i]',
  '[data-turn-id]',
  '[data-turn-key]',
  '[data-virtualized-turn]',
  '[data-testid="user-message" i]',
  '[data-testid="assistant-message" i]',
].join(', ');

const ASSISTANT_CONTENT_ANCHOR_SELECTOR = [
  '[data-chatgpt-assistant-response]',
  '[data-final-response]',
  '[data-response-body]',
  '[data-markdown-text-style="assistant-message"]',
  '[data-dil-response]',
  '.markdown',
  '.prose',
  '.agent-turn',
  '[data-message-content]',
].join(', ');

const USER_CONTENT_ANCHOR_SELECTOR = [
  '[data-accepted-prompt-id]',
  '[data-user-message-bubble="true"]',
  '.user-message-bubble-color',
  '.whitespace-pre-wrap',
  '[data-multiline]',
].join(', ');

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
 * Uses a resilient, multi-scope, non-short-circuiting detection pipeline covering all
 * generations of chatgpt.com / chat.openai.com DOMs:
 *  - 2026 virtualized-turn DOM (`data-chatgpt-search-unit-key`, `data-content-search-unit-key`,
 *    `data-chatgpt-assistant-response`, `data-final-response`, `data-response-body`,
 *    `data-accepted-prompt-id`, `data-user-message-bubble`, `data-conversation-role`, `data-dil-response`)
 *  - 2025 turn-role DOM (`data-turn="user|assistant"`, `data-turn-id`, `conversation-turn-*`)
 *  - Legacy message-role DOM (`data-message-author-role="user|assistant"`)
 *  - Semantic `<article>`/`<section>`, content-anchored, and toolbar-sibling fallbacks
 *
 * Never short-circuits on a single-role partial match, splits composite prompt+response
 * turn containers cleanly, and rescues disjoint turns in hybrid conversations.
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
    const urlToParse =
      fallbackUrl ?? (typeof window !== 'undefined' ? window.location.href : '');

    // 1. On live ChatGPT URLs, the URL path (/c/<id>, /g/.../c/<id>, /share/<id>, /project/.../c/<id>)
    // is the authoritative conversation identifier and must take precedence over any lingering DOM attributes.
    const chatPathMatch = urlToParse.match(
      /\/(?:c|g\/[^/]+\/c|share|project\/[^/]+\/c)\/([a-zA-Z0-9_-]+)/
    );
    if (chatPathMatch?.[1]) {
      return `conv-${chatPathMatch[1]}`;
    }

    const isChatGptHost = /^https?:\/\/(chatgpt\.com|chat\.openai\.com)(?:\/|$)/i.test(urlToParse);
    if (isChatGptHost) {
      // On a New Chat / root ChatGPT URL (no /c/<id> in pathname), only trust a visible main-area
      // explicit conversation attribute if actual messages are mounted; otherwise return a dedicated
      // new-chat ID so stale titles or hidden sidebar nodes never hijack the identity.
      let routeKey = 'new-chat';
      try {
        const parsed = new URL(urlToParse);
        const pathSlug = parsed.pathname
          .replace(/^\/+|\/+$/g, '')
          .replace(/[^a-zA-Z0-9_-]+/g, '-')
          .slice(0, 48);
        const tempFlag = parsed.searchParams.get('temporary-chat') === 'true' ? '-temp' : '';
        routeKey = pathSlug ? `${pathSlug}${tempFlag}` : `new-chat${tempFlag}`;
      } catch {
        // fallback to default new-chat
      }
      return `conv-${routeKey}`;
    }

    // 2. Non-ChatGPT hosts (e.g., local test fixtures / embedded demos)
    const explicit = this.queryFirstDeep(
      root,
      '[data-conversation-id], [data-chatgpt-selection-conversation-id], [data-response-annotation-conversation]'
    );
    const explicitId =
      explicit?.getAttribute('data-conversation-id')?.trim() ||
      explicit?.getAttribute('data-chatgpt-selection-conversation-id')?.trim() ||
      explicit?.getAttribute('data-response-annotation-conversation')?.trim();
    if (explicitId) {
      return explicitId;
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
    const isDoc = this.isDocumentNode(root);
    const activeChatId = isDoc ? this.extractActiveChatIdFromDocument(root) : null;

    const explicitCandidates = this.queryAllDeep(
      root,
      '[data-conversation-title], [data-testid="conversation-title"]'
    );
    for (const explicit of explicitCandidates) {
      if (this.isHiddenElement(explicit)) continue;
      if (this.belongsToDifferentConversation(explicit, activeChatId)) continue;
      if (explicit.dataset.conversationTitle?.trim()) {
        return explicit.dataset.conversationTitle.trim();
      }
      if (explicit.textContent?.trim()) {
        return explicit.textContent.trim();
      }
    }

    const activeNavItems = this.queryAllDeep(root, 'nav a[aria-current="page"]');
    for (const activeNavItem of activeNavItems) {
      if (this.isHiddenElement(activeNavItem)) continue;
      if (activeChatId) {
        const href = activeNavItem.getAttribute('href') ?? '';
        const hrefMatch = href.match(
          /\/(?:c|g\/[^/]+\/c|share|project\/[^/]+\/c)\/([a-zA-Z0-9_-]+)/
        );
        if (hrefMatch?.[1] && hrefMatch[1] !== activeChatId) {
          continue;
        }
      }
      const navText = activeNavItem.textContent?.trim();
      if (navText && navText.length >= 2 && navText.toLowerCase() !== 'new chat') {
        return navText;
      }
    }

    if (isDoc && root.title) {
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

  public getConversationUrl(root: ParentNode, fallbackUrl?: string): string | undefined {
    const liveUrl =
      fallbackUrl?.trim() ||
      (typeof window !== 'undefined' && window.location?.href ? window.location.href : '');
    const isLiveChatGptHost = /^https?:\/\/(chatgpt\.com|chat\.openai\.com)(?:\/|$)/i.test(liveUrl);

    // On live ChatGPT SPA tabs, window.location.href (or caller fallbackUrl) is always authoritative;
    // never let a lingering/kept-alive DOM node's [data-conversation-url] hijack the active URL.
    if (isLiveChatGptHost) {
      return liveUrl;
    }

    const explicitEl = this.queryFirstDeep(root, '[data-conversation-url]');
    const explicitUrl = explicitEl?.getAttribute('data-conversation-url')?.trim();
    if (explicitUrl) {
      return explicitUrl;
    }
    if (liveUrl) {
      return liveUrl;
    }
    return undefined;
  }

  public getMessageNodes(root: ParentNode): AdaptedMessageNode[] {
    const isDoc = this.isDocumentNode(root);
    const activeChatId = isDoc ? this.extractActiveChatIdFromDocument(root) : null;
    const rawMainScopes = isDoc
      ? this.queryAllDeep(root, 'main, [role="main"], #thread').filter(
          (el) => !this.isHiddenElement(el) && !el.closest('[inert], [role="dialog"], [role="alertdialog"]')
        )
      : [];

    // Avoid letting a nested #thread double-compete with its enclosing <main>,
    // and exclude scopes explicitly tagged with a different conversation ID.
    const primaryMains = rawMainScopes.filter(
      (el) => el.tagName === 'MAIN' || el.getAttribute('role') === 'main'
    );
    const scopedCandidates = (primaryMains.length > 0 ? primaryMains : rawMainScopes).filter(
      (el) => !this.belongsToDifferentConversation(el, activeChatId)
    );
    const activeMatchedScopes = activeChatId
      ? scopedCandidates.filter((el) => this.matchesConversationId(el, activeChatId))
      : [];
    const candidatePool =
      activeMatchedScopes.length > 0 ? activeMatchedScopes : scopedCandidates;

    // When multiple non-nested visible scopes exist (e.g. SPA kept-alive panes),
    // prefer scopes that actually occupy the visible viewport over zero-size/offscreen panes.
    const mainScopes = this.preferVisibleViewportScopes(candidatePool);

    let bestMatch: {
      candidate: CandidateSet | null;
      scope: DetectionDiagnostics['scope'];
    } = { candidate: null, scope: 'document' };

    for (const scopeEl of mainScopes) {
      const attempt = this.detectWithinScope(scopeEl, activeChatId);
      if (attempt && this.isBetterCandidateSet(attempt, bestMatch.candidate)) {
        bestMatch = { candidate: attempt, scope: 'main' };
      }
    }

    // Only fall back to full-document scanning when no visible main scope yielded any turns.
    // On live ChatGPT pages with a visible <main> holding the prompt composer, an empty <main>
    // means a genuine New Chat / loading route — never widen to document-wide search where
    // kept-alive background conversations could leak in.
    const hasEmptyLiveMainComposer =
      isDoc &&
      this.isLiveChatGptDocument(root) &&
      rawMainScopes.some((el) => this.containsPromptComposer(el));

    if (!bestMatch.candidate && !hasEmptyLiveMainComposer) {
      const fullAttempt = this.detectWithinScope(root, activeChatId);
      if (fullAttempt && this.isBetterCandidateSet(fullAttempt, bestMatch.candidate)) {
        bestMatch = { candidate: fullAttempt, scope: 'document' };
      }
    }

    const candidates = bestMatch.candidate
      ? [...bestMatch.candidate.elements]
          .filter(
            (el) =>
              !this.belongsToDifferentConversation(el, activeChatId) &&
              !this.isHiddenElement(el)
          )
          .sort((a, b) => this.compareDomOrder(a, b))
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
      const baseId = this.resolveStableMessageId(el, index, role);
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
  private detectWithinScope(
    searchRoot: ParentNode,
    activeChatId: string | null = null
  ): CandidateSet | null {
    const sets: CandidateSet[] = [];
    const isAllowedTurn = (el: HTMLElement): boolean =>
      !this.isHardExcluded(el) && !this.belongsToDifferentConversation(el, activeChatId);

    // Tier 0: 2026 ChatGPT explicit search-unit & prompt/assistant-response containers
    const rawSearchUnits = this.queryAllDeep(searchRoot, SEARCH_UNIT_SELECTOR).filter(
      (el) =>
        isAllowedTurn(el) &&
        !this.containsPromptComposer(el) &&
        this.hasMeaningfulContent(el)
    );
    const searchUnitElements = this.normalizeTurnElements(
      this.deduplicateKeepOutermost(rawSearchUnits)
    );
    if (searchUnitElements.length > 0) {
      sets.push(this.buildCandidateSet('search-unit', 7, true, searchUnitElements));
    }

    // Tier 1: ChatGPT [data-turn="user" | "assistant"]
    const rawTurnRoleNodes = this.queryAllDeep(searchRoot, TURN_ROLE_SELECTOR).filter((el) => {
      const val = (el.getAttribute('data-turn') ?? '').trim().toLowerCase();
      if (val !== 'user' && !ASSISTANT_ROLE_VALUES.has(val)) return false;
      return isAllowedTurn(el) && this.hasMeaningfulContent(el);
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
      return isAllowedTurn(el) && this.hasMeaningfulContent(el);
    });
    const authorRoleElements = this.normalizeTurnElements(
      this.deduplicateKeepInnermost(rawAuthorRoleNodes)
    );
    if (authorRoleElements.length > 0) {
      sets.push(this.buildCandidateSet('author-role', 6, true, authorRoleElements));
    }

    // Tier 3: Turn containers ([data-testid*="conversation-turn"], [data-turn-id], [data-turn-key], [data-virtualized-turn])
    const rawTurnContainers = this.queryAllDeep(searchRoot, TURN_CONTAINER_SELECTOR).filter(
      (el) =>
        isAllowedTurn(el) &&
        !this.containsPromptComposer(el) &&
        this.hasMeaningfulContent(el)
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
      if (this.belongsToDifferentConversation(el, activeChatId)) return false;
      if (this.containsPromptComposer(el)) return false;
      return this.looksLikeMessageTurn(el) && this.hasMeaningfulContent(el);
    });
    const structuralElements = this.normalizeTurnElements(
      this.deduplicateKeepOutermost(rawStructural)
    );
    if (structuralElements.length > 0) {
      sets.push(this.buildCandidateSet('semantic-section', 4, false, structuralElements));
    }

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

    // Non-overlapping rescue pass for hybrid threads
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
    return this.buildCandidateSet(
      'hybrid-rescued',
      winner.tierPriority,
      winner.isExplicitTier,
      mergedElements
    );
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

  private isBetterCandidateSet(next: CandidateSet, current: CandidateSet | null): boolean {
    if (!current) return true;

    const nextHasBoth = next.userCount > 0 && next.assistantCount > 0;
    const currHasBoth = current.userCount > 0 && current.assistantCount > 0;

    if (nextHasBoth !== currHasBoth) {
      return nextHasBoth;
    }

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
    // 0. Check for distinct nested 2026 search-unit / prompt + assistant-response nodes
    const nestedSearchUnits = Array.from(
      el.querySelectorAll<HTMLElement>(SEARCH_UNIT_SELECTOR)
    ).filter((n) => n !== el && !this.isHardExcluded(n) && this.hasMeaningfulContent(n));
    if (nestedSearchUnits.length >= 2) {
      const outerUnits = this.deduplicateKeepOutermost(nestedSearchUnits);
      const roles = new Set(outerUnits.map((n) => this.inferRole(n)));
      if (roles.has('user') && roles.has('assistant')) {
        return outerUnits.sort((a, b) => this.compareDomOrder(a, b));
      }
    }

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
      const roles = new Set(
        inner.map((n) => this.normalizeRoleToken(n.getAttribute('data-message-author-role')))
      );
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

    // 3. Check if a single wrapper contains BOTH a user message block AND an assistant block
    const assistantBlocks = this.deduplicateKeepOutermost(
      Array.from(
        el.querySelectorAll<HTMLElement>(
          [
            '[data-chatgpt-assistant-response]',
            '[data-final-response]',
            '[data-response-body]',
            '[data-markdown-text-style="assistant-message"]',
            '[data-dil-response]',
            '[data-testid*="assistant-message" i]',
            '[data-message-author-role="assistant" i]',
            '[data-turn="assistant" i]',
            '.markdown',
            '.prose',
            '.agent-turn',
          ].join(', ')
        )
      ).filter((n) => n !== el && !this.isHardExcluded(n) && this.hasMeaningfulContent(n))
    );

    const userBlocks = this.deduplicateKeepOutermost(
      Array.from(
        el.querySelectorAll<HTMLElement>(
          [
            '[data-accepted-prompt-id]',
            '[data-user-message-bubble="true"]',
            '[data-testid*="user-message" i]',
            '[data-message-author-role="user" i]',
            '[data-turn="user" i]',
            '.user-message-bubble-color',
          ].join(', ')
        )
      ).filter(
        (n) =>
          n !== el &&
          !this.isHardExcluded(n) &&
          !n.closest(
            'pre, code, .markdown, .prose, .agent-turn, [data-chatgpt-assistant-response], [data-response-body]'
          ) &&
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

  private detectByContentAnchors(searchRoot: ParentNode): HTMLElement[] {
    const assistantAnchors = this.queryAllDeep(
      searchRoot,
      ASSISTANT_CONTENT_ANCHOR_SELECTOR
    ).filter(
      (el) =>
        !this.isHeuristicExcluded(el) &&
        !this.containsPromptComposer(el) &&
        !el.closest(
          '[data-message-author-role="user" i], [data-turn="user" i], [data-user-message-bubble="true"], [data-accepted-prompt-id], .user-message-bubble-color'
        ) &&
        this.hasMeaningfulContent(el)
    );

    const dedupedAssistant = this.deduplicateKeepOutermost(assistantAnchors);

    const userAnchors = this.queryAllDeep(searchRoot, USER_CONTENT_ANCHOR_SELECTOR).filter(
      (el) => {
        if (this.isHeuristicExcluded(el)) return false;
        if (this.containsPromptComposer(el)) return false;
        if (
          el.closest(
            'pre, code, .markdown, .prose, .agent-turn, [data-chatgpt-assistant-response], [data-response-body], [data-dil-response]'
          )
        ) {
          return false;
        }
        if (dedupedAssistant.some((a) => a.contains(el) || el.contains(a))) return false;
        return this.hasMeaningfulContent(el);
      }
    );

    const dedupedUser = this.deduplicateKeepOutermost(userAnchors);
    const allAnchors = [...dedupedAssistant, ...dedupedUser];
    if (allAnchors.length === 0) return [];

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

  private detectByTurnToolbars(searchRoot: ParentNode): HTMLElement[] {
    const toolbarTriggers = this.queryAllDeep(
      searchRoot,
      [
        '[data-testid*="copy-turn"]',
        '[data-testid*="good-response"]',
        '[data-testid*="bad-response"]',
        '[data-testid*="turn-action"]',
        '.turn-action-controls',
        'button[aria-label="Copy" i]',
        'button[aria-label="Good response" i]',
        'button[aria-label="Bad response" i]',
        'button[aria-label="Feedback" i]',
        'button[aria-label="Read aloud" i]',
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
    let current: HTMLElement | null = el;
    let depth = 0;
    const canCompute =
      typeof window !== 'undefined' && typeof window.getComputedStyle === 'function';

    // Walk up the ancestor chain so React kept-alive / inactive SPA wrappers hidden via
    // display: none, visibility: hidden, content-visibility: hidden, [hidden], [aria-hidden],
    // or [inert] are caught even when the child <main> or turn element looks visible on its own.
    // Note: intentionally allow `content-visibility: auto` (used for off-screen active turns).
    while (current && depth < 40) {
      if (
        current.hidden ||
        current.getAttribute('aria-hidden') === 'true' ||
        current.hasAttribute('inert')
      ) {
        return true;
      }
      if (canCompute) {
        try {
          const style = window.getComputedStyle(current);
          if (
            style.display === 'none' ||
            style.visibility === 'hidden' ||
            style.getPropertyValue('content-visibility') === 'hidden'
          ) {
            return true;
          }
        } catch {
          // Ignore detached elements
        }
      }
      current = current.parentElement;
      depth += 1;
    }
    return false;
  }

  private isLiveChatGptDocument(root: ParentNode): boolean {
    const docUrl =
      (this.isDocumentNode(root) ? root.location?.href : '') ||
      (typeof window !== 'undefined' ? window.location?.href : '');
    return /^https?:\/\/(chatgpt\.com|chat\.openai\.com)(?:\/|$)/i.test(docUrl);
  }

  private matchesConversationId(el: HTMLElement, activeChatId: string): boolean {
    const normalizedActive = activeChatId.replace(/^conv-/, '');
    const selfId = this.extractElementConversationId(el);
    if (selfId && selfId.replace(/^conv-/, '') === normalizedActive) {
      return true;
    }
    const descendant = el.querySelector<HTMLElement>(
      '[data-conversation-id], [data-chatgpt-selection-conversation-id], [data-response-annotation-conversation]'
    );
    if (descendant) {
      const descId = this.extractElementConversationId(descendant);
      if (descId && descId.replace(/^conv-/, '') === normalizedActive) {
        return true;
      }
    }
    return false;
  }

  private preferVisibleViewportScopes(scopes: HTMLElement[]): HTMLElement[] {
    if (scopes.length <= 1) return scopes;
    if (typeof window === 'undefined') return scopes;

    const vw = window.innerWidth || 0;
    const vh = window.innerHeight || 0;
    if (vw <= 0 || vh <= 0) return scopes;

    const onScreen = scopes.filter((el) => {
      try {
        const rect = el.getBoundingClientRect();
        if (rect.width < 80 || rect.height < 80) return false;
        const intersectsX = rect.right > 0 && rect.left < vw;
        const intersectsY = rect.bottom > 0 && rect.top < vh;
        return intersectsX && intersectsY;
      } catch {
        return true;
      }
    });

    return onScreen.length > 0 ? onScreen : scopes;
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

  private extractActiveChatIdFromDocument(root: ParentNode): string | null {
    const docUrl =
      (this.isDocumentNode(root) ? root.location?.href : '') ||
      (typeof window !== 'undefined' ? window.location?.href : '');
    if (!docUrl) return null;
    const match = docUrl.match(
      /\/(?:c|g\/[^/]+\/c|share|project\/[^/]+\/c)\/([a-zA-Z0-9_-]+)/
    );
    return match?.[1]?.trim() || null;
  }

  private extractElementConversationId(el: HTMLElement): string | null {
    const attrSelector =
      '[data-conversation-id], [data-chatgpt-selection-conversation-id], [data-response-annotation-conversation]';
    const holder = el.matches(attrSelector) ? el : el.closest<HTMLElement>(attrSelector);
    if (!holder) return null;
    const raw =
      holder.getAttribute('data-conversation-id')?.trim() ||
      holder.getAttribute('data-chatgpt-selection-conversation-id')?.trim() ||
      holder.getAttribute('data-response-annotation-conversation')?.trim();
    return raw || null;
  }

  private belongsToDifferentConversation(
    el: HTMLElement,
    activeChatId: string | null
  ): boolean {
    if (!activeChatId) return false;
    const elConvId = this.extractElementConversationId(el);
    if (!elConvId) return false;
    const normalizedEl = elConvId.replace(/^conv-/, '');
    const normalizedActive = activeChatId.replace(/^conv-/, '');
    return normalizedEl !== normalizedActive;
  }

  private isHardExcluded(el: HTMLElement): boolean {
    if (
      el.closest(
        'nav, aside, [role="dialog"], [role="alertdialog"], [role="complementary"], [hidden], [aria-hidden="true"], [inert], [data-chatgpt-chrome], [data-markdown-copy="exclude"]'
      )
    ) {
      return true;
    }
    if (this.isHiddenElement(el)) return true;
    if (this.isInsidePromptComposer(el)) return true;
    return false;
  }

  private isHeuristicExcluded(el: HTMLElement): boolean {
    if (
      el.closest(
        'nav, aside, header, footer, [role="dialog"], [role="alertdialog"], [role="complementary"], [hidden], [aria-hidden="true"], [inert], [data-chatgpt-chrome], [data-markdown-copy="exclude"], [data-testid*="sidebar" i], [data-testid*="history" i]'
      )
    ) {
      return true;
    }
    if (this.isHiddenElement(el)) return true;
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
      .querySelectorAll(
        'button, .sr-only, [data-chatgpt-chrome], [data-markdown-copy="exclude"], .turn-action-controls, [hidden], [role="toolbar"], [role="separator"], style, script'
      )
      .forEach((n) => n.remove());
    clone.querySelectorAll('h4, h5, h6').forEach((h) => {
      if (h.hasAttribute('data-conversation-role')) {
        h.remove();
        return;
      }
      const txt = (h.textContent ?? '').trim().toLowerCase();
      if (
        txt.startsWith('you said:') ||
        txt.startsWith('chatgpt said:') ||
        txt.startsWith('assistant said:')
      ) {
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
        [
          '[data-chatgpt-assistant-response]',
          '[data-final-response]',
          '[data-response-body]',
          '[data-markdown-text-style="assistant-message"]',
          '[data-dil-response]',
          '[data-accepted-prompt-id]',
          '[data-user-message-bubble="true"]',
          '[data-conversation-role]',
          '.markdown',
          '.prose',
          '.agent-turn',
          '[data-message-content]',
          '.whitespace-pre-wrap',
          '.user-message-bubble-color',
        ].join(', ')
      )
    ) {
      return true;
    }
    if (
      el.querySelector(
        '[data-testid*="copy-turn"], [data-testid*="good-response"], [data-testid*="bad-response"], [data-testid*="turn-action"], .turn-action-controls, button[aria-label="Good response" i], button[aria-label="Bad response" i], button[aria-label="Feedback" i], button[aria-label="Read aloud" i]'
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

  private roleFromSearchUnitKey(raw: string | null | undefined): MessageRole {
    if (!raw) return 'unknown';
    const trimmed = raw.trim().toLowerCase();
    if (trimmed.endsWith(':user')) return 'user';
    if (trimmed.endsWith(':assistant') || trimmed.endsWith(':model')) return 'assistant';
    return 'unknown';
  }

  public getTurnNumber(el: HTMLElement): number | null {
    // 1. Prefer explicit conversation-turn-N testid on element or its enclosing turn wrapper
    const selfTestId = el.getAttribute('data-testid');
    const ancestorTestId = el
      .closest<HTMLElement>('[data-testid*="conversation-turn" i]')
      ?.getAttribute('data-testid');
    const testId =
      (selfTestId && /conversation-turn-\d+/i.test(selfTestId) ? selfTestId : null) ??
      ancestorTestId ??
      el.querySelector<HTMLElement>('[data-testid*="conversation-turn" i]')?.getAttribute('data-testid');

    if (testId) {
      const match = testId.match(/conversation-turn-(\d+)/i);
      if (match) {
        const parsed = parseInt(match[1], 10);
        if (!Number.isNaN(parsed)) return parsed;
      }
    }

    // 2. Check explicit turn-level index attributes on element or turn-shell ancestors only
    //    (never read arbitrary inner list-item `data-index` or `aria-posinset`)
    const turnAttrHolder =
      el.hasAttribute('data-turn-index') ||
      el.hasAttribute('data-virtualized-index') ||
      ((el.hasAttribute('data-virtualized-turn') || el.hasAttribute('data-turn-key')) &&
        el.hasAttribute('data-index'))
        ? el
        : el.closest<HTMLElement>(
            '[data-turn-index], [data-virtualized-index], [data-virtualized-turn][data-index], [data-turn-key][data-index]'
          );

    if (turnAttrHolder) {
      const rawIdx =
        turnAttrHolder.getAttribute('data-turn-index') ??
        turnAttrHolder.getAttribute('data-virtualized-index') ??
        turnAttrHolder.getAttribute('data-index');
      if (rawIdx !== null && /^\d+$/.test(rawIdx.trim())) {
        const parsed = parseInt(rawIdx.trim(), 10);
        if (!Number.isNaN(parsed)) return parsed;
      }
    }

    return null;
  }

  public inferRole(el: HTMLElement): MessageRole {
    // 1. Element's own explicit attributes first (highest precision)
    const selfAuthorRole = this.normalizeRoleToken(el.getAttribute('data-message-author-role'));
    if (selfAuthorRole !== 'unknown') return selfAuthorRole;

    const selfTurnRole = this.normalizeRoleToken(el.getAttribute('data-turn'));
    if (selfTurnRole !== 'unknown') return selfTurnRole;

    const selfUnitRole =
      this.roleFromSearchUnitKey(el.getAttribute('data-chatgpt-search-unit-key')) !== 'unknown'
        ? this.roleFromSearchUnitKey(el.getAttribute('data-chatgpt-search-unit-key'))
        : this.roleFromSearchUnitKey(el.getAttribute('data-content-search-unit-key'));
    if (selfUnitRole !== 'unknown') return selfUnitRole;

    const selfConvRole = this.normalizeRoleToken(el.getAttribute('data-conversation-role'));
    if (selfConvRole !== 'unknown') return selfConvRole;

    // 2. Explicit 2026 prompt / assistant attributes on element itself
    if (
      el.hasAttribute('data-chatgpt-assistant-response') ||
      el.hasAttribute('data-final-response') ||
      el.hasAttribute('data-response-body') ||
      el.hasAttribute('data-dil-response') ||
      el.getAttribute('data-markdown-text-style') === 'assistant-message'
    ) {
      return 'assistant';
    }
    if (
      el.hasAttribute('data-accepted-prompt-id') ||
      el.getAttribute('data-user-message-bubble') === 'true'
    ) {
      return 'user';
    }

    // 3. Unambiguous explicit descendant role markers
    const descendantRoles = new Set<'user' | 'assistant'>();
    const recordRole = (r: MessageRole) => {
      if (r === 'user' || r === 'assistant') descendantRoles.add(r);
    };

    for (const n of el.querySelectorAll<HTMLElement>(
      '[data-message-author-role], [data-turn], [data-conversation-role], [data-chatgpt-search-unit-key], [data-content-search-unit-key], [data-chatgpt-assistant-response], [data-final-response], [data-response-body], [data-dil-response], [data-markdown-text-style="assistant-message"], [data-accepted-prompt-id], [data-user-message-bubble="true"]'
    )) {
      recordRole(this.normalizeRoleToken(n.getAttribute('data-message-author-role')));
      recordRole(this.normalizeRoleToken(n.getAttribute('data-turn')));
      recordRole(this.normalizeRoleToken(n.getAttribute('data-conversation-role')));
      recordRole(this.roleFromSearchUnitKey(n.getAttribute('data-chatgpt-search-unit-key')));
      recordRole(this.roleFromSearchUnitKey(n.getAttribute('data-content-search-unit-key')));
      if (
        n.hasAttribute('data-chatgpt-assistant-response') ||
        n.hasAttribute('data-final-response') ||
        n.hasAttribute('data-response-body') ||
        n.hasAttribute('data-dil-response') ||
        n.getAttribute('data-markdown-text-style') === 'assistant-message'
      ) {
        descendantRoles.add('assistant');
      }
      if (
        n.hasAttribute('data-accepted-prompt-id') ||
        n.getAttribute('data-user-message-bubble') === 'true'
      ) {
        descendantRoles.add('user');
      }
    }
    if (descendantRoles.size === 1) {
      return descendantRoles.has('assistant') ? 'assistant' : 'user';
    }

    // 4. Ancestor explicit role attributes
    const ancestorUnitEl = el.closest<HTMLElement>(
      '[data-chatgpt-search-unit-key], [data-content-search-unit-key]'
    );
    if (ancestorUnitEl) {
      const r =
        this.roleFromSearchUnitKey(ancestorUnitEl.getAttribute('data-chatgpt-search-unit-key')) !==
        'unknown'
          ? this.roleFromSearchUnitKey(ancestorUnitEl.getAttribute('data-chatgpt-search-unit-key'))
          : this.roleFromSearchUnitKey(ancestorUnitEl.getAttribute('data-content-search-unit-key'));
      if (r !== 'unknown') return r;
    }

    if (el.closest('[data-chatgpt-assistant-response], [data-final-response], [data-response-body], [data-dil-response]')) {
      return 'assistant';
    }
    if (el.closest('[data-accepted-prompt-id], [data-user-message-bubble="true"]')) {
      return 'user';
    }

    const ancestorAuthorEl = el.closest<HTMLElement>('[data-message-author-role]');
    if (ancestorAuthorEl) {
      const ancestorRole = this.normalizeRoleToken(
        ancestorAuthorEl.getAttribute('data-message-author-role')
      );
      if (ancestorRole !== 'unknown') return ancestorRole;
    }

    const ancestorTurnEl = el.closest<HTMLElement>('[data-turn]');
    if (ancestorTurnEl) {
      const ancestorTurnRole = this.normalizeRoleToken(ancestorTurnEl.getAttribute('data-turn'));
      if (ancestorTurnRole !== 'unknown') return ancestorTurnRole;
    }

    // 5. Explicit data-testid & exclusive action-button aria-labels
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
            'button[aria-label="Feedback" i]',
            'button[aria-label="Read aloud" i]',
            'button[aria-label="Switch model" i]',
          ].join(', ')
        )
      );
    const hasUserMarker =
      el.matches('[data-testid="user-message" i], [data-testid*="user-message" i]') ||
      Boolean(
        el.querySelector(
          '[data-testid="user-message" i], [data-testid*="user-message" i], button[aria-label="Edit message" i], button[aria-label="Share prompt" i]'
        )
      );

    if (hasAssistantMarker && !hasUserMarker) return 'assistant';
    if (hasUserMarker && !hasAssistantMarker) return 'user';

    // 6. Screen-reader turn headings used by ChatGPT ("You said:" / "ChatGPT said:")
    const srHeadings = Array.from(el.querySelectorAll('h4, h5, h6, .sr-only'));
    for (const h of srHeadings) {
      const text = (h.textContent ?? '').trim().toLowerCase();
      if (text.startsWith('chatgpt said') || text.startsWith('assistant said')) return 'assistant';
      if (text.startsWith('you said')) return 'user';
    }

    // 7. Exclusive structural content signals:
    //    NOTE: Never match [class*="user-message"] because ChatGPT Tailwind utilities like
    //    `max-w-(--user-message-width)` appear on assistant turns too!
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

    const preWrapNodes = el.matches('.whitespace-pre-wrap')
      ? [el]
      : Array.from(el.querySelectorAll<HTMLElement>('.whitespace-pre-wrap'));
    if (preWrapNodes.some((n) => !n.closest('pre, code, .markdown, .prose'))) {
      return 'user';
    }

    return 'unknown';
  }

  private firstToken(raw: string | null | undefined): string | null {
    if (!raw) return null;
    const token = raw.trim().split(/\s+/)[0];
    return token || null;
  }

  private computeContentFingerprint(el: HTMLElement, role: MessageRole): string {
    const clone = el.cloneNode(true) as HTMLElement;
    clone
      .querySelectorAll(
        'button, .sr-only, [data-chatgpt-chrome], [data-markdown-copy="exclude"], .turn-action-controls, [hidden], [role="toolbar"], style, script'
      )
      .forEach((n) => n.remove());

    const normalizedText = (clone.textContent ?? '').replace(/\s+/g, ' ').trim();
    const head = normalizedText.slice(0, 180);
    const tail = normalizedText.length > 180 ? normalizedText.slice(-80) : '';
    const mediaSig = [
      el.querySelectorAll('img').length,
      el.querySelectorAll('pre').length,
      el.querySelectorAll('table').length,
      el.querySelectorAll('svg, canvas').length,
    ].join('.');
    const payload = `${role}|${normalizedText.length}|${mediaSig}|${head}|${tail}`;

    // Deterministic dual 32-bit FNV-1a hash (64 bits total) — collision-free across virtualized scroll windows
    let h1 = 0x811c9dc5;
    let h2 = 0x01000193;
    for (let i = 0; i < payload.length; i++) {
      const ch = payload.charCodeAt(i);
      h1 ^= ch;
      h1 = Math.imul(h1, 0x01000193);
      h2 ^= ch + ((i * 31) & 0xff);
      h2 = Math.imul(h2, 0x85ebca6b);
    }
    const hex1 = (h1 >>> 0).toString(16).padStart(8, '0');
    const hex2 = (h2 >>> 0).toString(16).padStart(8, '0');
    return `msg-fp-${role}-${hex1}${hex2}`;
  }

  private resolveStableMessageId(el: HTMLElement, index: number, role: MessageRole): string {
    const testIdSelf = el.getAttribute('data-testid');
    const turnKeySelf = el.getAttribute('data-turn-key');
    const directCandidates = [
      el.getAttribute('data-message-id'),
      el.getAttribute('data-accepted-prompt-id'),
      el.getAttribute('data-response-body'),
      el.getAttribute('data-chatgpt-selection-message-id'),
      el.getAttribute('data-dil-message-id'),
      el.getAttribute('data-dil-source-message-id'),
      el.querySelector<HTMLElement>('[data-response-body]')?.getAttribute('data-response-body'),
      el
        .querySelector<HTMLElement>('[data-chatgpt-selection-message-id]')
        ?.getAttribute('data-chatgpt-selection-message-id'),
      el.querySelector<HTMLElement>('[data-dil-message-id]')?.getAttribute('data-dil-message-id'),
      this.firstToken(el.getAttribute('data-chatgpt-search-message-ids')),
      el.getAttribute('data-chatgpt-search-unit-key'),
      el.getAttribute('data-content-search-unit-key'),
      el.getAttribute('data-turn-id'),
      turnKeySelf && turnKeySelf !== 'true' ? turnKeySelf : null,
      el.querySelector<HTMLElement>('[data-message-id]')?.getAttribute('data-message-id'),
      testIdSelf && /conversation-turn/i.test(testIdSelf) ? testIdSelf : null,
      el.id || null,
    ];

    for (const candidate of directCandidates) {
      const trimmed = candidate?.trim();
      if (trimmed) return trimmed;
    }

    // Ancestor-derived turn IDs: when a composite turn container is split into separate
    // prompt + response nodes, scope by role so partial viewport mounting never swaps IDs.
    const ancestorCandidates: Array<{ holder: HTMLElement | null; value: string | null }> = [
      {
        holder: el.closest<HTMLElement>('[data-message-id]'),
        value: el.closest<HTMLElement>('[data-message-id]')?.getAttribute('data-message-id') ?? null,
      },
      {
        holder: el.closest<HTMLElement>('[data-turn-id]'),
        value: el.closest<HTMLElement>('[data-turn-id]')?.getAttribute('data-turn-id') ?? null,
      },
      {
        holder: el.closest<HTMLElement>('[data-turn-key]'),
        value: el.closest<HTMLElement>('[data-turn-key]')?.getAttribute('data-turn-key') ?? null,
      },
      {
        holder: el.closest<HTMLElement>('[data-testid*="conversation-turn" i]'),
        value:
          el
            .closest<HTMLElement>('[data-testid*="conversation-turn" i]')
            ?.getAttribute('data-testid') ?? null,
      },
    ];

    for (const entry of ancestorCandidates) {
      const trimmed = entry.value?.trim();
      if (!trimmed || trimmed === 'true') continue;
      if (entry.holder && entry.holder !== el && role !== 'unknown') {
        return `${trimmed}:${role}`;
      }
      return trimmed;
    }

    // Fallback: content-stable fingerprint instead of viewport-window positional msg-001
    const fp = this.computeContentFingerprint(el, role);
    return fp || `msg-${String(index + 1).padStart(3, '0')}`;
  }

  public resolveContentRoot(messageEl: HTMLElement, role: MessageRole): HTMLElement {
    if (role === 'assistant') {
      const assistantBodySelector =
        '[data-response-body], [data-markdown-text-style="assistant-message"], [data-dil-response], .markdown, [data-message-content], .prose';
      if (messageEl.matches(assistantBodySelector)) {
        return messageEl;
      }
      const bodyRoots = this.deduplicateKeepOutermost(
        Array.from(messageEl.querySelectorAll<HTMLElement>(assistantBodySelector))
      );
      if (bodyRoots.length === 1) {
        const single = bodyRoots[0];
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

    if (role === 'user') {
      const bubble = messageEl.querySelector<HTMLElement>('[data-user-message-bubble="true"]');
      if (bubble) {
        const allMediaCount = messageEl.querySelectorAll('img, picture, canvas').length;
        const innerMediaCount = bubble.querySelectorAll('img, picture, canvas').length;
        if (allMediaCount === innerMediaCount) {
          return bubble;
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
    if (
      el.hasAttribute('data-chatgpt-chrome') ||
      el.hasAttribute('hidden') ||
      el.getAttribute('data-markdown-copy') === 'exclude'
    ) {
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
    const role = el.getAttribute('role');
    if (role === 'toolbar' || role === 'status') {
      return true;
    }
    if (
      role === 'separator' &&
      (el.getAttribute('data-d-component') ?? '').toLowerCase() !== 'divider' &&
      Boolean(el.closest('[role="toolbar"], [role="menu"], [role="menubar"], nav, footer'))
    ) {
      return true;
    }
    if (
      el.classList.contains('sr-only') ||
      el.classList.contains('chatgpt-toolbar') ||
      el.classList.contains('turn-action-controls') ||
      el.classList.contains('copy-code-btn')
    ) {
      return true;
    }
    // Strip ChatGPT's hidden/accessible turn speaker labels ("You said:" / "ChatGPT said:")
    if (tag === 'h4' || tag === 'h5' || tag === 'h6') {
      if (el.hasAttribute('data-conversation-role')) {
        return true;
      }
      const label = (el.textContent ?? '').trim().toLowerCase();
      if (
        label.startsWith('you said:') ||
        label.startsWith('chatgpt said:') ||
        label.startsWith('assistant said:')
      ) {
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
