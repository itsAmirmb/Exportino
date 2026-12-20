import JSZip from 'jszip';
import { Download, RefreshCw } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { CollectionStore } from '../core/collection/collectionStore';
import type {
  CollectedMessageItem,
  CollectionAddEntry,
} from '../core/collection/collectionTypes';
import type { DiagnosticItem } from '../core/model/diagnostics';
import type {
  DetectedMessageSummary,
  ExtractionProgressEvent,
  SourceLinkRef,
} from '../core/model/documentModel';
import {
  extractConciseSnippet,
  getConversationBaseUrl,
  isSafeHttpUrl,
  type ParsedSourceTarget,
} from '../core/navigation/sourceLinks';
import { AssetManager } from '../core/packaging/assetManager';
import { ExportManager, type PipelineRunResult } from '../core/packaging/exportManager';
import type { BuiltZipEntry } from '../core/packaging/packageBuilder';
import { generatePdfDocument } from '../core/renderers/pdfRenderer';
import type { OutputFormatId } from '../core/renderers/rendererInterface';
import '../index.css';
import { OutputInspector } from '../ui/OutputInspector';
import { SidePanelWorkspace, type SidePanelTab } from '../ui/SidePanelWorkspace';
import { useEditableDocument } from '../ui/useEditableDocument';
import {
  base64ToUint8Array,
  type CancelHydrationResponse,
  type ConversationChangedNotification,
  type ExtensionRequest,
  type ExtensionResponse,
  type ExtractAndOrganizeResponse,
  type ExtractForCollectionResponse,
  type ScanConversationResponse,
  type ScrollToMessageResponse,
} from './protocol';

const CHATGPT_URL_PATTERN = /^https:\/\/(chatgpt\.com|chat\.openai\.com)\//i;
const HYDRATION_RETRY_DELAYS_MS = [180, 500, 1100, 2200, 4000];

function extractChatPathId(url: string | null | undefined): string | null {
  if (!url) return null;
  const match = url.match(/\/(?:c|g\/[^/]+\/c|share|project\/[^/]+\/c)\/([a-zA-Z0-9_-]+)/);
  return match?.[1] ?? null;
}

function getNormalizedRoute(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    return `${parsed.origin}${parsed.pathname}${parsed.search}`;
  } catch {
    return url;
  }
}

type PreviewScope = 'current' | 'collection';

/**
 * Resolves the active tab hosting the Side Panel.
 * Chrome Side Panels belong to their current browser window (`currentWindow: true`),
 * so we prefer `currentWindow` first to avoid targeting a detached DevTools or other window.
 */
async function getActiveBrowserTab(): Promise<chrome.tabs.Tab | null> {
  const [current] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (current?.id && (!current.url || CHATGPT_URL_PATTERN.test(current.url))) {
    return current;
  }

  const [focused] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (focused?.id && focused.url && CHATGPT_URL_PATTERN.test(focused.url)) {
    return focused;
  }

  if (current?.id) return current;
  if (focused?.id) return focused;

  const [activeChatGpt] = await chrome.tabs.query({
    active: true,
    url: ['https://chatgpt.com/*', 'https://chat.openai.com/*'],
  });
  return activeChatGpt?.id ? activeChatGpt : null;
}

async function sendToTopFrame(
  tabId: number,
  request: ExtensionRequest
): Promise<ExtensionResponse | undefined> {
  try {
    return await chrome.tabs.sendMessage<ExtensionRequest, ExtensionResponse>(tabId, request, {
      frameId: 0,
    });
  } catch {
    return await chrome.tabs.sendMessage<ExtensionRequest, ExtensionResponse>(tabId, request);
  }
}

async function sendMessageWithAutoInject(
  tab: chrome.tabs.Tab,
  request: ExtensionRequest
): Promise<ExtensionResponse> {
  if (!tab.id) {
    throw new Error('No active browser tab found.');
  }

  try {
    const response = await sendToTopFrame(tab.id, request);
    if (response) return response;
  } catch {
    // Fall through to programmatic injection below
  }

  // If the ChatGPT tab was already open before extension install/reload (or content script was
  // invalidated), inject content.js directly into the top frame and retry once.
  if (tab.url && CHATGPT_URL_PATTERN.test(tab.url) && chrome.scripting) {
    await chrome.scripting.executeScript({
      target: { tabId: tab.id, frameIds: [0] },
      files: ['content.js'],
    });
    const retryResponse = await sendToTopFrame(tab.id, request);
    if (retryResponse) return retryResponse;
  }

  throw new Error('Could not communicate with the active ChatGPT page.');
}

async function buildPipelineResultFromContentResponse(
  payload: ExtractAndOrganizeResponse,
  format: OutputFormatId,
  options: {
    filename?: string;
    includeSourceLinks?: boolean;
    includeTableOfContents?: boolean;
    onProgress?: (event: ExtractionProgressEvent) => void;
  } = {}
): Promise<{
  result: PipelineRunResult;
  assetUrlMap: Record<string, string>;
}> {
  const assetManager = new AssetManager();
  const assetUrlMap: Record<string, string> = {};

  for (const asset of payload.assets) {
    const bytes = base64ToUint8Array(asset.base64);
    const meta = payload.document.assets.find((a) => a.relativePath === asset.relativePath) ?? {
      id: asset.id,
      category: asset.relativePath.includes('/charts/')
        ? ('charts' as const)
        : asset.relativePath.includes('/diagrams/')
          ? ('diagrams' as const)
          : ('images' as const),
      filename: asset.relativePath.split('/').pop() ?? `${asset.id}.bin`,
      relativePath: asset.relativePath,
      mimeType: asset.mimeType,
      byteLength: bytes.byteLength,
      sha256: asset.sha256,
    };
    assetManager.restoreStoredAsset({ metadata: meta, bytes });
    const copy = new Uint8Array(bytes);
    const blob = new Blob([copy], { type: asset.mimeType });
    assetUrlMap[asset.relativePath] = URL.createObjectURL(blob);
  }

  if (format === 'pdf') {
    const pdfFilename = options.filename?.replace(/\.zip$/i, '.pdf') || 'exportino-export.pdf';
    options.onProgress?.({
      stage: 'rendering',
      percent: 78,
      detail: 'Laying out PDF with Table of Contents',
    });
    const pdfResult = await generatePdfDocument(payload.document, assetManager, {
      includeSourceLinks: options.includeSourceLinks === true,
      includeTableOfContents: options.includeTableOfContents !== false,
      onProgress: options.onProgress,
    });

    const entries: BuiltZipEntry[] = [
      {
        path: 'document.pdf',
        byteLength: pdfResult.bytes.byteLength,
        mimeType: 'application/pdf',
      },
      ...assetManager.getAllAssets().map((stored) => ({
        path: `embedded:${stored.metadata.relativePath}`,
        byteLength: stored.bytes.byteLength,
        mimeType: stored.metadata.mimeType,
        sha256: stored.metadata.sha256,
      })),
    ];

    const result: PipelineRunResult = {
      document: payload.document,
      rendered: {
        format: 'pdf',
        primaryFilename: 'document.pdf',
        mimeType: 'application/pdf',
        content: pdfResult.summaryText,
        binaryBytes: pdfResult.bytes,
        tocEntries: pdfResult.tocEntries,
        pageCount: pdfResult.pageCount,
      },
      assetManager,
      packageResult: {
        blob: pdfResult.blob,
        filename: pdfFilename,
        entries,
        totalBytes: pdfResult.blob.size,
      },
    };
    return { result, assetUrlMap };
  }

  const zipFilename = options.filename || 'exportino-export.zip';
  const zip = new JSZip();
  const encoder = new TextEncoder();
  const primaryBytes = encoder.encode(payload.renderedContent);
  zip.file(payload.primaryFilename, payload.renderedContent);

  const entries: BuiltZipEntry[] = [
    {
      path: payload.primaryFilename,
      byteLength: primaryBytes.byteLength,
      mimeType: payload.mimeType,
    },
  ];

  for (const stored of assetManager.getAllAssets()) {
    zip.file(stored.metadata.relativePath, stored.bytes, { binary: true });
    entries.push({
      path: stored.metadata.relativePath,
      byteLength: stored.bytes.byteLength,
      mimeType: stored.metadata.mimeType,
      sha256: stored.metadata.sha256,
    });
  }

  const blob = await zip.generateAsync({ type: 'blob' });
  const result: PipelineRunResult = {
    document: payload.document,
    rendered: {
      format,
      primaryFilename: payload.primaryFilename,
      mimeType: payload.mimeType,
      content: payload.renderedContent,
    },
    assetManager,
    packageResult: {
      blob,
      filename: zipFilename,
      entries,
      totalBytes: blob.size,
    },
  };

  return { result, assetUrlMap };
}

function ChromeSidePanelApp() {
  const store = useMemo(() => new CollectionStore(), []);
  const exportManager = useMemo(() => new ExportManager(), []);

  const [activeTab, setActiveTab] = useState<SidePanelTab>('current');
  const [previewScope, setPreviewScope] = useState<PreviewScope>('current');
  const [conversationId, setConversationId] = useState<string>('conv-active');
  const [conversationTitle, setConversationTitle] = useState<string | null>(null);
  const [messages, setMessages] = useState<DetectedMessageSummary[]>([]);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [collectionItems, setCollectionItems] = useState<CollectedMessageItem[]>([]);
  const [format, setFormat] = useState<OutputFormatId>('markdown');
  const [includeSourceLinks, setIncludeSourceLinks] = useState<boolean>(false);
  const [tocByFormat, setTocByFormat] = useState<Partial<Record<OutputFormatId, boolean>>>({
    pdf: true,
    markdown: false,
    html: false,
  });
  const includeTableOfContents = tocByFormat[format] ?? format === 'pdf';
  const setIncludeTableOfContents = useCallback(
    (value: boolean) => {
      setTocByFormat((prev) => ({ ...prev, [format]: value }));
    },
    [format]
  );
  const [progress, setProgress] = useState<ExtractionProgressEvent | null>(null);
  const [diagnostics, setDiagnostics] = useState<DiagnosticItem[]>([]);
  const [statusNotice, setStatusNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [isWorking, setIsWorking] = useState(false);
  const [isRefreshing, setIsRefreshing] = useState(false);

  // Live preview state (mirrors dev Workbench OutputInspector)
  const [currentPreviewResult, setCurrentPreviewResult] = useState<PipelineRunResult | null>(null);
  const [currentPreviewUrls, setCurrentPreviewUrls] = useState<Record<string, string>>({});
  const [mergedPreviewResult, setMergedPreviewResult] = useState<PipelineRunResult | null>(null);
  const [mergedPreviewUrls, setMergedPreviewUrls] = useState<Record<string, string>>({});
  const [isLoadingPreview, setIsLoadingPreview] = useState(false);

  const panelWindowIdRef = useRef<number | null>(null);
  const activeTabIdRef = useRef<number | null>(null);
  const lastConversationIdRef = useRef<string | null>(null);
  const lastRouteRef = useRef<string | null>(null);
  const lastAppliedSeqRef = useRef<number>(0);
  const lastRuntimeInstanceIdRef = useRef<string | null>(null);
  const abandonedRoutesRef = useRef<Map<string, number>>(new Map());
  const retryTimersRef = useRef<number[]>([]);
  const scanGenerationRef = useRef<number>(0);
  const collectionLoadGenRef = useRef<number>(0);
  const refreshOpIdRef = useRef<number>(0);
  const isForceHydratingRef = useRef<boolean>(false);
  const isManuallyResetRef = useRef<boolean>(false);
  const previewGenerationRef = useRef<number>(0);
  const currentPreviewUrlsRef = useRef<Record<string, string>>({});
  const mergedPreviewUrlsRef = useRef<Record<string, string>>({});
  const currentPreviewSignatureRef = useRef<string | null>(null);
  const mergedPreviewSignatureRef = useRef<string | null>(null);

  const currentSourceKey = useMemo(
    () => `current::${conversationId}::${selectedIds.join('|')}`,
    [conversationId, selectedIds]
  );

  const collectionSourceKey = useMemo(
    () => `collection::${collectionItems.map((item) => `${item.itemId}:${item.order}`).join('|')}`,
    [collectionItems]
  );

  const currentEditor = useEditableDocument({
    sourceKey: currentSourceKey,
    baseResult: currentPreviewResult,
    exportManager,
    format,
    includeSourceLinks,
    includeTableOfContents,
    defaultFilename: format === 'pdf' ? 'exportino-export.pdf' : 'exportino-export.zip',
  });

  const collectionEditor = useEditableDocument({
    sourceKey: collectionSourceKey,
    baseResult: mergedPreviewResult,
    exportManager,
    format,
    includeSourceLinks,
    includeTableOfContents,
    defaultFilename: format === 'pdf' ? 'exportino-merged.pdf' : 'exportino-merged.zip',
  });

  const currentExportSignature = useMemo(() => {
    const msgMap = new Map(messages.map((m) => [m.id, m]));
    const selSig = selectedIds
      .map((id) => {
        const m = msgMap.get(id);
        return m ? `${id}:${m.wordCount}:${m.previewText.slice(0, 24)}` : id;
      })
      .join('|');
    return `${conversationId}::${lastRouteRef.current ?? ''}::${format}::${includeSourceLinks ? 1 : 0}::${includeTableOfContents ? 1 : 0}::${selSig}`;
  }, [conversationId, messages, selectedIds, format, includeSourceLinks, includeTableOfContents]);

  const mergedExportSignature = useMemo(() => {
    const itemsSig = collectionItems
      .map((item) => `${item.itemId}:${item.order}:${item.wordCount}`)
      .join('|');
    return `${format}::${includeSourceLinks ? 1 : 0}::${includeTableOfContents ? 1 : 0}::${itemsSig}`;
  }, [collectionItems, format, includeSourceLinks, includeTableOfContents]);

  const replaceCurrentPreviewUrls = useCallback((nextUrls: Record<string, string>) => {
    Object.values(currentPreviewUrlsRef.current).forEach((u) => URL.revokeObjectURL(u));
    currentPreviewUrlsRef.current = nextUrls;
    setCurrentPreviewUrls(nextUrls);
  }, []);

  const replaceMergedPreviewUrls = useCallback((nextUrls: Record<string, string>) => {
    Object.values(mergedPreviewUrlsRef.current).forEach((u) => URL.revokeObjectURL(u));
    mergedPreviewUrlsRef.current = nextUrls;
    setMergedPreviewUrls(nextUrls);
  }, []);

  useEffect(() => {
    return () => {
      Object.values(currentPreviewUrlsRef.current).forEach((u) => URL.revokeObjectURL(u));
      Object.values(mergedPreviewUrlsRef.current).forEach((u) => URL.revokeObjectURL(u));
    };
  }, []);

  const clearPendingRetries = useCallback(() => {
    for (const timer of retryTimersRef.current) {
      window.clearTimeout(timer);
    }
    retryTimersRef.current = [];
  }, []);

  const clearCurrentConversationView = useCallback(() => {
    setConversationTitle(null);
    setMessages([]);
    setSelectedIds([]);
    setCurrentPreviewResult(null);
    currentPreviewSignatureRef.current = null;
    replaceCurrentPreviewUrls({});
  }, [replaceCurrentPreviewUrls]);

  const loadCollection = useCallback(async () => {
    const gen = ++collectionLoadGenRef.current;
    const items = await store.loadAll();
    // Ignore stale out-of-order IndexedDB reads so older snapshots never overwrite newer collection state
    if (gen !== collectionLoadGenRef.current) return;
    setCollectionItems((prev) => {
      if (
        prev.length === items.length &&
        prev.every(
          (p, idx) =>
            p.itemId === items[idx].itemId &&
            p.order === items[idx].order &&
            p.wordCount === items[idx].wordCount
        )
      ) {
        return prev;
      }
      return items;
    });
  }, [store]);

  const applyScanSnapshot = useCallback(
    (scan: {
      conversationId: string;
      conversationTitle: string | null;
      conversationUrl?: string;
      messages: DetectedMessageSummary[];
      snapshotSeq?: number;
      runtimeInstanceId?: string;
    }) => {
      const nextRoute = getNormalizedRoute(scan.conversationUrl);
      const prevChatId = extractChatPathId(lastRouteRef.current);
      const nextChatId = extractChatPathId(nextRoute);
      const isInitialIdAssignment = prevChatId === null && nextChatId !== null;

      const conversationChanged =
        (lastConversationIdRef.current !== null &&
          lastConversationIdRef.current !== scan.conversationId &&
          !isInitialIdAssignment) ||
        (nextRoute !== null &&
          lastRouteRef.current !== null &&
          nextRoute !== lastRouteRef.current &&
          !isInitialIdAssignment);

      const runtimeChanged =
        Boolean(scan.runtimeInstanceId) &&
        lastRuntimeInstanceIdRef.current !== null &&
        scan.runtimeInstanceId !== lastRuntimeInstanceIdRef.current;

      // For the exact same conversation + content-script instance, discard out-of-order older snapshots.
      // If the content script reloaded/reinjected (runtimeChanged), reset sequence tracking cleanly.
      if (
        !conversationChanged &&
        !runtimeChanged &&
        typeof scan.snapshotSeq === 'number' &&
        scan.snapshotSeq < lastAppliedSeqRef.current
      ) {
        return;
      }

      if (scan.runtimeInstanceId) {
        lastRuntimeInstanceIdRef.current = scan.runtimeInstanceId;
      }
      if (conversationChanged || runtimeChanged) {
        lastAppliedSeqRef.current = scan.snapshotSeq ?? 0;
      } else if (typeof scan.snapshotSeq === 'number') {
        lastAppliedSeqRef.current = Math.max(lastAppliedSeqRef.current, scan.snapshotSeq);
      }

      lastConversationIdRef.current = scan.conversationId;
      if (nextRoute !== null) {
        lastRouteRef.current = nextRoute;
      }

      setConversationId(scan.conversationId);
      setConversationTitle(scan.conversationTitle);
      setMessages((prev) => {
        if (
          !conversationChanged &&
          prev.length === scan.messages.length &&
          prev.every(
            (p, idx) =>
              p.id === scan.messages[idx].id &&
              p.index === scan.messages[idx].index &&
              p.role === scan.messages[idx].role &&
              p.wordCount === scan.messages[idx].wordCount &&
              p.previewText === scan.messages[idx].previewText
          )
        ) {
          return prev;
        }
        return scan.messages;
      });

      if (conversationChanged || scan.messages.length === 0) {
        setSelectedIds([]);
        setCurrentPreviewResult(null);
        currentPreviewSignatureRef.current = null;
        replaceCurrentPreviewUrls({});
      } else {
        const validIds = new Set(scan.messages.map((m) => m.id));
        setSelectedIds((prev) => prev.filter((id) => validIds.has(id)));
      }
    },
    [replaceCurrentPreviewUrls]
  );

  const performSingleScan = useCallback(
    async (
      generation: number,
      forceHydrate = false
    ): Promise<{ count: number | null; cancelled: boolean; interrupted: boolean }> => {
      try {
        const tab = await getActiveBrowserTab();
        if (generation !== scanGenerationRef.current) {
          return { count: null, cancelled: false, interrupted: false };
        }

        if (!tab?.id) {
          activeTabIdRef.current = null;
          lastRouteRef.current = null;
          clearCurrentConversationView();
          setError('No active browser tab found.');
          return { count: null, cancelled: false, interrupted: false };
        }
        activeTabIdRef.current = tab.id;
        if (typeof tab.windowId === 'number') {
          panelWindowIdRef.current = tab.windowId;
        }

        if (tab.url && !CHATGPT_URL_PATTERN.test(tab.url)) {
          lastRouteRef.current = getNormalizedRoute(tab.url);
          clearCurrentConversationView();
          setError('Open a ChatGPT conversation on chatgpt.com to select messages.');
          return { count: null, cancelled: false, interrupted: false };
        }

        const expectedTabRoute = getNormalizedRoute(tab.url);
        const res = await sendMessageWithAutoInject(tab, {
          type: 'SCAN_CONVERSATION',
          forceHydrate,
        });
        if (generation !== scanGenerationRef.current) {
          return { count: null, cancelled: false, interrupted: false };
        }

        if (!res || !res.ok) {
          clearCurrentConversationView();
          setError(
            res && !res.ok
              ? res.error
              : 'Open a ChatGPT conversation on chatgpt.com to select messages.'
          );
          return { count: null, cancelled: false, interrupted: false };
        }

        const scan = res as ScanConversationResponse;
        const scanRoute = getNormalizedRoute(scan.conversationUrl);
        if (scanRoute) {
          const now = Date.now();
          const abandonedUntil = abandonedRoutesRef.current.get(scanRoute);
          if (abandonedUntil !== undefined) {
            if (now >= abandonedUntil) {
              abandonedRoutesRef.current.delete(scanRoute);
            } else if (!expectedTabRoute || scanRoute !== expectedTabRoute) {
              return { count: 0, cancelled: false, interrupted: false };
            }
          }
        }

        setError(null);
        applyScanSnapshot(scan);

        if (scan.messages.length > 0 && !scan.isTransitioning) {
          clearPendingRetries();
        }
        return {
          count: scan.isTransitioning ? 0 : scan.messages.length,
          cancelled: Boolean(scan.cancelled),
          interrupted: Boolean(scan.interrupted),
        };
      } catch {
        if (generation !== scanGenerationRef.current) {
          return { count: null, cancelled: false, interrupted: false };
        }
        clearCurrentConversationView();
        setError('Navigate to a ChatGPT conversation tab and refresh to scan messages.');
        return { count: null, cancelled: false, interrupted: false };
      }
    },
    [applyScanSnapshot, clearCurrentConversationView, clearPendingRetries]
  );

  const scanActiveTab = useCallback(
    async (
      allowHydrationRetry = true,
      forceHydrate = false
    ): Promise<{ count: number | null; cancelled: boolean; interrupted: boolean }> => {
      clearPendingRetries();
      const generation = ++scanGenerationRef.current;

      const outcome = await performSingleScan(generation, forceHydrate);

      // ChatGPT SPA hydrates conversation turns asynchronously after tab/URL updates.
      // Schedule non-self-cancelling progressive retries until messages mount.
      if (
        allowHydrationRetry &&
        !outcome.cancelled &&
        !outcome.interrupted &&
        outcome.count === 0 &&
        generation === scanGenerationRef.current
      ) {
        retryTimersRef.current = HYDRATION_RETRY_DELAYS_MS.map((delay) =>
          window.setTimeout(() => {
            if (generation === scanGenerationRef.current) {
              void performSingleScan(generation, false);
            }
          }, delay)
        );
      }

      return outcome;
    },
    [clearPendingRetries, performSingleScan]
  );

  const handleRefresh = useCallback(async () => {
    if (isForceHydratingRef.current) return;
    const opId = ++refreshOpIdRef.current;
    isManuallyResetRef.current = false;
    isForceHydratingRef.current = true;
    setIsRefreshing(true);
    setError(null);
    setStatusNotice('Auto-scrolling conversation…');
    try {
      const { count, cancelled, interrupted } = await scanActiveTab(true, true);
      if (opId !== refreshOpIdRef.current) return;
      if (cancelled) {
        setStatusNotice(
          count && count > 0
            ? `Auto-scroll stopped — showing ${count} captured ${count === 1 ? 'message' : 'messages'}.`
            : 'Auto-scroll stopped.'
        );
      } else if (interrupted) {
        setStatusNotice(
          count && count > 0
            ? `Auto-scroll paused on scroll — showing ${count} captured ${count === 1 ? 'message' : 'messages'}.`
            : 'Auto-scroll paused.'
        );
      } else if (count !== null && count > 0) {
        setStatusNotice(`Detected ${count} ${count === 1 ? 'message' : 'messages'} in active chat.`);
      } else {
        setStatusNotice(null);
      }
    } finally {
      if (opId === refreshOpIdRef.current) {
        isForceHydratingRef.current = false;
        setIsRefreshing(false);
      }
    }
  }, [scanActiveTab]);

  const handleCancelScroll = useCallback(async () => {
    if (!isForceHydratingRef.current) return;
    clearPendingRetries();
    refreshOpIdRef.current += 1;
    scanGenerationRef.current += 1;
    isForceHydratingRef.current = false;
    setIsRefreshing(false);
    setStatusNotice('Stopping auto-scroll…');

    try {
      const tab = await getActiveBrowserTab();
      if (tab?.id && (!tab.url || CHATGPT_URL_PATTERN.test(tab.url))) {
        const res = await sendToTopFrame(tab.id, { type: 'CANCEL_HYDRATION' });
        if (res && res.ok) {
          const cancelledResp = res as CancelHydrationResponse;
          applyScanSnapshot({
            conversationId: cancelledResp.conversationId,
            conversationTitle: cancelledResp.conversationTitle,
            conversationUrl: cancelledResp.conversationUrl,
            messages: cancelledResp.messages,
            snapshotSeq: cancelledResp.snapshotSeq,
            runtimeInstanceId: cancelledResp.runtimeInstanceId,
          });
          const count = cancelledResp.messages.length;
          setStatusNotice(
            count > 0
              ? `Auto-scroll stopped — showing ${count} captured ${count === 1 ? 'message' : 'messages'}.`
              : 'Auto-scroll stopped.'
          );
          return;
        }
      }
    } catch {
      // Tab may no longer be reachable; local UI is already unlocked
    }

    setStatusNotice('Auto-scroll stopped.');
  }, [applyScanSnapshot, clearPendingRetries]);

  const handleResetCurrentList = useCallback(async () => {
    clearPendingRetries();
    refreshOpIdRef.current += 1;
    scanGenerationRef.current += 1;
    previewGenerationRef.current += 1;
    isForceHydratingRef.current = false;
    setIsRefreshing(false);
    lastConversationIdRef.current = null;
    lastRouteRef.current = null;
    lastAppliedSeqRef.current = 0;
    abandonedRoutesRef.current.clear();
    isManuallyResetRef.current = true;
    setError(null);
    setConversationTitle(null);
    setMessages([]);
    setSelectedIds([]);
    setCurrentPreviewResult(null);
    currentPreviewSignatureRef.current = null;
    replaceCurrentPreviewUrls({});
    currentEditor.resetEdits();
    setDiagnostics([]);

    try {
      const tab = await getActiveBrowserTab();
      if (tab?.id && (!tab.url || CHATGPT_URL_PATTERN.test(tab.url))) {
        await sendToTopFrame(tab.id, { type: 'RESET_CACHE' });
      }
    } catch {
      // Local panel cache is already cleared even if the tab is unreachable
    }

    setStatusNotice('Cache reset.');
  }, [clearPendingRetries, currentEditor, replaceCurrentPreviewUrls]);

  const handleFocusMessage = useCallback(
    async (messageId: string) => {
      const msg = messages.find((m) => m.id === messageId);
      if (!msg) return;
      try {
        const tab = await getActiveBrowserTab();
        if (!tab?.id) return;
        const target: ParsedSourceTarget = {
          messageId: msg.id,
          role: msg.role,
          index: msg.index,
          snippet: extractConciseSnippet(msg.previewText),
        };
        await sendMessageWithAutoInject(tab, {
          type: 'SCROLL_TO_MESSAGE',
          target,
        });
      } catch {
        // Ignore if active tab is no longer reachable
      }
    },
    [messages]
  );

  const handleNavigateToSource = useCallback(async (source: SourceLinkRef) => {
    if (!isSafeHttpUrl(source.deepLinkUrl)) return;
    setError(null);

    const target: ParsedSourceTarget = {
      messageId: source.messageId,
      role: source.role,
      index: source.messageIndex,
      snippet: source.snippet,
    };

    const targetBaseUrl = getConversationBaseUrl(source.conversationUrl);

    try {
      const chatTabs = await chrome.tabs.query({
        currentWindow: true,
        url: ['https://chatgpt.com/*', 'https://chat.openai.com/*'],
      });

      const matchingTab = chatTabs.find(
        (t) => t.id !== undefined && t.url && getConversationBaseUrl(t.url) === targetBaseUrl
      );

      if (matchingTab?.id) {
        await chrome.tabs.update(matchingTab.id, { active: true });
        const res = await sendMessageWithAutoInject(matchingTab, {
          type: 'SCROLL_TO_MESSAGE',
          target,
        });
        if (res && res.ok && (res as ScrollToMessageResponse).found) {
          setStatusNotice(
            `Jumped to original ${source.role === 'user' ? 'prompt' : 'response'}.`
          );
          return;
        }
        setStatusNotice('Opened conversation, but the exact message could not be matched.');
        return;
      }

      // Open the conversation in a new tab with the Exportino deep-link hash;
      // background.ts + content.ts will automatically scroll to & highlight the message.
      await chrome.tabs.create({
        url: source.deepLinkUrl,
        active: true,
      });
      setStatusNotice(
        `Opening original ${source.role === 'user' ? 'prompt' : 'response'} in ChatGPT…`
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to navigate to original message.');
    }
  }, []);

  useEffect(() => {
    void loadCollection();
    chrome.windows
      ?.getCurrent?.()
      .then((win) => {
        if (typeof win?.id === 'number') {
          panelWindowIdRef.current = win.id;
        }
      })
      .catch(() => {
        // Ignore if windows API unavailable
      })
      .finally(() => {
        void scanActiveTab(true);
      });

    const unsubStore = store.subscribe(() => {
      void loadCollection();
    });

    const handleTabActivated = (activeInfo: { tabId: number; windowId: number }) => {
      // Never let tab switches in OTHER browser windows hijack this Side Panel's active tab!
      if (panelWindowIdRef.current !== null && activeInfo.windowId !== panelWindowIdRef.current) {
        return;
      }
      const switchedTab = activeTabIdRef.current !== null && activeTabIdRef.current !== activeInfo.tabId;
      if (switchedTab && isForceHydratingRef.current && activeTabIdRef.current !== null) {
        void sendToTopFrame(activeTabIdRef.current, { type: 'CANCEL_HYDRATION' }).catch(() => {});
      }
      isManuallyResetRef.current = false;
      refreshOpIdRef.current += 1;
      isForceHydratingRef.current = false;
      setIsRefreshing(false);
      previewGenerationRef.current += 1;
      activeTabIdRef.current = activeInfo.tabId;
      lastConversationIdRef.current = null;
      lastRouteRef.current = null;
      lastAppliedSeqRef.current = 0;
      lastRuntimeInstanceIdRef.current = null;
      abandonedRoutesRef.current.clear();
      if (switchedTab) {
        setStatusNotice(null);
        clearCurrentConversationView();
      }
      void scanActiveTab(true);
    };

    const handleTabUpdated = (
      tabId: number,
      changeInfo: { status?: string; url?: string; title?: string },
      tab: chrome.tabs.Tab
    ) => {
      if (panelWindowIdRef.current !== null && tab.windowId !== panelWindowIdRef.current) {
        return;
      }
      if (!tab.active) {
        return;
      }
      activeTabIdRef.current = tabId;

      if (changeInfo.url) {
        isManuallyResetRef.current = false;
        const nextRoute = getNormalizedRoute(changeInfo.url);
        const prevRoute = lastRouteRef.current;
        if (nextRoute) {
          abandonedRoutesRef.current.delete(nextRoute);
        }
        if (nextRoute && prevRoute && nextRoute !== prevRoute) {
          const prevChatId = extractChatPathId(prevRoute);
          const nextChatId = extractChatPathId(nextRoute);
          const isInitialIdAssignment = prevChatId === null && nextChatId !== null;
          if (!isInitialIdAssignment) {
            abandonedRoutesRef.current.set(prevRoute, Date.now() + 8000);
            refreshOpIdRef.current += 1;
            isForceHydratingRef.current = false;
            setIsRefreshing(false);
            setStatusNotice(null);
            previewGenerationRef.current += 1;
            lastConversationIdRef.current = null;
            clearCurrentConversationView();
          } else {
            abandonedRoutesRef.current.clear();
          }
          lastRouteRef.current = nextRoute;
          lastAppliedSeqRef.current = 0;
        } else if (nextRoute) {
          lastRouteRef.current = nextRoute;
        }
        void scanActiveTab(true);
        return;
      }
      if (changeInfo.status === 'complete' || changeInfo.title) {
        // Do not abort an active Refresh + auto-scroll hydration sweep or override an explicit cache reset
        if (isForceHydratingRef.current || isManuallyResetRef.current) return;
        void scanActiveTab(true);
      }
    };

    const handleWindowFocusChanged = (windowId: number) => {
      if (windowId === chrome.windows.WINDOW_ID_NONE) return;
      if (panelWindowIdRef.current !== null && windowId !== panelWindowIdRef.current) return;
      if (isForceHydratingRef.current || isManuallyResetRef.current) return;
      void scanActiveTab(true);
    };

    const handleVisibilityOrFocus = () => {
      if (
        document.visibilityState === 'visible' &&
        !isForceHydratingRef.current &&
        !isManuallyResetRef.current
      ) {
        void scanActiveTab(true);
      }
    };

    const handleRuntimeMessage = (
      message: unknown,
      sender: chrome.runtime.MessageSender
    ) => {
      const maybeNotif = message as Partial<ConversationChangedNotification> | null;
      if (maybeNotif?.type !== 'CONVERSATION_CHANGED') return;
      if (isManuallyResetRef.current) return;
      if (
        panelWindowIdRef.current !== null &&
        sender.tab?.windowId !== undefined &&
        sender.tab.windowId !== panelWindowIdRef.current
      ) {
        return;
      }
      if (
        activeTabIdRef.current !== null &&
        sender.tab?.id !== undefined &&
        sender.tab.id !== activeTabIdRef.current
      ) {
        // If sender tab is actually the active tab in our panel's window, adopt it instead of dropping!
        if (sender.tab.active) {
          activeTabIdRef.current = sender.tab.id;
        } else {
          return;
        }
      }
      if (Array.isArray(maybeNotif.messages) && typeof maybeNotif.conversationId === 'string') {
        const notifRoute = getNormalizedRoute(maybeNotif.conversationUrl);
        if (notifRoute) {
          const abandonedUntil = abandonedRoutesRef.current.get(notifRoute);
          if (abandonedUntil !== undefined) {
            if (Date.now() >= abandonedUntil) {
              abandonedRoutesRef.current.delete(notifRoute);
            } else if (lastRouteRef.current && lastRouteRef.current !== notifRoute) {
              // Drop stale in-flight notification from any route we recently navigated away from
              return;
            }
          }
        }
        if (maybeNotif.messages.length > 0) {
          clearPendingRetries();
        }
        setError(null);
        applyScanSnapshot({
          conversationId: maybeNotif.conversationId,
          conversationTitle: maybeNotif.conversationTitle ?? null,
          conversationUrl: maybeNotif.conversationUrl,
          messages: maybeNotif.messages,
          snapshotSeq: maybeNotif.snapshotSeq,
          runtimeInstanceId: maybeNotif.runtimeInstanceId,
        });
      }
    };

    chrome.tabs.onActivated.addListener(handleTabActivated);
    chrome.tabs.onUpdated.addListener(handleTabUpdated);
    chrome.windows?.onFocusChanged?.addListener(handleWindowFocusChanged);
    chrome.runtime.onMessage.addListener(handleRuntimeMessage);
    document.addEventListener('visibilitychange', handleVisibilityOrFocus);
    window.addEventListener('focus', handleVisibilityOrFocus);

    return () => {
      clearPendingRetries();
      unsubStore();
      store.dispose();
      chrome.tabs.onActivated.removeListener(handleTabActivated);
      chrome.tabs.onUpdated.removeListener(handleTabUpdated);
      chrome.windows?.onFocusChanged?.removeListener(handleWindowFocusChanged);
      chrome.runtime.onMessage.removeListener(handleRuntimeMessage);
      document.removeEventListener('visibilitychange', handleVisibilityOrFocus);
      window.removeEventListener('focus', handleVisibilityOrFocus);
    };
  }, [
    applyScanSnapshot,
    clearCurrentConversationView,
    clearPendingRetries,
    loadCollection,
    scanActiveTab,
    store,
  ]);

  // Allow pressing Escape inside the Side Panel to cancel an active auto-scroll sweep
  useEffect(() => {
    if (!isRefreshing) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        void handleCancelScroll();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isRefreshing, handleCancelScroll]);

  // Lightweight self-healing reconciliation when Side Panel is open on a ChatGPT tab
  // with 0 detected messages or a transient connection error (e.g., tab loaded before script injected).
  useEffect(() => {
    if (messages.length > 0 && !error) return;
    const timer = window.setInterval(() => {
      if (
        document.visibilityState !== 'visible' ||
        isForceHydratingRef.current ||
        isManuallyResetRef.current
      ) {
        return;
      }
      void scanActiveTab(false);
    }, 2500);
    return () => window.clearInterval(timer);
  }, [messages.length, error, scanActiveTab]);

  // Refresh Merged Collection preview whenever collection or format changes while Preview is active
  useEffect(() => {
    if (activeTab !== 'preview' || previewScope !== 'collection') return;

    if (collectionItems.length === 0) {
      setMergedPreviewResult(null);
      mergedPreviewSignatureRef.current = null;
      replaceMergedPreviewUrls({});
      return;
    }

    if (mergedPreviewResult && mergedPreviewSignatureRef.current === mergedExportSignature) {
      return;
    }

    let cancelled = false;
    const targetSig = mergedExportSignature;
    setIsLoadingPreview(true);
    (async () => {
      try {
        const merged = await exportManager.runCollectionPipeline(collectionItems, store, {
          format,
          includeSourceLinks,
          includeTableOfContents,
          zipFilename: format === 'pdf' ? 'exportino-merged.pdf' : 'exportino-merged.zip',
        });
        if (!cancelled) {
          mergedPreviewSignatureRef.current = targetSig;
          setMergedPreviewResult(merged);
          setDiagnostics(merged.document.diagnostics);
          replaceMergedPreviewUrls(merged.assetManager.createObjectUrlMap());
        }
      } catch (err) {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : String(err));
        }
      } finally {
        if (!cancelled) {
          setIsLoadingPreview(false);
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [
    activeTab,
    previewScope,
    collectionItems,
    format,
    includeSourceLinks,
    includeTableOfContents,
    mergedExportSignature,
    mergedPreviewResult,
    store,
    exportManager,
    replaceMergedPreviewUrls,
  ]);

  // Build Current Chat preview from the active ChatGPT tab when Preview -> Current Chat is active
  const refreshCurrentPreview = useCallback(async () => {
    if (selectedIds.length === 0) {
      setCurrentPreviewResult(null);
      currentPreviewSignatureRef.current = null;
      replaceCurrentPreviewUrls({});
      return;
    }

    if (currentPreviewResult && currentPreviewSignatureRef.current === currentExportSignature) {
      return;
    }

    const gen = ++previewGenerationRef.current;
    const targetSig = currentExportSignature;
    setIsLoadingPreview(true);
    try {
      const tab = await getActiveBrowserTab();
      if (!tab?.id) throw new Error('No active ChatGPT tab');

      const res = await sendMessageWithAutoInject(tab, {
        type: 'EXTRACT_AND_ORGANIZE',
        selectedMessageIds: selectedIds,
        expectedConversationId: conversationId,
        expectedConversationUrl: lastRouteRef.current ?? undefined,
        format,
        includeSourceLinks,
        includeTableOfContents,
      });
      if (gen !== previewGenerationRef.current) return;

      if (!res || !res.ok) {
        throw new Error(res && !res.ok ? res.error : 'Could not build preview');
      }

      const payload = res as ExtractAndOrganizeResponse;
      const { result, assetUrlMap } = await buildPipelineResultFromContentResponse(payload, format, {
        filename: format === 'pdf' ? 'exportino-export.pdf' : 'exportino-export.zip',
        includeSourceLinks,
        includeTableOfContents,
      });
      if (gen !== previewGenerationRef.current) {
        Object.values(assetUrlMap).forEach((u) => URL.revokeObjectURL(u));
        return;
      }

      currentPreviewSignatureRef.current = targetSig;
      setCurrentPreviewResult(result);
      setDiagnostics(result.document.diagnostics);
      replaceCurrentPreviewUrls(assetUrlMap);
    } catch (err) {
      if (gen === previewGenerationRef.current) {
        setError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (gen === previewGenerationRef.current) {
        setIsLoadingPreview(false);
      }
    }
  }, [
    conversationId,
    selectedIds,
    format,
    includeSourceLinks,
    includeTableOfContents,
    currentExportSignature,
    currentPreviewResult,
    replaceCurrentPreviewUrls,
  ]);

  useEffect(() => {
    if (activeTab !== 'preview' || previewScope !== 'current') return;
    void refreshCurrentPreview();
  }, [activeTab, previewScope, refreshCurrentPreview]);

  const handleTabChange = (nextTab: SidePanelTab) => {
    setActiveTab(nextTab);
    if (nextTab === 'preview') {
      if (selectedIds.length === 0 && collectionItems.length > 0) {
        setPreviewScope('collection');
      } else if (selectedIds.length > 0 && collectionItems.length === 0) {
        setPreviewScope('current');
      }
    }
  };

  const handleAddSelectedToCollection = async () => {
    if (selectedIds.length === 0) return;
    setError(null);
    setStatusNotice(null);
    setIsWorking(true);
    try {
      const tab = await getActiveBrowserTab();
      if (!tab?.id) throw new Error('No active ChatGPT tab');

      const res = await sendMessageWithAutoInject(tab, {
        type: 'EXTRACT_FOR_COLLECTION',
        selectedMessageIds: selectedIds,
        expectedConversationId: conversationId,
        expectedConversationUrl: lastRouteRef.current ?? undefined,
      });
      if (!res || !res.ok) {
        throw new Error(res && !res.ok ? res.error : 'Failed to extract messages');
      }

      const payload = res as ExtractForCollectionResponse;
      const entries: CollectionAddEntry[] = payload.entries.map((entry) => ({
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
          bytes: base64ToUint8Array(a.base64),
        })),
      }));

      const result = await store.addMessages(entries);
      await loadCollection();
      setSelectedIds([]);

      if (result.added.length > 0 && result.skippedDuplicates.length > 0) {
        setStatusNotice(
          `Added ${result.added.length} message(s); skipped ${result.skippedDuplicates.length} duplicate(s).`
        );
      } else if (result.added.length > 0) {
        setStatusNotice(`Added ${result.added.length} message(s) to collection.`);
        setPreviewScope('collection');
      } else if (result.skippedDuplicates.length > 0) {
        setStatusNotice('Selected messages are already in your collection.');
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setIsWorking(false);
    }
  };

  const handleExportCurrentOnly = async () => {
    if (selectedIds.length === 0) return;
    setError(null);
    setIsWorking(true);
    try {
      const filename = format === 'pdf' ? 'exportino-export.pdf' : 'exportino-export.zip';
      let result = currentEditor.hasEdits
        ? await currentEditor.buildExportResult(filename)
        : currentPreviewResult && currentPreviewSignatureRef.current === currentExportSignature
          ? currentPreviewResult
          : null;

      if (!result) {
        setProgress({
          stage: 'extracting',
          percent: 25,
          detail: 'Extracting selected messages from conversation',
        });
        const tab = await getActiveBrowserTab();
        if (!tab?.id) throw new Error('No active ChatGPT tab');

        const res = await sendMessageWithAutoInject(tab, {
          type: 'EXTRACT_AND_ORGANIZE',
          selectedMessageIds: selectedIds,
          expectedConversationId: conversationId,
          expectedConversationUrl: lastRouteRef.current ?? undefined,
          format,
          includeSourceLinks,
          includeTableOfContents,
        });
        if (!res || !res.ok) {
          throw new Error(res && !res.ok ? res.error : 'Export failed');
        }

        const payload = res as ExtractAndOrganizeResponse;
        const built = await buildPipelineResultFromContentResponse(payload, format, {
          filename: format === 'pdf' ? 'exportino-export.pdf' : 'exportino-export.zip',
          includeSourceLinks,
          includeTableOfContents,
          onProgress: (ev) => setProgress(ev),
        });
        result = built.result;
        currentPreviewSignatureRef.current = currentExportSignature;
        setCurrentPreviewResult(result);
        replaceCurrentPreviewUrls(built.assetUrlMap);
        setDiagnostics(result.document.diagnostics);
      }

      setProgress({
        stage: 'packaging',
        percent: 98,
        detail: format === 'pdf' ? 'Saving PDF document' : 'Saving export archive',
      });
      const url = URL.createObjectURL(result.packageResult.blob);
      await chrome.downloads.download({
        url,
        filename: result.packageResult.filename,
        saveAs: true,
      });
      setProgress({
        stage: 'complete',
        percent: 100,
        detail: format === 'pdf' ? 'PDF downloaded' : 'Export downloaded',
      });
      setTimeout(() => URL.revokeObjectURL(url), 10000);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setProgress(null);
    } finally {
      setIsWorking(false);
    }
  };

  const handleMergeAndExport = async () => {
    if (collectionItems.length === 0) return;
    setError(null);
    setIsWorking(true);
    try {
      const filename = format === 'pdf' ? 'exportino-merged.pdf' : 'exportino-merged.zip';
      let merged = collectionEditor.hasEdits
        ? await collectionEditor.buildExportResult(filename)
        : mergedPreviewResult && mergedPreviewSignatureRef.current === mergedExportSignature
          ? mergedPreviewResult
          : null;

      if (!merged) {
        merged = await exportManager.runCollectionPipeline(collectionItems, store, {
          format,
          includeSourceLinks,
          includeTableOfContents,
          zipFilename: format === 'pdf' ? 'exportino-merged.pdf' : 'exportino-merged.zip',
          onProgress: (ev) => setProgress(ev),
        });
        mergedPreviewSignatureRef.current = mergedExportSignature;
        setMergedPreviewResult(merged);
        replaceMergedPreviewUrls(merged.assetManager.createObjectUrlMap());
        setDiagnostics(merged.document.diagnostics);
      }

      const url = URL.createObjectURL(merged.packageResult.blob);
      await chrome.downloads.download({
        url,
        filename: merged.packageResult.filename,
        saveAs: true,
      });
      setProgress({
        stage: 'complete',
        percent: 100,
        detail: format === 'pdf' ? 'Merged PDF downloaded' : 'Merged export downloaded',
      });
      setTimeout(() => URL.revokeObjectURL(url), 10000);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setProgress(null);
    } finally {
      setIsWorking(false);
    }
  };

  const activeEditor =
    previewScope === 'collection' ? collectionEditor : currentEditor;
  const activePreviewResult = activeEditor.effectiveResult;
  const activePreviewAssetUrls =
    previewScope === 'collection' ? mergedPreviewUrls : currentPreviewUrls;

  const canDownloadPreview =
    previewScope === 'collection' ? collectionItems.length > 0 : selectedIds.length > 0;

  const previewSlot = (
    <div className="flex-1 min-h-0 flex flex-col">
      {/* Preview Scope & Format Controls */}
      <div className="px-3 py-2 border-b border-slate-200 bg-white flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1 p-0.5 bg-slate-200/70 rounded-md">
          <button
            type="button"
            onClick={() => setPreviewScope('current')}
            className={`px-2 py-0.5 text-[11px] font-medium rounded transition-colors whitespace-nowrap tabular-nums ${
              previewScope === 'current'
                ? 'bg-white text-slate-900 shadow-xs'
                : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            Current ({selectedIds.length})
          </button>
          <button
            type="button"
            onClick={() => setPreviewScope('collection')}
            className={`px-2 py-0.5 text-[11px] font-medium rounded transition-colors whitespace-nowrap tabular-nums ${
              previewScope === 'collection'
                ? 'bg-white text-slate-900 shadow-xs'
                : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            Merged ({collectionItems.length})
          </button>
        </div>

        <div className="flex items-center gap-1.5">
          <div className="flex items-center gap-0.5 p-0.5 bg-slate-200/70 rounded-md">
            {(
              [
                { id: 'markdown', label: 'MD' },
                { id: 'html', label: 'HTML' },
                { id: 'pdf', label: 'PDF' },
              ] as Array<{ id: OutputFormatId; label: string }>
            ).map((opt) => (
              <button
                key={opt.id}
                type="button"
                onClick={() => setFormat(opt.id)}
                className={`px-2 py-0.5 text-[11px] font-medium rounded transition-colors ${
                  format === opt.id
                    ? 'bg-white text-slate-900 shadow-xs'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>
          {previewScope === 'current' && (
            <button
              type="button"
              onClick={() => void refreshCurrentPreview()}
              disabled={selectedIds.length === 0 || isLoadingPreview}
              title="Rebuild document preview"
              className="p-1 rounded border border-slate-200 bg-white hover:bg-slate-50 text-slate-600 hover:text-slate-900 disabled:opacity-40"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${isLoadingPreview ? 'animate-spin' : ''}`} />
            </button>
          )}
        </div>

        <div className="w-full flex flex-wrap items-center justify-between gap-x-3 gap-y-1 pt-1 border-t border-slate-100 text-[11px] text-slate-600">
          <label className="inline-flex items-center gap-1.5 cursor-pointer select-none">
            <input
              type="checkbox"
              checked={includeSourceLinks}
              onChange={(e) => setIncludeSourceLinks(e.target.checked)}
              className="w-3.5 h-3.5 rounded border-slate-300 accent-teal-700"
            />
            <span>Original source links</span>
          </label>
          <label className="inline-flex items-center gap-1.5 cursor-pointer select-none">
            <input
              type="checkbox"
              checked={includeTableOfContents}
              onChange={(e) => setIncludeTableOfContents(e.target.checked)}
              className="w-3.5 h-3.5 rounded border-slate-300 accent-teal-700"
            />
            <span>Table of contents</span>
          </label>
        </div>
      </div>

      {/* Live Output Inspector */}
      <div className="flex-1 min-h-0 relative">
        {isLoadingPreview && !activePreviewResult ? (
          <div className="py-16 px-6 text-center text-xs text-slate-500">
            Organizing standalone document preview…
          </div>
        ) : (
          <OutputInspector
            result={activePreviewResult}
            previewAssetUrls={activePreviewAssetUrls}
            includeSourceLinks={includeSourceLinks}
            includeTableOfContents={includeTableOfContents}
            editable={activeEditor}
            onNavigateToSource={(src) => void handleNavigateToSource(src)}
            fullBleed
          />
        )}
      </div>

      {/* Preview Footer Action */}
      <div className="p-3 border-t border-slate-200 bg-slate-50">
        <button
          type="button"
          onClick={
            previewScope === 'collection' ? handleMergeAndExport : handleExportCurrentOnly
          }
          disabled={!canDownloadPreview || isWorking}
          className="w-full py-2 px-3.5 rounded-md bg-teal-700 hover:bg-teal-800 disabled:bg-slate-300 disabled:cursor-not-allowed text-white text-xs font-medium flex items-center justify-center gap-1.5 transition-colors whitespace-nowrap"
        >
          <Download className="w-3.5 h-3.5 shrink-0" />
          <span>
            {isWorking
              ? format === 'pdf'
                ? 'Generating PDF...'
                : 'Packaging ZIP...'
              : previewScope === 'collection'
                ? format === 'pdf'
                  ? `Export Merged PDF (${collectionItems.length})`
                  : `Export Merged ZIP (${collectionItems.length})`
                : format === 'pdf'
                  ? `Export Current Chat PDF (${selectedIds.length})`
                  : `Export Current Chat ZIP (${selectedIds.length})`}
          </span>
        </button>
      </div>
    </div>
  );

  return (
    <SidePanelWorkspace
      conversationId={conversationId}
      conversationTitle={conversationTitle}
      messages={messages}
      selectedIds={selectedIds}
      onChangeSelection={setSelectedIds}
      collectionItems={collectionItems}
      onAddSelectedToCollection={handleAddSelectedToCollection}
      onRemoveCollectedItem={async (id) => {
        await store.removeItem(id);
        await loadCollection();
      }}
      onReorderCollectedItems={async (ids) => {
        await store.reorderItems(ids);
        await loadCollection();
      }}
      onClearCollection={async () => {
        await store.clearAll();
        await loadCollection();
      }}
      onExportCurrent={handleExportCurrentOnly}
      onMergeAndExport={handleMergeAndExport}
      onRefresh={() => void handleRefresh()}
      onCancelRefresh={() => void handleCancelScroll()}
      onResetCurrentList={() => void handleResetCurrentList()}
      onFocusMessage={(id) => void handleFocusMessage(id)}
      onNavigateToSource={(src) => void handleNavigateToSource(src)}
      activeTab={activeTab}
      onChangeTab={handleTabChange}
      format={format}
      onChangeFormat={setFormat}
      includeSourceLinks={includeSourceLinks}
      onChangeIncludeSourceLinks={setIncludeSourceLinks}
      includeTableOfContents={includeTableOfContents}
      onChangeIncludeTableOfContents={setIncludeTableOfContents}
      progress={progress}
      diagnostics={diagnostics}
      statusNotice={statusNotice}
      error={error}
      isWorking={isWorking}
      isRefreshing={isRefreshing}
      fullBleed
      previewContent={previewSlot}
    />
  );
}

const mountEl = document.getElementById('sidepanel-root');
if (mountEl) {
  createRoot(mountEl).render(<ChromeSidePanelApp />);
}
