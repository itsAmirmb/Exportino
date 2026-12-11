import { Code2, Download, X } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { sanitizeSandboxHtml } from './core/dom/domSanitizer';
import { MessageDetector } from './core/dom/messageDetector';
import type {
  DetectedMessageSummary,
  ExtractionProgressEvent,
} from './core/model/documentModel';
import { ExportManager, type PipelineRunResult } from './core/packaging/exportManager';
import type { OutputFormatId } from './core/renderers/rendererInterface';
import { CONVERSATION_FIXTURES } from './testing/fixtures';
import { paintDemoCanvases } from './testing/syntheticAssets';
import { ArchitectureView } from './ui/ArchitectureView';
import { ExtensionPackageView } from './ui/ExtensionPackageView';
import { ExtensionPopup } from './ui/ExtensionPopup';
import { OutputInspector } from './ui/OutputInspector';
import { TestSuiteView } from './ui/TestSuiteView';

type AppView = 'workbench' | 'tests' | 'architecture' | 'extension';

export default function App() {
  const [activeView, setActiveView] = useState<AppView>('workbench');
  const [activeFixtureId, setActiveFixtureId] = useState<string>(CONVERSATION_FIXTURES[0].id);
  const [customHtml, setCustomHtml] = useState<string | null>(null);
  const [showCustomModal, setShowCustomModal] = useState(false);
  const [draftCustomHtml, setDraftCustomHtml] = useState('');

  const [detectedMessages, setDetectedMessages] = useState<DetectedMessageSummary[]>([]);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [format, setFormat] = useState<OutputFormatId>('markdown');
  const [progress, setProgress] = useState<ExtractionProgressEvent | null>(null);
  const [pipelineResult, setPipelineResult] = useState<PipelineRunResult | null>(null);
  const [previewAssetUrls, setPreviewAssetUrls] = useState<Record<string, string>>({});
  const [isExporting, setIsExporting] = useState(false);
  const [highlightedMsgId, setHighlightedMsgId] = useState<string | null>(null);

  const sandboxRef = useRef<HTMLDivElement | null>(null);
  const detector = useMemo(() => new MessageDetector(), []);
  const exportManager = useMemo(() => new ExportManager(), []);

  const activeFixture = useMemo(
    () => CONVERSATION_FIXTURES.find((f) => f.id === activeFixtureId) ?? CONVERSATION_FIXTURES[0],
    [activeFixtureId]
  );

  const renderedHtml = customHtml ?? activeFixture.html;

  // Scan the live mounted ChatGPT DOM sandbox whenever the fixture or custom HTML changes
  const scanSandboxDom = useCallback(
    (preserveSelection = false) => {
      const container = sandboxRef.current;
      if (!container) return;

      // Paint any live demo <canvas> charts before scanning/extracting
      paintDemoCanvases(container);

      const found = detector.detectMessages(container);
      setDetectedMessages(found);

      if (!preserveSelection) {
        if (!customHtml && activeFixture.defaultSelectedIds) {
          setSelectedIds(activeFixture.defaultSelectedIds);
        } else {
          setSelectedIds(found.map((m) => m.id));
        }
      }
    },
    [activeFixture, customHtml, detector]
  );

  useEffect(() => {
    if (activeView !== 'workbench') return;
    const frame = requestAnimationFrame(() => scanSandboxDom(false));
    return () => cancelAnimationFrame(frame);
  }, [activeView, renderedHtml, scanSandboxDom]);

  // Run the full extraction -> organization -> rendering -> ZIP pipeline reactively on selection change
  useEffect(() => {
    if (activeView !== 'workbench') return;
    const container = sandboxRef.current;
    if (!container) return;

    if (selectedIds.length === 0) {
      setPipelineResult(null);
      setProgress(null);
      return;
    }

    let cancelled = false;

    (async () => {
      try {
        paintDemoCanvases(container);
        const result = await exportManager.runPipeline(container, {
          selectedMessageIds: selectedIds,
          format,
        });
        if (cancelled) return;

        setPipelineResult(result);
        setPreviewAssetUrls((prev) => {
          Object.values(prev).forEach((url) => URL.revokeObjectURL(url));
          return result.assetManager.createObjectUrlMap();
        });
      } catch {
        // Keep previous state clean if DOM is mid-switch
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [activeView, selectedIds, format, renderedHtml, exportManager]);

  // Cleanup object URLs on unmount
  useEffect(() => {
    return () => {
      Object.values(previewAssetUrls).forEach((url) => URL.revokeObjectURL(url));
    };
  }, [previewAssetUrls]);

  // Highlight selected messages visually in the DOM sandbox
  useEffect(() => {
    const container = sandboxRef.current;
    if (!container) return;
    const selectedSet = new Set(selectedIds);
    const nodes = container.querySelectorAll<HTMLElement>('[data-message-author-role]');
    nodes.forEach((node) => {
      const id = node.getAttribute('data-message-id') ?? '';
      const isSelected = selectedSet.has(id);
      const isFocused = highlightedMsgId === id;
      node.style.outline = isFocused
        ? '2px solid #0f766e'
        : isSelected
          ? '1px solid #99f6e4'
          : '1px solid #e2e8f0';
      node.style.backgroundColor = isSelected ? '#f0fdfa' : '#ffffff';
      node.style.opacity = isSelected ? '1' : '0.62';
    });
  }, [selectedIds, highlightedMsgId, renderedHtml, activeView]);

  const handleExportZip = async () => {
    const container = sandboxRef.current;
    if (!container || selectedIds.length === 0) {
      if (pipelineResult) {
        exportManager.triggerBrowserDownload(
          pipelineResult.packageResult.blob,
          pipelineResult.packageResult.filename
        );
      }
      return;
    }

    setIsExporting(true);
    try {
      paintDemoCanvases(container);
      const result = await exportManager.runPipeline(container, {
        selectedMessageIds: selectedIds,
        format,
        zipFilename: 'chatgpt-export.zip',
        onProgress: (ev) => setProgress(ev),
      });
      setPipelineResult(result);
      exportManager.triggerBrowserDownload(
        result.packageResult.blob,
        result.packageResult.filename
      );
    } finally {
      setIsExporting(false);
    }
  };

  const handleSandboxClick = (e: React.MouseEvent<HTMLDivElement>) => {
    const target = e.target as HTMLElement;
    if (target.closest('a, button')) return;
    const msgEl = target.closest<HTMLElement>('[data-message-author-role]');
    const id = msgEl?.getAttribute('data-message-id');
    if (!id) return;
    setSelectedIds((prev) => {
      if (prev.includes(id)) {
        return prev.filter((item) => item !== id);
      }
      return detectedMessages
        .filter((m) => prev.includes(m.id) || m.id === id)
        .map((m) => m.id);
    });
  };

  const handleFocusMessage = (id: string) => {
    setHighlightedMsgId(id);
    const el = sandboxRef.current?.querySelector<HTMLElement>(`[data-message-id="${id}"]`);
    el?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  };

  const handleOpenFixtureFromTests = (fixtureId: string) => {
    setCustomHtml(null);
    setActiveFixtureId(fixtureId);
    setActiveView('workbench');
  };

  const handleApplyCustomHtml = () => {
    if (!draftCustomHtml.trim()) return;
    setCustomHtml(sanitizeSandboxHtml(draftCustomHtml.trim()));
    setShowCustomModal(false);
  };

  return (
    <div className="min-h-screen flex flex-col bg-slate-50 text-slate-900">
      {/* Strictly 3-zone Top Bar Contract */}
      <header className="h-14 px-6 bg-white border-b border-slate-200 flex items-center justify-between gap-8 shrink-0">
        {/* Zone 1: Single text wordmark */}
        <button
          type="button"
          onClick={() => setActiveView('workbench')}
          className="text-base font-bold tracking-tight text-slate-950 whitespace-nowrap shrink-0"
        >
          ChatGPT Exporter
        </button>

        {/* Zone 2: 4 clean single-line navigation links */}
        <nav className="flex items-center gap-6 text-sm font-medium">
          {(
            [
              { id: 'workbench', label: 'Workbench' },
              { id: 'tests', label: 'Test Suite' },
              { id: 'architecture', label: 'Architecture' },
              { id: 'extension', label: 'Extension' },
            ] as Array<{ id: AppView; label: string }>
          ).map((nav) => (
            <button
              key={nav.id}
              type="button"
              onClick={() => setActiveView(nav.id)}
              className={`py-1 transition-colors whitespace-nowrap shrink-0 border-b-2 ${
                activeView === nav.id
                  ? 'text-slate-950 border-teal-700'
                  : 'text-slate-600 border-transparent hover:text-slate-950'
              }`}
            >
              {nav.label}
            </button>
          ))}
        </nav>

        {/* Zone 3: Single primary CTA */}
        <div className="shrink-0">
          <button
            type="button"
            onClick={handleExportZip}
            disabled={selectedIds.length === 0 || isExporting}
            className="px-4 py-2 rounded-md bg-teal-700 hover:bg-teal-800 disabled:bg-slate-300 text-white text-xs font-medium flex items-center gap-1.5 transition-colors whitespace-nowrap shrink-0"
          >
            <Download className="w-3.5 h-3.5" />
            <span>Export ZIP</span>
          </button>
        </div>
      </header>

      {/* Main Content Viewport */}
      {activeView === 'workbench' && (
        <main className="flex-1 flex flex-col min-h-0">
          {/* Workspace Context Bar */}
          <div className="px-6 py-2.5 bg-white border-b border-slate-200 flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-3 min-w-0">
              <label
                htmlFor="fixture-select"
                className="text-xs font-medium text-slate-600 whitespace-nowrap shrink-0"
              >
                Conversation fixture
              </label>
              <select
                id="fixture-select"
                value={customHtml ? '__custom__' : activeFixtureId}
                onChange={(e) => {
                  if (e.target.value === '__custom__') {
                    setShowCustomModal(true);
                    return;
                  }
                  setCustomHtml(null);
                  setActiveFixtureId(e.target.value);
                }}
                className="px-3 py-1.5 rounded-md border border-slate-300 bg-white text-xs font-medium text-slate-900 focus:outline-none focus:border-teal-700 max-w-xs sm:max-w-sm truncate"
              >
                {CONVERSATION_FIXTURES.map((f) => (
                  <option key={f.id} value={f.id}>
                    {f.name}
                  </option>
                ))}
                {customHtml && <option value="__custom__">Custom Pasted ChatGPT DOM</option>}
              </select>
              <span className="hidden lg:inline text-xs text-slate-500 truncate">
                {customHtml ? 'Extracting from pasted HTML DOM' : activeFixture.description}
              </span>
            </div>

            <div className="flex items-center gap-2 shrink-0">
              {customHtml && (
                <button
                  type="button"
                  onClick={() => setCustomHtml(null)}
                  className="px-2.5 py-1.5 rounded-md border border-slate-200 text-xs font-medium text-slate-600 hover:text-slate-900 hover:bg-slate-50 whitespace-nowrap"
                >
                  Reset Fixture
                </button>
              )}
              <button
                type="button"
                onClick={() => {
                  setDraftCustomHtml(customHtml ?? activeFixture.html.trim());
                  setShowCustomModal(true);
                }}
                className="px-3 py-1.5 rounded-md border border-slate-200 bg-white hover:bg-slate-50 text-xs font-medium text-slate-700 flex items-center gap-1.5 transition-colors whitespace-nowrap shrink-0"
              >
                <Code2 className="w-3.5 h-3.5" />
                <span>Paste ChatGPT DOM</span>
              </button>
            </div>
          </div>

          {/* 3-Column Desktop Workbench */}
          <div className="flex-1 grid grid-cols-1 lg:grid-cols-12 gap-4 p-4 min-h-0 lg:h-[calc(100vh-108px)]">
            {/* Left Column: Authentic Chrome Extension Popup UI */}
            <section className="lg:col-span-3 min-h-[460px] lg:min-h-0 flex flex-col">
              <div className="mb-1.5 flex items-center justify-between text-xs text-slate-500 px-1">
                <span className="font-medium text-slate-700">Extension Popup</span>
                <span>Select messages</span>
              </div>
              <div className="flex-1 min-h-0">
                <ExtensionPopup
                  conversationTitle={
                    customHtml ? 'Custom Conversation' : activeFixture.conversationTitle
                  }
                  messages={detectedMessages}
                  selectedIds={selectedIds}
                  onChangeSelection={setSelectedIds}
                  onExport={handleExportZip}
                  onRefresh={() => scanSandboxDom(true)}
                  onFocusMessage={handleFocusMessage}
                  progress={progress}
                  diagnostics={pipelineResult?.document.diagnostics ?? []}
                  format={format}
                  onChangeFormat={setFormat}
                  isExporting={isExporting}
                />
              </div>
            </section>

            {/* Center Column: Live ChatGPT DOM Sandbox */}
            <section className="lg:col-span-4 min-h-[460px] lg:min-h-0 flex flex-col">
              <div className="mb-1.5 flex items-center justify-between text-xs text-slate-500 px-1">
                <span className="font-medium text-slate-700">Source ChatGPT DOM</span>
                <span>Click any message to toggle</span>
              </div>
              <div className="flex-1 min-h-0 bg-white border border-slate-200 rounded-lg overflow-y-auto thin-scroll p-4">
                <div
                  ref={sandboxRef}
                  onClick={handleSandboxClick}
                  className="chatgpt-dom-sandbox space-y-3 text-sm leading-relaxed text-slate-800 [&_[data-message-author-role]]:p-3.5 [&_[data-message-author-role]]:rounded-md [&_[data-message-author-role]]:cursor-pointer [&_[data-message-author-role]]:transition-all [&_[data-message-author-role=user]]:before:content-['Prompt'] [&_[data-message-author-role=user]]:before:block [&_[data-message-author-role=user]]:before:text-[11px] [&_[data-message-author-role=user]]:before:font-semibold [&_[data-message-author-role=user]]:before:text-slate-500 [&_[data-message-author-role=user]]:before:mb-1 [&_[data-message-author-role=assistant]]:before:content-['Response'] [&_[data-message-author-role=assistant]]:before:block [&_[data-message-author-role=assistant]]:before:text-[11px] [&_[data-message-author-role=assistant]]:before:font-semibold [&_[data-message-author-role=assistant]]:before:text-teal-700 [&_[data-message-author-role=assistant]]:before:mb-1"
                  dangerouslySetInnerHTML={{ __html: renderedHtml }}
                />
              </div>
            </section>

            {/* Right Column: Standalone Document & Export Inspector */}
            <section className="lg:col-span-5 min-h-[460px] lg:min-h-0 flex flex-col">
              <div className="mb-1.5 flex items-center justify-between text-xs text-slate-500 px-1">
                <span className="font-medium text-slate-700">Standalone Document Output</span>
                <span>No User / Assistant labels</span>
              </div>
              <div className="flex-1 min-h-0">
                <OutputInspector
                  result={pipelineResult}
                  previewAssetUrls={previewAssetUrls}
                />
              </div>
            </section>
          </div>
        </main>
      )}

      {activeView === 'tests' && (
        <main className="flex-1">
          <TestSuiteView onOpenFixtureInWorkbench={handleOpenFixtureFromTests} />
        </main>
      )}

      {activeView === 'architecture' && (
        <main className="flex-1">
          <ArchitectureView />
        </main>
      )}

      {activeView === 'extension' && (
        <main className="flex-1">
          <ExtensionPackageView />
        </main>
      )}

      {/* Custom ChatGPT DOM Paste Modal */}
      {showCustomModal && (
        <div
          className="fixed inset-0 z-50 bg-slate-950/50 flex items-center justify-center p-4"
          role="dialog"
          aria-modal="true"
          aria-label="Paste custom ChatGPT DOM HTML"
        >
          <div className="w-full max-w-2xl bg-white border border-slate-200 rounded-lg overflow-hidden shadow-lg">
            <div className="px-5 py-3.5 border-b border-slate-200 flex items-center justify-between">
              <h2 className="text-sm font-semibold text-slate-900">
                Paste ChatGPT Conversation DOM HTML
              </h2>
              <button
                type="button"
                onClick={() => setShowCustomModal(false)}
                className="p-1 text-slate-400 hover:text-slate-700 rounded"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="p-5 space-y-3">
              <p className="text-xs text-slate-600">
                Paste HTML containing <code className="font-mono">[data-message-author-role="user"]</code> or <code className="font-mono">[data-message-author-role="assistant"]</code> nodes to test the extraction and document organization pipeline locally.
              </p>
              <textarea
                value={draftCustomHtml}
                onChange={(e) => setDraftCustomHtml(e.target.value)}
                rows={12}
                className="w-full p-3 rounded-md border border-slate-300 font-mono text-xs text-slate-900 focus:outline-none focus:border-teal-700"
                placeholder='<article data-message-author-role="user" data-message-id="m1"><p>Explain Raft consensus.</p></article>'
              />
            </div>
            <div className="px-5 py-3 bg-slate-50 border-t border-slate-200 flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setShowCustomModal(false)}
                className="px-3.5 py-2 rounded-md border border-slate-200 bg-white text-xs font-medium text-slate-700 hover:bg-slate-50"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleApplyCustomHtml}
                className="px-4 py-2 rounded-md bg-teal-700 hover:bg-teal-800 text-white text-xs font-medium"
              >
                Load into Workbench
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
