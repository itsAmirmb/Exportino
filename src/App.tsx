import { Code2, Download, PanelLeftOpen, X } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { extractMessagesForCollection } from './core/collection/collectionExtractor';
import { CollectionStore } from './core/collection/collectionStore';
import type { CollectedMessageItem } from './core/collection/collectionTypes';
import { sanitizeSandboxHtml } from './core/dom/domSanitizer';
import { MessageDetector } from './core/dom/messageDetector';
import type {
  DetectedMessageSummary,
  ExtractionProgressEvent,
  SourceLinkRef,
} from './core/model/documentModel';
import { ExportManager, type PipelineRunResult } from './core/packaging/exportManager';
import type { OutputFormatId } from './core/renderers/rendererInterface';
import { CONVERSATION_FIXTURES } from './testing/fixtures';
import { paintDemoCanvases } from './testing/syntheticAssets';
import { ArchitectureView } from './ui/ArchitectureView';
import { ExtensionPackageView } from './ui/ExtensionPackageView';
import { OutputInspector } from './ui/OutputInspector';
import { SidePanelWorkspace, type SidePanelTab } from './ui/SidePanelWorkspace';
import { TestSuiteView } from './ui/TestSuiteView';
import { useEditableDocument } from './ui/useEditableDocument';

type AppView = 'workbench' | 'tests' | 'architecture' | 'extension';
type OutputScope = 'current' | 'collection';

export default function App() {
  const [activeView, setActiveView] = useState<AppView>('workbench');
  const [activeFixtureId, setActiveFixtureId] = useState<string>(CONVERSATION_FIXTURES[0].id);
  const [customHtml, setCustomHtml] = useState<string | null>(null);
  const [showCustomModal, setShowCustomModal] = useState(false);
  const [draftCustomHtml, setDraftCustomHtml] = useState('');

  // Persistent Side Panel state
  const [isSidePanelOpen, setIsSidePanelOpen] = useState(true);
  const [sidePanelTab, setSidePanelTab] = useState<SidePanelTab>('current');
  const [outputScope, setOutputScope] = useState<OutputScope>('current');
  const [collectionItems, setCollectionItems] = useState<CollectedMessageItem[]>([]);
  const [statusNotice, setStatusNotice] = useState<string | null>(null);

  // Active conversation state
  const [detectedMessages, setDetectedMessages] = useState<DetectedMessageSummary[]>([]);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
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
  const [currentResult, setCurrentResult] = useState<PipelineRunResult | null>(null);
  const [mergedResult, setMergedResult] = useState<PipelineRunResult | null>(null);
  const [previewAssetUrls, setPreviewAssetUrls] = useState<Record<string, string>>({});
  const [isWorking, setIsWorking] = useState(false);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [highlightedMsgId, setHighlightedMsgId] = useState<string | null>(null);

  const sandboxRef = useRef<HTMLDivElement | null>(null);
  const detector = useMemo(() => new MessageDetector(), []);
  const exportManager = useMemo(() => new ExportManager(), []);
  const collectionStore = useMemo(() => new CollectionStore(), []);

  const activeFixture = useMemo(
    () => CONVERSATION_FIXTURES.find((f) => f.id === activeFixtureId) ?? CONVERSATION_FIXTURES[0],
    [activeFixtureId]
  );

  const activeConversationId = customHtml ? 'conv-custom-dom' : `conv-${activeFixture.id}`;
  const activeConversationUrl = customHtml
    ? 'https://chatgpt.com/c/custom-dom'
    : `https://chatgpt.com/c/${activeFixture.id}`;
  const activeConversationTitle = customHtml
    ? 'Custom Pasted Conversation'
    : activeFixture.conversationTitle;
  const renderedHtml = customHtml ?? activeFixture.html;

  // Load persisted collection from IndexedDB on mount and whenever side panel reopens
  const reloadCollection = useCallback(async () => {
    const items = await collectionStore.loadAll();
    setCollectionItems(items);
  }, [collectionStore]);

  useEffect(() => {
    void reloadCollection();
    const unsub = collectionStore.subscribe(() => {
      void reloadCollection();
    });
    return () => {
      unsub();
    };
  }, [collectionStore, reloadCollection]);

  useEffect(() => {
    if (isSidePanelOpen) {
      void reloadCollection();
    }
  }, [isSidePanelOpen, reloadCollection]);

  // Scan the live mounted ChatGPT DOM sandbox whenever conversation changes
  const scanSandboxDom = useCallback(
    (preserveSelection = false): number => {
      const container = sandboxRef.current;
      if (!container) return 0;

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
      return found.length;
    },
    [activeFixture, customHtml, detector]
  );

  useEffect(() => {
    if (activeView !== 'workbench') return;
    const frame = requestAnimationFrame(() => scanSandboxDom(false));
    return () => cancelAnimationFrame(frame);
  }, [activeView, renderedHtml, scanSandboxDom]);

  // Live preview of Current Conversation single-export pipeline
  useEffect(() => {
    if (activeView !== 'workbench') return;
    const container = sandboxRef.current;
    if (!container) return;

    if (selectedIds.length === 0) {
      setCurrentResult(null);
      return;
    }

    let cancelled = false;
    (async () => {
      try {
        paintDemoCanvases(container);
        const result = await exportManager.runPipeline(container, {
          selectedMessageIds: selectedIds,
          format,
          includeSourceLinks,
          includeTableOfContents,
          zipFilename: format === 'pdf' ? 'exportino-export.pdf' : 'exportino-export.zip',
          conversationUrl: activeConversationUrl,
        });
        if (!cancelled) {
          setCurrentResult(result);
        }
      } catch {
        // Ignore transient DOM transitions
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [
    activeView,
    selectedIds,
    format,
    includeSourceLinks,
    includeTableOfContents,
    renderedHtml,
    activeConversationUrl,
    exportManager,
  ]);

  // Live preview of Multi-Conversation Merged Collection pipeline
  useEffect(() => {
    if (activeView !== 'workbench') return;
    if (collectionItems.length === 0) {
      setMergedResult(null);
      return;
    }

    let cancelled = false;
    (async () => {
      try {
        const result = await exportManager.runCollectionPipeline(collectionItems, collectionStore, {
          format,
          includeSourceLinks,
          includeTableOfContents,
          zipFilename: format === 'pdf' ? 'exportino-merged.pdf' : 'exportino-merged.zip',
        });
        if (!cancelled) {
          setMergedResult(result);
        }
      } catch {
        // Keep previous preview on error
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [
    activeView,
    collectionItems,
    collectionStore,
    format,
    includeSourceLinks,
    includeTableOfContents,
    exportManager,
  ]);

  const currentSourceKey = useMemo(
    () => `current::${activeConversationId}::${customHtml ? 'custom' : activeFixtureId}::${selectedIds.join('|')}`,
    [activeConversationId, activeFixtureId, customHtml, selectedIds]
  );

  const collectionSourceKey = useMemo(
    () => `collection::${collectionItems.map((i) => `${i.itemId}:${i.order}`).join('|')}`,
    [collectionItems]
  );

  const currentEditor = useEditableDocument({
    sourceKey: currentSourceKey,
    baseResult: currentResult,
    exportManager,
    format,
    includeSourceLinks,
    includeTableOfContents,
    defaultFilename: format === 'pdf' ? 'exportino-export.pdf' : 'exportino-export.zip',
  });

  const collectionEditor = useEditableDocument({
    sourceKey: collectionSourceKey,
    baseResult: mergedResult,
    exportManager,
    format,
    includeSourceLinks,
    includeTableOfContents,
    defaultFilename: format === 'pdf' ? 'exportino-merged.pdf' : 'exportino-merged.zip',
  });

  const activeEditor = outputScope === 'collection' ? collectionEditor : currentEditor;
  const activePipelineResult = activeEditor.effectiveResult;
  const activeAssetManager = activePipelineResult?.assetManager ?? null;

  // Manage preview ObjectURLs cleanly without churning blob URLs during text edits
  useEffect(() => {
    if (!activeAssetManager) {
      setPreviewAssetUrls((prev) => {
        Object.values(prev).forEach((u) => URL.revokeObjectURL(u));
        return {};
      });
      return;
    }

    const nextUrls = activeAssetManager.createObjectUrlMap();
    setPreviewAssetUrls((prev) => {
      Object.values(prev).forEach((u) => URL.revokeObjectURL(u));
      return nextUrls;
    });
  }, [activeAssetManager]);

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

  const handleAddSelectedToCollection = async () => {
    const container = sandboxRef.current;
    if (!container || selectedIds.length === 0) return;
    setIsWorking(true);
    setStatusNotice(null);
    try {
      paintDemoCanvases(container);
      const entries = await extractMessagesForCollection(container, {
        selectedMessageIds: selectedIds,
        conversationIdOverride: activeConversationId,
        conversationTitleOverride: activeConversationTitle,
        conversationUrl: activeConversationUrl,
      });

      const addRes = await collectionStore.addMessages(entries);
      await reloadCollection();

      if (addRes.added.length > 0 && addRes.skippedDuplicates.length > 0) {
        setStatusNotice(
          `Added ${addRes.added.length} message(s); skipped ${addRes.skippedDuplicates.length} duplicate(s).`
        );
      } else if (addRes.added.length > 0) {
        setStatusNotice(
          `Added ${addRes.added.length} message(s) from "${activeConversationTitle}".`
        );
      } else {
        setStatusNotice('Selected messages are already in your collection.');
      }

      if (addRes.added.length > 0) {
        setOutputScope('collection');
      }
    } finally {
      setIsWorking(false);
    }
  };

  const handleExportCurrent = async () => {
    const filename = format === 'pdf' ? 'exportino-export.pdf' : 'exportino-export.zip';
    if (currentEditor.hasEdits) {
      setIsWorking(true);
      try {
        const edited = await currentEditor.buildExportResult(filename);
        if (edited) {
          exportManager.triggerBrowserDownload(
            edited.packageResult.blob,
            edited.packageResult.filename
          );
        }
      } finally {
        setIsWorking(false);
      }
      return;
    }

    const container = sandboxRef.current;
    if (!container || selectedIds.length === 0) return;
    setIsWorking(true);
    try {
      paintDemoCanvases(container);
      const result = await exportManager.runPipeline(container, {
        selectedMessageIds: selectedIds,
        format,
        includeSourceLinks,
        includeTableOfContents,
        zipFilename: filename,
        conversationUrl: activeConversationUrl,
        onProgress: (ev) => setProgress(ev),
      });
      setCurrentResult(result);
      exportManager.triggerBrowserDownload(
        result.packageResult.blob,
        result.packageResult.filename
      );
    } finally {
      setIsWorking(false);
    }
  };

  const handleMergeAndExport = async () => {
    if (collectionItems.length === 0) return;
    const filename = format === 'pdf' ? 'exportino-merged.pdf' : 'exportino-merged.zip';
    if (collectionEditor.hasEdits) {
      setIsWorking(true);
      try {
        const edited = await collectionEditor.buildExportResult(filename);
        if (edited) {
          setOutputScope('collection');
          exportManager.triggerBrowserDownload(
            edited.packageResult.blob,
            edited.packageResult.filename
          );
        }
      } finally {
        setIsWorking(false);
      }
      return;
    }

    setIsWorking(true);
    try {
      const result = await exportManager.runCollectionPipeline(collectionItems, collectionStore, {
        format,
        includeSourceLinks,
        includeTableOfContents,
        zipFilename: filename,
        onProgress: (ev) => setProgress(ev),
      });
      setMergedResult(result);
      setOutputScope('collection');
      exportManager.triggerBrowserDownload(
        result.packageResult.blob,
        result.packageResult.filename
      );
    } finally {
      setIsWorking(false);
    }
  };

  const handleTopBarExport = () => {
    if (outputScope === 'collection' && collectionItems.length > 0) {
      void handleMergeAndExport();
    } else {
      void handleExportCurrent();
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

  const handleNavigateToSource = (source: SourceLinkRef) => {
    const matchedFixture = CONVERSATION_FIXTURES.find(
      (f) => `conv-${f.id}` === source.conversationId || source.conversationUrl.endsWith(`/${f.id}`)
    );
    if (matchedFixture && (customHtml || matchedFixture.id !== activeFixtureId)) {
      setCustomHtml(null);
      setActiveFixtureId(matchedFixture.id);
      window.setTimeout(() => {
        handleFocusMessage(source.messageId);
      }, 120);
      return;
    }
    handleFocusMessage(source.messageId);
  };

  const handleResetCurrentList = useCallback(() => {
    setIsRefreshing(true);
    setHighlightedMsgId(null);
    setProgress(null);
    setCurrentResult(null);
    currentEditor.resetEdits();
    window.requestAnimationFrame(() => {
      const count = scanSandboxDom(false);
      setStatusNotice(
        count > 0
          ? `Block list reset — found ${count} ${count === 1 ? 'message' : 'messages'}.`
          : 'Block list reset — no messages detected.'
      );
      setIsRefreshing(false);
    });
  }, [currentEditor, scanSandboxDom]);

  const handleOpenFixtureFromTests = (fixtureId: string) => {
    const exists = CONVERSATION_FIXTURES.some((f) => f.id === fixtureId);
    if (exists) {
      setCustomHtml(null);
      setActiveFixtureId(fixtureId);
      setOutputScope('current');
    } else {
      setSidePanelTab('collection');
      setOutputScope('collection');
    }
    setActiveView('workbench');
  };

  const handleApplyCustomHtml = () => {
    if (!draftCustomHtml.trim()) return;
    setCustomHtml(sanitizeSandboxHtml(draftCustomHtml.trim()));
    setShowCustomModal(false);
  };

  const canTopExport =
    outputScope === 'collection' ? collectionItems.length > 0 : selectedIds.length > 0;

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
          Exportino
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
            onClick={handleTopBarExport}
            disabled={!canTopExport || isWorking}
            className="px-4 py-2 rounded-md bg-teal-700 hover:bg-teal-800 disabled:bg-slate-300 text-white text-xs font-medium flex items-center gap-1.5 transition-colors whitespace-nowrap shrink-0"
          >
            <Download className="w-3.5 h-3.5" />
            <span>
              {outputScope === 'collection'
                ? format === 'pdf'
                  ? 'Export Merged PDF'
                  : 'Export Merged ZIP'
                : format === 'pdf'
                  ? 'Export PDF'
                  : 'Export ZIP'}
            </span>
          </button>
        </div>
      </header>

      {/* Main Content Viewport */}
      {activeView === 'workbench' && (
        <main className="flex-1 flex flex-col min-h-0">
          {/* Conversation Navigation & Side Panel Toggle Bar */}
          <div className="px-6 py-2.5 bg-white border-b border-slate-200 flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-3 min-w-0">
              {!isSidePanelOpen && (
                <button
                  type="button"
                  onClick={() => setIsSidePanelOpen(true)}
                  className="px-2.5 py-1.5 rounded-md border border-teal-700 text-teal-800 bg-teal-50 hover:bg-teal-100 text-xs font-medium flex items-center gap-1.5 transition-colors whitespace-nowrap shrink-0"
                >
                  <PanelLeftOpen className="w-3.5 h-3.5" />
                  <span>Open Side Panel ({collectionItems.length})</span>
                </button>
              )}

              <label
                htmlFor="fixture-select"
                className="text-xs font-medium text-slate-600 whitespace-nowrap shrink-0"
              >
                Active conversation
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
                  setStatusNotice(null);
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
              <span className="hidden xl:inline text-xs text-slate-500 truncate">
                Switch conversations anytime—your side panel collection stays intact.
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

          {/* 3-Column Desktop Workbench (Persistent Side Panel + ChatGPT Conversation + Output Inspector) */}
          <div className="flex-1 grid grid-cols-1 lg:grid-cols-12 gap-4 p-4 min-h-0 lg:h-[calc(100vh-108px)]">
            {/* Left Column: Persistent Side Panel */}
            {isSidePanelOpen && (
              <section className="lg:col-span-3 min-h-[480px] lg:min-h-0 flex flex-col">
                <div className="mb-1.5 flex items-center justify-between text-xs text-slate-500 px-1">
                  <span className="font-medium text-slate-700">Persistent Side Panel</span>
                  <span>IndexedDB saved</span>
                </div>
                <div className="flex-1 min-h-0">
                  <SidePanelWorkspace
                    conversationId={activeConversationId}
                    conversationTitle={activeConversationTitle}
                    messages={detectedMessages}
                    selectedIds={selectedIds}
                    onChangeSelection={setSelectedIds}
                    collectionItems={collectionItems}
                    onAddSelectedToCollection={handleAddSelectedToCollection}
                    onRemoveCollectedItem={async (id) => {
                      await collectionStore.removeItem(id);
                      await reloadCollection();
                    }}
                    onReorderCollectedItems={async (ids) => {
                      await collectionStore.reorderItems(ids);
                      await reloadCollection();
                    }}
                    onClearCollection={async () => {
                      await collectionStore.clearAll();
                      await reloadCollection();
                      setStatusNotice('Collection cleared.');
                    }}
                    onExportCurrent={handleExportCurrent}
                    onMergeAndExport={handleMergeAndExport}
                    onRefresh={() => scanSandboxDom(true)}
                    onResetCurrentList={handleResetCurrentList}
                    onFocusMessage={handleFocusMessage}
                    onNavigateToSource={handleNavigateToSource}
                    onClosePanel={() => setIsSidePanelOpen(false)}
                    activeTab={sidePanelTab}
                    onChangeTab={(nextTab) => {
                      setSidePanelTab(nextTab);
                      if (nextTab === 'collection' && collectionItems.length > 0) {
                        setOutputScope('collection');
                      }
                    }}
                    format={format}
                    onChangeFormat={setFormat}
                    includeSourceLinks={includeSourceLinks}
                    onChangeIncludeSourceLinks={setIncludeSourceLinks}
                    includeTableOfContents={includeTableOfContents}
                    onChangeIncludeTableOfContents={setIncludeTableOfContents}
                    progress={progress}
                    diagnostics={activePipelineResult?.document.diagnostics ?? []}
                    statusNotice={statusNotice}
                    isWorking={isWorking}
                    isRefreshing={isRefreshing}
                  />
                </div>
              </section>
            )}

            {/* Center Column: Live ChatGPT Conversation DOM */}
            <section
              className={`${
                isSidePanelOpen ? 'lg:col-span-4' : 'lg:col-span-6'
              } min-h-[480px] lg:min-h-0 flex flex-col`}
            >
              <div className="mb-1.5 flex items-center justify-between text-xs text-slate-500 px-1">
                <span className="font-medium text-slate-700">Source ChatGPT Conversation</span>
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
            <section
              className={`${
                isSidePanelOpen ? 'lg:col-span-5' : 'lg:col-span-6'
              } min-h-[480px] lg:min-h-0 flex flex-col`}
            >
              <div className="mb-1.5 flex items-center justify-between gap-2 text-xs text-slate-500 px-1">
                <span className="font-medium text-slate-700">Standalone Document Output</span>

                <div className="flex items-center gap-1 p-0.5 bg-slate-200/70 rounded-md">
                  <button
                    type="button"
                    onClick={() => setOutputScope('current')}
                    className={`px-2 py-0.5 text-[11px] font-medium rounded transition-colors whitespace-nowrap ${
                      outputScope === 'current'
                        ? 'bg-white text-slate-900 shadow-xs'
                        : 'text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    Current Chat
                  </button>
                  <button
                    type="button"
                    onClick={() => setOutputScope('collection')}
                    className={`px-2 py-0.5 text-[11px] font-medium rounded transition-colors whitespace-nowrap tabular-nums ${
                      outputScope === 'collection'
                        ? 'bg-white text-slate-900 shadow-xs'
                        : 'text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    Merged Collection ({collectionItems.length})
                  </button>
                </div>
              </div>
              <div className="flex-1 min-h-0">
                <OutputInspector
                  result={activePipelineResult}
                  previewAssetUrls={previewAssetUrls}
                  includeSourceLinks={includeSourceLinks}
                  includeTableOfContents={includeTableOfContents}
                  editable={activeEditor}
                  onNavigateToSource={handleNavigateToSource}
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
                Paste HTML containing <code className="font-mono">[data-message-author-role="user"]</code> or <code className="font-mono">[data-message-author-role="assistant"]</code> nodes to test single-conversation export or add them to your multi-conversation collection.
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
