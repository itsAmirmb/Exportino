import JSZip from 'jszip';
import { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import type { DiagnosticItem } from '../core/model/diagnostics';
import type { DetectedMessageSummary, ExtractionProgressEvent } from '../core/model/documentModel';
import '../index.css';
import { ExtensionPopup } from '../ui/ExtensionPopup';
import {
  base64ToUint8Array,
  type ExtensionRequest,
  type ExtensionResponse,
  type ExtractAndOrganizeResponse,
  type ScanConversationResponse,
} from './protocol';

function ChromePopupShell() {
  const [title, setTitle] = useState<string | null>(null);
  const [messages, setMessages] = useState<DetectedMessageSummary[]>([]);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [progress, setProgress] = useState<ExtractionProgressEvent | null>(null);
  const [diagnostics, setDiagnostics] = useState<DiagnosticItem[]>([]);
  const [error, setError] = useState<string | null>(null);

  const scanActiveTab = async () => {
    setError(null);
    try {
      const [current] = await chrome.tabs.query({ active: true, currentWindow: true });
      const [focused] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
      const tab = current?.id ? current : focused?.id ? focused : undefined;
      if (!tab?.id) {
        setError('No active browser tab found.');
        return;
      }
      let res: ExtensionResponse | undefined;
      try {
        res = await chrome.tabs.sendMessage<ExtensionRequest, ExtensionResponse>(
          tab.id,
          { type: 'SCAN_CONVERSATION' },
          { frameId: 0 }
        );
      } catch {
        if (tab.url && /^https:\/\/(chatgpt\.com|chat\.openai\.com)\//i.test(tab.url) && chrome.scripting) {
          await chrome.scripting.executeScript({
            target: { tabId: tab.id, frameIds: [0] },
            files: ['content.js'],
          });
          res = await chrome.tabs.sendMessage<ExtensionRequest, ExtensionResponse>(
            tab.id,
            { type: 'SCAN_CONVERSATION' },
            { frameId: 0 }
          );
        } else {
          throw new Error('Not a ChatGPT page');
        }
      }
      if (!res || !res.ok) {
        setError(
          res && !res.ok
            ? res.error
            : 'Open a ChatGPT conversation (chatgpt.com) to scan messages.'
        );
        return;
      }
      const scan = res as ScanConversationResponse;
      setTitle(scan.conversationTitle);
      setMessages(scan.messages);
      setSelectedIds(scan.messages.map((m) => m.id));
    } catch {
      setError('Unable to reach ChatGPT page. Navigate to chatgpt.com and reload the tab.');
    }
  };

  useEffect(() => {
    void scanActiveTab();
  }, []);

  const handleExport = async () => {
    if (selectedIds.length === 0) return;
    setError(null);
    setProgress({ stage: 'extracting', percent: 25, detail: 'Extracting selected messages from tab' });

    try {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (!tab?.id) throw new Error('No active ChatGPT tab');

      const res = await chrome.tabs.sendMessage<ExtensionRequest, ExtensionResponse>(tab.id, {
        type: 'EXTRACT_AND_ORGANIZE',
        selectedMessageIds: selectedIds,
        format: 'markdown',
      });

      if (!res || !res.ok) {
        throw new Error(res && !res.ok ? res.error : 'Extraction failed');
      }

      const payload = res as ExtractAndOrganizeResponse;
      setDiagnostics(payload.document.diagnostics);
      setProgress({ stage: 'packaging', percent: 85, detail: 'Packaging ZIP archive locally' });

      const zip = new JSZip();
      zip.file(payload.primaryFilename, payload.renderedContent);
      for (const asset of payload.assets) {
        zip.file(asset.relativePath, base64ToUint8Array(asset.base64), { binary: true });
      }

      const blob = await zip.generateAsync({ type: 'blob' });
      const url = URL.createObjectURL(blob);
      await chrome.downloads.download({
        url,
        filename: 'chatgpt-export.zip',
        saveAs: true,
      });

      setProgress({ stage: 'complete', percent: 100, detail: 'Export downloaded' });
      setTimeout(() => URL.revokeObjectURL(url), 10000);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setProgress(null);
    }
  };

  return (
    <ExtensionPopup
      conversationTitle={title}
      messages={messages}
      selectedIds={selectedIds}
      onChangeSelection={setSelectedIds}
      onExport={handleExport}
      onRefresh={scanActiveTab}
      progress={progress}
      diagnostics={diagnostics}
      error={error}
    />
  );
}

const mountEl = document.getElementById('popup-root');
if (mountEl) {
  createRoot(mountEl).render(<ChromePopupShell />);
}
