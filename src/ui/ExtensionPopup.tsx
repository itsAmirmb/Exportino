import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronRight,
  Download,
  RefreshCw,
} from 'lucide-react';
import { useState } from 'react';
import type { DiagnosticItem } from '../core/model/diagnostics';
import type {
  ContentFeatureCounts,
  DetectedMessageSummary,
  ExtractionProgressEvent,
} from '../core/model/documentModel';
import type { OutputFormatId } from '../core/renderers/rendererInterface';

export interface ExtensionPopupProps {
  conversationTitle: string | null;
  messages: DetectedMessageSummary[];
  selectedIds: string[];
  onChangeSelection: (ids: string[]) => void;
  onExport: () => void | Promise<void>;
  onRefresh?: () => void;
  onFocusMessage?: (id: string) => void;
  progress: ExtractionProgressEvent | null;
  diagnostics: DiagnosticItem[];
  error?: string | null;
  format?: OutputFormatId;
  onChangeFormat?: (format: OutputFormatId) => void;
  isExporting?: boolean;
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

export function ExtensionPopup({
  conversationTitle,
  messages,
  selectedIds,
  onChangeSelection,
  onExport,
  onRefresh,
  onFocusMessage,
  progress,
  diagnostics,
  error,
  format = 'markdown',
  onChangeFormat,
  isExporting = false,
}: ExtensionPopupProps) {
  const [expandedPreviewId, setExpandedPreviewId] = useState<string | null>(null);
  const [showDiagnostics, setShowDiagnostics] = useState(false);

  const selectedSet = new Set(selectedIds);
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

  const selectAll = () => onChangeSelection(messages.map((m) => m.id));
  const selectAssistantOnly = () =>
    onChangeSelection(messages.filter((m) => m.role === 'assistant').map((m) => m.id));
  const clearSelection = () => onChangeSelection([]);

  return (
    <div className="flex flex-col h-full bg-white border border-slate-200 rounded-lg overflow-hidden">
      {/* Compact Popup Header */}
      <div className="px-4 py-3 border-b border-slate-200 flex items-center justify-between gap-3">
        <div className="flex items-center gap-2.5 min-w-0">
          <img
            src="icons/icon.svg"
            alt=""
            width={24}
            height={24}
            className="w-6 h-6 shrink-0 rounded-md"
          />
          <div className="min-w-0">
            <h2 className="text-sm font-semibold text-slate-900 truncate">
              {conversationTitle || 'ChatGPT Conversation'}
            </h2>
            <p className="text-xs text-slate-500 tabular-nums mt-0.5">
              {selectedIds.length} of {messages.length} selected · Local processing
            </p>
          </div>
        </div>
        {onRefresh && (
          <button
            type="button"
            onClick={onRefresh}
            title="Rescan messages from DOM"
            className="p-2 rounded-md text-slate-500 hover:text-slate-900 hover:bg-slate-100 transition-colors focus-visible:outline-2 focus-visible:outline-teal-700 shrink-0"
          >
            <RefreshCw className="w-4 h-4" />
          </button>
        )}
      </div>

      {/* Selection Toolbar */}
      <div className="px-4 py-2 border-b border-slate-200 bg-slate-50 flex items-center justify-between gap-2 text-xs">
        <div className="flex items-center gap-3">
          <button
            type="button"
            onClick={selectAll}
            className="font-medium text-teal-700 hover:text-teal-800 transition-colors whitespace-nowrap shrink-0"
          >
            Select all
          </button>
          <span className="text-slate-300" aria-hidden="true">/</span>
          <button
            type="button"
            onClick={selectAssistantOnly}
            className="font-medium text-slate-600 hover:text-slate-900 transition-colors whitespace-nowrap shrink-0"
          >
            Responses only
          </button>
          <span className="text-slate-300" aria-hidden="true">/</span>
          <button
            type="button"
            onClick={clearSelection}
            className="font-medium text-slate-600 hover:text-slate-900 transition-colors whitespace-nowrap shrink-0"
          >
            Clear
          </button>
        </div>

        {onChangeFormat && (
          <div className="flex items-center gap-1 p-0.5 bg-slate-200/70 rounded-md shrink-0">
            <button
              type="button"
              onClick={() => onChangeFormat('markdown')}
              className={`px-2 py-0.5 text-xs font-medium rounded transition-colors whitespace-nowrap ${
                format === 'markdown'
                  ? 'bg-white text-slate-900 shadow-xs'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              MD
            </button>
            <button
              type="button"
              onClick={() => onChangeFormat('html')}
              className={`px-2 py-0.5 text-xs font-medium rounded transition-colors whitespace-nowrap ${
                format === 'html'
                  ? 'bg-white text-slate-900 shadow-xs'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              HTML
            </button>
          </div>
        )}
      </div>

      {/* Error State */}
      {error && (
        <div className="mx-4 mt-3 p-3 rounded-md bg-red-50 border border-red-200 text-xs text-red-800 flex items-start gap-2">
          <AlertTriangle className="w-4 h-4 text-red-600 shrink-0 mt-0.5" />
          <span>{error}</span>
        </div>
      )}

      {/* Message List */}
      <div className="flex-1 overflow-y-auto thin-scroll divide-y divide-slate-100">
        {messages.length === 0 ? (
          <div className="p-6 text-center text-sm text-slate-500">
            No messages detected in the active conversation.
          </div>
        ) : (
          messages.map((msg) => {
            const isSelected = selectedSet.has(msg.id);
            const isExpanded = expandedPreviewId === msg.id;
            const featureList = summarizeFeatures(msg.features);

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
                        <span className="text-slate-300" aria-hidden="true">·</span>
                        <span className="text-slate-500 tabular-nums">{msg.wordCount} words</span>
                      </div>

                      <div className="flex items-center gap-1 shrink-0">
                        {msg.hasPotentialIssues && (
                          <span
                            title="Contains degraded or unavailable element"
                            className="text-amber-600 flex items-center"
                          >
                            <AlertTriangle className="w-3.5 h-3.5" />
                          </span>
                        )}
                        <button
                          type="button"
                          onClick={() => {
                            setExpandedPreviewId(isExpanded ? null : msg.id);
                            onFocusMessage?.(msg.id);
                          }}
                          aria-label={isExpanded ? 'Collapse preview' : 'Preview message'}
                          className="p-1 text-slate-400 hover:text-slate-700 rounded transition-colors"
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

                    {featureList.length > 0 && (
                      <p className="mt-1.5 text-[11px] text-slate-500 tabular-nums truncate">
                        {featureList.join(' · ')}
                      </p>
                    )}
                  </div>
                </div>
              </div>
            );
          })
        )}
      </div>

      {/* Diagnostics Banner (when warnings exist) */}
      {warnings.length > 0 && (
        <div className="border-t border-amber-200 bg-amber-50/80 px-4 py-2.5">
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
            <ul className="mt-2 space-y-1.5 max-h-28 overflow-y-auto thin-scroll">
              {warnings.map((w) => (
                <li key={w.id} className="text-[11px] text-amber-900 leading-snug">
                  <span className="font-mono font-medium">{w.code}</span>: {w.message}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      {/* Progress & Export Action Footer */}
      <div className="p-4 border-t border-slate-200 bg-slate-50 space-y-2.5">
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

        <button
          type="button"
          onClick={onExport}
          disabled={selectedIds.length === 0 || isExporting}
          className="w-full py-2.5 px-4 rounded-md bg-teal-700 hover:bg-teal-800 disabled:bg-slate-300 disabled:cursor-not-allowed text-white text-sm font-medium flex items-center justify-center gap-2 transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-teal-700 whitespace-nowrap"
        >
          <Download className="w-4 h-4 shrink-0" />
          <span>
            {isExporting
              ? 'Building Export...'
              : `Export ${format === 'html' ? 'HTML' : 'Markdown'} ZIP (${selectedIds.length})`}
          </span>
        </button>
      </div>
    </div>
  );
}
