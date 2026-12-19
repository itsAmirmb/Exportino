import { useCallback, useEffect, useRef, useState } from 'react';
import type { SemanticDocument } from '../core/model/documentModel';
import type { ExportManager, PipelineRunResult } from '../core/packaging/exportManager';
import type { OutputFormatId } from '../core/renderers/rendererInterface';

interface EditHistoryState {
  sourceKey: string;
  past: SemanticDocument[];
  present: SemanticDocument;
  future: SemanticDocument[];
}

export interface EditableDocumentController {
  effectiveDocument: SemanticDocument | null;
  effectiveResult: PipelineRunResult | null;
  hasEdits: boolean;
  editCount: number;
  canUndo: boolean;
  canRedo: boolean;
  isRebuilding: boolean;
  applyEdit: (nextDoc: SemanticDocument) => void;
  undo: () => void;
  redo: () => void;
  resetEdits: () => void;
  buildExportResult: (
    zipFilename?: string
  ) => Promise<PipelineRunResult | null>;
}

const MAX_HISTORY_DEPTH = 40;

/**
 * Manages a non-destructive edit overlay + undo/redo history on top of a live
 * `PipelineRunResult`, scoped by `sourceKey` so edits persist across format/TOC
 * toggles but cleanly reset when switching conversations or message selections.
 */
export function useEditableDocument(params: {
  sourceKey: string;
  baseResult: PipelineRunResult | null;
  exportManager: ExportManager;
  format: OutputFormatId;
  includeSourceLinks: boolean;
  includeTableOfContents: boolean;
  defaultFilename?: string;
}): EditableDocumentController {
  const {
    sourceKey,
    baseResult,
    exportManager,
    format,
    includeSourceLinks,
    includeTableOfContents,
    defaultFilename,
  } = params;

  const [history, setHistory] = useState<EditHistoryState | null>(null);
  const [editedResult, setEditedResult] = useState<{
    key: string;
    result: PipelineRunResult;
  } | null>(null);
  const [isRebuilding, setIsRebuilding] = useState(false);

  const renderSeqRef = useRef(0);

  // Only treat history as active if it matches the currently loaded source
  const activeHistory = history && history.sourceKey === sourceKey ? history : null;
  const hasEdits = activeHistory !== null;
  const editCount = activeHistory ? activeHistory.past.length : 0;
  const canUndo = Boolean(activeHistory && activeHistory.past.length > 0);
  const canRedo = Boolean(activeHistory && activeHistory.future.length > 0);

  const effectiveDocument = activeHistory
    ? activeHistory.present
    : (baseResult?.document ?? null);

  const applyEdit = useCallback(
    (nextDoc: SemanticDocument) => {
      if (!baseResult) return;
      setHistory((prev) => {
        const baseDoc = prev && prev.sourceKey === sourceKey ? prev.present : baseResult.document;
        const prevPast = prev && prev.sourceKey === sourceKey ? prev.past : [];
        const nextPast = [...prevPast, baseDoc].slice(-MAX_HISTORY_DEPTH);
        return {
          sourceKey,
          past: nextPast,
          present: nextDoc,
          future: [],
        };
      });
    },
    [baseResult, sourceKey]
  );

  const undo = useCallback(() => {
    setHistory((prev) => {
      if (!prev || prev.sourceKey !== sourceKey || prev.past.length === 0) return prev;
      const previous = prev.past[prev.past.length - 1];
      const nextPast = prev.past.slice(0, -1);
      if (nextPast.length === 0) {
        // Returning all the way to the original extracted state clears the edit overlay cleanly
        return null;
      }
      return {
        sourceKey,
        past: nextPast,
        present: previous,
        future: [prev.present, ...prev.future].slice(0, MAX_HISTORY_DEPTH),
      };
    });
  }, [sourceKey]);

  const redo = useCallback(() => {
    setHistory((prev) => {
      if (!prev || prev.sourceKey !== sourceKey || prev.future.length === 0) return prev;
      const nextPresent = prev.future[0];
      return {
        sourceKey,
        past: [...prev.past, prev.present].slice(-MAX_HISTORY_DEPTH),
        present: nextPresent,
        future: prev.future.slice(1),
      };
    });
  }, [sourceKey]);

  const resetEdits = useCallback(() => {
    setHistory((prev) => (prev && prev.sourceKey === sourceKey ? null : prev));
    setEditedResult(null);
  }, [sourceKey]);

  // Clear stale edit overlay when source changes
  useEffect(() => {
    setHistory((prev) => (prev && prev.sourceKey === sourceKey ? prev : null));
    setEditedResult((prev) => (prev && prev.key.startsWith(`${sourceKey}::`) ? prev : null));
  }, [sourceKey]);

  const renderKey = `${sourceKey}::${format}::${includeSourceLinks ? 1 : 0}::${includeTableOfContents ? 1 : 0}`;

  // Re-render Markdown / HTML / PDF whenever edited document or export options change
  useEffect(() => {
    if (!activeHistory || !baseResult) {
      setIsRebuilding(false);
      return;
    }

    const seq = ++renderSeqRef.current;
    const delayMs = format === 'pdf' ? 240 : 40;
    setIsRebuilding(true);

    const timer = window.setTimeout(() => {
      void (async () => {
        try {
          const next = await exportManager.renderEditedDocument(
            activeHistory.present,
            baseResult.assetManager,
            {
              format,
              includeSourceLinks,
              includeTableOfContents,
              zipFilename: defaultFilename,
            }
          );
          if (seq === renderSeqRef.current) {
            setEditedResult({ key: renderKey, result: next });
          }
        } catch {
          // Keep previous rendered result on transient error
        } finally {
          if (seq === renderSeqRef.current) {
            setIsRebuilding(false);
          }
        }
      })();
    }, delayMs);

    return () => {
      window.clearTimeout(timer);
    };
  }, [
    activeHistory,
    baseResult,
    exportManager,
    format,
    includeSourceLinks,
    includeTableOfContents,
    defaultFilename,
    renderKey,
  ]);

  const effectiveResult =
    hasEdits && editedResult && editedResult.key === renderKey
      ? editedResult.result
      : hasEdits && baseResult && activeHistory
        ? // Keep displaying the edited document immediately while PDF/ZIP regenerates
          {
            ...baseResult,
            document: activeHistory.present,
          }
        : baseResult;

  const buildExportResult = useCallback(
    async (zipFilename?: string): Promise<PipelineRunResult | null> => {
      if (!baseResult) return null;
      if (!activeHistory) return baseResult;
      return exportManager.renderEditedDocument(
        activeHistory.present,
        baseResult.assetManager,
        {
          format,
          includeSourceLinks,
          includeTableOfContents,
          zipFilename: zipFilename ?? defaultFilename,
        }
      );
    },
    [
      activeHistory,
      baseResult,
      exportManager,
      format,
      includeSourceLinks,
      includeTableOfContents,
      defaultFilename,
    ]
  );

  return {
    effectiveDocument,
    effectiveResult,
    hasEdits,
    editCount,
    canUndo,
    canRedo,
    isRebuilding,
    applyEdit,
    undo,
    redo,
    resetEdits,
    buildExportResult,
  };
}
