import JSZip from 'jszip';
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
} from '../core/model/documentModel';
import { ExportManager } from '../core/packaging/exportManager';
import type { OutputFormatId } from '../core/renderers/rendererInterface';
import '../index.css';
import { SidePanelWorkspace } from '../ui/SidePanelWorkspace';
import {
  base64ToUint8Array,
  type ConversationChangedNotification,
  type ExtensionRequest,
  type ExtensionResponse,
  type ExtractAndOrganizeResponse,
  type ExtractForCollectionResponse,
  type ScanConversationResponse,
} from './protocol';

const CHATGPT_URL_PATTERN = /^https:\/\/(chatgpt\.com|chat\.openai\.com)\//i;

async function getActiveBrowserTab(): Promise<chrome.tabs.Tab | null> {
  const [focused] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (focused?.id) return focused;
  const [current] = await chrome.tabs.query({ active: true, currentWindow: true });
  return current?.id ? current : null;
}

async function sendMessageWithAutoInject(
  tab: chrome.tabs.Tab,
  request: ExtensionRequest
): Promise<ExtensionResponse> {
  if (!tab.id) {
    throw new Error('No active browser tab found.');
  }
  try {
    return await chrome.tabs.sendMessage<ExtensionRequest, ExtensionResponse>(tab.id, request);
  } catch (firstError) {
    // If the ChatGPT tab was already open before extension install/reload,
    // inject content.js once and retry.
    if (tab.url && CHATGPT_URL_PATTERN.test(tab.url) && chrome.scripting) {
      await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        files: ['content.js'],
      });
      return await chrome.tabs.sendMessage<ExtensionRequest, ExtensionResponse>(tab.id, request);
    }
    throw firstError;
  }
}

function ChromeSidePanelApp() {
  const store = useMemo(() => new CollectionStore(), []);
  const exportManager = useMemo(() => new ExportManager(), []);

  const [conversationId, setConversationId] = useState<string>('conv-active');
  const [conversationTitle, setConversationTitle] = useState<string | null>(null);
  const [messages, setMessages] = useState<DetectedMessageSummary[]>([]);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [collectionItems, setCollectionItems] = useState<CollectedMessageItem[]>([]);
  const [format, setFormat] = useState<OutputFormatId>('markdown');
  const [progress, setProgress] = useState<ExtractionProgressEvent | null>(null);
  const [diagnostics, setDiagnostics] = useState<DiagnosticItem[]>([]);
  const [statusNotice, setStatusNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [isWorking, setIsWorking] = useState(false);

  const activeTabIdRef = useRef<number | null>(null);
  const lastConversationIdRef = useRef<string | null>(null);
  const retryTimersRef = useRef<number[]>([]);

  const clearPendingRetries = useCallback(() => {
    for (const timer of retryTimersRef.current) {
      window.clearTimeout(timer);
    }
    retryTimersRef.current = [];
  }, []);

  const loadCollection = useCallback(async () => {
    const items = await store.loadAll();
    setCollectionItems(items);
  }, [store]);

  const applyScanSnapshot = useCallback(
    (scan: {
      conversationId: string;
      conversationTitle: string | null;
      messages: DetectedMessageSummary[];
    }) => {
      const conversationChanged = lastConversationIdRef.current !== scan.conversationId;
      lastConversationIdRef.current = scan.conversationId;

      setConversationId(scan.conversationId);
      setConversationTitle(scan.conversationTitle);
      setMessages(scan.messages);

      if (conversationChanged) {
        setSelectedIds([]);
      } else {
        const validIds = new Set(scan.messages.map((m) => m.id));
        setSelectedIds((prev) => prev.filter((id) => validIds.has(id)));
      }
    },
    []
  );

  const scanActiveTab = useCallback(
    async (allowHydrationRetry = true) => {
      clearPendingRetries();
      setError(null);
      try {
        const tab = await getActiveBrowserTab();
        if (!tab?.id) {
          activeTabIdRef.current = null;
          setMessages([]);
          setSelectedIds([]);
          setError('No active browser tab found.');
          return;
        }
        activeTabIdRef.current = tab.id;

        if (tab.url && !CHATGPT_URL_PATTERN.test(tab.url)) {
          setMessages([]);
          setSelectedIds([]);
          setConversationTitle(null);
          setError('Open a ChatGPT conversation on chatgpt.com to select messages.');
          return;
        }

        const res = await sendMessageWithAutoInject(tab, {
          type: 'SCAN_CONVERSATION',
        });

        if (!res || !res.ok) {
          setMessages([]);
          setSelectedIds([]);
          setError(
            res && !res.ok
              ? res.error
              : 'Open a ChatGPT conversation on chatgpt.com to select messages.'
          );
          return;
        }

        const scan = res as ScanConversationResponse;
        applyScanSnapshot(scan);

        // ChatGPT SPA renders messages asynchronously after URL changes.
        // If 0 messages were found on an active thread URL, retry briefly while React hydrates.
        if (allowHydrationRetry && scan.messages.length === 0) {
          const t1 = window.setTimeout(() => {
            void scanActiveTab(false);
          }, 700);
          const t2 = window.setTimeout(() => {
            void scanActiveTab(false);
          }, 1800);
          retryTimersRef.current = [t1, t2];
        }
      } catch {
        setMessages([]);
        setSelectedIds([]);
        setError('Navigate to a ChatGPT conversation tab and refresh to scan messages.');
      }
    },
    [applyScanSnapshot, clearPendingRetries]
  );

  useEffect(() => {
    void loadCollection();
    void scanActiveTab(true);

    const unsubStore = store.subscribe(() => {
      void loadCollection();
    });

    const handleTabActivated = () => {
      void scanActiveTab(true);
    };

    const handleTabUpdated = (
      tabId: number,
      changeInfo: { status?: string; url?: string; title?: string }
    ) => {
      if (activeTabIdRef.current !== null && tabId !== activeTabIdRef.current) {
        return;
      }
      if (changeInfo.status === 'complete' || changeInfo.url || changeInfo.title) {
        void scanActiveTab(true);
      }
    };

    const handleRuntimeMessage = (
      message: unknown,
      sender: chrome.runtime.MessageSender
    ) => {
      const maybeNotif = message as Partial<ConversationChangedNotification> | null;
      if (maybeNotif?.type !== 'CONVERSATION_CHANGED') return;
      if (
        activeTabIdRef.current !== null &&
        sender.tab?.id !== undefined &&
        sender.tab.id !== activeTabIdRef.current
      ) {
        return;
      }
      if (Array.isArray(maybeNotif.messages) && typeof maybeNotif.conversationId === 'string') {
        clearPendingRetries();
        setError(null);
        applyScanSnapshot({
          conversationId: maybeNotif.conversationId,
          conversationTitle: maybeNotif.conversationTitle ?? null,
          messages: maybeNotif.messages,
        });
      }
    };

    chrome.tabs.onActivated.addListener(handleTabActivated);
    chrome.tabs.onUpdated.addListener(handleTabUpdated);
    chrome.runtime.onMessage.addListener(handleRuntimeMessage);

    return () => {
      clearPendingRetries();
      unsubStore();
      store.dispose();
      chrome.tabs.onActivated.removeListener(handleTabActivated);
      chrome.tabs.onUpdated.removeListener(handleTabUpdated);
      chrome.runtime.onMessage.removeListener(handleRuntimeMessage);
    };
  }, [applyScanSnapshot, clearPendingRetries, loadCollection, scanActiveTab, store]);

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
    setProgress({ stage: 'extracting', percent: 30, detail: 'Extracting current conversation' });
    try {
      const tab = await getActiveBrowserTab();
      if (!tab?.id) throw new Error('No active ChatGPT tab');

      const res = await sendMessageWithAutoInject(tab, {
        type: 'EXTRACT_AND_ORGANIZE',
        selectedMessageIds: selectedIds,
        format,
      });
      if (!res || !res.ok) {
        throw new Error(res && !res.ok ? res.error : 'Export failed');
      }

      const payload = res as ExtractAndOrganizeResponse;
      setDiagnostics(payload.document.diagnostics);

      const zip = new JSZip();
      zip.file(payload.primaryFilename, payload.renderedContent);
      for (const asset of payload.assets) {
        zip.file(asset.relativePath, base64ToUint8Array(asset.base64), { binary: true });
      }
      const blob = await zip.generateAsync({ type: 'blob' });
      const url = URL.createObjectURL(blob);
      await chrome.downloads.download({
        url,
        filename: 'exportino-export.zip',
        saveAs: true,
      });
      setProgress({ stage: 'complete', percent: 100, detail: 'Export downloaded' });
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
      const merged = await exportManager.runCollectionPipeline(collectionItems, store, {
        format,
        zipFilename: 'exportino-merged.zip',
        onProgress: (ev) => setProgress(ev),
      });
      setDiagnostics(merged.document.diagnostics);

      const url = URL.createObjectURL(merged.packageResult.blob);
      await chrome.downloads.download({
        url,
        filename: merged.packageResult.filename,
        saveAs: true,
      });
      setTimeout(() => URL.revokeObjectURL(url), 10000);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setProgress(null);
    } finally {
      setIsWorking(false);
    }
  };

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
      onRefresh={() => void scanActiveTab(true)}
      format={format}
      onChangeFormat={setFormat}
      progress={progress}
      diagnostics={diagnostics}
      statusNotice={statusNotice}
      error={error}
      isWorking={isWorking}
    />
  );
}

const mountEl = document.getElementById('sidepanel-root');
if (mountEl) {
  createRoot(mountEl).render(<ChromeSidePanelApp />);
}
