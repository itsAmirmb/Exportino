import {
  AlertTriangle,
  Check,
  Copy,
  FileArchive,
  FileText,
  Info,
  Pencil,
  Redo2,
  RotateCcw,
  Undo2,
} from 'lucide-react';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { SourceLinkRef } from '../core/model/documentModel';
import type { PipelineRunResult } from '../core/packaging/exportManager';
import { DocumentPreview } from './DocumentPreview';
import type { EditableDocumentController } from './useEditableDocument';

type InspectorTab = 'document' | 'source' | 'ast' | 'package';

interface OutputInspectorProps {
  result: PipelineRunResult | null;
  previewAssetUrls: Record<string, string>;
  includeSourceLinks?: boolean;
  includeTableOfContents?: boolean;
  fullBleed?: boolean;
  editable?: EditableDocumentController;
  onNavigateToSource?: (source: SourceLinkRef) => void;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function OutputInspector({
  result,
  previewAssetUrls,
  includeSourceLinks = false,
  includeTableOfContents = false,
  fullBleed = false,
  editable,
  onNavigateToSource,
}: OutputInspectorProps) {
  const [tab, setTab] = useState<InspectorTab>('document');
  const [isEditing, setIsEditing] = useState(false);
  const [copied, setCopied] = useState(false);
  const [pdfPreviewUrl, setPdfPreviewUrl] = useState<string | null>(null);
  const bodyScrollRef = useRef<HTMLDivElement | null>(null);
  const tabScrollTopRef = useRef<Record<InspectorTab, number>>({
    document: 0,
    source: 0,
    ast: 0,
    package: 0,
  });

  const isPdf = result?.rendered.format === 'pdf';
  const canEdit = Boolean(result?.document && editable);
  const hasEdits = Boolean(editable?.hasEdits);
  const editCount = editable?.editCount ?? 0;

  useEffect(() => {
    if (!result) {
      setIsEditing(false);
    }
  }, [result]);

  useEffect(() => {
    if (!editable || (!isEditing && !editable.hasEdits)) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey)) return;
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)
      ) {
        return;
      }
      const key = e.key.toLowerCase();
      if (key === 'z' && !e.shiftKey) {
        if (editable.canUndo) {
          e.preventDefault();
          editable.undo();
        }
      } else if ((key === 'z' && e.shiftKey) || key === 'y') {
        if (editable.canRedo) {
          e.preventDefault();
          editable.redo();
        }
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [editable, isEditing]);

  useEffect(() => {
    if (!result || result.rendered.format !== 'pdf') {
      setPdfPreviewUrl(null);
      return;
    }
    const url = URL.createObjectURL(result.packageResult.blob);
    setPdfPreviewUrl(url);
    return () => {
      URL.revokeObjectURL(url);
    };
  }, [result]);

  useLayoutEffect(() => {
    const el = bodyScrollRef.current;
    if (!el) return;
    el.scrollTop = tabScrollTopRef.current[tab] ?? 0;
  }, [tab]);

  const handleCopy = async () => {
    if (!result) return;
    const text =
      tab === 'ast'
        ? JSON.stringify(result.document, null, 2)
        : result.rendered.content;
    await navigator.clipboard.writeText(text);
    setCopied(true);
    setTimeout(() => setCopied(false), 1800);
  };

  const handleToggleEdit = () => {
    if (!canEdit) return;
    if (isEditing) {
      setIsEditing(false);
    } else {
      setTab('document');
      setIsEditing(true);
    }
  };

  const doc = result?.document ?? null;
  const warningCount =
    doc?.diagnostics.filter((d) => d.severity === 'warning' || d.severity === 'error').length ?? 0;
  const sourceTabLabel =
    result?.rendered.format === 'pdf'
      ? 'PDF'
      : result?.rendered.format === 'html'
        ? 'HTML'
        : 'Markdown';

  return (
    <div
      className={
        fullBleed
          ? 'flex flex-col h-full bg-white overflow-hidden'
          : 'flex flex-col h-full bg-white border border-slate-200 rounded-lg overflow-hidden'
      }
    >
      {/* Segmented Inspector Toolbar */}
      <div className="px-3 py-2 border-b border-slate-200 bg-slate-50 flex items-center justify-between gap-2 overflow-x-auto thin-scroll">
        <div className="flex items-center gap-1 p-1 bg-slate-200/70 rounded-md shrink-0">
          {(
            [
              { id: 'document', label: 'Document' },
              { id: 'source', label: sourceTabLabel },
              { id: 'ast', label: 'Model AST' },
              { id: 'package', label: isPdf ? 'PDF & Assets' : 'ZIP & Assets' },
            ] as Array<{ id: InspectorTab; label: string }>
          ).map((item) => (
            <button
              key={item.id}
              type="button"
              onClick={() => setTab(item.id)}
              className={`px-2.5 py-1 text-xs font-medium rounded transition-colors whitespace-nowrap shrink-0 ${
                tab === item.id
                  ? 'bg-white text-slate-900 shadow-xs'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              {item.label}
            </button>
          ))}
        </div>

        <div className="flex items-center gap-2 shrink-0">
          {result && (
            <span className="hidden xl:inline text-xs text-slate-500 tabular-nums whitespace-nowrap">
              {isPdf && result.rendered.pageCount
                ? `${result.rendered.pageCount} ${result.rendered.pageCount === 1 ? 'page' : 'pages'} · `
                : `${result.packageResult.entries.length} files · `}
              {formatBytes(result.packageResult.totalBytes)}
              {warningCount > 0 ? ` · ${warningCount} warning${warningCount === 1 ? '' : 's'}` : ''}
            </span>
          )}
          {result && (tab === 'source' || tab === 'ast') && (
            <button
              type="button"
              onClick={handleCopy}
              className="px-2.5 py-1 rounded border border-slate-200 bg-white hover:bg-slate-50 text-xs font-medium text-slate-700 flex items-center gap-1.5 transition-colors whitespace-nowrap shrink-0"
            >
              {copied ? <Check className="w-3.5 h-3.5 text-teal-700" /> : <Copy className="w-3.5 h-3.5" />}
              <span>{copied ? 'Copied' : isPdf && tab === 'source' ? 'Copy TOC' : 'Copy'}</span>
            </button>
          )}
          {canEdit && (
            <button
              type="button"
              onClick={handleToggleEdit}
              className={`px-2.5 py-1 rounded border text-xs font-medium flex items-center gap-1.5 transition-colors whitespace-nowrap shrink-0 ${
                isEditing
                  ? 'border-teal-700 bg-teal-700 text-white hover:bg-teal-800'
                  : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-50 hover:text-slate-900'
              }`}
              title={isEditing ? 'Finish editing preview' : 'Edit document before export'}
            >
              {isEditing ? <Check className="w-3.5 h-3.5" /> : <Pencil className="w-3.5 h-3.5" />}
              <span>{isEditing ? 'Done' : 'Edit'}</span>
            </button>
          )}
        </div>
      </div>

      {/* Slim Edit History Strip (shown only when editing or after making edits) */}
      {editable && (isEditing || hasEdits) && (
        <div className="px-3 py-1.5 border-b border-slate-200 bg-slate-50/70 flex items-center justify-between gap-2 text-xs">
          <div className="flex items-center gap-2 min-w-0 text-slate-600 tabular-nums whitespace-nowrap">
            {editable.isRebuilding ? (
              <span className="text-teal-700">Updating preview…</span>
            ) : hasEdits ? (
              <span>
                Edited · {editCount} {editCount === 1 ? 'change' : 'changes'}
              </span>
            ) : (
              <span>Editing mode</span>
            )}
          </div>

          <div className="flex items-center gap-1 shrink-0">
            <button
              type="button"
              onClick={editable.undo}
              disabled={!editable.canUndo}
              title="Undo (Ctrl+Z)"
              aria-label="Undo"
              className="p-1 rounded border border-slate-200 bg-white text-slate-700 hover:bg-slate-100 disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
            >
              <Undo2 className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={editable.redo}
              disabled={!editable.canRedo}
              title="Redo (Ctrl+Shift+Z)"
              aria-label="Redo"
              className="p-1 rounded border border-slate-200 bg-white text-slate-700 hover:bg-slate-100 disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
            >
              <Redo2 className="w-3.5 h-3.5" />
            </button>
            {hasEdits && (
              <button
                type="button"
                onClick={editable.resetEdits}
                title="Reset all edits to original extracted content"
                className="ml-1 px-2 py-1 rounded border border-slate-200 bg-white text-slate-700 hover:bg-slate-100 text-[11px] font-medium flex items-center gap-1 transition-colors whitespace-nowrap shrink-0"
              >
                <RotateCcw className="w-3 h-3" />
                <span>Reset</span>
              </button>
            )}
          </div>
        </div>
      )}

      {/* Inspector Body */}
      <div
        ref={bodyScrollRef}
        onScroll={(e) => {
          tabScrollTopRef.current[tab] = e.currentTarget.scrollTop;
        }}
        className="flex-1 overflow-y-auto thin-scroll"
      >
        {tab === 'document' && (
          <DocumentPreview
            document={doc}
            previewAssetUrls={previewAssetUrls}
            includeSourceLinks={includeSourceLinks}
            showTableOfContents={includeTableOfContents}
            tocEntries={result?.rendered.tocEntries}
            isEditing={isEditing && canEdit}
            onChangeDocument={editable?.applyEdit}
            onRequestEditMode={
              canEdit
                ? () => {
                    setTab('document');
                    setIsEditing(true);
                  }
                : undefined
            }
            onNavigateToSource={onNavigateToSource}
          />
        )}

        {tab === 'source' && (
          <div className={isPdf ? 'h-full flex flex-col' : 'p-4'}>
            {result ? (
              isPdf ? (
                <div className="flex-1 flex flex-col min-h-[420px]">
                  <div className="px-4 py-2.5 border-b border-slate-200 bg-slate-50/80 flex items-center justify-between gap-2 text-xs text-slate-600">
                    <span className="flex items-center gap-1.5 font-medium text-slate-800">
                      <FileText className="w-3.5 h-3.5 text-teal-700" />
                      <span>{result.packageResult.filename}</span>
                    </span>
                    <span className="tabular-nums text-slate-500">
                      {result.rendered.pageCount ?? 1}{' '}
                      {(result.rendered.pageCount ?? 1) === 1 ? 'page' : 'pages'} ·{' '}
                      {formatBytes(result.packageResult.totalBytes)}
                      {result.rendered.tocEntries && result.rendered.tocEntries.length > 0
                        ? ` · ${result.rendered.tocEntries.length} TOC entries`
                        : ''}
                    </span>
                  </div>
                  {pdfPreviewUrl ? (
                    <iframe
                      src={pdfPreviewUrl}
                      title="Generated PDF Preview"
                      className="w-full flex-1 min-h-[460px] border-0 bg-slate-100"
                    />
                  ) : (
                    <pre className="p-4 font-mono text-xs text-slate-800 whitespace-pre-wrap">
                      {result.rendered.content}
                    </pre>
                  )}
                </div>
              ) : (
                <pre className="p-4 rounded-md bg-slate-950 text-slate-100 font-mono text-xs leading-relaxed overflow-x-auto whitespace-pre-wrap break-words">
                  {result.rendered.content}
                </pre>
              )
            ) : (
              <p className="py-12 text-center text-sm text-slate-500">
                Select messages to inspect rendered output.
              </p>
            )}
          </div>
        )}

        {tab === 'ast' && (
          <div className="p-5 space-y-6">
            {doc ? (
              <>
                <div>
                  <h3 className="text-sm font-semibold text-slate-900 mb-2">
                    Document Organizer Trace
                  </h3>
                  <p className="text-xs text-slate-500 mb-3">
                    Deterministic classification and structural transformations applied before format rendering.
                  </p>
                  <div className="border border-slate-200 rounded-md overflow-x-auto">
                    <table className="w-full text-xs border-collapse">
                      <thead>
                        <tr className="bg-slate-50 border-b border-slate-200 text-left text-slate-600">
                          <th className="px-3 py-2 font-medium">Source</th>
                          <th className="px-3 py-2 font-medium">Classification</th>
                          <th className="px-3 py-2 font-medium">Organizer Action</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100">
                        {doc.organizationTrace.map((entry, idx) => (
                          <tr key={`${entry.messageId}-${idx}`}>
                            <td className="px-3 py-2 text-slate-700">
                              <span className="font-mono text-[11px]">{entry.messageId}</span>
                              {entry.sourceConversationTitle && (
                                <p className="text-[11px] text-slate-500 truncate max-w-[160px]">
                                  {entry.sourceConversationTitle}
                                </p>
                              )}
                            </td>
                            <td className="px-3 py-2 font-mono text-teal-800 whitespace-nowrap">
                              {entry.classification}
                            </td>
                            <td className="px-3 py-2 text-slate-700">{entry.action}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>

                <div>
                  <h3 className="text-sm font-semibold text-slate-900 mb-2">
                    Format-Independent SemanticDocument JSON
                  </h3>
                  <pre className="p-4 rounded-md bg-slate-950 text-slate-100 font-mono text-[11px] leading-relaxed overflow-x-auto max-h-[420px]">
                    {JSON.stringify(doc, null, 2)}
                  </pre>
                </div>
              </>
            ) : (
              <p className="py-12 text-center text-sm text-slate-500">
                No SemanticDocument generated yet.
              </p>
            )}
          </div>
        )}

        {tab === 'package' && (
          <div className="p-5 space-y-6">
            {result && doc ? (
              <>
                <div>
                  <div className="flex items-center gap-2 mb-2">
                    <FileArchive className="w-4 h-4 text-teal-700" />
                    <h3 className="text-sm font-semibold text-slate-900">
                      {result.packageResult.filename}
                    </h3>
                    <span className="text-xs text-slate-500 tabular-nums">
                      · {formatBytes(result.packageResult.totalBytes)} compressed
                    </span>
                  </div>
                  <p className="text-xs text-slate-500 mb-3">
                    Minimal archive layout containing only the standalone document and preserved original binary assets.
                  </p>

                  <div className="border border-slate-200 rounded-md overflow-x-auto">
                    <table className="w-full text-xs border-collapse">
                      <thead>
                        <tr className="bg-slate-50 border-b border-slate-200 text-left text-slate-600">
                          <th className="px-3 py-2 font-medium">Archive Path</th>
                          <th className="px-3 py-2 font-medium">MIME</th>
                          <th className="px-3 py-2 font-medium text-right">Size</th>
                          <th className="px-3 py-2 font-medium">SHA-256 Digest</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100">
                        {result.packageResult.entries.map((entry) => (
                          <tr key={entry.path}>
                            <td className="px-3 py-2 font-mono text-slate-900">{entry.path}</td>
                            <td className="px-3 py-2 font-mono text-slate-500">{entry.mimeType}</td>
                            <td className="px-3 py-2 font-mono text-slate-700 text-right tabular-nums">
                              {formatBytes(entry.byteLength)}
                            </td>
                            <td className="px-3 py-2 font-mono text-slate-500">
                              {entry.sha256 ? `${entry.sha256.slice(0, 16)}…` : '—'}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>

                <div>
                  <h3 className="text-sm font-semibold text-slate-900 mb-2">
                    Extraction Diagnostics
                  </h3>
                  {doc.diagnostics.length === 0 ? (
                    <p className="text-xs text-slate-500 py-3 px-3.5 rounded-md border border-slate-200 bg-slate-50">
                      Zero warnings or degraded elements recorded. All content extracted with full fidelity.
                    </p>
                  ) : (
                    <div className="space-y-2">
                      {doc.diagnostics.map((d) => (
                        <div
                          key={d.id}
                          className={`p-3 rounded-md border text-xs flex items-start gap-2.5 ${
                            d.severity === 'error'
                              ? 'bg-red-50 border-red-200 text-red-900'
                              : d.severity === 'warning'
                                ? 'bg-amber-50 border-amber-200 text-amber-900'
                                : 'bg-slate-50 border-slate-200 text-slate-700'
                          }`}
                        >
                          {d.severity === 'info' ? (
                            <Info className="w-4 h-4 text-slate-500 shrink-0 mt-0.5" />
                          ) : (
                            <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
                          )}
                          <div className="min-w-0">
                            <p className="font-mono font-semibold">{d.code}</p>
                            <p className="mt-0.5">{d.message}</p>
                            {d.detail && (
                              <p className="mt-1 font-mono text-[11px] opacity-80 break-all">
                                {d.detail}
                              </p>
                            )}
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </>
            ) : (
              <p className="py-12 text-center text-sm text-slate-500">
                Select messages to inspect ZIP package contents.
              </p>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
