import { extractMessagesForCollection } from '../core/collection/collectionExtractor';
import { ConversationHydrator } from '../core/dom/conversationHydrator';
import { ChatGptDomAdapter } from '../core/dom/domAdapter';
import { MessageDetector } from '../core/dom/messageDetector';
import { SourceNavigator } from '../core/dom/sourceNavigator';
import { ContentExtractionEngine } from '../core/extraction/extractionEngine';
import {
  parseMessageDeepLinkHash,
  type ParsedSourceTarget,
} from '../core/navigation/sourceLinks';
import { DocumentOrganizer } from '../core/organizer/documentOrganizer';
import { AssetManager, decodeDataUri, type BinaryFetcher } from '../core/packaging/assetManager';
import { HtmlDocumentRenderer } from '../core/renderers/htmlRenderer';
import { MarkdownRenderer } from '../core/renderers/markdownRenderer';
import {
  base64ToUint8Array,
  uint8ArrayToBase64,
  type ConversationChangedNotification,
  type ExtensionRequest,
  type ExtensionResponse,
  type FetchAssetBytesResponse,
  type PendingNavigationResponse,
} from './protocol';

declare global {
  interface Window {
    __EXPORTINO_CONTENT_INITIALIZED__?: boolean;
  }
}

if (!window.__EXPORTINO_CONTENT_INITIALIZED__) {
  window.__EXPORTINO_CONTENT_INITIALIZED__ = true;
  initExportinoContentScript();
}

function initExportinoContentScript(): void {
  const adapter = new ChatGptDomAdapter();
  const detector = new MessageDetector(adapter);
  const hydrator = new ConversationHydrator(adapter, detector);
  const sourceNavigator = new SourceNavigator(adapter, hydrator);
  const engine = new ContentExtractionEngine(adapter);
  const organizer = new DocumentOrganizer();
  const markdownRenderer = new MarkdownRenderer();
  const htmlRenderer = new HtmlDocumentRenderer();

  // Capture any deep-link hash immediately before ChatGPT's SPA router can clear it
  const bootHashTarget = parseMessageDeepLinkHash(window.location.hash);

  const extensionBinaryFetcher: BinaryFetcher = async (rawUrl: string) => {
    if (rawUrl.startsWith('data:')) {
      const decoded = decodeDataUri(rawUrl);
      if (!decoded) throw new Error('Invalid data URI');
      return decoded;
    }

    let resolvedUrl = rawUrl;
    if (!rawUrl.startsWith('blob:')) {
      try {
        resolvedUrl = new URL(rawUrl, window.location.href).href;
      } catch {
        resolvedUrl = rawUrl;
      }
    }

    if (resolvedUrl.startsWith('blob:')) {
      const res = await fetch(resolvedUrl);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return {
        bytes: new Uint8Array(await res.arrayBuffer()),
        mimeType: res.headers.get('content-type') ?? undefined,
      };
    }

    if (resolvedUrl.startsWith(window.location.origin)) {
      try {
        const res = await fetch(resolvedUrl, { credentials: 'include' });
        if (res.ok) {
          const bytes = new Uint8Array(await res.arrayBuffer());
          const mimeType = res.headers.get('content-type') ?? undefined;
          if (bytes.byteLength > 0 && !(mimeType && mimeType.toLowerCase().includes('text/html'))) {
            return { bytes, mimeType };
          }
        }
      } catch {
        // Fall through to service worker fetch
      }
    }

    const response = await chrome.runtime.sendMessage<ExtensionRequest, ExtensionResponse>({
      type: 'FETCH_ASSET_BYTES',
      url: resolvedUrl,
    });

    if (!response || !response.ok) {
      throw new Error(response && !response.ok ? response.error : 'Background fetch unavailable');
    }
    const fetchResp = response as FetchAssetBytesResponse;
    return {
      bytes: base64ToUint8Array(fetchResp.base64),
      mimeType: fetchResp.mimeType,
    };
  };

  const extractChatPathId = (url: string): string | null => {
    const match = url.match(/\/(?:c|g\/[^/]+\/c|share|project\/[^/]+\/c)\/([a-zA-Z0-9_-]+)/);
    return match?.[1] ?? null;
  };

  const getRouteKey = () => `${window.location.pathname}${window.location.search}`;

  const getConversationMeta = () => {
    const conversationUrl = window.location.href;
    const conversationId = adapter.getConversationId(document, conversationUrl);
    const conversationTitle = adapter.getConversationTitle(document);
    const conversationKey = `${conversationId}::${window.location.pathname}${window.location.search}`;
    return { conversationId, conversationTitle, conversationUrl, conversationKey };
  };

  const runtimeInstanceId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

  let lastSnapshotSignature = '';
  let snapshotSeqCounter = 0;
  let lastObservedUrl = window.location.href;
  let lastObservedRoute = getRouteKey();
  let lastObservedChatId = extractChatPathId(window.location.href);
  let lastObservedTitle = document.title;
  let lastQuickDomProbe = '';
  let debounceTimer: number | null = null;
  let maxWaitTimer: number | null = null;
  let routePollTimer: number | null = null;
  let transitionTimers: number[] = [];
  let observer: MutationObserver | null = null;

  /**
   * During a ChatGPT SPA route transition (e.g. /c/old-id -> / New Chat, or /c/old-id -> /c/new-id),
   * window.location updates immediately before React unmounts the previous thread's DOM.
   * Recording the previous route's message elements (+ their text signatures) and genuine unique
   * message UUIDs prevents poisoning the new conversation's cache, while immediately allowing
   * React-reused containers whose text changed and never blocking reusable positional IDs.
   */
  let staleGuard: {
    targetRoute: string;
    expiresAt: number;
    elements: WeakSet<HTMLElement>;
    elementTexts: WeakMap<HTMLElement, string>;
    ids: Set<string>;
  } | null = null;

  const STALE_GUARD_TTL_MS = 15_000;

  const isReusablePositionalId = (id: string): boolean =>
    /^msg-\d+$/.test(id) || /^conversation-turn-\d+/i.test(id) || /^msg-fp-/.test(id);

  const clearTransitionTimers = () => {
    for (const t of transitionTimers) {
      window.clearTimeout(t);
    }
    transitionTimers = [];
  };

  const captureStaleGuardFromCurrentDom = (targetRoute: string) => {
    const snapshot = hydrator.getCachedIdentitySnapshot();
    const currentlyMounted = adapter.getMessageNodes(document);
    for (const node of currentlyMounted) {
      snapshot.elements.add(node.element);
      snapshot.elementTexts.set(
        node.element,
        (node.element.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 160)
      );
      if (!isReusablePositionalId(node.id)) {
        snapshot.ids.add(node.id);
      }
    }
    // If a previous staleGuard is still active (e.g., rapid A -> B -> C before B mounted),
    // also keep any currently visible stale elements guarded.
    staleGuard = {
      targetRoute,
      expiresAt: Date.now() + STALE_GUARD_TTL_MS,
      elements: snapshot.elements,
      elementTexts: snapshot.elementTexts,
      ids: snapshot.ids,
    };
  };

  const getActiveStaleHarvestOptions = () => {
    if (staleGuard && Date.now() > staleGuard.expiresAt) {
      staleGuard = null;
    }
    return staleGuard
      ? {
          excludeElements: staleGuard.elements,
          excludeElementTexts: staleGuard.elementTexts,
          excludeIds: staleGuard.ids,
        }
      : undefined;
  };

  const handleRouteChangeIfNeeded = (): boolean => {
    const currentRoute = getRouteKey();
    if (currentRoute === lastObservedRoute) {
      return false;
    }

    const nextChatId = extractChatPathId(window.location.href);
    const prevChatId = lastObservedChatId;

    // Distinguish between:
    // (A) First-message URL assignment: '/' -> '/c/<new-uuid>' when the user sent their first prompt on New Chat.
    //     Only skip staleGuard when no prior staleGuard is active AND '/' wasn't holding a multi-turn thread.
    // (B) Actual navigation away from a chat: '/c/<old-uuid>' -> '/' (New Chat), '/c/<old>' -> '/c/<new>', or clicking a saved chat from '/'.
    const currentDomTurns = adapter.getMessageNodes(document);
    const hasActiveStaleGuard = Boolean(staleGuard && Date.now() <= staleGuard.expiresAt);
    const looksLikeFirstTurnCreation =
      !hasActiveStaleGuard &&
      prevChatId === null &&
      nextChatId !== null &&
      currentDomTurns.length <= 2;

    if (looksLikeFirstTurnCreation) {
      staleGuard = null;
    } else {
      captureStaleGuardFromCurrentDom(currentRoute);
    }

    hydrator.clearCache();
    lastSnapshotSignature = '';
    lastQuickDomProbe = '';
    lastObservedUrl = window.location.href;
    lastObservedRoute = currentRoute;
    lastObservedChatId = nextChatId;
    lastObservedTitle = document.title;

    clearTransitionTimers();
    // Covers fast SPA swaps as well as slow-loading threads and post-staleGuard-expiry reconciliation
    transitionTimers = [100, 280, 650, 1300, 2500, 4500, 8000, STALE_GUARD_TTL_MS + 150].map(
      (delay) =>
        window.setTimeout(() => {
          emitConversationUpdateIfChanged();
        }, delay)
    );

    return true;
  };

  const verifyExtractionConversationMatch = (
    expectedConversationId: string | undefined,
    activeMeta: ReturnType<typeof getConversationMeta>,
    selectedMessageIds: string[]
  ): string | null => {
    if (!expectedConversationId) return null;
    if (expectedConversationId === activeMeta.conversationId) return null;

    // Permit legitimate first-message URL assignment ('conv-new-chat' -> 'conv-<uuid>')
    // only when every requested message ID is confirmed present in the active conversation.
    if (
      expectedConversationId === 'conv-new-chat' &&
      activeMeta.conversationId !== 'conv-new-chat' &&
      hydrator.hasAllMessageIds(selectedMessageIds, activeMeta.conversationKey)
    ) {
      return null;
    }

    return 'Active ChatGPT conversation changed since your selection. Refresh the panel and re-select messages to export.';
  };

  const scanCurrentDocument = () => {
    handleRouteChangeIfNeeded();

    if (staleGuard && Date.now() > staleGuard.expiresAt) {
      staleGuard = null;
    }

    const meta = getConversationMeta();
    const messages = hydrator.harvestCurrentDom(
      document,
      meta.conversationKey,
      staleGuard
        ? {
            excludeElements: staleGuard.elements,
            excludeElementTexts: staleGuard.elementTexts,
            excludeIds: staleGuard.ids,
          }
        : undefined
    );

    // Once brand-new DOM elements for the destination route have mounted, clear the stale guard
    if (staleGuard && messages.length > 0) {
      staleGuard = null;
    }

    const isTransitioning = Boolean(staleGuard && messages.length === 0);
    const diag = adapter.getLastDiagnostics();
    return { ...meta, messages, diag, isTransitioning };
  };

  const isExtensionContextValid = (): boolean => {
    try {
      return Boolean(chrome.runtime?.id);
    } catch {
      return false;
    }
  };

  const navApi = (window as unknown as { navigation?: EventTarget }).navigation;

  const cleanup = () => {
    if (debounceTimer !== null) {
      window.clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    if (maxWaitTimer !== null) {
      window.clearTimeout(maxWaitTimer);
      maxWaitTimer = null;
    }
    if (routePollTimer !== null) {
      window.clearInterval(routePollTimer);
      routePollTimer = null;
    }
    clearTransitionTimers();
    if (navApi && typeof navApi.removeEventListener === 'function') {
      navApi.removeEventListener('navigate', scheduleUpdate);
      navApi.removeEventListener('navigatesuccess', scheduleUpdate);
    }
    observer?.disconnect();
    observer = null;
  };

  const pushSnapshotNotification = (
    scan: ReturnType<typeof scanCurrentDocument>,
    explicitSeq?: number
  ) => {
    const signature = [
      scan.conversationUrl,
      scan.conversationId,
      scan.conversationTitle ?? '',
      String(scan.messages.length),
      scan.messages
        .map((m) => `${m.index}:${m.id}:${m.role}:${m.wordCount}:${m.previewText.slice(0, 64)}`)
        .join(','),
    ].join('|');

    if (signature === lastSnapshotSignature) return;
    lastSnapshotSignature = signature;

    const seq = explicitSeq ?? ++snapshotSeqCounter;
    const notification: ConversationChangedNotification = {
      type: 'CONVERSATION_CHANGED',
      conversationId: scan.conversationId,
      conversationTitle: scan.conversationTitle,
      conversationUrl: scan.conversationUrl,
      messages: scan.messages,
      snapshotSeq: seq,
      runtimeInstanceId,
    };
    chrome.runtime.sendMessage(notification).catch(() => {
      // Side Panel may be closed
    });
  };

  const emitConversationUpdateIfChanged = () => {
    if (!isExtensionContextValid()) {
      cleanup();
      return;
    }

    if (hydrator.isSweeping() || sourceNavigator.isNavigating()) {
      return;
    }

    if (debounceTimer !== null) {
      window.clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    if (maxWaitTimer !== null) {
      window.clearTimeout(maxWaitTimer);
      maxWaitTimer = null;
    }

    try {
      // Passive harvest only: accumulate newly scrolled turns smoothly without ever hijacking the user's scroll position.
      const scan = scanCurrentDocument();
      lastObservedUrl = scan.conversationUrl;
      pushSnapshotNotification(scan);
    } catch {
      // Ignore transient DOM states during route transitions
    }
  };

  const scheduleUpdate = () => {
    if (!isExtensionContextValid()) {
      cleanup();
      return;
    }

    if (handleRouteChangeIfNeeded()) {
      // Route changed: immediately emit empty/new snapshot so Side Panel clears stale turns right away
      emitConversationUpdateIfChanged();
      return;
    }

    // Do not react to scroll/DOM mutations generated by our own hydration sweep or deep-link navigation
    if (hydrator.isSweeping() || sourceNavigator.isNavigating()) {
      return;
    }

    if (window.location.href !== lastObservedUrl) {
      lastObservedUrl = window.location.href;
    }

    if (debounceTimer !== null) {
      window.clearTimeout(debounceTimer);
    }
    debounceTimer = window.setTimeout(() => {
      emitConversationUpdateIfChanged();
    }, 220);

    if (maxWaitTimer === null) {
      maxWaitTimer = window.setTimeout(() => {
        emitConversationUpdateIfChanged();
      }, 900);
    }
  };

  // Deduplicated source navigation runner (handles boot hash, background pending target, hashchange, and Side Panel clicks)
  let inFlightNavKey: string | null = null;
  let lastCompletedNav: { key: string; at: number } | null = null;

  const getTargetKey = (t: ParsedSourceTarget): string =>
    `${t.messageId ?? ''}|${t.role ?? ''}|${t.index ?? ''}|${t.snippet ?? ''}`;

  const executeSourceNavigation = async (target: ParsedSourceTarget) => {
    const key = getTargetKey(target);
    if (inFlightNavKey === key) {
      return { found: true as const };
    }
    if (lastCompletedNav && lastCompletedNav.key === key && Date.now() - lastCompletedNav.at < 2500) {
      return { found: true as const };
    }

    inFlightNavKey = key;
    try {
      const result = await sourceNavigator.navigateToTarget(document, target, {
        maxWaitMs: 12_000,
      });
      if (result.found) {
        lastCompletedNav = { key, at: Date.now() };
      }
      scheduleUpdate();
      return result;
    } finally {
      if (inFlightNavKey === key) {
        inFlightNavKey = null;
      }
    }
  };

  const checkInitialNavigationTarget = async () => {
    if (bootHashTarget) {
      await executeSourceNavigation(bootHashTarget);
      return;
    }

    if (!isExtensionContextValid()) return;
    try {
      const res = await chrome.runtime.sendMessage<ExtensionRequest, ExtensionResponse>({
        type: 'GET_PENDING_NAVIGATION',
      });
      if (res && res.ok) {
        const pending = (res as PendingNavigationResponse).target;
        if (pending) {
          await executeSourceNavigation(pending);
        }
      }
    } catch {
      // Background service worker may be idle or unavailable
    }
  };

  if (document.documentElement) {
    observer = new MutationObserver(() => {
      scheduleUpdate();
    });
    observer.observe(document.documentElement, {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
      attributeFilter: [
        'data-message-id',
        'data-turn-id',
        'data-turn',
        'data-message-author-role',
        'data-final-response',
        'data-chatgpt-search-unit-key',
        'data-content-search-unit-key',
        'data-testid',
      ],
    });
  }

  // Lightweight SPA URL + DOM reconciliation watcher:
  // Catches main-world history.pushState/replaceState navigations, title updates, same-route
  // New Chat resets, and quiet streaming completions without ever touching user scroll position.
  const computeQuickDomProbe = (): string => {
    const scope = document.querySelector('main, [role="main"], #thread') ?? document.body;
    if (!scope) return '';
    const turns = scope.querySelectorAll(
      '[data-chatgpt-search-unit-key], [data-content-search-unit-key], [data-chatgpt-assistant-response], [data-message-author-role], [data-turn], [data-testid*="conversation-turn" i]'
    );
    const firstTurn = turns.length > 0 ? turns[0] : null;
    const lastTurn = turns.length > 0 ? turns[turns.length - 1] : null;
    const firstHead = firstTurn ? (firstTurn.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 32) : '';
    const lastLen = lastTurn ? (lastTurn.textContent?.length ?? 0) : 0;
    const lastHead = lastTurn ? (lastTurn.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 32) : '';
    return `${turns.length}:${lastLen}:${firstHead}:${lastHead}`;
  };

  routePollTimer = window.setInterval(() => {
    if (!isExtensionContextValid()) {
      cleanup();
      return;
    }
    if (hydrator.isSweeping() || sourceNavigator.isNavigating()) {
      return;
    }
    const routeChanged = getRouteKey() !== lastObservedRoute;
    const titleChanged = document.title !== lastObservedTitle;
    const probe = computeQuickDomProbe();
    const domChanged = probe !== lastQuickDomProbe;

    if (routeChanged || titleChanged || domChanged) {
      lastObservedTitle = document.title;
      lastQuickDomProbe = probe;
      scheduleUpdate();
    }
  }, 300);

  if (navApi && typeof navApi.addEventListener === 'function') {
    navApi.addEventListener('navigate', scheduleUpdate);
    navApi.addEventListener('navigatesuccess', scheduleUpdate);
  }

  document.addEventListener('scroll', scheduleUpdate, { capture: true, passive: true });
  window.addEventListener('popstate', scheduleUpdate);
  window.addEventListener('pageshow', scheduleUpdate);
  window.addEventListener('focus', scheduleUpdate);
  window.addEventListener('hashchange', () => {
    const hashTarget = parseMessageDeepLinkHash(window.location.hash);
    if (hashTarget) {
      void executeSourceNavigation(hashTarget);
    }
    scheduleUpdate();
  });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      scheduleUpdate();
    }
  });

  scheduleUpdate();
  void checkInitialNavigationTarget();

  chrome.runtime.onMessage.addListener(
    (
      request: ExtensionRequest,
      _sender: chrome.runtime.MessageSender,
      sendResponse: (response: ExtensionResponse) => void
    ) => {
      if (request.type === 'SCROLL_TO_MESSAGE') {
        (async () => {
          try {
            const result = await executeSourceNavigation(request.target);
            sendResponse({
              ok: true,
              found: result.found,
              matchedBy: 'matchedBy' in result ? result.matchedBy : undefined,
              role: 'role' in result ? result.role : undefined,
            });
          } catch (err) {
            sendResponse({
              ok: false,
              error: err instanceof Error ? err.message : String(err),
            });
          }
        })();
        return true;
      }

      if (request.type === 'CANCEL_HYDRATION') {
        try {
          const cancelled = hydrator.cancelActiveSweep();
          const scan = scanCurrentDocument();
          const seq = ++snapshotSeqCounter;
          pushSnapshotNotification(scan, seq);
          sendResponse({
            ok: true,
            cancelled,
            conversationId: scan.conversationId,
            conversationTitle: scan.conversationTitle,
            conversationUrl: scan.conversationUrl,
            messages: scan.messages,
            snapshotSeq: seq,
            runtimeInstanceId,
          });
        } catch (err) {
          sendResponse({
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          });
        }
        return false;
      }

      if (request.type === 'RESET_CACHE') {
        try {
          hydrator.cancelActiveSweep();
          handleRouteChangeIfNeeded();
          clearTransitionTimers();
          if (debounceTimer !== null) {
            window.clearTimeout(debounceTimer);
            debounceTimer = null;
          }
          if (maxWaitTimer !== null) {
            window.clearTimeout(maxWaitTimer);
            maxWaitTimer = null;
          }
          // Keep an active staleGuard protecting the current destination route so clicking
          // Reset followed by Rescan never re-harvests lingering DOM nodes from the previous chat.
          if (staleGuard && staleGuard.targetRoute !== getRouteKey()) {
            staleGuard = null;
          }
          hydrator.clearCache();
          lastSnapshotSignature = '';
          lastQuickDomProbe = computeQuickDomProbe();
          sendResponse({ ok: true, cleared: true });
        } catch (err) {
          sendResponse({
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          });
        }
        return false;
      }

      if (request.type === 'SCAN_CONVERSATION') {
        if (request.forceHydrate) {
          (async () => {
            try {
              handleRouteChangeIfNeeded();
              const meta = getConversationMeta();
              const expectedConvKey = meta.conversationKey;
              await hydrator.hydrateFullConversation(document, expectedConvKey, {
                force: true,
                interruptOnUserScroll: true,
                harvestOptions: getActiveStaleHarvestOptions(),
                onProgressSnapshot: (progressMessages) => {
                  const latestMeta = getConversationMeta();
                  // Never emit progress snapshots from a superseded conversation under the new chat's identity
                  if (latestMeta.conversationKey !== expectedConvKey) return;
                  pushSnapshotNotification({
                    ...latestMeta,
                    messages: progressMessages,
                    diag: adapter.getLastDiagnostics(),
                    isTransitioning: false,
                  });
                },
              });
              const wasCancelled = hydrator.wasLastSweepCancelled();
              const wasInterrupted = hydrator.wasLastSweepInterrupted();
              const scan = scanCurrentDocument();
              const seq = ++snapshotSeqCounter;
              pushSnapshotNotification(scan, seq);
              console.debug('[Exportino] SCAN_CONVERSATION (hydrated)', {
                url: scan.conversationUrl,
                strategy: scan.diag.strategy,
                scope: scan.diag.scope,
                count: scan.messages.length,
                roles: scan.messages.map((m) => m.role),
                cancelled: wasCancelled,
                interrupted: wasInterrupted,
              });
              sendResponse({
                ok: true,
                conversationId: scan.conversationId,
                conversationTitle: scan.conversationTitle,
                conversationUrl: scan.conversationUrl,
                messages: scan.messages,
                isTransitioning: scan.isTransitioning,
                cancelled: wasCancelled,
                interrupted: wasInterrupted,
                snapshotSeq: seq,
                runtimeInstanceId,
              });
            } catch (err) {
              sendResponse({
                ok: false,
                error: err instanceof Error ? err.message : String(err),
              });
            }
          })();
          return true;
        }

        try {
          const scan = scanCurrentDocument();
          const seq = ++snapshotSeqCounter;
          console.debug('[Exportino] SCAN_CONVERSATION', {
            url: scan.conversationUrl,
            strategy: scan.diag.strategy,
            scope: scan.diag.scope,
            count: scan.messages.length,
            mainCount: scan.diag.mainCount,
            isTransitioning: scan.isTransitioning,
          });
          sendResponse({
            ok: true,
            conversationId: scan.conversationId,
            conversationTitle: scan.conversationTitle,
            conversationUrl: scan.conversationUrl,
            messages: scan.messages,
            isTransitioning: scan.isTransitioning,
            snapshotSeq: seq,
            runtimeInstanceId,
          });
        } catch (err) {
          sendResponse({
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          });
        }
        return false;
      }

      if (request.type === 'EXTRACT_FOR_COLLECTION') {
        (async () => {
          try {
            handleRouteChangeIfNeeded();
            const harvestOpts = getActiveStaleHarvestOptions();
            const meta = getConversationMeta();
            hydrator.harvestCurrentDom(document, meta.conversationKey, harvestOpts);

            const mismatchError = verifyExtractionConversationMatch(
              request.expectedConversationId,
              meta,
              request.selectedMessageIds
            );
            if (mismatchError) {
              sendResponse({ ok: false, error: mismatchError });
              return;
            }

            if (
              request.selectedMessageIds.length > 0 &&
              !hydrator.hasAllMessageIds(request.selectedMessageIds, meta.conversationKey)
            ) {
              await hydrator.hydrateFullConversation(document, meta.conversationKey, {
                harvestOptions: getActiveStaleHarvestOptions(),
              });
              pushSnapshotNotification(scanCurrentDocument());
            }

            // Re-verify active conversation after any async hydration sweep
            const postHydrateMeta = getConversationMeta();
            if (postHydrateMeta.conversationKey !== meta.conversationKey) {
              sendResponse({
                ok: false,
                error:
                  'Active ChatGPT conversation changed while preparing messages. Please try again.',
              });
              return;
            }

            const preResolvedNodes = hydrator.resolveAdaptedNodes(
              document,
              postHydrateMeta.conversationKey,
              getActiveStaleHarvestOptions()
            );

            const entries = await extractMessagesForCollection(document, {
              selectedMessageIds: request.selectedMessageIds,
              preResolvedNodes,
              conversationIdOverride: postHydrateMeta.conversationId,
              conversationUrl: postHydrateMeta.conversationUrl,
              binaryFetcher: extensionBinaryFetcher,
            });

            const serialized = entries.map((entry) => ({
              source: entry.source,
              extracted: entry.extracted,
              assetKeyMap: entry.assetKeyMap,
              diagnostics: entry.diagnostics,
              previewText: entry.previewText,
              wordCount: entry.wordCount,
              features: entry.features,
              assets: entry.assets.map((a) => ({
                storageKey: a.storageKey,
                metadata: a.metadata,
                base64: uint8ArrayToBase64(a.bytes),
              })),
            }));

            sendResponse({
              ok: true,
              entries: serialized,
            });
          } catch (err) {
            sendResponse({
              ok: false,
              error: err instanceof Error ? err.message : String(err),
            });
          }
        })();
        return true;
      }

      if (request.type === 'EXTRACT_AND_ORGANIZE') {
        (async () => {
          try {
            handleRouteChangeIfNeeded();
            const harvestOpts = getActiveStaleHarvestOptions();
            const meta = getConversationMeta();
            hydrator.harvestCurrentDom(document, meta.conversationKey, harvestOpts);

            const mismatchError = verifyExtractionConversationMatch(
              request.expectedConversationId,
              meta,
              request.selectedMessageIds
            );
            if (mismatchError) {
              sendResponse({ ok: false, error: mismatchError });
              return;
            }

            if (
              request.selectedMessageIds.length > 0 &&
              !hydrator.hasAllMessageIds(request.selectedMessageIds, meta.conversationKey)
            ) {
              await hydrator.hydrateFullConversation(document, meta.conversationKey, {
                harvestOptions: getActiveStaleHarvestOptions(),
              });
              pushSnapshotNotification(scanCurrentDocument());
            }

            const postHydrateMeta = getConversationMeta();
            if (postHydrateMeta.conversationKey !== meta.conversationKey) {
              sendResponse({
                ok: false,
                error:
                  'Active ChatGPT conversation changed while preparing export. Please refresh and try again.',
              });
              return;
            }

            const preResolvedNodes = hydrator.resolveAdaptedNodes(
              document,
              postHydrateMeta.conversationKey,
              getActiveStaleHarvestOptions()
            );

            const assetManager = new AssetManager(extensionBinaryFetcher);
            const extracted = await engine.extract(document, {
              selectedMessageIds: request.selectedMessageIds,
              expectedConversationId: postHydrateMeta.conversationId,
              preResolvedNodes,
              conversationUrl: postHydrateMeta.conversationUrl,
              assetManager,
            });

            const semanticDoc = organizer.organize({
              conversationTitle: extracted.conversationTitle,
              messages: extracted.messages,
              references: extracted.references,
              assets: assetManager.getAllMetadata(),
              diagnostics: extracted.diagnostics,
            });

            const renderOpts = {
              includeSourceLinks: request.includeSourceLinks === true,
              includeTableOfContents: request.includeTableOfContents === true,
            };

            let primaryFilename = 'document.md';
            let mimeType = 'text/markdown;charset=utf-8';
            let renderedContent = '';

            if (request.format === 'pdf') {
              // PDF binary generation runs in the Side Panel so content.js stays lean
              primaryFilename = 'document.pdf';
              mimeType = 'application/pdf';
              renderedContent = '';
            } else {
              const renderer = request.format === 'html' ? htmlRenderer : markdownRenderer;
              const rendered = renderer.render(semanticDoc, renderOpts);
              primaryFilename = rendered.primaryFilename;
              mimeType = rendered.mimeType;
              renderedContent = rendered.content;
            }

            const serializedAssets = assetManager.getAllAssets().map((stored) => ({
              id: stored.metadata.id,
              relativePath: stored.metadata.relativePath,
              mimeType: stored.metadata.mimeType,
              sha256: stored.metadata.sha256,
              base64: uint8ArrayToBase64(stored.bytes),
            }));

            sendResponse({
              ok: true,
              document: semanticDoc,
              primaryFilename,
              mimeType,
              renderedContent,
              assets: serializedAssets,
            });
          } catch (err) {
            sendResponse({
              ok: false,
              error: err instanceof Error ? err.message : String(err),
            });
          }
        })();
        return true;
      }

      return false;
    }
  );
}
