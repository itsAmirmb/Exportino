import type { DetectedMessageSummary, MessageRole } from '../model/documentModel';
import { ChatGptDomAdapter, type AdaptedMessageNode } from './domAdapter';
import { MessageDetector } from './messageDetector';

export interface CachedTurnRecord {
  id: string;
  conversationKey: string;
  role: MessageRole;
  turnNumber: number | null;
  shellIndex: number | null;
  scrollFraction: number | null;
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
  /** Base quiet window (ms) at bottom before concluding end-of-thread when no loading hints exist */
  bottomQuietMs?: number;
  /** Extended quiet window (ms) when pending response / loading hints exist at the boundary */
  pendingQuietMs?: number;
  /** Optional incremental callback fired when newly discovered messages accumulate mid-sweep */
  onProgressSnapshot?: (messages: DetectedMessageSummary[]) => void;
  /** Optional stale-node exclusion filter to keep previous-route DOM nodes out during SPA transitions */
  harvestOptions?: HarvestOptions;
}

export interface HarvestOptions {
  excludeElements?: WeakSet<HTMLElement>;
  excludeElementTexts?: WeakMap<HTMLElement, string>;
  excludeIds?: Set<string>;
}

export interface DynamicGrowthWaitOptions {
  root: ParentNode;
  scrollContainer: HTMLElement;
  baseQuietMs?: number;
  pendingQuietMs?: number;
  maxWaitMs?: number;
  shouldAbort?: () => boolean;
  onHarvest?: () => void;
  getMessageSignature?: () => { count: number; totalWords: number; lastPreview: string };
  hasPendingHint?: () => boolean;
}

export interface DynamicGrowthResult {
  grew: boolean;
  aborted: boolean;
  reason: 'height' | 'scroll-room' | 'messages' | 'quiet' | 'aborted';
}

const TURN_SHELL_SELECTOR =
  '[data-virtualized-turn], [data-turn-key], [data-testid*="conversation-turn" i], [data-turn-id]';

const MOUNTED_TURN_CONTENT_SELECTOR =
  '[data-chatgpt-search-unit-key], [data-content-search-unit-key], [data-chatgpt-assistant-response], [data-final-response], [data-response-body], [data-accepted-prompt-id], [data-user-message-bubble="true"], [data-message-author-role], .markdown, .prose';

const PENDING_ACTIVITY_SELECTOR = [
  '[data-testid="stop-button"]',
  'button[aria-label*="Stop generating" i]',
  'button[aria-label*="Stop streaming" i]',
  '[aria-busy="true"]',
  '[role="progressbar"]',
  '.result-streaming',
  '[data-is-streaming="true"]',
  '[data-streaming="true"]',
].join(', ');

function roleSubOrder(role: MessageRole): number {
  if (role === 'user') return 0;
  if (role === 'assistant') return 1;
  return 2;
}

function isReusableOrPositionalId(id: string): boolean {
  return (
    /^msg-\d+$/.test(id) ||
    /^conversation-turn-\d+/i.test(id) ||
    /^msg-fp-/.test(id)
  );
}

function normalizedNodeSignatureText(el: HTMLElement): string {
  return (el.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 160);
}

/**
 * Clones a mounted turn element while preserving live rendered CSS dimensions on `<img>`
 * elements so that virtualized off-screen snapshots retain original ChatGPT image sizing.
 */
function cloneElementWithImageMetrics(el: HTMLElement): HTMLElement {
  const cloned = el.cloneNode(true) as HTMLElement;
  try {
    const liveImgs = el.querySelectorAll('img');
    if (liveImgs.length > 0) {
      const clonedImgs = cloned.querySelectorAll('img');
      const count = Math.min(liveImgs.length, clonedImgs.length);
      for (let i = 0; i < count; i++) {
        const rect = liveImgs[i].getBoundingClientRect();
        if (rect.width >= 8 && rect.height >= 8) {
          clonedImgs[i].setAttribute('data-exportino-display-w', String(Math.round(rect.width)));
          clonedImgs[i].setAttribute('data-exportino-display-h', String(Math.round(rect.height)));
        }
      }
    }
  } catch {
    // Ignore layout query errors in non-layout environments
  }
  return cloned;
}

/**
 * Manages conversation-scoped DOM snapshots, canonical chronological ordering,
 * and event-driven scroll-hydration sweeps to handle ChatGPT's virtualized /
 * dynamically loaded long conversations without losing turns, scrambling sequence,
 * or stopping prematurely while an assistant response is still loading.
 */
export class ConversationHydrator {
  private activeConversationKey: string | null = null;
  private cache = new Map<string, CachedTurnRecord>();
  /**
   * Canonical total ordering of discovered message IDs for the active conversation.
   * Maintained via live DOM anchor-splicing + turn/shell invariants so scroll direction
   * or virtualizer height recalculations can never invert conversation sequence.
   */
  private orderedIds: string[] = [];
  private seenCounter = 0;
  private hydratedConversationKeys = new Set<string>();
  private seenVirtualizedKeys = new Set<string>();
  private inFlightSweep: Promise<DetectedMessageSummary[]> | null = null;
  private sweepGeneration = 0;
  private sweepCancelRequested = false;
  private lastSweepCancelled = false;
  private lastSweepInterrupted = false;
  private activeWaitCancelCallbacks = new Set<() => void>();

  constructor(
    private adapter: ChatGptDomAdapter = new ChatGptDomAdapter(),
    private detector: MessageDetector = new MessageDetector(adapter)
  ) {}

  private wakeActiveWaits(): void {
    const callbacks = Array.from(this.activeWaitCancelCallbacks);
    this.activeWaitCancelCallbacks.clear();
    for (const cb of callbacks) {
      try {
        cb();
      } catch {
        // Ignore cleanup callback errors
      }
    }
  }

  public resetIfConversationChanged(conversationKey: string): boolean {
    if (this.activeConversationKey !== conversationKey) {
      this.activeConversationKey = conversationKey;
      this.cache.clear();
      this.orderedIds = [];
      this.seenCounter = 0;
      this.sweepGeneration += 1;
      this.sweepCancelRequested = false;
      this.lastSweepCancelled = false;
      this.lastSweepInterrupted = false;
      this.inFlightSweep = null;
      this.wakeActiveWaits();
      return true;
    }
    return false;
  }

  public clearCache(): void {
    this.cache.clear();
    this.orderedIds = [];
    this.seenCounter = 0;
    this.hydratedConversationKeys.clear();
    this.seenVirtualizedKeys.clear();
    this.sweepGeneration += 1;
    this.sweepCancelRequested = false;
    this.lastSweepCancelled = false;
    this.lastSweepInterrupted = false;
    this.inFlightSweep = null;
    this.wakeActiveWaits();
  }

  /**
   * Immediately cancels any in-flight auto-scroll hydration sweep while keeping
   * all messages already harvested in the cache and leaving the scroll position
   * where the user stopped it.
   */
  public cancelActiveSweep(): boolean {
    const wasSweeping = this.inFlightSweep !== null;
    if (wasSweeping) {
      this.sweepCancelRequested = true;
      this.lastSweepCancelled = true;
      this.wakeActiveWaits();
    }
    return wasSweeping;
  }

  public wasLastSweepCancelled(): boolean {
    return this.lastSweepCancelled;
  }

  public wasLastSweepInterrupted(): boolean {
    return this.lastSweepInterrupted;
  }

  public isSweeping(): boolean {
    return this.inFlightSweep !== null;
  }

  /**
   * Scans currently mounted DOM nodes, merges them into the per-conversation cache
   * (preserving off-screen turns previously captured), updates canonical sequence via
   * anchor-spliced DOM ordering, and returns all known messages in exact chronological order.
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
            if (options.excludeElements?.has(node.element)) {
              // If React reused the same DOM container in-place for brand-new conversation content,
              // its text changed — treat it as fresh rather than blocking it!
              const prevText = options.excludeElementTexts?.get(node.element);
              if (prevText !== undefined) {
                const currText = normalizedNodeSignatureText(node.element);
                if (currText && currText !== prevText) {
                  return true;
                }
              }
              return false;
            }
            if (options.excludeIds?.has(node.id)) return false;
            return true;
          })
        : rawAdapted;

    // If the live DOM has 0 messages and no unmounted virtualized turn shells, the page is
    // genuinely empty (e.g., user opened a New Chat on the same '/' route) — clear any stale cache!
    // Never wipe cache during an active hydration sweep when virtualizer frames swap transiently.
    if (adapted.length === 0) {
      if (!this.isSweeping()) {
        const hasTurnPlaceholders = Boolean(root.querySelector(TURN_SHELL_SELECTOR));
        if (!hasTurnPlaceholders && this.cache.size > 0) {
          this.cache.clear();
          this.orderedIds = [];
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
          this.removeFromOrderedIds(cachedId);
        }
      }
    }

    // Map each mounted element to its DOM shell index if the thread uses consistent turn shells
    const shellIndexByElement = this.computeShellIndices(root, adapted);

    const containerRectTop =
      scrollContainer &&
      scrollContainer !== document.documentElement &&
      scrollContainer !== document.body
        ? scrollContainer.getBoundingClientRect().top
        : 0;
    const containerScrollTop = scrollContainer ? scrollContainer.scrollTop : 0;
    const containerScrollHeight = scrollContainer ? Math.max(1, scrollContainer.scrollHeight) : 0;

    let prevMountedOffset: number | null = null;
    const mountedResolvedIds: string[] = [];
    const claimedCacheIds = new Set<string>();

    for (let i = 0; i < adapted.length; i++) {
      const node = adapted[i];
      const summary = summaries[i];
      const turnNumber = this.adapter.getTurnNumber(node.element);
      const shellIndex = shellIndexByElement.get(node.element) ?? null;

      let verticalOffset: number | null = null;
      let scrollFraction: number | null = null;
      try {
        const rect = node.element.getBoundingClientRect();
        if (rect.height > 0 || rect.top !== 0) {
          verticalOffset = Math.round(rect.top - containerRectTop + containerScrollTop);
        }
      } catch {
        // Ignore detached/non-layout elements
      }

      if (verticalOffset !== null && prevMountedOffset !== null && verticalOffset <= prevMountedOffset) {
        verticalOffset = prevMountedOffset + 1;
      }
      if (verticalOffset !== null) {
        prevMountedOffset = verticalOffset;
        if (containerScrollHeight > 0) {
          scrollFraction = Math.max(0, Math.min(1, verticalOffset / containerScrollHeight));
        }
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

      // 1. Match by exact live DOM element identity (handles ID transitions during streaming/hydration)
      if (!existing) {
        for (const [cachedId, cachedRec] of this.cache.entries()) {
          if (cachedRec.liveElement === node.element && !claimedCacheIds.has(cachedId)) {
            existing = cachedRec;
            if (cachedId !== resolvedId) {
              this.renameCachedId(cachedId, resolvedId);
            }
            break;
          }
        }
      }

      // 2. Streaming fingerprint reconciliation: if a node fell back to a content-hash ID
      //    (`msg-fp-...`) while streaming/growing, match an unclaimed cached fingerprint record
      //    at the same turnNumber/shellIndex or whose previous text is a strict prefix.
      if (!existing && resolvedId.startsWith('msg-fp-')) {
        const prefixCandidate = this.findStreamingFingerprintMatch(
          node.role,
          turnNumber,
          shellIndex,
          summary.previewText,
          claimedCacheIds
        );
        if (prefixCandidate) {
          existing = prefixCandidate;
          this.renameCachedId(prefixCandidate.id, resolvedId);
        }
      }

      claimedCacheIds.add(resolvedId);
      mountedResolvedIds.push(resolvedId);

      const cloned = cloneElementWithImageMetrics(node.element);

      if (!existing) {
        this.seenCounter += 1;
        this.cache.set(resolvedId, {
          id: resolvedId,
          conversationKey,
          role: node.role,
          turnNumber,
          shellIndex,
          scrollFraction,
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
          conversationKey,
          role: nextRole,
          turnNumber: turnNumber ?? existing.turnNumber,
          shellIndex: shellIndex ?? existing.shellIndex,
          scrollFraction: scrollFraction ?? existing.scrollFraction,
          verticalOffset: verticalOffset ?? existing.verticalOffset,
          summary: shouldRefreshSnapshot
            ? { ...summary, id: resolvedId, role: nextRole }
            : { ...existing.summary, id: resolvedId, role: nextRole },
          liveElement: node.element.isConnected ? node.element : existing.liveElement,
          snapshotElement: shouldRefreshSnapshot ? cloned : existing.snapshotElement,
        });
      }
    }

    // Splice the live DOM-ordered window into our canonical orderedIds sequence
    this.mergeMountedWindowIntoOrder(mountedResolvedIds);

    return this.getOrderedSummaries();
  }

  /**
   * Computes each mounted message element's index inside the thread's top-level turn shell list
   * (e.g., `[data-virtualized-turn]`, `[data-turn-key]`, `[data-testid*="conversation-turn"]`).
   * Because virtualizers keep placeholder shells in exact conversation order even when off-screen,
   * shell indices provide a rock-solid global coordinate system independent of pixel heights.
   */
  private computeShellIndices(
    root: ParentNode,
    adapted: AdaptedMessageNode[]
  ): Map<HTMLElement, number> {
    const result = new Map<HTMLElement, number>();
    if (adapted.length === 0) return result;

    const shells = Array.from(root.querySelectorAll<HTMLElement>(TURN_SHELL_SELECTOR)).filter(
      (el) => !el.closest('nav, [data-chatgpt-chrome]')
    );
    // Keep outermost shells only so nested wrappers don't double-count
    const outerShells = shells.filter(
      (el) => !shells.some((other) => other !== el && other.contains(el))
    );
    if (outerShells.length < adapted.length / 2) {
      return result;
    }

    const shellPos = new Map<HTMLElement, number>();
    outerShells.forEach((shell, idx) => shellPos.set(shell, idx));

    for (const node of adapted) {
      let curr: HTMLElement | null = node.element;
      while (curr) {
        const idx = shellPos.get(curr);
        if (idx !== undefined) {
          result.set(node.element, idx);
          break;
        }
        curr = curr.parentElement;
      }
    }
    return result;
  }

  private findStreamingFingerprintMatch(
    role: MessageRole,
    turnNumber: number | null,
    shellIndex: number | null,
    nextPreview: string,
    claimedIds: Set<string>
  ): CachedTurnRecord | null {
    const cleanNext = nextPreview.replace(/\.\.\.$/, '').trim();
    for (const rec of this.cache.values()) {
      if (claimedIds.has(rec.id)) continue;
      if (!rec.id.startsWith('msg-fp-')) continue;
      if (rec.role !== role && rec.role !== 'unknown' && role !== 'unknown') continue;
      if (rec.liveElement.isConnected) continue;

      if (turnNumber !== null && rec.turnNumber !== null && rec.turnNumber === turnNumber) {
        return rec;
      }
      if (shellIndex !== null && rec.shellIndex !== null && rec.shellIndex === shellIndex) {
        return rec;
      }
      const prevClean = rec.summary.previewText.replace(/\.\.\.$/, '').trim();
      if (
        prevClean.length >= 16 &&
        cleanNext.length >= prevClean.length &&
        cleanNext.startsWith(prevClean.slice(0, Math.min(48, prevClean.length)))
      ) {
        return rec;
      }
    }
    return null;
  }

  private removeFromOrderedIds(id: string): void {
    const idx = this.orderedIds.indexOf(id);
    if (idx !== -1) {
      this.orderedIds.splice(idx, 1);
    }
  }

  private renameCachedId(oldId: string, newId: string): void {
    const rec = this.cache.get(oldId);
    if (rec) {
      this.cache.delete(oldId);
      this.cache.set(newId, { ...rec, id: newId });
    }
    const existingNewIdx = this.orderedIds.indexOf(newId);
    const oldIdx = this.orderedIds.indexOf(oldId);
    if (oldIdx !== -1) {
      if (existingNewIdx !== -1) {
        this.orderedIds.splice(oldIdx, 1);
      } else {
        this.orderedIds[oldIdx] = newId;
      }
    }
  }

  /**
   * Merges a live DOM-ordered window of message IDs into `this.orderedIds` using
   * anchor-spliced topological merging:
   * - Simultaneously mounted DOM nodes define an indisputable partial order.
   * - Overlapping anchors pin newly mounted messages strictly before, between, or after
   *   already-known messages (handling both bottom-to-top and top-to-bottom scrolling cleanly).
   * - Disjoint jumps (0 overlapping anchors) insert the cohesive block using turnNumber,
   *   shellIndex, or normalized scrollFraction, then self-correct once bridging turns mount.
   */
  private mergeMountedWindowIntoOrder(windowIds: string[]): void {
    const dedupedWindow: string[] = [];
    const windowSet = new Set<string>();
    for (const id of windowIds) {
      if (!windowSet.has(id) && this.cache.has(id)) {
        windowSet.add(id);
        dedupedWindow.push(id);
      }
    }
    if (dedupedWindow.length === 0) return;

    // Remove any IDs that were pruned from cache
    this.orderedIds = this.orderedIds.filter((id) => this.cache.has(id));

    if (this.orderedIds.length === 0) {
      this.orderedIds = [...dedupedWindow];
      this.enforceStructuralInvariants();
      return;
    }

    // Step 1: Ensure anchors already present in orderedIds match live DOM order
    // using minimal LIS-based relocation instead of permuting distant slots (which could
    // teleport a middle/bottom turn into slot 0 if a bottom turn was stranded earlier).
    let existingInWindow = dedupedWindow.filter((id) => this.orderedIds.includes(id));
    if (existingInWindow.length >= 2) {
      const ordIndices = existingInWindow.map((id) => this.orderedIds.indexOf(id));
      let isStrictlyIncreasing = true;
      for (let i = 1; i < ordIndices.length; i++) {
        if (ordIndices[i] <= ordIndices[i - 1]) {
          isStrictlyIncreasing = false;
          break;
        }
      }

      if (!isStrictlyIncreasing) {
        const keepIndices = this.selectLongestIncreasingAnchors(existingInWindow, ordIndices);
        const keepSet = new Set<string>();
        for (const k of keepIndices) {
          keepSet.add(existingInWindow[k]);
        }
        // Remove only the displaced minority anchor(s) so Steps 3A/3B/3C splice them
        // cleanly next to their indisputable live DOM neighbors.
        this.orderedIds = this.orderedIds.filter(
          (id) => !existingInWindow.includes(id) || keepSet.has(id)
        );
        existingInWindow = existingInWindow.filter((id) => keepSet.has(id));
      }
    }

    // Step 2: Locate anchor indices inside dedupedWindow
    const anchorWindowIndices: number[] = [];
    for (let i = 0; i < dedupedWindow.length; i++) {
      if (this.orderedIds.includes(dedupedWindow[i])) {
        anchorWindowIndices.push(i);
      }
    }

    if (anchorWindowIndices.length === 0) {
      // Disjoint window (no overlap with cached turns, e.g., user jumped via scrollbar thumb).
      // Insert as one cohesive block at the best structural/positional boundary.
      const insertAt = this.findDisjointBlockInsertionIndex(dedupedWindow);
      this.orderedIds.splice(insertAt, 0, ...dedupedWindow);
      this.enforceStructuralInvariants();
      return;
    }

    // Step 3A: Insert newly discovered IDs BEFORE the first anchor in the window
    const firstAnchorWinIdx = anchorWindowIndices[0];
    if (firstAnchorWinIdx > 0) {
      const leadingNew = dedupedWindow.slice(0, firstAnchorWinIdx);
      const firstAnchorId = dedupedWindow[firstAnchorWinIdx];
      const anchorOrdIdx = this.orderedIds.indexOf(firstAnchorId);
      const insertAt = this.refineLeadingInsertionIndex(anchorOrdIdx, leadingNew);
      this.orderedIds.splice(insertAt, 0, ...leadingNew);
    }

    // Step 3B: Insert newly discovered IDs BETWEEN consecutive anchors in the window
    for (let a = 0; a < anchorWindowIndices.length - 1; a++) {
      const startWin = anchorWindowIndices[a];
      const endWin = anchorWindowIndices[a + 1];
      if (endWin - startWin <= 1) continue;

      const betweenNew = dedupedWindow.slice(startWin + 1, endWin);
      const leftAnchorId = dedupedWindow[startWin];
      const rightAnchorId = dedupedWindow[endWin];
      const leftOrdIdx = this.orderedIds.indexOf(leftAnchorId);
      const rightOrdIdx = this.orderedIds.indexOf(rightAnchorId);

      if (leftOrdIdx !== -1 && rightOrdIdx !== -1 && leftOrdIdx < rightOrdIdx) {
        const insertAt = this.refineBetweenInsertionIndex(leftOrdIdx, rightOrdIdx, betweenNew);
        this.orderedIds.splice(insertAt, 0, ...betweenNew);
      } else if (leftOrdIdx !== -1) {
        this.orderedIds.splice(leftOrdIdx + 1, 0, ...betweenNew);
      }
    }

    // Step 3C: Insert newly discovered IDs AFTER the last anchor in the window
    const lastAnchorWinIdx = anchorWindowIndices[anchorWindowIndices.length - 1];
    if (lastAnchorWinIdx < dedupedWindow.length - 1) {
      const trailingNew = dedupedWindow.slice(lastAnchorWinIdx + 1);
      const lastAnchorId = dedupedWindow[lastAnchorWinIdx];
      const anchorOrdIdx = this.orderedIds.indexOf(lastAnchorId);
      const insertAt = this.refineTrailingInsertionIndex(anchorOrdIdx, trailingNew);
      this.orderedIds.splice(insertAt, 0, ...trailingNew);
    }

    this.enforceStructuralInvariants();
  }

  /**
   * When inserting leading new messages before `anchorOrdIdx`, keep them right before the anchor
   * unless earlier cached records exist with a strictly greater turnNumber/shellIndex.
   */
  private refineLeadingInsertionIndex(anchorOrdIdx: number, leadingNew: string[]): number {
    let pos = anchorOrdIdx;
    const firstNewRec = this.cache.get(leadingNew[0]);
    if (!firstNewRec) return pos;

    while (pos > 0) {
      const prevRec = this.cache.get(this.orderedIds[pos - 1]);
      if (!prevRec) break;
      const cmp = this.compareStructuralCoordinate(firstNewRec, prevRec);
      if (cmp !== null && cmp < 0) {
        pos -= 1;
      } else {
        break;
      }
    }
    return pos;
  }

  /**
   * When inserting trailing new messages after `anchorOrdIdx`, place them right after the anchor
   * (or past any existing cached messages that have a strictly smaller turnNumber/shellIndex).
   */
  private refineTrailingInsertionIndex(anchorOrdIdx: number, trailingNew: string[]): number {
    let pos = anchorOrdIdx + 1;
    const lastNewRec = this.cache.get(trailingNew[trailingNew.length - 1]);
    if (!lastNewRec) return pos;

    while (pos < this.orderedIds.length) {
      const nextRec = this.cache.get(this.orderedIds[pos]);
      if (!nextRec) break;
      const cmp = this.compareStructuralCoordinate(lastNewRec, nextRec);
      if (cmp !== null && cmp > 0) {
        pos += 1;
      } else {
        break;
      }
    }
    return pos;
  }

  /**
   * When inserting new messages between `leftOrdIdx` and `rightOrdIdx`, honor any structural
   * coordinates of unmounted records already sitting in that gap.
   */
  private refineBetweenInsertionIndex(
    leftOrdIdx: number,
    rightOrdIdx: number,
    betweenNew: string[]
  ): number {
    if (rightOrdIdx === leftOrdIdx + 1) return rightOrdIdx;
    const firstNewRec = this.cache.get(betweenNew[0]);
    if (!firstNewRec) return leftOrdIdx + 1;

    for (let pos = leftOrdIdx + 1; pos < rightOrdIdx; pos++) {
      const existingRec = this.cache.get(this.orderedIds[pos]);
      if (!existingRec) continue;
      const cmp = this.compareStructuralCoordinate(firstNewRec, existingRec);
      if (cmp !== null && cmp < 0) {
        return pos;
      }
    }
    return rightOrdIdx;
  }

  /**
   * Finds the longest strictly increasing subsequence of `ordIndices` so we move
   * the fewest possible out-of-order anchors when reconciling a live DOM window.
   * On ties (e.g. a 2-anchor inversion), prefers keeping the anchor whose recorded
   * structural/scroll coordinate best agrees with its current neighbors in `orderedIds`.
   */
  private selectLongestIncreasingAnchors(ids: string[], ordIndices: number[]): number[] {
    const n = ordIndices.length;
    if (n <= 1) return ordIndices.map((_, i) => i);

    const dp = new Array<number>(n).fill(1);
    const prev = new Array<number>(n).fill(-1);

    for (let i = 1; i < n; i++) {
      for (let j = 0; j < i; j++) {
        if (ordIndices[j] < ordIndices[i] && dp[j] + 1 > dp[i]) {
          dp[i] = dp[j] + 1;
          prev[i] = j;
        }
      }
    }

    let maxLen = 0;
    for (let i = 0; i < n; i++) {
      if (dp[i] > maxLen) maxLen = dp[i];
    }

    const tiedEnds: number[] = [];
    for (let i = 0; i < n; i++) {
      if (dp[i] === maxLen) tiedEnds.push(i);
    }

    const reconstruct = (endIdx: number): number[] => {
      const seq: number[] = [];
      let cur = endIdx;
      while (cur !== -1) {
        seq.push(cur);
        cur = prev[cur];
      }
      return seq.reverse();
    };

    if (tiedEnds.length === 1) {
      return reconstruct(tiedEnds[0]);
    }

    // Tie-break: score how well each candidate subsequence agrees with adjacent non-window items
    const windowSet = new Set(ids);
    const scoreSeq = (seq: number[]): number => {
      let score = 0;
      for (const idx of seq) {
        const ordPos = ordIndices[idx];
        const rec = this.cache.get(ids[idx]);
        if (!rec) continue;
        // Check immediate non-window left neighbor
        if (ordPos > 0 && !windowSet.has(this.orderedIds[ordPos - 1])) {
          const left = this.cache.get(this.orderedIds[ordPos - 1]);
          if (left) {
            const cmp = this.compareStructuralCoordinate(left, rec);
            if (cmp !== null && cmp < 0) score += 4;
            else if (
              left.scrollFraction !== null &&
              rec.scrollFraction !== null &&
              left.scrollFraction <= rec.scrollFraction + 0.02
            ) {
              score += 1;
            }
          }
        }
        // Check immediate non-window right neighbor
        if (ordPos + 1 < this.orderedIds.length && !windowSet.has(this.orderedIds[ordPos + 1])) {
          const right = this.cache.get(this.orderedIds[ordPos + 1]);
          if (right) {
            const cmp = this.compareStructuralCoordinate(rec, right);
            if (cmp !== null && cmp < 0) score += 4;
            else if (
              rec.scrollFraction !== null &&
              right.scrollFraction !== null &&
              rec.scrollFraction <= right.scrollFraction + 0.02
            ) {
              score += 1;
            }
          }
        }
      }
      return score;
    };

    let bestSeq = reconstruct(tiedEnds[0]);
    let bestScore = scoreSeq(bestSeq);
    for (let t = 1; t < tiedEnds.length; t++) {
      const candidate = reconstruct(tiedEnds[t]);
      const score = scoreSeq(candidate);
      if (score > bestScore) {
        bestScore = score;
        bestSeq = candidate;
      }
    }
    return bestSeq;
  }

  private findDisjointBlockInsertionIndex(blockIds: string[]): number {
    const blockRecords = blockIds
      .map((id) => this.cache.get(id))
      .filter((r): r is CachedTurnRecord => Boolean(r));
    if (blockRecords.length === 0) return this.orderedIds.length;

    const firstBlock = blockRecords[0];
    const lastBlock = blockRecords[blockRecords.length - 1];

    // 1. Compare by explicit turnNumber or shellIndex against existing records
    for (let i = 0; i < this.orderedIds.length; i++) {
      const existing = this.cache.get(this.orderedIds[i]);
      if (!existing) continue;
      const cmp = this.compareStructuralCoordinate(lastBlock, existing);
      if (cmp !== null && cmp < 0) {
        return i;
      }
    }

    // 2. Fallback to normalized scrollFraction (0 = top of chat, 1 = bottom of chat)
    if (firstBlock.scrollFraction !== null) {
      const blockMidFraction =
        lastBlock.scrollFraction !== null
          ? (firstBlock.scrollFraction + lastBlock.scrollFraction) / 2
          : firstBlock.scrollFraction;

      for (let i = 0; i < this.orderedIds.length; i++) {
        const existing = this.cache.get(this.orderedIds[i]);
        if (existing?.scrollFraction !== null && existing?.scrollFraction !== undefined) {
          if (blockMidFraction + 0.02 < existing.scrollFraction) {
            return i;
          }
          // If the newly scanned block is right at the top (<= 5%) while existing is lower (> 12%),
          // always place the top block before it.
          if (firstBlock.scrollFraction <= 0.05 && existing.scrollFraction > 0.12) {
            return i;
          }
        }
      }
    }

    return this.orderedIds.length;
  }

  /**
   * Compares two records strictly by authoritative non-pixel structural coordinates
   * (`turnNumber`, `shellIndex`, and `roleSubOrder` within the same turn/shell).
   * Returns null if neither coordinate is shared by both records.
   */
  private compareStructuralCoordinate(a: CachedTurnRecord, b: CachedTurnRecord): number | null {
    if (a.turnNumber !== null && b.turnNumber !== null) {
      if (a.turnNumber !== b.turnNumber) return a.turnNumber - b.turnNumber;
      const roleDiff = roleSubOrder(a.role) - roleSubOrder(b.role);
      if (roleDiff !== 0) return roleDiff;
    }
    if (a.shellIndex !== null && b.shellIndex !== null) {
      if (a.shellIndex !== b.shellIndex) return a.shellIndex - b.shellIndex;
      const roleDiff = roleSubOrder(a.role) - roleSubOrder(b.role);
      if (roleDiff !== 0) return roleDiff;
    }
    return null;
  }

  /**
   * Enforces global monotonicity of explicit turnNumbers (and user-before-assistant within
   * a composite turn) and live DOM document order using minimal relocation rather than
   * swapping distant slots into index 0.
   */
  private enforceStructuralInvariants(): void {
    if (this.orderedIds.length < 2) return;

    // 1. If every cached record has an explicit turnNumber, apply a guaranteed-transitive stable sort
    const records = this.orderedIds
      .map((id, idx) => ({ id, idx, rec: this.cache.get(id)! }))
      .filter((entry) => Boolean(entry.rec));

    if (records.every((r) => r.rec.turnNumber !== null)) {
      records.sort((a, b) => {
        const tnDiff = a.rec.turnNumber! - b.rec.turnNumber!;
        if (tnDiff !== 0) return tnDiff;
        const roleDiff = roleSubOrder(a.rec.role) - roleSubOrder(b.rec.role);
        if (roleDiff !== 0) return roleDiff;
        return a.idx - b.idx;
      });
      this.orderedIds = records.map((r) => r.id);
      return;
    }

    // 2. Partial-turnNumber case: minimally relocate only out-of-order numbered records
    //    relative to the longest increasing subsequence of numbered anchors.
    const numberedSlots = records.filter((r) => r.rec.turnNumber !== null);
    if (numberedSlots.length >= 2) {
      const sortedNumbered = [...numberedSlots].sort((a, b) => {
        const tnDiff = a.rec.turnNumber! - b.rec.turnNumber!;
        if (tnDiff !== 0) return tnDiff;
        const roleDiff = roleSubOrder(a.rec.role) - roleSubOrder(b.rec.role);
        if (roleDiff !== 0) return roleDiff;
        return a.idx - b.idx;
      });
      const expectedOrdIndices = sortedNumbered.map((r) => r.idx);
      const isMono = expectedOrdIndices.every((v, i) => i === 0 || v > expectedOrdIndices[i - 1]);
      if (!isMono) {
        const keepIndices = this.selectLongestIncreasingAnchors(
          sortedNumbered.map((r) => r.id),
          expectedOrdIndices
        );
        const keepIds = new Set(keepIndices.map((k) => sortedNumbered[k].id));
        const moved = sortedNumbered.filter((r) => !keepIds.has(r.id));
        this.orderedIds = this.orderedIds.filter((id) => !moved.some((m) => m.id === id));

        for (const item of moved) {
          const itemIdxInSorted = sortedNumbered.findIndex((s) => s.id === item.id);
          let insertAt = this.orderedIds.length;
          // Place immediately before the first remaining greater numbered anchor,
          // or immediately after the last remaining smaller numbered anchor.
          let foundAfterSmaller = -1;
          for (let k = itemIdxInSorted - 1; k >= 0; k--) {
            const p = this.orderedIds.indexOf(sortedNumbered[k].id);
            if (p !== -1) {
              foundAfterSmaller = p + 1;
              break;
            }
          }
          let foundBeforeLarger = -1;
          for (let k = itemIdxInSorted + 1; k < sortedNumbered.length; k++) {
            const p = this.orderedIds.indexOf(sortedNumbered[k].id);
            if (p !== -1) {
              foundBeforeLarger = p;
              break;
            }
          }
          if (foundAfterSmaller !== -1) insertAt = foundAfterSmaller;
          else if (foundBeforeLarger !== -1) insertAt = foundBeforeLarger;
          this.orderedIds.splice(insertAt, 0, item.id);
        }
      }
    }

    // 3. Ensure any currently connected live DOM nodes are in live compareDocumentPosition order
    //    using minimal LIS relocation (never teleporting a bottom node into slot 0).
    const connectedSlots: Array<{ pos: number; id: string; el: HTMLElement }> = [];
    for (let i = 0; i < this.orderedIds.length; i++) {
      const rec = this.cache.get(this.orderedIds[i]);
      if (rec?.liveElement.isConnected) {
        connectedSlots.push({ pos: i, id: rec.id, el: rec.liveElement });
      }
    }
    if (connectedSlots.length >= 2) {
      const sortedConnected = [...connectedSlots].sort((a, b) => {
        if (a.el === b.el) return 0;
        const rel = a.el.compareDocumentPosition(b.el);
        if (rel & Node.DOCUMENT_POSITION_FOLLOWING) return -1;
        if (rel & Node.DOCUMENT_POSITION_PRECEDING) return 1;
        return a.pos - b.pos;
      });
      const expectedPositions = sortedConnected.map((s) => s.pos);
      const isMono = expectedPositions.every((v, i) => i === 0 || v > expectedPositions[i - 1]);
      if (!isMono) {
        const keepIndices = this.selectLongestIncreasingAnchors(
          sortedConnected.map((s) => s.id),
          expectedPositions
        );
        const keepIds = new Set(keepIndices.map((k) => sortedConnected[k].id));
        const moved = sortedConnected.filter((s) => !keepIds.has(s.id));
        const movedIdSet = new Set(moved.map((m) => m.id));
        this.orderedIds = this.orderedIds.filter((id) => !movedIdSet.has(id));

        for (const item of moved) {
          const itemIdxInSorted = sortedConnected.findIndex((s) => s.id === item.id);
          let insertAt = this.orderedIds.length;
          let foundAfterPrev = -1;
          for (let k = itemIdxInSorted - 1; k >= 0; k--) {
            const p = this.orderedIds.indexOf(sortedConnected[k].id);
            if (p !== -1) {
              foundAfterPrev = p + 1;
              break;
            }
          }
          let foundBeforeNext = -1;
          for (let k = itemIdxInSorted + 1; k < sortedConnected.length; k++) {
            const p = this.orderedIds.indexOf(sortedConnected[k].id);
            if (p !== -1) {
              foundBeforeNext = p;
              break;
            }
          }
          if (foundAfterPrev !== -1) insertAt = foundAfterPrev;
          else if (foundBeforeNext !== -1) insertAt = foundBeforeNext;
          this.orderedIds.splice(insertAt, 0, item.id);
        }
      }
    }
  }

  private isLikelyVirtualizedThread(
    root: ParentNode,
    scrollContainer: HTMLElement | null,
    mountedCount: number
  ): boolean {
    if (scrollContainer && scrollContainer.scrollHeight > scrollContainer.clientHeight + 120) {
      return true;
    }
    const totalShells = root.querySelectorAll(TURN_SHELL_SELECTOR).length;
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
  public resolveAdaptedNodes(
    root: ParentNode,
    conversationKey: string,
    harvestOptions: HarvestOptions = {}
  ): AdaptedMessageNode[] {
    this.harvestCurrentDom(root, conversationKey, harvestOptions);
    return this.getOrderedRecords()
      .filter((record) => record.conversationKey === conversationKey)
      .map((record, idx) => {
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

  public hasAllMessageIds(messageIds: string[], conversationKey?: string): boolean {
    const targetKey = conversationKey ?? this.activeConversationKey;
    return messageIds.every((id) => {
      const rec = this.cache.get(id);
      return Boolean(rec && (!targetKey || rec.conversationKey === targetKey));
    });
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

    if (this.hasUnmountedTurnShells(root)) {
      return true;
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

  public getCachedIdentitySnapshot(): {
    elements: WeakSet<HTMLElement>;
    elementTexts: WeakMap<HTMLElement, string>;
    ids: Set<string>;
  } {
    const elements = new WeakSet<HTMLElement>();
    const elementTexts = new WeakMap<HTMLElement, string>();
    const ids = new Set<string>();
    for (const rec of this.cache.values()) {
      elements.add(rec.liveElement);
      elementTexts.set(rec.liveElement, normalizedNodeSignatureText(rec.liveElement));
      // Only exclude genuine unique message UUIDs/keys — NEVER generic positional/reusable IDs
      // like `conversation-turn-1` or `msg-001` that a brand-new conversation will immediately reuse!
      if (!isReusableOrPositionalId(rec.id)) {
        ids.add(rec.id);
      }
    }
    return { elements, elementTexts, ids };
  }

  /**
   * Checks whether the DOM currently shows signs that additional content (such as an assistant
   * response below a user prompt, lazy-loaded virtualized shells, or an active streaming/loading
   * indicator) is still pending mount or layout expansion.
   */
  public hasPendingDynamicContent(root: ParentNode): boolean {
    if (this.hasUnmountedTurnShells(root)) {
      return true;
    }

    const threadScope = root.querySelector('main, [role="main"], #thread') ?? root;
    if (threadScope.querySelector(PENDING_ACTIVITY_SELECTOR)) {
      return true;
    }

    // If the very last discovered message is a user prompt (no assistant response yet),
    // ChatGPT may still be hydrating or streaming the following assistant response.
    const ordered = this.getOrderedRecords();
    const last = ordered[ordered.length - 1];
    if (last && last.role === 'user') {
      return true;
    }

    return false;
  }

  private hasUnmountedTurnShells(root: ParentNode): boolean {
    const shells = root.querySelectorAll<HTMLElement>(
      '[data-virtualized-turn], [data-turn-key], [data-testid*="conversation-turn" i]'
    );
    if (shells.length === 0) return false;
    return Array.from(shells).some(
      (shell) =>
        !shell.closest('nav, [data-chatgpt-chrome]') &&
        !shell.querySelector(MOUNTED_TURN_CONTENT_SELECTOR)
    );
  }

  /**
   * Event-driven boundary waiter used when scrolling reaches the current bottom of a
   * dynamically growing conversation. Observes DOM mutations and container resizes, performs
   * a gentle sentinel nudge if needed, and resolves IMMEDIATELY as soon as more content or
   * height appears so scrolling continues uninterrupted.
   */
  public async waitForDynamicContentGrowth(
    options: DynamicGrowthWaitOptions
  ): Promise<DynamicGrowthResult> {
    const {
      root,
      scrollContainer,
      baseQuietMs = 1100,
      pendingQuietMs = 4200,
      maxWaitMs = 9000,
      shouldAbort,
      onHarvest,
      getMessageSignature,
      hasPendingHint,
    } = options;

    if (shouldAbort?.()) {
      return { grew: false, aborted: true, reason: 'aborted' };
    }

    const getViewportH = () => Math.max(240, scrollContainer.clientHeight);
    const getMaxScroll = () => Math.max(0, scrollContainer.scrollHeight - getViewportH());

    const startScrollHeight = scrollContainer.scrollHeight;
    const startMaxScroll = getMaxScroll();
    const startSig = getMessageSignature?.() ?? { count: 0, totalWords: 0, lastPreview: '' };

    const checkGrowth = (): DynamicGrowthResult | null => {
      if (shouldAbort?.()) {
        return { grew: false, aborted: true, reason: 'aborted' };
      }

      onHarvest?.();

      const currScrollHeight = scrollContainer.scrollHeight;
      const currMaxScroll = getMaxScroll();

      if (currScrollHeight > startScrollHeight + 6) {
        return { grew: true, aborted: false, reason: 'height' };
      }
      if (currMaxScroll > startMaxScroll + 6 || scrollContainer.scrollTop < currMaxScroll - 10) {
        return { grew: true, aborted: false, reason: 'scroll-room' };
      }

      if (getMessageSignature) {
        const currSig = getMessageSignature();
        if (
          currSig.count > startSig.count ||
          currSig.totalWords > startSig.totalWords ||
          (currSig.lastPreview !== startSig.lastPreview && currSig.lastPreview.length > 0)
        ) {
          return { grew: true, aborted: false, reason: 'messages' };
        }
      }

      return null;
    };

    const immediate = checkGrowth();
    if (immediate) return immediate;

    return new Promise<DynamicGrowthResult>((resolve) => {
      let settled = false;
      let lastActivityAt = Date.now();
      const startedAt = lastActivityAt;
      let didBoundaryNudge = false;
      let mutationObserver: MutationObserver | null = null;
      let resizeObserver: ResizeObserver | null = null;
      let pollTimer: number | null = null;
      let cancelHook: (() => void) | null = null;

      const finish = (result: DynamicGrowthResult) => {
        if (settled) return;
        settled = true;
        if (cancelHook) {
          this.activeWaitCancelCallbacks.delete(cancelHook);
          cancelHook = null;
        }
        mutationObserver?.disconnect();
        resizeObserver?.disconnect();
        if (pollTimer !== null) {
          clearInterval(pollTimer);
          pollTimer = null;
        }
        resolve(result);
      };

      cancelHook = () => {
        finish({ grew: false, aborted: true, reason: 'aborted' });
      };
      this.activeWaitCancelCallbacks.add(cancelHook);

      const evaluate = (fromObserver: boolean) => {
        if (settled) return;
        const growth = checkGrowth();
        if (growth) {
          finish(growth);
          return;
        }

        const now = Date.now();
        if (fromObserver) {
          lastActivityAt = now;
          return;
        }

        const elapsed = now - startedAt;
        const quietElapsed = now - lastActivityAt;

        // After ~360ms of quiet at the bottom, perform one gentle boundary nudge
        // (up 64px -> back to bottom) to re-trigger lazy virtualizer / IntersectionObserver sentinels.
        if (!didBoundaryNudge && quietElapsed >= 360) {
          didBoundaryNudge = true;
          const currentMax = getMaxScroll();
          if (currentMax > 80) {
            this.scrollContainerTo(scrollContainer, Math.max(0, currentMax - 64));
            setTimeout(() => {
              if (settled || shouldAbort?.()) return;
              const updatedMax = getMaxScroll();
              this.scrollContainerTo(scrollContainer, updatedMax);
              const postNudge = checkGrowth();
              if (postNudge) finish(postNudge);
            }, 60);
          }
          return;
        }

        const pending = hasPendingHint ? hasPendingHint() : this.hasPendingDynamicContent(root);
        const quietBudget = pending ? pendingQuietMs : baseQuietMs;

        if (quietElapsed >= quietBudget || elapsed >= maxWaitMs) {
          finish({ grew: false, aborted: false, reason: 'quiet' });
        }
      };

      // Observe DOM mutations on thread root or scrollContainer so appearing responses wake us instantly
      if (typeof MutationObserver !== 'undefined') {
        try {
          const observeTarget =
            (root.querySelector('main, [role="main"], #thread') as Node | null) ??
            (scrollContainer.isConnected ? scrollContainer : root);
          mutationObserver = new MutationObserver(() => {
            evaluate(true);
          });
          mutationObserver.observe(observeTarget, {
            childList: true,
            subtree: true,
            characterData: true,
          });
        } catch {
          mutationObserver = null;
        }
      }

      // Observe height/size changes directly on scrollContainer and its primary content child
      if (typeof ResizeObserver !== 'undefined') {
        try {
          resizeObserver = new ResizeObserver(() => {
            evaluate(true);
          });
          resizeObserver.observe(scrollContainer);
          const firstChild = scrollContainer.firstElementChild;
          if (firstChild instanceof HTMLElement) {
            resizeObserver.observe(firstChild);
          }
        } catch {
          resizeObserver = null;
        }
      }

      pollTimer = window.setInterval(() => {
        evaluate(false);
      }, 120);
    });
  }

  /**
   * Performs a bounded, non-destructive top-to-bottom hydration sweep across the conversation's
   * scroll container so ChatGPT's React virtualizer mounts all historical turns and triggers
   * lazy image loading, waits cleanly through dynamically loading assistant responses until
   * the true end of content settles, then restores the user's original scroll position
   * (unless interrupted by manual user scrolling).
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
      return this.harvestCurrentDom(root, conversationKey, options.harvestOptions);
    }

    const myGeneration = this.sweepGeneration;
    this.sweepCancelRequested = false;
    this.lastSweepCancelled = false;
    this.lastSweepInterrupted = false;
    const isStale = () => myGeneration !== this.sweepGeneration;
    const isCancelled = () => this.sweepCancelRequested;

    const stepDelayMs = options.stepDelayMs ?? 125;
    const maxSteps = options.maxSteps ?? 1200;
    const maxDurationMs = options.maxDurationMs ?? 90_000;
    const bottomQuietMs = options.bottomQuietMs ?? 1100;
    const pendingQuietMs = options.pendingQuietMs ?? 4200;
    const hardDeadline = Date.now() + maxDurationMs;

    const getSummarySignature = () => {
      const ordered = this.getOrderedRecords();
      let totalWords = 0;
      for (const rec of ordered) {
        totalWords += rec.summary.wordCount;
      }
      const last = ordered[ordered.length - 1];
      return {
        count: ordered.length,
        totalWords,
        lastPreview: last?.summary.previewText ?? '',
      };
    };

    const runSweep = async (): Promise<DetectedMessageSummary[]> => {
      if (isStale()) return [];

      const resolveActiveScroller = (): HTMLElement | null => {
        const currentAdapted = this.adapter.getMessageNodes(root);
        return this.findScrollContainer(root, currentAdapted[0]?.element ?? null);
      };

      let scrollContainer = resolveActiveScroller();

      // On forced refresh, if layout hasn't settled yet, yield briefly and re-resolve scroller
      if (
        options.force &&
        (!scrollContainer || scrollContainer.scrollHeight <= scrollContainer.clientHeight + 24)
      ) {
        await this.waitForPaint(140);
        if (isStale()) return [];
        scrollContainer = resolveActiveScroller();
      }

      if (!scrollContainer || scrollContainer.scrollHeight <= scrollContainer.clientHeight + 24) {
        const initial = this.harvestCurrentDom(root, conversationKey, options.harvestOptions);
        if (!isStale()) {
          this.hydratedConversationKeys.add(conversationKey);
        }
        return initial;
      }

      this.seenVirtualizedKeys.add(conversationKey);

      const originalScrollTop = scrollContainer.scrollTop;
      const originalScrollBehavior = scrollContainer.style.scrollBehavior;

      // On a forced rescan of a scrollable/virtualized chat when scrolled down (e.g., viewing Chapter 12),
      // DO NOT pre-seed the cache with the bottom viewport before jumping to top—otherwise Chapter 12
      // gets recorded at index 0 before Chapters 1..11 mount. Only capture pre-jump nodes to detect
      // whether the virtualizer has finished swapping out the bottom viewport after jumping to top.
      const preJumpElements = new Set<HTMLElement>();
      const deferInitialHarvest = Boolean(options.force && originalScrollTop > 120);
      if (deferInitialHarvest) {
        for (const node of this.adapter.getMessageNodes(root)) {
          preJumpElements.add(node.element);
        }
      } else {
        this.harvestCurrentDom(root, conversationKey, options.harvestOptions);
      }

      let userInterrupted = false;
      let reachedEnd = false;
      let lastEmittedCount = this.cache.size;

      const emitIncrementalProgressIfNeeded = () => {
        if (!options.onProgressSnapshot) return;
        if (this.cache.size !== lastEmittedCount) {
          lastEmittedCount = this.cache.size;
          options.onProgressSnapshot(this.getOrderedSummaries());
        }
      };

      const onUserScrollInput = () => {
        userInterrupted = true;
        this.lastSweepInterrupted = true;
        this.wakeActiveWaits();
      };
      const onUserKeyDown = (e: KeyboardEvent) => {
        if (
          e.key === 'ArrowUp' ||
          e.key === 'ArrowDown' ||
          e.key === 'PageUp' ||
          e.key === 'PageDown' ||
          e.key === 'Home' ||
          e.key === 'End' ||
          e.key === ' ' ||
          e.key === 'Escape'
        ) {
          userInterrupted = true;
          this.lastSweepInterrupted = true;
          this.wakeActiveWaits();
        }
      };

      const interruptTarget: EventTarget =
        typeof window !== 'undefined' ? window : scrollContainer;

      if (options.interruptOnUserScroll) {
        interruptTarget.addEventListener('wheel', onUserScrollInput, { passive: true, capture: true });
        interruptTarget.addEventListener('touchstart', onUserScrollInput, { passive: true, capture: true });
        interruptTarget.addEventListener('pointerdown', onUserScrollInput, { passive: true, capture: true });
        interruptTarget.addEventListener('keydown', onUserKeyDown as EventListener, {
          passive: true,
          capture: true,
        });
      }

      try {
        scrollContainer.style.scrollBehavior = 'auto';

        // Phase 1: Jump to top and wait until any lazy-prepended historical chunks settle
        this.scrollContainerTo(scrollContainer, 0);
        await this.waitForPaint(stepDelayMs);
        if (isStale() || userInterrupted || isCancelled()) {
          if (!isStale() && this.cache.size === 0) {
            this.harvestCurrentDom(root, conversationKey, options.harvestOptions);
          }
          return this.getOrderedSummaries();
        }

        // If we jumped from deep down in a virtualized chat, wait up to ~2 short paint cycles
        // for React to unmount the bottom viewport so we never seed the bottom turn at index 0.
        if (deferInitialHarvest && preJumpElements.size > 0) {
          for (let waitAttempt = 0; waitAttempt < 2; waitAttempt++) {
            if (isStale() || userInterrupted || isCancelled()) break;
            const currentlyMounted = this.adapter.getMessageNodes(root);
            const allStillFromBottom =
              currentlyMounted.length > 0 &&
              currentlyMounted.every((n) => preJumpElements.has(n.element));
            if (!allStillFromBottom) break;
            await this.waitForPaint(stepDelayMs);
          }
          if (isStale() || userInterrupted || isCancelled()) {
            if (!isStale() && this.cache.size === 0) {
              this.harvestCurrentDom(root, conversationKey, options.harvestOptions);
            }
            return this.getOrderedSummaries();
          }
        }

        this.promoteLazyImages(root);
        this.harvestCurrentDom(root, conversationKey, options.harvestOptions);
        emitIncrementalProgressIfNeeded();

        let topRetries = 0;
        let topStableChecks = 0;
        let prevHeight = scrollContainer.scrollHeight;
        let prevCount = this.cache.size;

        while (topRetries < 15 && Date.now() < hardDeadline) {
          if (isStale() || userInterrupted || isCancelled()) return this.getOrderedSummaries();
          if (!scrollContainer.isConnected) {
            const replacement = resolveActiveScroller();
            if (!replacement) break;
            scrollContainer = replacement;
            scrollContainer.style.scrollBehavior = 'auto';
          }
          if (scrollContainer.scrollTop > 4) {
            this.scrollContainerTo(scrollContainer, 0);
          }
          await this.waitForPaint(stepDelayMs);
          if (isStale() || userInterrupted || isCancelled()) return this.getOrderedSummaries();

          this.promoteLazyImages(root);
          this.harvestCurrentDom(root, conversationKey, options.harvestOptions);
          emitIncrementalProgressIfNeeded();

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
        // Syncs cursor to actual scrollTop every step (preventing stale-cursor skips),
        // re-validates scroller connection, and uses event-driven dynamic growth waiting
        // whenever hitting a loading boundary so newly arriving assistant responses continue scrolling.
        let steps = 0;
        let stuckAtSameTopCount = 0;

        while (steps < maxSteps && Date.now() < hardDeadline) {
          if (isStale() || userInterrupted || isCancelled()) return this.getOrderedSummaries();

          if (!scrollContainer.isConnected) {
            const replacement = resolveActiveScroller();
            if (!replacement) break;
            scrollContainer = replacement;
            scrollContainer.style.scrollBehavior = 'auto';
          }

          const viewportHeight = Math.max(240, scrollContainer.clientHeight);
          const stepPx = Math.max(220, Math.floor(viewportHeight * 0.72));
          const currentTop = scrollContainer.scrollTop;
          const maxScrollBefore = Math.max(0, scrollContainer.scrollHeight - viewportHeight);
          const sigBefore = getSummarySignature();

          // Always derive next target from ACTUAL current scrollTop (never a drifted cursor)
          const targetTop = Math.min(currentTop + stepPx, maxScrollBefore);
          this.scrollContainerTo(scrollContainer, targetTop);
          await this.waitForPaint(stepDelayMs);
          if (isStale() || userInterrupted || isCancelled()) return this.getOrderedSummaries();

          this.promoteLazyImages(root);
          this.harvestCurrentDom(root, conversationKey, options.harvestOptions);
          emitIncrementalProgressIfNeeded();

          const refreshedViewport = Math.max(240, scrollContainer.clientHeight);
          const refreshedMax = Math.max(0, scrollContainer.scrollHeight - refreshedViewport);
          const actualTop = scrollContainer.scrollTop;
          const sigAfter = getSummarySignature();

          const contentExpanded =
            refreshedMax > maxScrollBefore + 6 ||
            sigAfter.count > sigBefore.count ||
            sigAfter.totalWords > sigBefore.totalWords;

          const didMove = Math.abs(actualTop - currentTop) > 2;
          if (!didMove && !contentExpanded) {
            stuckAtSameTopCount += 1;
          } else {
            stuckAtSameTopCount = 0;
          }

          // Only consider ourselves at the current boundary based on ACTUAL scrollTop (or inability to scroll further)
          const atCurrentBottom = actualTop >= refreshedMax - 8 || stuckAtSameTopCount >= 2;

          if (atCurrentBottom) {
            if (contentExpanded) {
              // Dynamic content already grew during this step — immediately keep stepping down!
              stuckAtSameTopCount = 0;
            } else {
              // Ensure we're flush at the current bottom before waiting for dynamic responses/chunks
              if (actualTop < refreshedMax - 2) {
                this.scrollContainerTo(scrollContainer, refreshedMax);
              }

              const remainingBudget = Math.max(400, hardDeadline - Date.now());
              const waitResult = await this.waitForDynamicContentGrowth({
                root,
                scrollContainer,
                baseQuietMs: Math.min(bottomQuietMs, remainingBudget),
                pendingQuietMs: Math.min(pendingQuietMs, remainingBudget),
                maxWaitMs: Math.min(Math.max(pendingQuietMs * 2, 6000), remainingBudget),
                shouldAbort: () => isStale() || userInterrupted || isCancelled(),
                onHarvest: () => {
                  this.promoteLazyImages(root);
                  this.harvestCurrentDom(root, conversationKey, options.harvestOptions);
                  emitIncrementalProgressIfNeeded();
                },
                getMessageSignature: getSummarySignature,
                hasPendingHint: () => this.hasPendingDynamicContent(root),
              });

              if (waitResult.aborted || isStale() || userInterrupted || isCancelled()) {
                return this.getOrderedSummaries();
              }

              if (waitResult.grew) {
                // New assistant response or lazy chunk arrived! Reset stuck counter and keep scrolling!
                stuckAtSameTopCount = 0;
              } else {
                reachedEnd = true;
                break;
              }
            }
          }

          steps += 1;
        }

        if (reachedEnd && !isStale() && !userInterrupted && !isCancelled()) {
          this.hydratedConversationKeys.add(conversationKey);
        }
      } finally {
        if (options.interruptOnUserScroll) {
          interruptTarget.removeEventListener('wheel', onUserScrollInput, { capture: true });
          interruptTarget.removeEventListener('touchstart', onUserScrollInput, { capture: true });
          interruptTarget.removeEventListener('pointerdown', onUserScrollInput, { capture: true });
          interruptTarget.removeEventListener('keydown', onUserKeyDown as EventListener, {
            capture: true,
          });
        }
        if (!isStale() && !userInterrupted && !isCancelled() && scrollContainer.isConnected) {
          this.scrollContainerTo(scrollContainer, originalScrollTop);
        }
        if (scrollContainer.isConnected) {
          scrollContainer.style.scrollBehavior = originalScrollBehavior;
        }
      }

      if (isStale()) return [];
      return this.harvestCurrentDom(root, conversationKey, options.harvestOptions);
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
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      const done = () => {
        if (settled) return;
        settled = true;
        this.activeWaitCancelCallbacks.delete(done);
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        resolve();
      };
      this.activeWaitCancelCallbacks.add(done);
      timer = setTimeout(() => {
        if (settled) return;
        if (typeof requestAnimationFrame === 'function') {
          requestAnimationFrame(() => requestAnimationFrame(done));
        } else {
          done();
        }
      }, ms);
    });
  }

  private getOrderedRecords(): CachedTurnRecord[] {
    const ordered: CachedTurnRecord[] = [];
    const seen = new Set<string>();
    const activeKey = this.activeConversationKey;

    for (const id of this.orderedIds) {
      const rec = this.cache.get(id);
      if (rec && !seen.has(id) && (!activeKey || rec.conversationKey === activeKey)) {
        seen.add(id);
        ordered.push(rec);
      }
    }

    // Defensive safety: append any cached record not yet in orderedIds
    for (const [id, rec] of this.cache.entries()) {
      if (!seen.has(id) && (!activeKey || rec.conversationKey === activeKey)) {
        seen.add(id);
        ordered.push(rec);
      }
    }

    return ordered;
  }
}
