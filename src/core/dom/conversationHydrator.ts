import type { DetectedMessageSummary, MessageRole } from '../model/documentModel';
import { ChatGptDomAdapter, type AdaptedMessageNode } from './domAdapter';
import { MessageDetector } from './messageDetector';

export interface CachedTurnRecord {
  id: string;
  role: MessageRole;
  turnNumber: number | null;
  verticalOffset: number | null;
  firstSeenOrder: number;
  summary: DetectedMessageSummary;
  liveElement: HTMLElement;
  snapshotElement: HTMLElement;
}

export interface HydrationSweepOptions {
  stepDelayMs?: number;
  maxSteps?: number;
  force?: boolean;
}

export interface HarvestOptions {
  excludeElements?: WeakSet<HTMLElement>;
  excludeIds?: Set<string>;
}

/**
 * Manages conversation-scoped DOM snapshots and non-destructive scroll-hydration sweeps
 * to handle ChatGPT's virtualized / progressively loaded long conversations without
 * losing earlier or off-screen prompt/response exchanges.
 */
export class ConversationHydrator {
  private activeConversationKey: string | null = null;
  private cache = new Map<string, CachedTurnRecord>();
  private seenCounter = 0;
  private hydratedConversationKeys = new Set<string>();
  private inFlightSweep: Promise<DetectedMessageSummary[]> | null = null;
  private sweepGeneration = 0;

  constructor(
    private adapter: ChatGptDomAdapter = new ChatGptDomAdapter(),
    private detector: MessageDetector = new MessageDetector(adapter)
  ) {}

  public resetIfConversationChanged(conversationKey: string): boolean {
    if (this.activeConversationKey !== conversationKey) {
      this.activeConversationKey = conversationKey;
      this.cache.clear();
      this.seenCounter = 0;
      this.sweepGeneration += 1;
      this.inFlightSweep = null;
      return true;
    }
    return false;
  }

  public clearCache(): void {
    this.cache.clear();
    this.seenCounter = 0;
    this.hydratedConversationKeys.clear();
    this.sweepGeneration += 1;
    this.inFlightSweep = null;
  }

  /**
   * Scans currently mounted DOM nodes, merges them into the per-conversation cache
   * (preserving off-screen turns previously captured), and returns all known messages
   * in canonical chronological order.
   */
  public harvestCurrentDom(
    root: ParentNode,
    conversationKey: string,
    options: HarvestOptions = {}
  ): DetectedMessageSummary[] {
    this.resetIfConversationChanged(conversationKey);

    const rawAdapted = this.adapter.getMessageNodes(root);
    const adapted =
      options.excludeElements || options.excludeIds
        ? rawAdapted.filter((node) => {
            if (options.excludeElements?.has(node.element)) return false;
            if (options.excludeIds?.has(node.id)) return false;
            return true;
          })
        : rawAdapted;

    // If the live DOM has 0 messages and no unmounted virtualized turn shells, the page is
    // genuinely empty (e.g., user opened a New Chat on the same '/' route) — clear any stale cache!
    if (adapted.length === 0) {
      const hasTurnPlaceholders = Boolean(
        root.querySelector(
          '[data-virtualized-turn], [data-turn-key], [data-testid*="conversation-turn" i]'
        )
      );
      if (!hasTurnPlaceholders && this.cache.size > 0) {
        this.cache.clear();
        this.seenCounter = 0;
        this.hydratedConversationKeys.delete(conversationKey);
      }
      return this.getOrderedSummaries();
    }

    const summaries = this.detector.summarizeAdaptedNodes(adapted);
    const scrollContainer = this.findScrollContainer(root, adapted[0]?.element ?? null);
    const isLikelyVirtualized = this.isLikelyVirtualizedThread(root, scrollContainer, adapted.length);

    // When the conversation is short / non-virtualized (e.g. a brand-new chat or small thread),
    // any previously cached record whose live DOM element is now detached cannot be a recycled
    // off-screen turn — it belongs to a replaced/cleared conversation and must be pruned.
    if (!isLikelyVirtualized && this.cache.size > 0) {
      const mountedIds = new Set(adapted.map((n) => n.id));
      const mountedElements = new Set(adapted.map((n) => n.element));
      for (const [cachedId, cachedRec] of this.cache.entries()) {
        if (!cachedRec.liveElement.isConnected && !mountedIds.has(cachedId) && !mountedElements.has(cachedRec.liveElement)) {
          this.cache.delete(cachedId);
        }
      }
    }

    const containerRectTop =
      scrollContainer &&
      scrollContainer !== document.documentElement &&
      scrollContainer !== document.body
        ? scrollContainer.getBoundingClientRect().top
        : 0;
    const containerScrollTop = scrollContainer ? scrollContainer.scrollTop : 0;

    for (let i = 0; i < adapted.length; i++) {
      const node = adapted[i];
      const summary = summaries[i];
      const turnNumber = this.adapter.getTurnNumber(node.element);

      let verticalOffset: number | null = null;
      try {
        const rect = node.element.getBoundingClientRect();
        if (rect.height > 0 || rect.top !== 0) {
          verticalOffset = Math.round(rect.top - containerRectTop + containerScrollTop);
        }
      } catch {
        // Ignore detached/non-layout elements
      }

      let existing = this.cache.get(node.id);
      if (!existing) {
        for (const [cachedId, cachedRec] of this.cache.entries()) {
          if (cachedRec.liveElement === node.element) {
            existing = cachedRec;
            if (cachedId !== node.id) {
              this.cache.delete(cachedId);
            }
            break;
          }
        }
      }
      const cloned = node.element.cloneNode(true) as HTMLElement;

      if (!existing) {
        this.seenCounter += 1;
        this.cache.set(node.id, {
          id: node.id,
          role: node.role,
          turnNumber,
          verticalOffset,
          firstSeenOrder: this.seenCounter,
          summary,
          liveElement: node.element,
          snapshotElement: cloned,
        });
      } else {
        const nextRole: MessageRole = node.role !== 'unknown' ? node.role : existing.role;
        const shouldRefreshSnapshot =
          summary.wordCount >= existing.summary.wordCount ||
          summary.features.images >= existing.summary.features.images ||
          node.element.isConnected;

        this.cache.set(node.id, {
          ...existing,
          id: node.id,
          role: nextRole,
          turnNumber: turnNumber ?? existing.turnNumber,
          verticalOffset: verticalOffset ?? existing.verticalOffset,
          summary: shouldRefreshSnapshot
            ? { ...summary, id: node.id, role: nextRole }
            : { ...existing.summary, id: node.id, role: nextRole },
          liveElement: node.element.isConnected ? node.element : existing.liveElement,
          snapshotElement: shouldRefreshSnapshot ? cloned : existing.snapshotElement,
        });
      }
    }

    return this.getOrderedSummaries();
  }

  private isLikelyVirtualizedThread(
    root: ParentNode,
    scrollContainer: HTMLElement | null,
    mountedCount: number
  ): boolean {
    if (scrollContainer && scrollContainer.scrollHeight > scrollContainer.clientHeight + 120) {
      return true;
    }
    const totalShells = root.querySelectorAll(
      '[data-virtualized-turn], [data-turn-key], [data-testid*="conversation-turn" i]'
    ).length;
    if (totalShells > mountedCount) {
      return true;
    }
    return false;
  }

  public getOrderedSummaries(): DetectedMessageSummary[] {
    return this.getOrderedRecords().map((record, idx) => ({
      ...record.summary,
      index: idx,
      role: record.role,
    }));
  }

  /**
   * Builds canonical AdaptedMessageNode instances preferring live connected DOM elements
   * and seamlessly falling back to cloned DOM snapshots if ChatGPT's virtualizer recycled
   * off-screen turns.
   */
  public resolveAdaptedNodes(root: ParentNode, conversationKey: string): AdaptedMessageNode[] {
    this.harvestCurrentDom(root, conversationKey);
    return this.getOrderedRecords().map((record, idx) => {
      const element = record.liveElement.isConnected
        ? record.liveElement
        : record.snapshotElement;
      const contentRoot = this.adapter.resolveContentRoot(element, record.role);
      return {
        id: record.id,
        index: idx,
        role: record.role,
        element,
        contentRoot,
      };
    });
  }

  public hasAllMessageIds(messageIds: string[]): boolean {
    return messageIds.every((id) => this.cache.has(id));
  }

  public hasBeenHydrated(conversationKey: string): boolean {
    return this.hydratedConversationKeys.has(conversationKey);
  }

  /**
   * Detects whether the active ChatGPT thread likely has unmounted or unhydrated turns
   * outside the current viewport (e.g., long conversation scrolled to the bottom, numbered
   * turn gap where first visible turn > 2, or empty virtualized turn placeholders).
   */
  public needsHydrationSweep(root: ParentNode, conversationKey: string): boolean {
    if (this.hydratedConversationKeys.has(conversationKey)) {
      return false;
    }

    const adapted = this.adapter.getMessageNodes(root);
    if (adapted.length === 0) return false;

    const turnNumbers = adapted
      .map((n) => this.adapter.getTurnNumber(n.element))
      .filter((n): n is number => n !== null);
    if (turnNumbers.length > 0 && Math.min(...turnNumbers) > 2) {
      return true;
    }

    const allTurnShells = root.querySelectorAll<HTMLElement>(
      '[data-testid*="conversation-turn" i], [data-turn-id], [data-turn]'
    );
    if (allTurnShells.length > adapted.length) {
      return true;
    }

    const virtualizedTurns = root.querySelectorAll<HTMLElement>(
      '[data-virtualized-turn], [data-turn-key]'
    );
    if (virtualizedTurns.length > 0) {
      const hasUnmountedTurn = Array.from(virtualizedTurns).some(
        (shell) =>
          !shell.querySelector(
            '[data-chatgpt-search-unit-key], [data-content-search-unit-key], [data-chatgpt-assistant-response], [data-accepted-prompt-id], [data-user-message-bubble="true"]'
          )
      );
      if (hasUnmountedTurn) {
        return true;
      }
    }

    const scrollContainer = this.findScrollContainer(root, adapted[0]?.element ?? null);
    if (scrollContainer) {
      const scrollableDistance = scrollContainer.scrollHeight - scrollContainer.clientHeight;
      if (scrollContainer.scrollTop > 120 || scrollableDistance > scrollContainer.clientHeight * 0.4) {
        return true;
      }
    }

    return false;
  }

  public getCachedIdentitySnapshot(): { elements: WeakSet<HTMLElement>; ids: Set<string> } {
    const elements = new WeakSet<HTMLElement>();
    const ids = new Set<string>();
    for (const rec of this.cache.values()) {
      elements.add(rec.liveElement);
      // Only exclude specific non-generic IDs (UUIDs / search-unit keys), not generic positional msg-001
      if (!/^msg-\d+$/.test(rec.id)) {
        ids.add(rec.id);
      }
    }
    return { elements, ids };
  }

  /**
   * Performs a bounded, non-destructive top-to-bottom hydration sweep across the conversation's
   * scroll container so ChatGPT's React virtualizer mounts all historical turns and triggers
   * lazy image loading, then restores the user's original scroll position.
   */
  public async hydrateFullConversation(
    root: ParentNode,
    conversationKey: string,
    options: HydrationSweepOptions = {}
  ): Promise<DetectedMessageSummary[]> {
    this.resetIfConversationChanged(conversationKey);

    if (options.force) {
      this.clearCache();
      this.activeConversationKey = conversationKey;
    }

    if (this.inFlightSweep) {
      return this.inFlightSweep;
    }

    if (!options.force && this.hydratedConversationKeys.has(conversationKey)) {
      return this.harvestCurrentDom(root, conversationKey);
    }

    const myGeneration = this.sweepGeneration;
    const isStale = () => myGeneration !== this.sweepGeneration;

    const stepDelayMs = options.stepDelayMs ?? 140;
    const maxSteps = options.maxSteps ?? 60;

    const runSweep = async (): Promise<DetectedMessageSummary[]> => {
      if (isStale()) return [];
      const initial = this.harvestCurrentDom(root, conversationKey);
      const firstAdapted = this.adapter.getMessageNodes(root)[0] ?? null;
      const scrollContainer = this.findScrollContainer(root, firstAdapted?.element ?? null);

      if (!scrollContainer || scrollContainer.scrollHeight <= scrollContainer.clientHeight + 40) {
        if (!isStale()) {
          this.hydratedConversationKeys.add(conversationKey);
        }
        return initial;
      }

      const originalScrollTop = scrollContainer.scrollTop;
      const originalScrollBehavior = scrollContainer.style.scrollBehavior;

      try {
        scrollContainer.style.scrollBehavior = 'auto';

        // Phase 1: Jump to top and handle any lazy-prepended historical chunks if ChatGPT
        // dynamically expands scrollHeight when reaching scrollTop === 0.
        scrollContainer.scrollTop = 0;
        await this.waitForPaint(stepDelayMs);
        if (isStale()) return [];
        this.promoteLazyImages(root);
        this.harvestCurrentDom(root, conversationKey);

        let topRetries = 0;
        let prevHeight = scrollContainer.scrollHeight;
        while (topRetries < 4) {
          if (isStale()) return [];
          if (scrollContainer.scrollTop > 0) {
            scrollContainer.scrollTop = 0;
            await this.waitForPaint(stepDelayMs);
            if (isStale()) return [];
          }
          const nextHeight = scrollContainer.scrollHeight;
          this.promoteLazyImages(root);
          this.harvestCurrentDom(root, conversationKey);
          if (nextHeight <= prevHeight + 20) break;
          prevHeight = nextHeight;
          topRetries += 1;
        }

        // Phase 2: Step steadily from top to bottom harvesting every virtualized viewport band
        const viewportHeight = Math.max(320, scrollContainer.clientHeight);
        const stepPx = Math.max(260, Math.floor(viewportHeight * 0.72));
        let cursor = 0;
        let steps = 0;

        while (steps < maxSteps) {
          if (isStale()) return [];
          const maxScrollTop = Math.max(0, scrollContainer.scrollHeight - viewportHeight);
          cursor = Math.min(cursor + stepPx, maxScrollTop);
          scrollContainer.scrollTop = cursor;
          await this.waitForPaint(stepDelayMs);
          if (isStale()) return [];
          this.promoteLazyImages(root);
          this.harvestCurrentDom(root, conversationKey);

          if (cursor >= maxScrollTop) break;
          steps += 1;
        }

        if (!isStale()) {
          this.hydratedConversationKeys.add(conversationKey);
        }
      } finally {
        if (!isStale() && scrollContainer.isConnected) {
          scrollContainer.scrollTop = originalScrollTop;
        }
        scrollContainer.style.scrollBehavior = originalScrollBehavior;
      }

      if (isStale()) return [];
      return this.harvestCurrentDom(root, conversationKey);
    };

    const sweepPromise = runSweep().finally(() => {
      if (this.inFlightSweep === sweepPromise) {
        this.inFlightSweep = null;
      }
    });
    this.inFlightSweep = sweepPromise;

    return sweepPromise;
  }

  public findScrollContainer(
    root: ParentNode,
    anchorElement: HTMLElement | null
  ): HTMLElement | null {
    let node: HTMLElement | null =
      anchorElement ?? root.querySelector<HTMLElement>('#thread, main, [role="main"]');

    while (node && node !== document.body && node !== document.documentElement) {
      const style =
        typeof window !== 'undefined' && typeof window.getComputedStyle === 'function'
          ? window.getComputedStyle(node)
          : null;
      const overflowY = style?.overflowY ?? '';
      const isScrollableStyle =
        overflowY === 'auto' || overflowY === 'scroll' || overflowY === 'overlay';
      if (isScrollableStyle && node.scrollHeight > node.clientHeight + 20) {
        return node;
      }
      node = node.parentElement;
    }

    if (typeof document !== 'undefined' && document.scrollingElement instanceof HTMLElement) {
      return document.scrollingElement;
    }
    return null;
  }

  private promoteLazyImages(root: ParentNode): void {
    const imgs = root.querySelectorAll<HTMLImageElement>('img[loading="lazy"]');
    for (const img of imgs) {
      img.loading = 'eager';
    }
  }

  private waitForPaint(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const finish = () => {
        if (typeof requestAnimationFrame === 'function') {
          requestAnimationFrame(() => resolve());
        } else {
          resolve();
        }
      };
      setTimeout(finish, ms);
    });
  }

  private getOrderedRecords(): CachedTurnRecord[] {
    return Array.from(this.cache.values()).sort((a, b) => {
      if (a.turnNumber !== null && b.turnNumber !== null && a.turnNumber !== b.turnNumber) {
        return a.turnNumber - b.turnNumber;
      }
      if (
        a.verticalOffset !== null &&
        b.verticalOffset !== null &&
        Math.abs(a.verticalOffset - b.verticalOffset) > 4
      ) {
        return a.verticalOffset - b.verticalOffset;
      }
      return a.firstSeenOrder - b.firstSeenOrder;
    });
  }
}
