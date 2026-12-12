import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  ArrowUpRight,
  Check,
  ChevronDown,
  ChevronRight,
  Download,
  Layers,
  Plus,
  RefreshCw,
  Trash2,
  X,
} from 'lucide-react';
import { useMemo, useState, type ReactNode } from 'react';
import {
  buildCompositeSourceKey,
  type CollectedMessageItem,
} from '../core/collection/collectionTypes';
import type { DiagnosticItem } from '../core/model/diagnostics';
import type {
  ContentFeatureCounts,
  DetectedMessageSummary,
  ExtractionProgressEvent,
  SourceLinkRef,
} from '../core/model/documentModel';
import { buildSourceLinkRef } from '../core/navigation/sourceLinks';
import type { OutputFormatId } from '../core/renderers/rendererInterface';

export type SidePanelTab = 'current' | 'collection' | 'preview';

export interface SidePanelWorkspaceProps {
  conversationId: string;
  conversationTitle: string | null;
  messages: DetectedMessageSummary[];
  selectedIds: string[];
  onChangeSelection: (ids: string[]) => void;
  collectionItems: CollectedMessageItem[];
  onAddSelectedToCollection: () => void | Promise<void>;
  onRemoveCollectedItem: (itemId: string) => void | Promise<void>;
  onReorderCollectedItems: (orderedIds: string[]) => void | Promise<void>;
  onClearCollection: () => void | Promise<void>;
  onExportCurrent: () => void | Promise<void>;
  onMergeAndExport: () => void | Promise<void>;
  onRefresh?: () => void;
  onFocusMessage?: (id: string) => void;
  onNavigateToSource?: (source: SourceLinkRef) => void;
  onClosePanel?: () => void;
  activeTab?: SidePanelTab;
  onChangeTab?: (tab: SidePanelTab) => void;
  format: OutputFormatId;
  onChangeFormat: (format: OutputFormatId) => void;
  progress: ExtractionProgressEvent | null;
  diagnostics: DiagnosticItem[];
  statusNotice?: string | null;
  error?: string | null;
  isWorking?: boolean;
  isRefreshing?: boolean;
  fullBleed?: boolean;
  previewContent?: ReactNode;
}

function summarizeFeatures(f: ContentFeatureCounts): string[] {
  const parts: string[] = [];
  if (f.math > 0) parts.push(`${f.math} math`);
  if (f.tables > 0) parts.push(`${f.tables} ${f.tables === 1 ? 'table' : 'tables'}`);
  if (f.codeBlocks > 0) parts.push(`${f.codeBlocks} code`);
  if (f.images > 0) parts.push(`${f.images} ${f.images === 1 ? 'image' : 'images'}`);
  if (f.diagrams > 0) parts.push(`${f.diagrams} ${f.diagrams === 1 ? 'diagram' : 'diagrams'}`);
  if (f.charts > 0) parts.push(`${f.charts} ${f.charts === 1 ? 'chart' : 'charts'}`);
  if (f.links > 0) parts.push(`${f.links} ${f.links === 1 ? 'link' : 'links'}`);
  return parts;
}

export function SidePanelWorkspace({
  conversationId,
  conversationTitle,
  messages,
  selectedIds,
  onChangeSelection,
  collectionItems,
  onAddSelectedToCollection,
  onRemoveCollectedItem,
  onReorderCollectedItems,
  onClearCollection,
  onExportCurrent,
  onMergeAndExport,
  onRefresh,
  onFocusMessage,
  onNavigateToSource,
  onClosePanel,
  activeTab: controlledTab,
  onChangeTab,
  format,
  onChangeFormat,
  progress,
  diagnostics,
  statusNotice,
  error,
  isWorking = false,
  isRefreshing = false,
  fullBleed = false,
  previewContent,
}: SidePanelWorkspaceProps) {
  const [internalTab, setInternalTab] = useState<SidePanelTab>('current');
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [showDiagnostics, setShowDiagnostics] = useState(false);

  const tab = controlledTab ?? internalTab;
  const setTab = (next: SidePanelTab) => {
    setInternalTab(next);
    onChangeTab?.(next);
  };

  const selectedSet = useMemo(() => new Set(selectedIds), [selectedIds]);
  const collectedKeySet = useMemo(
    () => new Set(collectionItems.map((i) => i.source.compositeKey)),
    [collectionItems]
  );

  const distinctSourceCount = useMemo(
    () => new Set(collectionItems.map((i) => i.source.conversationId)).size,
    [collectionItems]
  );

  const collectedAssetCount = useMemo(() => {
    const keys = new Set<string>();
    for (const item of collectionItems) {
      for (const k of Object.values(item.assetKeyMap)) {
        keys.add(k);
      }
    }
    return keys.size;
  }, [collectionItems]);

  const warnings = diagnostics.filter((d) => d.severity === 'warning' || d.severity === 'error');

  const toggleMessage = (id: string) => {
    if (selectedSet.has(id)) {
      onChangeSelection(selectedIds.filter((item) => item !== id));
    } else {
      const next = messages
        .filter((m) => selectedSet.has(m.id) || m.id === id)
        .map((m) => m.id);
      onChangeSelection(next);
    }
  };

  const moveCollectedItem = (index: number, delta: -1 | 1) => {
    const target = index + delta;
    if (target < 0 || target >= collectionItems.length) return;
    const ids = collectionItems.map((i) => i.itemId);
    const [moved] = ids.splice(index, 1);
    ids.splice(target, 0, moved);
    void onReorderCollectedItems(ids);
  };

  return (
    <div
      className={
        fullBleed
          ? 'flex flex-col h-full bg-white overflow-hidden'
          : 'flex flex-col h-full bg-white border border-slate-200 rounded-lg overflow-hidden'
      }
    >
      {/* Side Panel Header */}
      <div className="px-4 py-3 border-b border-slate-200 flex items-center justify-between gap-2">
        <div className="min-w-0">
          <h2 className="text-sm font-semibold text-slate-950 truncate">
            Exportino Side Panel
          </h2>
          <p className="text-xs text-slate-500 tabular-nums mt-0.5 truncate">
            {collectionItems.length} collected · {distinctSourceCount}{' '}
            {distinctSourceCount === 1 ? 'conversation' : 'conversations'}
          </p>
        </div>

        <div className="flex items-center gap-1 shrink-0">
          {onRefresh && (
            <button
              type="button"
              onClick={onRefresh}
              disabled={isRefreshing}
              title={
                isRefreshing
                  ? 'Rescanning & auto-scrolling conversation…'
                  : 'Rescan & auto-scroll active conversation'
              }
              aria-label="Rescan active conversation"
              className="p-1.5 rounded-md text-slate-500 hover:text-slate-900 hover:bg-slate-100 disabled:opacity-60 transition-colors"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${isRefreshing ? 'animate-spin text-teal-700' : ''}`} />
            </button>
          )}
          {onClosePanel && (
            <button
              type="button"
              onClick={onClosePanel}
              title="Close side panel (collection stays saved)"
              className="p-1.5 rounded-md text-slate-500 hover:text-slate-900 hover:bg-slate-100 transition-colors"
            >
              <X className="w-4 h-4" />
            </button>
          )}
        </div>
      </div>

      {/* Mode Switch: Current Chat vs Persistent Collection */}
      <div className="px-3 py-2 border-b border-slate-200 bg-slate-50 flex items-center justify-between gap-2">
        <div className="flex items-center gap-1 p-0.5 bg-slate-200/70 rounded-md flex-1">
          <button
            type="button"
            onClick={() => setTab('current')}
            className={`flex-1 px-2.5 py-1 text-xs font-medium rounded transition-colors whitespace-nowrap tabular-nums ${
              tab === 'current'
                ? 'bg-white text-slate-950 shadow-xs'
                : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            Current Chat ({messages.length})
          </button>
          <button
            type="button"
            onClick={() => setTab('collection')}
            className={`flex-1 px-2.5 py-1 text-xs font-medium rounded transition-colors whitespace-nowrap tabular-nums ${
              tab === 'collection'
                ? 'bg-white text-slate-950 shadow-xs'
                : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            Collection ({collectionItems.length})
          </button>
          {previewContent !== undefined && (
            <button
              type="button"
              onClick={() => setTab('preview')}
              className={`flex-1 px-2.5 py-1 text-xs font-medium rounded transition-colors whitespace-nowrap ${
                tab === 'preview'
                  ? 'bg-white text-slate-950 shadow-xs'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              Preview
            </button>
          )}
        </div>
      </div>

      {/* Status Notice or Error */}
      {error && (
        <div className="mx-3 mt-2.5 p-2.5 rounded-md bg-red-50 border border-red-200 text-xs text-red-800 flex items-start gap-2">
          <AlertTriangle className="w-4 h-4 text-red-600 shrink-0 mt-0.5" />
          <span>{error}</span>
        </div>
      )}
      {statusNotice && !error && (
        <div className="mx-3 mt-2.5 px-3 py-2 rounded-md bg-teal-50 border border-teal-200 text-xs text-teal-900 flex items-center justify-between gap-2">
          <span>{statusNotice}</span>
        </div>
      )}

      {/* TAB 1: CURRENT CONVERSATION SELECTION */}
      {tab === 'current' && (
        <>
          <div className="px-4 py-2 border-b border-slate-100 flex items-center justify-between gap-2 text-xs">
            <div className="min-w-0">
              <p className="font-medium text-slate-800 truncate">
                {conversationTitle || 'Active Conversation'}
              </p>
              <div className="flex items-center gap-2 mt-1 text-[11px]">
                <button
                  type="button"
                  onClick={() => onChangeSelection(messages.map((m) => m.id))}
                  className="font-medium text-teal-700 hover:text-teal-800 whitespace-nowrap"
                >
                  Select all
                </button>
                <span className="text-slate-300" aria-hidden="true">/</span>
                <button
                  type="button"
                  onClick={() =>
                    onChangeSelection(messages.filter((m) => m.role === 'assistant').map((m) => m.id))
                  }
                  className="font-medium text-slate-600 hover:text-slate-900 whitespace-nowrap"
                >
                  Responses only
                </button>
                <span className="text-slate-300" aria-hidden="true">/</span>
                <button
                  type="button"
                  onClick={() => onChangeSelection([])}
                  className="font-medium text-slate-600 hover:text-slate-900 whitespace-nowrap"
                >
                  Clear
                </button>
              </div>
            </div>
            <span className="text-[11px] text-slate-500 tabular-nums shrink-0">
              {selectedIds.length} selected
            </span>
          </div>

          <div className="flex-1 overflow-y-auto thin-scroll divide-y divide-slate-100">
            {messages.length === 0 ? (
              <div className="p-6 text-center text-xs text-slate-500">
                No messages detected in the active conversation.
              </div>
            ) : (
              messages.map((msg) => {
                const isSelected = selectedSet.has(msg.id);
                const compositeKey = buildCompositeSourceKey(conversationId, msg.id);
                const isAlreadyCollected = collectedKeySet.has(compositeKey);
                const isExpanded = expandedId === msg.id;
                const features = summarizeFeatures(msg.features);

                return (
                  <div
                    key={msg.id}
                    className={`px-4 py-3 transition-colors ${
                      isSelected ? 'bg-teal-50/40' : 'bg-white hover:bg-slate-50'
                    }`}
                  >
                    <div className="flex items-start gap-3">
                      <button
                        type="button"
                        role="checkbox"
                        aria-checked={isSelected}
                        aria-label={`Select message ${msg.index + 1}`}
                        onClick={() => toggleMessage(msg.id)}
                        className={`mt-0.5 w-4 h-4 rounded border flex items-center justify-center shrink-0 transition-colors focus-visible:outline-2 focus-visible:outline-teal-700 ${
                          isSelected
                            ? 'bg-teal-700 border-teal-700 text-white'
                            : 'bg-white border-slate-300 hover:border-slate-400'
                        }`}
                      >
                        {isSelected && <Check className="w-3 h-3 stroke-[2.5]" />}
                      </button>

                      <div className="min-w-0 flex-1">
                        <div className="flex items-center justify-between gap-2">
                          <div className="flex items-center gap-1.5 text-xs min-w-0">
                            <span
                              className={`font-semibold ${
                                msg.role === 'user' ? 'text-slate-700' : 'text-teal-800'
                              }`}
                            >
                              {msg.role === 'user'
                                ? 'Prompt'
                                : msg.role === 'assistant'
                                  ? 'Response'
                                  : 'Message'}
                            </span>
                            <span className="text-slate-300" aria-hidden="true">·</span>
                            <span className="text-slate-500 tabular-nums">#{msg.index + 1}</span>
                            {isAlreadyCollected && (
                              <>
                                <span className="text-slate-300" aria-hidden="true">·</span>
                                <span className="text-teal-700 font-medium">Collected</span>
                              </>
                            )}
                          </div>

                          <div className="flex items-center gap-1 shrink-0">
                            {msg.hasPotentialIssues && (
                              <span
                                title="Contains degraded or unavailable element"
                                className="text-amber-600"
                              >
                                <AlertTriangle className="w-3.5 h-3.5" />
                              </span>
                            )}
                            {onFocusMessage && (
                              <button
                                type="button"
                                onClick={() => onFocusMessage(msg.id)}
                                title="Scroll to message in ChatGPT"
                                aria-label="Scroll to message in ChatGPT"
                                className="p-1 text-slate-400 hover:text-teal-700 rounded transition-colors"
                              >
                                <ArrowUpRight className="w-3.5 h-3.5" />
                              </button>
                            )}
                            <button
                              type="button"
                              onClick={() => {
                                setExpandedId(isExpanded ? null : msg.id);
                              }}
                              aria-label={isExpanded ? 'Collapse preview' : 'Expand preview'}
                              className="p-1 text-slate-400 hover:text-slate-700 rounded"
                            >
                              {isExpanded ? (
                                <ChevronDown className="w-3.5 h-3.5" />
                              ) : (
                                <ChevronRight className="w-3.5 h-3.5" />
                              )}
                            </button>
                          </div>
                        </div>

                        <button
                          type="button"
                          onClick={() => toggleMessage(msg.id)}
                          className="text-left w-full mt-1"
                        >
                          <p
                            className={`text-xs text-slate-700 leading-relaxed ${
                              isExpanded ? '' : 'line-clamp-2'
                            }`}
                          >
                            {msg.previewText}
                          </p>
                        </button>

                        {features.length > 0 && (
                          <p className="mt-1.5 text-[11px] text-slate-500 tabular-nums truncate">
                            {features.join(' · ')}
                          </p>
                        )}
                      </div>
                    </div>
                  </div>
                );
              })
            )}
          </div>

          <div className="p-3.5 border-t border-slate-200 bg-slate-50 space-y-2">
            <button
              type="button"
              onClick={onAddSelectedToCollection}
              disabled={selectedIds.length === 0 || isWorking}
              className="w-full py-2 px-3.5 rounded-md bg-teal-700 hover:bg-teal-800 disabled:bg-slate-300 disabled:cursor-not-allowed text-white text-xs font-medium flex items-center justify-center gap-1.5 transition-colors whitespace-nowrap"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>
                {isWorking
                  ? 'Collecting...'
                  : `Add Selected to Collection (${selectedIds.length})`}
              </span>
            </button>

            <button
              type="button"
              onClick={onExportCurrent}
              disabled={selectedIds.length === 0 || isWorking}
              className="w-full py-1.5 px-3 rounded-md border border-slate-300 bg-white hover:bg-slate-100 disabled:opacity-50 disabled:cursor-not-allowed text-slate-700 text-xs font-medium flex items-center justify-center gap-1.5 transition-colors whitespace-nowrap"
            >
              <Download className="w-3.5 h-3.5" />
              <span>Export Current Chat Only</span>
            </button>
          </div>
        </>
      )}

      {/* TAB 2: PERSISTENT MULTI-CONVERSATION COLLECTION */}
      {tab === 'collection' && (
        <>
          <div className="px-4 py-2 border-b border-slate-100 flex items-center justify-between gap-2 text-xs">
            <span className="text-slate-600 tabular-nums">
              {distinctSourceCount} {distinctSourceCount === 1 ? 'source' : 'sources'} ·{' '}
              {collectedAssetCount} {collectedAssetCount === 1 ? 'asset' : 'assets'}
            </span>
            {collectionItems.length > 0 && (
              <button
                type="button"
                onClick={onClearCollection}
                className="text-slate-500 hover:text-red-700 font-medium transition-colors whitespace-nowrap"
              >
                Clear collection
              </button>
            )}
          </div>

          <div className="flex-1 overflow-y-auto thin-scroll divide-y divide-slate-100">
            {collectionItems.length === 0 ? (
              <div className="p-6 text-center space-y-2">
                <Layers className="w-6 h-6 text-slate-300 mx-auto" />
                <p className="text-xs font-medium text-slate-700">Your collection is empty</p>
                <p className="text-xs text-slate-500 leading-relaxed">
                  Select messages in Current Chat and add them here. Switch conversations anytime—collected messages persist locally.
                </p>
                <button
                  type="button"
                  onClick={() => setTab('current')}
                  className="mt-2 px-3 py-1.5 rounded-md border border-slate-300 bg-white hover:bg-slate-50 text-xs font-medium text-slate-700"
                >
                  Browse Current Chat
                </button>
              </div>
            ) : (
              collectionItems.map((item, idx) => {
                const isExpanded = expandedId === item.itemId;
                const features = summarizeFeatures(item.features);
                const itemWarnings = item.diagnostics.filter(
                  (d) => d.severity === 'warning' || d.severity === 'error'
                );

                return (
                  <div key={item.itemId} className="px-4 py-3 bg-white hover:bg-slate-50/70 transition-colors">
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0 flex-1">
                        <p className="text-[11px] font-medium text-slate-500 truncate">
                          {item.source.conversationTitle || 'Untitled Conversation'}
                        </p>
                        <div className="flex items-center gap-1.5 text-xs mt-0.5">
                          <span className="font-mono text-[11px] text-slate-400 tabular-nums">
                            {String(idx + 1).padStart(2, '0')}
                          </span>
                          <span
                            className={`font-semibold ${
                              item.extracted.role === 'user' ? 'text-slate-700' : 'text-teal-800'
                            }`}
                          >
                            {item.extracted.role === 'user'
                              ? 'Prompt'
                              : item.extracted.role === 'assistant'
                                ? 'Response'
                                : 'Message'}
                          </span>
                          <span className="text-slate-300" aria-hidden="true">·</span>
                          <span className="text-slate-500 tabular-nums">
                            {item.wordCount} words
                          </span>
                          {itemWarnings.length > 0 && (
                            <span
                              title={`${itemWarnings.length} extraction warning(s)`}
                              className="text-amber-600 flex items-center"
                            >
                              <AlertTriangle className="w-3.5 h-3.5" />
                            </span>
                          )}
                        </div>
                      </div>

                      {/* Navigate, Reorder & Remove Controls */}
                      <div className="flex items-center gap-0.5 shrink-0">
                        {(() => {
                          if (!onNavigateToSource) return null;
                          const sourceRef = buildSourceLinkRef(
                            item.source,
                            item.extracted.role,
                            item.extracted.rawText
                          );
                          if (!sourceRef) return null;
                          return (
                            <button
                              type="button"
                              onClick={() => onNavigateToSource(sourceRef)}
                              title="Jump to original message in ChatGPT"
                              aria-label="Jump to original message in ChatGPT"
                              className="p-1 text-slate-400 hover:text-teal-700 rounded transition-colors"
                            >
                              <ArrowUpRight className="w-3.5 h-3.5" />
                            </button>
                          );
                        })()}
                        <button
                          type="button"
                          onClick={() => moveCollectedItem(idx, -1)}
                          disabled={idx === 0}
                          aria-label="Move message up"
                          className="p-1 text-slate-400 hover:text-slate-800 disabled:opacity-30 rounded"
                        >
                          <ArrowUp className="w-3.5 h-3.5" />
                        </button>
                        <button
                          type="button"
                          onClick={() => moveCollectedItem(idx, 1)}
                          disabled={idx === collectionItems.length - 1}
                          aria-label="Move message down"
                          className="p-1 text-slate-400 hover:text-slate-800 disabled:opacity-30 rounded"
                        >
                          <ArrowDown className="w-3.5 h-3.5" />
                        </button>
                        <button
                          type="button"
                          onClick={() => onRemoveCollectedItem(item.itemId)}
                          aria-label="Remove from collection"
                          className="p-1 text-slate-400 hover:text-red-700 rounded"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </div>

                    <button
                      type="button"
                      onClick={() => setExpandedId(isExpanded ? null : item.itemId)}
                      className="text-left w-full mt-1.5"
                    >
                      <p
                        className={`text-xs text-slate-700 leading-relaxed ${
                          isExpanded ? '' : 'line-clamp-2'
                        }`}
                      >
                        {item.previewText}
                      </p>
                    </button>

                    {features.length > 0 && (
                      <p className="mt-1.5 text-[11px] text-slate-500 tabular-nums truncate">
                        {features.join(' · ')}
                      </p>
                    )}
                  </div>
                );
              })
            )}
          </div>

          {warnings.length > 0 && (
            <div className="border-t border-amber-200 bg-amber-50/80 px-4 py-2">
              <button
                type="button"
                onClick={() => setShowDiagnostics((v) => !v)}
                className="w-full flex items-center justify-between text-xs font-medium text-amber-900"
              >
                <span className="flex items-center gap-1.5">
                  <AlertTriangle className="w-3.5 h-3.5 text-amber-600 shrink-0" />
                  <span className="tabular-nums">
                    {warnings.length} fidelity {warnings.length === 1 ? 'warning' : 'warnings'}
                  </span>
                </span>
                <span className="text-amber-700">{showDiagnostics ? 'Hide' : 'Inspect'}</span>
              </button>
              {showDiagnostics && (
                <ul className="mt-2 space-y-1 max-h-24 overflow-y-auto thin-scroll">
                  {warnings.map((w) => (
                    <li key={w.id} className="text-[11px] text-amber-900 leading-snug">
                      <span className="font-mono font-medium">{w.code}</span>: {w.message}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}

          <div className="p-3.5 border-t border-slate-200 bg-slate-50 space-y-2.5">
            {progress && (
              <div className="space-y-1">
                <div className="flex items-center justify-between text-[11px] text-slate-600">
                  <span className="truncate">{progress.detail}</span>
                  <span className="font-mono tabular-nums shrink-0">{progress.percent}%</span>
                </div>
                <div className="h-1.5 bg-slate-200 rounded-full overflow-hidden">
                  <div
                    className="h-full bg-teal-700 transition-all duration-150"
                    style={{ width: `${progress.percent}%` }}
                  />
                </div>
              </div>
            )}

            <div className="flex items-center justify-between gap-2 text-xs">
              <span className="text-slate-600 font-medium">Output format</span>
              <div className="flex items-center gap-1 p-0.5 bg-slate-200/70 rounded-md">
                <button
                  type="button"
                  onClick={() => onChangeFormat('markdown')}
                  className={`px-2.5 py-0.5 text-xs font-medium rounded transition-colors ${
                    format === 'markdown'
                      ? 'bg-white text-slate-900 shadow-xs'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  Markdown
                </button>
                <button
                  type="button"
                  onClick={() => onChangeFormat('html')}
                  className={`px-2.5 py-0.5 text-xs font-medium rounded transition-colors ${
                    format === 'html'
                      ? 'bg-white text-slate-900 shadow-xs'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  HTML
                </button>
              </div>
            </div>

            <button
              type="button"
              onClick={onMergeAndExport}
              disabled={collectionItems.length === 0 || isWorking}
              className="w-full py-2.5 px-4 rounded-md bg-teal-700 hover:bg-teal-800 disabled:bg-slate-300 disabled:cursor-not-allowed text-white text-xs font-medium flex items-center justify-center gap-2 transition-colors whitespace-nowrap"
            >
              <Download className="w-4 h-4 shrink-0" />
              <span>
                {isWorking
                  ? 'Merging & Packaging...'
                  : `Merge & Export ZIP (${collectionItems.length})`}
              </span>
            </button>
          </div>
        </>
      )}

      {/* TAB 3: LIVE STANDALONE DOCUMENT PREVIEW (used in Chrome Side Panel) */}
      {tab === 'preview' && previewContent !== undefined && (
        <div className="flex-1 min-h-0 flex flex-col overflow-hidden">{previewContent}</div>
      )}
    </div>
  );
}
