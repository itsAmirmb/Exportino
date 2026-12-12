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
  maxDurationMs?: number;
  force?: boolean;
  interruptOnUserScroll?: boolean;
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
  private seenVirtualizedKeys = new Set<string>();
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
    this.seenVirtualizedKeys.clear();
    this.sweepGeneration += 1;
    this.inFlightSweep = null;
  }

  public isSweeping(): boolean {
    return this.inFlightSweep !== null;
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
    // Never wipe cache during an active hydration sweep when virtualizer frames swap transiently.
    if (adapted.length === 0) {
      if (!this.isSweeping()) {
        const hasTurnPlaceholders = Boolean(
          root.querySelector(
            '[data-virtualized-turn], [data-turn-key], [data-testid*="conversation-turn" i]'
          )
        );
        if (!hasTurnPlaceholders && this.cache.size > 0) {
          this.cache.clear();
          this.seenCounter = 0;
          this.hydratedConversationKeys.delete(conversationKey);
          this.seenVirtualizedKeys.delete(conversationKey);
        }
      }
      return this.getOrderedSummaries();
    }

    const summaries = this.detector.summarizeAdaptedNodes(adapted);
    const scrollContainer = this.findScrollContainer(root, adapted[0]?.element ?? null);
    const isLikelyVirtualized = this.isLikelyVirtualizedThread(root, scrollContainer, adapted.length);
    if (isLikelyVirtualized) {
      this.seenVirtualizedKeys.add(conversationKey);
    }

    // When the conversation has never been virtualized / scrollable (e.g. a brand-new or short thread),
    // prune any previously cached record whose live DOM element is now detached.
    // Once a thread is known to be virtualized/scrollable, never drop off-screen cached turns!
    if (
      !isLikelyVirtualized &&
      !this.seenVirtualizedKeys.has(conversationKey) &&
      !this.isSweeping() &&
      this.cache.size > 0
    ) {
      const mountedIds = new Set(adapted.map((n) => n.id));
      const mountedElements = new Set(adapted.map((n) => n.element));
      for (const [cachedId, cachedRec] of this.cache.entries()) {
        if (
          !cachedRec.liveElement.isConnected &&
          !mountedIds.has(cachedId) &&
          !mountedElements.has(cachedRec.liveElement)
        ) {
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

    let prevMountedOffset: number | null = null;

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

      // Enforce strictly non-decreasing vertical offsets across simultaneously mounted DOM nodes
      // so dynamic virtualizer height recalculations cannot invert adjacent turns.
      if (verticalOffset !== null && prevMountedOffset !== null && verticalOffset <= prevMountedOffset) {
        verticalOffset = prevMountedOffset + 1;
      }
      if (verticalOffset !== null) {
        prevMountedOffset = verticalOffset;
      }

      let resolvedId = node.id;
      let existing = this.cache.get(resolvedId);

      // Guard against role collision if a shared container ID was reused across distinct DOM nodes
      if (
        existing &&
        existing.liveElement !== node.element &&
        existing.role !== 'unknown' &&
        node.role !== 'unknown' &&
        existing.role !== node.role
      ) {
        resolvedId = `${node.id}:${node.role}`;
        existing = this.cache.get(resolvedId);
      }

      if (!existing) {
        for (const [cachedId, cachedRec] of this.cache.entries()) {
          if (cachedRec.liveElement === node.element) {
            existing = cachedRec;
            if (cachedId !== resolvedId) {
              this.cache.delete(cachedId);
            }
            break;
          }
        }
      }
      const cloned = node.element.cloneNode(true) as HTMLElement;

      if (!existing) {
        this.seenCounter += 1;
        this.cache.set(resolvedId, {
          id: resolvedId,
          role: node.role,
          turnNumber,
          verticalOffset,
          firstSeenOrder: this.seenCounter,
          summary: { ...summary, id: resolvedId },
          liveElement: node.element,
          snapshotElement: cloned,
        });
      } else {
        const nextRole: MessageRole = node.role !== 'unknown' ? node.role : existing.role;

        // Never downgrade a rich captured snapshot with a partially unmounted virtualizer stub,
        // while still updating on genuine streaming growth, image loads, or user edits.
        const isStreamingOrRicher =
          summary.wordCount > existing.summary.wordCount ||
          (summary.wordCount === existing.summary.wordCount &&
            summary.features.images >= existing.summary.features.images) ||
          existing.summary.wordCount === 0;
        const isSubstantialUpdate =
          summary.wordCount >= Math.floor(existing.summary.wordCount * 0.85) &&
          summary.previewText !== existing.summary.previewText;
        const shouldRefreshSnapshot = isStreamingOrRicher || isSubstantialUpdate;

        this.cache.set(resolvedId, {
          ...existing,
          id: resolvedId,
          role: nextRole,
          turnNumber: turnNumber ?? existing.turnNumber,
          verticalOffset: verticalOffset ?? existing.verticalOffset,
          summary: shouldRefreshSnapshot
            ? { ...summary, id: resolvedId, role: nextRole }
            : { ...existing.summary, id: resolvedId, role: nextRole },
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
   * lazy image loading, waits for dynamic end-of-content growth to settle, then restores the
   * user's original scroll position (unless interrupted by manual user scrolling).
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
    const maxSteps = options.maxSteps ?? 450;
    const maxDurationMs = options.maxDurationMs ?? 30_000;
    const deadline = Date.now() + maxDurationMs;

    const runSweep = async (): Promise<DetectedMessageSummary[]> => {
      if (isStale()) return [];
      const initial = this.harvestCurrentDom(root, conversationKey);
      let firstAdapted = this.adapter.getMessageNodes(root)[0] ?? null;
      let scrollContainer = this.findScrollContainer(root, firstAdapted?.element ?? null);

      // On forced refresh, if layout hasn't settled yet, yield one frame and re-resolve scroller
      if (
        options.force &&
        (!scrollContainer || scrollContainer.scrollHeight <= scrollContainer.clientHeight + 24)
      ) {
        await this.waitForPaint(120);
        if (isStale()) return [];
        firstAdapted = this.adapter.getMessageNodes(root)[0] ?? null;
        scrollContainer = this.findScrollContainer(root, firstAdapted?.element ?? null);
      }

      if (!scrollContainer || scrollContainer.scrollHeight <= scrollContainer.clientHeight + 24) {
        if (!isStale()) {
          this.hydratedConversationKeys.add(conversationKey);
        }
        return initial;
      }

      this.seenVirtualizedKeys.add(conversationKey);

      const originalScrollTop = scrollContainer.scrollTop;
      const originalScrollBehavior = scrollContainer.style.scrollBehavior;
      let userInterrupted = false;
      let reachedEnd = false;

      const onUserScrollInput = () => {
        userInterrupted = true;
      };
      const onUserKeyDown = (e: KeyboardEvent) => {
        if (
          e.key === 'ArrowUp' ||
          e.key === 'ArrowDown' ||
          e.key === 'PageUp' ||
          e.key === 'PageDown' ||
          e.key === 'Home' ||
          e.key === 'End' ||
          e.key === ' '
        ) {
          userInterrupted = true;
        }
      };

      const interruptTarget: EventTarget =
        typeof window !== 'undefined' ? window : scrollContainer;

      if (options.interruptOnUserScroll) {
        interruptTarget.addEventListener('wheel', onUserScrollInput, { passive: true, capture: true });
        interruptTarget.addEventListener('touchstart', onUserScrollInput, { passive: true, capture: true });
        interruptTarget.addEventListener('pointerdown', onUserScrollInput, { passive: true, capture: true });
        interruptTarget.addEventListener('keydown', onUserKeyDown as EventListener, { passive: true, capture: true });
      }

      try {
        scrollContainer.style.scrollBehavior = 'auto';

        // Phase 1: Jump to top and wait until any lazy-prepended historical chunks settle
        this.scrollContainerTo(scrollContainer, 0);
        await this.waitForPaint(stepDelayMs);
        if (isStale() || userInterrupted) return this.getOrderedSummaries();
        this.promoteLazyImages(root);
        this.harvestCurrentDom(root, conversationKey);

        let topRetries = 0;
        let topStableChecks = 0;
        let prevHeight = scrollContainer.scrollHeight;
        let prevCount = this.cache.size;

        while (topRetries < 12 && Date.now() < deadline) {
          if (isStale() || userInterrupted) return this.getOrderedSummaries();
          if (scrollContainer.scrollTop > 4) {
            this.scrollContainerTo(scrollContainer, 0);
          }
          await this.waitForPaint(stepDelayMs);
          if (isStale() || userInterrupted) return this.getOrderedSummaries();

          this.promoteLazyImages(root);
          this.harvestCurrentDom(root, conversationKey);

          const nextHeight = scrollContainer.scrollHeight;
          const nextCount = this.cache.size;
          const grew = nextHeight > prevHeight + 16 || nextCount > prevCount;
          if (grew) {
            prevHeight = nextHeight;
            prevCount = nextCount;
            topStableChecks = 0;
          } else {
            topStableChecks += 1;
            if (topStableChecks >= 2 || (topRetries === 0 && scrollContainer.scrollTop <= 2)) {
              break;
            }
          }
          topRetries += 1;
        }

        // Phase 2: Step steadily from top to the actual dynamically settled end of content.
        // Re-reads clientHeight and scrollHeight every step and requires consecutive stable
        // checks at the bottom before concluding all dynamically loaded turns are captured.
        let cursor = scrollContainer.scrollTop;
        let steps = 0;
        let bottomStableChecks = 0;
        const settleDelayMs = Math.max(180, stepDelayMs);

        while (steps < maxSteps && Date.now() < deadline) {
          if (isStale() || userInterrupted) return this.getOrderedSummaries();

          const viewportHeight = Math.max(320, scrollContainer.clientHeight);
          const stepPx = Math.max(240, Math.floor(viewportHeight * 0.72));
          const maxScrollBefore = Math.max(0, scrollContainer.scrollHeight - viewportHeight);
          const countBefore = this.cache.size;

          const baseTop = Math.max(cursor, scrollContainer.scrollTop);
          cursor = Math.min(baseTop + stepPx, maxScrollBefore);
          this.scrollContainerTo(scrollContainer, cursor);
          await this.waitForPaint(stepDelayMs);
          if (isStale() || userInterrupted) return this.getOrderedSummaries();

          this.promoteLazyImages(root);
          this.harvestCurrentDom(root, conversationKey);

          const refreshedViewport = Math.max(320, scrollContainer.clientHeight);
          const refreshedMax = Math.max(0, scrollContainer.scrollHeight - refreshedViewport);
          const actualTop = scrollContainer.scrollTop;
          const countAfter = this.cache.size;

          const atBottom = actualTop >= refreshedMax - 8 || cursor >= refreshedMax - 8;
          const contentExpanded = refreshedMax > maxScrollBefore + 8 || countAfter > countBefore;

          if (atBottom) {
            if (contentExpanded) {
              // More dynamic content just loaded at the end — keep scrolling down!
              bottomStableChecks = 0;
              cursor = actualTop;
            } else {
              // Perform a deliberate bottom-settle check in case async content arrives shortly after hitting bottom
              this.scrollContainerTo(scrollContainer, refreshedMax);
              await this.waitForPaint(settleDelayMs);
              if (isStale() || userInterrupted) return this.getOrderedSummaries();

              this.promoteLazyImages(root);
              this.harvestCurrentDom(root, conversationKey);

              const settledMax = Math.max(
                0,
                scrollContainer.scrollHeight - Math.max(320, scrollContainer.clientHeight)
              );
              if (
                settledMax > refreshedMax + 8 ||
                this.cache.size > countAfter ||
                scrollContainer.scrollTop < settledMax - 8
              ) {
                bottomStableChecks = 0;
                cursor = scrollContainer.scrollTop;
              } else {
                bottomStableChecks += 1;
                if (bottomStableChecks >= 2) {
                  reachedEnd = true;
                  break;
                }
              }
            }
          } else {
            bottomStableChecks = 0;
          }

          steps += 1;
        }

        if (reachedEnd && !isStale() && !userInterrupted) {
          this.hydratedConversationKeys.add(conversationKey);
        }
      } finally {
        if (options.interruptOnUserScroll) {
          interruptTarget.removeEventListener('wheel', onUserScrollInput, { capture: true });
          interruptTarget.removeEventListener('touchstart', onUserScrollInput, { capture: true });
          interruptTarget.removeEventListener('pointerdown', onUserScrollInput, { capture: true });
          interruptTarget.removeEventListener('keydown', onUserKeyDown as EventListener, { capture: true });
        }
        if (!isStale() && !userInterrupted && scrollContainer.isConnected) {
          this.scrollContainerTo(scrollContainer, originalScrollTop);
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

  public scrollContainerTo(container: HTMLElement, top: number): void {
    const clamped = Math.max(0, Math.round(top));
    try {
      if (typeof container.scrollTo === 'function') {
        container.scrollTo({ top: clamped, behavior: 'instant' as ScrollBehavior });
      }
    } catch {
      // Fallback to direct scrollTop assignment below
    }
    if (Math.abs(container.scrollTop - clamped) > 2) {
      container.scrollTop = clamped;
    }
    try {
      container.dispatchEvent(new Event('scroll', { bubbles: false }));
      if (
        typeof document !== 'undefined' &&
        (container === document.scrollingElement || container === document.documentElement)
      ) {
        window.dispatchEvent(new Event('scroll'));
      }
    } catch {
      // Ignore synthetic event errors in non-DOM test environments
    }
  }

  public findScrollContainer(
    root: ParentNode,
    anchorElement: HTMLElement | null
  ): HTMLElement | null {
    const candidates: Array<{ el: HTMLElement; range: number; containsAnchor: boolean }> = [];
    const seen = new Set<HTMLElement>();

    const evaluateCandidate = (el: HTMLElement | null, containsAnchor: boolean) => {
      if (!el || seen.has(el)) return;
      seen.add(el);
      if (el.closest('nav, [data-testid*="sidebar" i], [data-testid*="history" i], pre, code')) {
        return;
      }
      const range = el.scrollHeight - el.clientHeight;
      if (range <= 16) return;

      const style =
        typeof window !== 'undefined' && typeof window.getComputedStyle === 'function'
          ? window.getComputedStyle(el)
          : null;
      const overflowY = style?.overflowY ?? '';
      const isScrollableStyle =
        overflowY === 'auto' ||
        overflowY === 'scroll' ||
        overflowY === 'overlay' ||
        el.hasAttribute('data-scroll-root') ||
        el.scrollTop > 0;

      if (!isScrollableStyle) return;
      if (el.clientWidth > 0 && el.clientWidth < 260) return;

      candidates.push({ el, range, containsAnchor });
    };

    // 1. Walk strictly UP from anchorElement.parentElement (never picking an inner message box)
    let ancestor: HTMLElement | null = anchorElement
      ? anchorElement.parentElement
      : root.querySelector<HTMLElement>('#thread, main, [role="main"]');

    while (ancestor && ancestor !== document.body && ancestor !== document.documentElement) {
      evaluateCandidate(ancestor, Boolean(anchorElement));
      ancestor = ancestor.parentElement;
    }

    // 2. Also inspect explicit scroll roots & scrollable thread descendants inside main/#thread
    const explicitRoots = root.querySelectorAll<HTMLElement>(
      '[data-scroll-root], main [class*="overflow-y-auto"], main [class*="overflow-y-scroll"], #thread [class*="overflow-y-auto"], [role="main"] [class*="overflow-y-auto"], main, [role="main"], #thread'
    );
    for (const el of explicitRoots) {
      const containsAnchor = Boolean(anchorElement && el.contains(anchorElement));
      evaluateCandidate(el, containsAnchor);
    }

    if (candidates.length > 0) {
      // Prefer containers that actually contain the conversation anchor, breaking ties by largest scrollable range
      candidates.sort((a, b) => {
        if (a.containsAnchor !== b.containsAnchor) return a.containsAnchor ? -1 : 1;
        return b.range - a.range;
      });
      return candidates[0].el;
    }

    // 3. Fallback to document.scrollingElement only if it actually scrolls
    if (typeof document !== 'undefined' && document.scrollingElement instanceof HTMLElement) {
      if (document.scrollingElement.scrollHeight > document.scrollingElement.clientHeight + 16) {
        return document.scrollingElement;
      }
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
          requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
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
