import { extractMessagesForCollection } from '../core/collection/collectionExtractor';
import { ConversationHydrator } from '../core/dom/conversationHydrator';
import { ChatGptDomAdapter } from '../core/dom/domAdapter';
import { MessageDetector } from '../core/dom/messageDetector';
import { ContentExtractionEngine } from '../core/extraction/extractionEngine';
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
  const engine = new ContentExtractionEngine(adapter);
  const organizer = new DocumentOrganizer();
  const markdownRenderer = new MarkdownRenderer();
  const htmlRenderer = new HtmlDocumentRenderer();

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

  const getConversationMeta = () => {
    const conversationUrl = window.location.href;
    const conversationId = adapter.getConversationId(document, conversationUrl);
    const conversationTitle = adapter.getConversationTitle(document);
    const conversationKey = `${conversationId}::${window.location.pathname}`;
    return { conversationId, conversationTitle, conversationUrl, conversationKey };
  };

  const scanCurrentDocument = () => {
    const meta = getConversationMeta();
    const messages = hydrator.harvestCurrentDom(document, meta.conversationKey);
    const diag = adapter.getLastDiagnostics();
    return { ...meta, messages, diag };
  };

  let lastSnapshotSignature = '';
  let lastObservedUrl = window.location.href;
  let debounceTimer: number | null = null;
  let maxWaitTimer: number | null = null;
  let observer: MutationObserver | null = null;

  const isExtensionContextValid = (): boolean => {
    try {
      return Boolean(chrome.runtime?.id);
    } catch {
      return false;
    }
  };

  const cleanup = () => {
    if (debounceTimer !== null) {
      window.clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    if (maxWaitTimer !== null) {
      window.clearTimeout(maxWaitTimer);
      maxWaitTimer = null;
    }
    observer?.disconnect();
    observer = null;
  };

  const pushSnapshotNotification = (scan: ReturnType<typeof scanCurrentDocument>) => {
    const signature = [
      scan.conversationUrl,
      scan.conversationId,
      scan.conversationTitle ?? '',
      String(scan.messages.length),
      scan.messages.map((m) => `${m.id}:${m.role}:${m.wordCount}`).join(','),
    ].join('|');

    if (signature === lastSnapshotSignature) return;
    lastSnapshotSignature = signature;

    const notification: ConversationChangedNotification = {
      type: 'CONVERSATION_CHANGED',
      conversationId: scan.conversationId,
      conversationTitle: scan.conversationTitle,
      conversationUrl: scan.conversationUrl,
      messages: scan.messages,
    };
    chrome.runtime.sendMessage(notification).catch(() => {
      // Side Panel may be closed
    });
  };

  const triggerBackgroundHydrationIfNeeded = (conversationKey: string) => {
    if (!hydrator.needsHydrationSweep(document, conversationKey)) return;
    void hydrator
      .hydrateFullConversation(document, conversationKey)
      .then(() => {
        if (!isExtensionContextValid()) return;
        const hydratedScan = scanCurrentDocument();
        pushSnapshotNotification(hydratedScan);
      })
      .catch(() => {
        // Ignore transient route transition cancellations
      });
  };

  const emitConversationUpdateIfChanged = () => {
    if (!isExtensionContextValid()) {
      cleanup();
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
      const scan = scanCurrentDocument();
      lastObservedUrl = scan.conversationUrl;
      pushSnapshotNotification(scan);

      if (scan.messages.length > 0 && hydrator.needsHydrationSweep(document, scan.conversationKey)) {
        triggerBackgroundHydrationIfNeeded(scan.conversationKey);
      }
    } catch {
      // Ignore transient DOM states during route transitions
    }
  };

  const scheduleUpdate = () => {
    if (!isExtensionContextValid()) {
      cleanup();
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
    }, 250);

    if (maxWaitTimer === null) {
      maxWaitTimer = window.setTimeout(() => {
        emitConversationUpdateIfChanged();
      }, 1000);
    }
  };

  if (document.documentElement) {
    observer = new MutationObserver(() => {
      scheduleUpdate();
    });
    observer.observe(document.documentElement, {
      childList: true,
      subtree: true,
    });
  }

  document.addEventListener('scroll', scheduleUpdate, { capture: true, passive: true });
  window.addEventListener('popstate', scheduleUpdate);
  window.addEventListener('hashchange', scheduleUpdate);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      scheduleUpdate();
    }
  });

  scheduleUpdate();

  chrome.runtime.onMessage.addListener(
    (
      request: ExtensionRequest,
      _sender: chrome.runtime.MessageSender,
      sendResponse: (response: ExtensionResponse) => void
    ) => {
      if (request.type === 'SCAN_CONVERSATION') {
        if (request.forceHydrate) {
          (async () => {
            try {
              const meta = getConversationMeta();
              await hydrator.hydrateFullConversation(document, meta.conversationKey, { force: true });
              const scan = scanCurrentDocument();
              console.debug('[Exportino] SCAN_CONVERSATION (hydrated)', {
                url: scan.conversationUrl,
                strategy: scan.diag.strategy,
                scope: scan.diag.scope,
                count: scan.messages.length,
                roles: scan.messages.map((m) => m.role),
              });
              sendResponse({
                ok: true,
                conversationId: scan.conversationId,
                conversationTitle: scan.conversationTitle,
                conversationUrl: scan.conversationUrl,
                messages: scan.messages,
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
          console.debug('[Exportino] SCAN_CONVERSATION', {
            url: scan.conversationUrl,
            strategy: scan.diag.strategy,
            scope: scan.diag.scope,
            count: scan.messages.length,
            mainCount: scan.diag.mainCount,
          });
          sendResponse({
            ok: true,
            conversationId: scan.conversationId,
            conversationTitle: scan.conversationTitle,
            conversationUrl: scan.conversationUrl,
            messages: scan.messages,
          });

          if (scan.messages.length > 0) {
            triggerBackgroundHydrationIfNeeded(scan.conversationKey);
          }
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
            const meta = getConversationMeta();
            hydrator.harvestCurrentDom(document, meta.conversationKey);
            if (
              !hydrator.hasAllMessageIds(request.selectedMessageIds) ||
              hydrator.needsHydrationSweep(document, meta.conversationKey)
            ) {
              await hydrator.hydrateFullConversation(document, meta.conversationKey);
            }
            const preResolvedNodes = hydrator.resolveAdaptedNodes(document, meta.conversationKey);

            const entries = await extractMessagesForCollection(document, {
              selectedMessageIds: request.selectedMessageIds,
              preResolvedNodes,
              conversationUrl: window.location.href,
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
            const meta = getConversationMeta();
            hydrator.harvestCurrentDom(document, meta.conversationKey);
            if (
              !hydrator.hasAllMessageIds(request.selectedMessageIds) ||
              hydrator.needsHydrationSweep(document, meta.conversationKey)
            ) {
              await hydrator.hydrateFullConversation(document, meta.conversationKey);
            }
            const preResolvedNodes = hydrator.resolveAdaptedNodes(document, meta.conversationKey);

            const assetManager = new AssetManager(extensionBinaryFetcher);
            const extracted = await engine.extract(document, {
              selectedMessageIds: request.selectedMessageIds,
              preResolvedNodes,
              assetManager,
            });

            const semanticDoc = organizer.organize({
              conversationTitle: extracted.conversationTitle,
              messages: extracted.messages,
              references: extracted.references,
              assets: assetManager.getAllMetadata(),
              diagnostics: extracted.diagnostics,
            });

            const renderer = request.format === 'html' ? htmlRenderer : markdownRenderer;
            const rendered = renderer.render(semanticDoc);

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
              primaryFilename: rendered.primaryFilename,
              mimeType: rendered.mimeType,
              renderedContent: rendered.content,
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
