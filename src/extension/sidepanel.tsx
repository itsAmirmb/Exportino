import { useCallback, useEffect, useMemo, useState } from 'react';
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
  type ExtensionRequest,
  type ExtensionResponse,
  type ExtractAndOrganizeResponse,
  type ExtractForCollectionResponse,
  type ScanConversationResponse,
} from './protocol';
import JSZip from 'jszip';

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

  const loadCollection = useCallback(async () => {
    const items = await store.loadAll();
    setCollectionItems(items);
  }, [store]);

  const scanActiveTab = useCallback(async () => {
    setError(null);
    try {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (!tab?.id) {
        setMessages([]);
        setSelectedIds([]);
        setError('No active browser tab found.');
        return;
      }
      const res = await chrome.tabs.sendMessage<ExtensionRequest, ExtensionResponse>(tab.id, {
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
      setConversationId(scan.conversationId);
      setConversationTitle(scan.conversationTitle);
      setMessages(scan.messages);
      setSelectedIds([]);
    } catch {
      setMessages([]);
      setSelectedIds([]);
      setError('Navigate to a ChatGPT conversation tab to scan messages.');
    }
  }, []);

  useEffect(() => {
    void loadCollection();
    void scanActiveTab();

    const unsubStore = store.subscribe(() => {
      void loadCollection();
    });

    const handleTabActivated = () => {
      void scanActiveTab();
    };
    const handleTabUpdated = (
      _tabId: number,
      changeInfo: { status?: string; url?: string }
    ) => {
      if (changeInfo.status === 'complete' || changeInfo.url) {
        void scanActiveTab();
      }
    };

    chrome.tabs.onActivated.addListener(handleTabActivated);
    chrome.tabs.onUpdated.addListener(handleTabUpdated);

    return () => {
      unsubStore();
      store.dispose();
      chrome.tabs.onActivated.removeListener(handleTabActivated);
      chrome.tabs.onUpdated.removeListener(handleTabUpdated);
    };
  }, [loadCollection, scanActiveTab, store]);

  const handleAddSelectedToCollection = async () => {
    if (selectedIds.length === 0) return;
    setError(null);
    setStatusNotice(null);
    setIsWorking(true);
    try {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (!tab?.id) throw new Error('No active ChatGPT tab');

      const res = await chrome.tabs.sendMessage<ExtensionRequest, ExtensionResponse>(tab.id, {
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
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (!tab?.id) throw new Error('No active ChatGPT tab');

      const res = await chrome.tabs.sendMessage<ExtensionRequest, ExtensionResponse>(tab.id, {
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
      onRefresh={scanActiveTab}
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
