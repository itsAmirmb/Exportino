import {
  ArrowDown,
  ArrowUp,
  Check,
  Plus,
  Trash2,
  X,
} from 'lucide-react';
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import type {
  BlockNode,
  InlineNode,
  TableBlockNode,
} from '../core/model/documentModel';
import {
  parseEditableTextToInlines,
  serializeInlinesToEditableText,
} from '../core/editing/documentEditor';
import { detectTextDirection } from '../core/renderers/bidiUtils';

interface AutoGrowTextareaProps {
  value: string;
  onChange: (value: string) => void;
  onCommit: () => void;
  onCancel: () => void;
  placeholder?: string;
  className?: string;
  mono?: boolean;
  singleLine?: boolean;
  commitOnEnter?: boolean;
}

export function AutoGrowTextarea({
  value,
  onChange,
  onCommit,
  onCancel,
  placeholder,
  className = '',
  mono = false,
  singleLine = false,
  commitOnEnter = false,
}: AutoGrowTextareaProps) {
  const ref = useRef<HTMLTextAreaElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const dir = mono ? 'ltr' : detectTextDirection(value);

  useEffect(() => {
    if (singleLine) {
      inputRef.current?.focus();
      inputRef.current?.select();
    } else {
      const el = ref.current;
      if (el) {
        el.focus();
        const len = el.value.length;
        el.setSelectionRange(len, len);
      }
    }
  }, [singleLine]);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.max(36, el.scrollHeight + 2)}px`;
  }, [value]);

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement | HTMLInputElement>) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      onCancel();
      return;
    }
    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
      e.preventDefault();
      e.stopPropagation();
      onCommit();
      return;
    }
    if (commitOnEnter && e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      e.stopPropagation();
      onCommit();
    }
  };

  if (singleLine) {
    return (
      <input
        ref={inputRef}
        type="text"
        dir={dir}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={handleKeyDown}
        onBlur={onCommit}
        placeholder={placeholder}
        className={`w-full px-2.5 py-1.5 rounded-md border border-teal-700 bg-white text-slate-900 focus:outline-none focus:ring-2 focus:ring-teal-700/20 ${
          mono ? 'font-mono text-xs' : ''
        } ${className}`}
      />
    );
  }

  return (
    <textarea
      ref={ref}
      dir={dir}
      value={value}
      onChange={(e) => onChange(e.target.value)}
      onKeyDown={handleKeyDown}
      onBlur={onCommit}
      placeholder={placeholder}
      rows={1}
      className={`w-full px-2.5 py-2 rounded-md border border-teal-700 bg-white text-slate-900 leading-relaxed resize-none overflow-hidden focus:outline-none focus:ring-2 focus:ring-teal-700/20 ${
        mono ? 'font-mono text-xs' : ''
      } ${className}`}
    />
  );
}

interface InlineEditActionsProps {
  onMoveUp?: () => void;
  onMoveDown?: () => void;
  onAddBelow?: () => void;
  onDelete?: () => void;
  disableUp?: boolean;
  disableDown?: boolean;
  label: string;
  extra?: ReactNode;
}

export function InlineEditActionBar({
  onMoveUp,
  onMoveDown,
  onAddBelow,
  onDelete,
  disableUp = false,
  disableDown = false,
  label,
  extra,
}: InlineEditActionsProps) {
  return (
    <div
      className="flex items-center gap-0.5 bg-white border border-slate-200 rounded-md p-0.5 shadow-xs shrink-0 font-sans"
      onClick={(e) => e.stopPropagation()}
    >
      {extra}
      {onMoveUp && (
        <button
          type="button"
          onClick={onMoveUp}
          disabled={disableUp}
          title={`Move ${label} up`}
          aria-label={`Move ${label} up`}
          className="p-1 text-slate-500 hover:text-slate-900 disabled:opacity-30 rounded transition-colors"
        >
          <ArrowUp className="w-3 h-3" />
        </button>
      )}
      {onMoveDown && (
        <button
          type="button"
          onClick={onMoveDown}
          disabled={disableDown}
          title={`Move ${label} down`}
          aria-label={`Move ${label} down`}
          className="p-1 text-slate-500 hover:text-slate-900 disabled:opacity-30 rounded transition-colors"
        >
          <ArrowDown className="w-3 h-3" />
        </button>
      )}
      {onAddBelow && (
        <button
          type="button"
          onClick={onAddBelow}
          title="Insert paragraph below"
          aria-label="Insert paragraph below"
          className="p-1 text-slate-500 hover:text-teal-700 rounded transition-colors"
        >
          <Plus className="w-3 h-3" />
        </button>
      )}
      {onDelete && (
        <button
          type="button"
          onClick={onDelete}
          title={`Remove ${label}`}
          aria-label={`Remove ${label}`}
          className="p-1 text-slate-500 hover:text-red-700 rounded transition-colors"
        >
          <Trash2 className="w-3 h-3" />
        </button>
      )}
    </div>
  );
}

export function EditableInlineText({
  nodes,
  onSave,
  children,
  className = '',
  singleLine = false,
  placeholder = 'Click to edit text...',
}: {
  nodes: InlineNode[];
  onSave: (nextNodes: InlineNode[]) => void;
  children: ReactNode;
  className?: string;
  singleLine?: boolean;
  placeholder?: string;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');
  const committedRef = useRef(false);

  const startEdit = () => {
    committedRef.current = false;
    setDraft(serializeInlinesToEditableText(nodes));
    setEditing(true);
  };

  const commit = () => {
    if (committedRef.current) return;
    committedRef.current = true;
    const original = serializeInlinesToEditableText(nodes);
    setEditing(false);
    if (draft !== original) {
      onSave(parseEditableTextToInlines(draft));
    }
  };

  const cancel = () => {
    committedRef.current = true;
    setEditing(false);
  };

  if (editing) {
    return (
      <div className="space-y-1.5 font-sans">
        <AutoGrowTextarea
          value={draft}
          onChange={setDraft}
          onCommit={commit}
          onCancel={cancel}
          placeholder={placeholder}
          className={className}
          singleLine={singleLine}
          commitOnEnter={singleLine}
        />
        <div className="flex items-center justify-between text-[11px] text-slate-500">
          <span>
            Supports <code className="font-mono">**bold**</code>,{' '}
            <code className="font-mono">*italic*</code>,{' '}
            <code className="font-mono">`code`</code>,{' '}
            <code className="font-mono">[link](url)</code>
          </span>
          <div className="flex items-center gap-1">
            <button
              type="button"
              onMouseDown={(e) => {
                e.preventDefault();
                cancel();
              }}
              className="px-1.5 py-0.5 rounded text-slate-600 hover:bg-slate-100 flex items-center gap-0.5"
            >
              <X className="w-3 h-3" />
              <span>Cancel</span>
            </button>
            <button
              type="button"
              onMouseDown={(e) => {
                e.preventDefault();
                commit();
              }}
              className="px-2 py-0.5 rounded bg-teal-700 text-white hover:bg-teal-800 flex items-center gap-0.5 font-medium"
            >
              <Check className="w-3 h-3" />
              <span>Apply</span>
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div
      role="button"
      tabIndex={0}
      onClick={startEdit}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          startEdit();
        }
      }}
      title="Click to edit"
      className="rounded-md px-1.5 -mx-1.5 py-0.5 -my-0.5 cursor-text transition-colors hover:bg-teal-50/60 hover:outline-1 hover:outline-dashed hover:outline-teal-600/50 focus-visible:outline-2 focus-visible:outline-teal-700"
    >
      {children}
    </div>
  );
}

export function EditableCaptionField({
  value,
  fallbackLabel,
  onSave,
}: {
  value: string;
  fallbackLabel?: string;
  onSave: (nextCaption: string) => void;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');
  const committedRef = useRef(false);

  const start = () => {
    committedRef.current = false;
    setDraft(value);
    setEditing(true);
  };

  const commit = () => {
    if (committedRef.current) return;
    committedRef.current = true;
    setEditing(false);
    if (draft.trim() !== value.trim()) {
      onSave(draft.trim());
    }
  };

  const cancel = () => {
    committedRef.current = true;
    setEditing(false);
  };

  if (editing) {
    return (
      <AutoGrowTextarea
        value={draft}
        onChange={setDraft}
        onCommit={commit}
        onCancel={cancel}
        placeholder="Add caption..."
        singleLine
        commitOnEnter
        className="text-xs font-sans"
      />
    );
  }

  return (
    <button
      type="button"
      onClick={start}
      dir={detectTextDirection(value || fallbackLabel || '')}
      title="Click to edit caption"
      className="w-full text-left font-sans text-xs text-slate-500 hover:text-slate-800 px-1.5 py-0.5 -mx-1.5 rounded border border-dashed border-transparent hover:border-teal-600/50 hover:bg-teal-50/50 transition-colors cursor-text"
    >
      {value || <span className="italic text-slate-400">{fallbackLabel || 'Add caption...'}</span>}
    </button>
  );
}

export function EditableCodeBlockView({
  block,
  onUpdate,
}: {
  block: Extract<BlockNode, { type: 'codeBlock' }>;
  onUpdate: (next: BlockNode) => void;
}) {
  const [editing, setEditing] = useState(false);
  const [draftCode, setDraftCode] = useState(block.code);
  const [draftLang, setDraftLang] = useState(block.language ?? '');

  const start = () => {
    setDraftCode(block.code);
    setDraftLang(block.language ?? '');
    setEditing(true);
  };

  const commit = () => {
    setEditing(false);
    const nextLang = draftLang.trim() || null;
    if (draftCode !== block.code || nextLang !== block.language) {
      onUpdate({
        ...block,
        code: draftCode,
        language: nextLang,
      });
    }
  };

  if (editing) {
    return (
      <div className="rounded-md border border-teal-700 overflow-hidden font-sans bg-slate-950">
        <div className="px-3 py-1.5 bg-slate-900 border-b border-slate-700 flex items-center justify-between gap-2">
          <input
            type="text"
            value={draftLang}
            onChange={(e) => setDraftLang(e.target.value)}
            placeholder="language (e.g. typescript)"
            className="bg-slate-800 text-slate-100 border border-slate-700 rounded px-2 py-0.5 text-[11px] font-mono focus:outline-none focus:border-teal-500 w-44"
          />
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => setEditing(false)}
              className="px-2 py-0.5 rounded text-[11px] text-slate-300 hover:bg-slate-800"
            >
              Cancel
            </button>
            <button
              type="button"
              onClick={commit}
              className="px-2.5 py-0.5 rounded text-[11px] font-medium bg-teal-700 hover:bg-teal-600 text-white"
            >
              Apply
            </button>
          </div>
        </div>
        <textarea
          value={draftCode}
          onChange={(e) => setDraftCode(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              e.preventDefault();
              setEditing(false);
            } else if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
              e.preventDefault();
              commit();
            }
          }}
          rows={Math.max(4, Math.min(20, draftCode.split('\n').length + 1))}
          className="w-full p-3.5 bg-slate-950 text-slate-100 font-mono text-xs leading-relaxed focus:outline-none resize-y"
          autoFocus
        />
      </div>
    );
  }

  return (
    <div
      role="button"
      tabIndex={0}
      onClick={start}
      onKeyDown={(e) => {
        if (e.key === 'Enter') start();
      }}
      title="Click to edit code block"
      className="rounded-md border border-slate-200 hover:border-teal-600/70 overflow-hidden font-sans cursor-text transition-colors"
    >
      {block.language && (
        <div className="px-3 py-1.5 bg-slate-100 border-b border-slate-200 text-[11px] font-mono text-slate-600 flex items-center justify-between">
          <span>{block.language}</span>
          <span className="text-teal-700 font-sans">Click to edit</span>
        </div>
      )}
      <pre className="p-3.5 bg-slate-950 text-slate-100 font-mono text-xs leading-relaxed overflow-x-auto">
        <code>{block.code}</code>
      </pre>
    </div>
  );
}

export function EditableTableView({
  table,
  onUpdate,
  renderInlines,
}: {
  table: TableBlockNode;
  onUpdate: (next: TableBlockNode) => void;
  renderInlines: (nodes: InlineNode[]) => ReactNode;
}) {
  const [editingCell, setEditingCell] = useState<{
    kind: 'header' | 'body';
    rowIdx: number;
    colIdx: number;
  } | null>(null);
  const [draft, setDraft] = useState('');
  const committedRef = useRef(false);

  const alignClass = (idx: number, dir: 'rtl' | 'ltr') => {
    const a = table.alignments[idx];
    if (a === 'right') return 'text-right tabular-nums';
    if (a === 'center') return 'text-center';
    if (a === 'left') return 'text-left';
    return dir === 'rtl' ? 'text-right' : 'text-left';
  };

  const startCell = (kind: 'header' | 'body', rowIdx: number, colIdx: number, nodes: InlineNode[]) => {
    committedRef.current = false;
    setDraft(serializeInlinesToEditableText(nodes));
    setEditingCell({ kind, rowIdx, colIdx });
  };

  const commitCell = () => {
    if (committedRef.current || !editingCell) return;
    committedRef.current = true;
    const { kind, rowIdx, colIdx } = editingCell;
    setEditingCell(null);
    const parsed = parseEditableTextToInlines(draft);

    if (kind === 'header') {
      const nextHeaders = table.headers.map((cell, idx) =>
        idx === colIdx ? { ...cell, children: parsed } : cell
      );
      onUpdate({ ...table, headers: nextHeaders });
    } else {
      const nextRows = table.rows.map((row, rIdx) =>
        rIdx === rowIdx
          ? row.map((cell, cIdx) => (cIdx === colIdx ? { ...cell, children: parsed } : cell))
          : row
      );
      onUpdate({ ...table, rows: nextRows });
    }
  };

  const handleAddRow = () => {
    const colCount = Math.max(
      table.headers.length,
      ...table.rows.map((r) => r.length),
      1
    );
    const newRow = Array.from({ length: colCount }, () => ({
      children: [{ type: 'text' as const, value: '' }],
    }));
    onUpdate({ ...table, rows: [...table.rows, newRow] });
  };

  const handleRemoveRow = (rIdx: number) => {
    onUpdate({ ...table, rows: table.rows.filter((_, idx) => idx !== rIdx) });
  };

  return (
    <div className="space-y-1.5 font-sans">
      <div className="overflow-x-auto rounded-md border border-slate-200">
        <table className="w-full text-sm border-collapse">
          <thead>
            <tr className="bg-slate-50 border-b border-slate-200">
              {table.headers.map((cell, idx) => {
                const isEditingHere =
                  editingCell?.kind === 'header' && editingCell.colIdx === idx;
                const plain = serializeInlinesToEditableText(cell.children);
                const dir = detectTextDirection(plain);
                return (
                  <th
                    key={idx}
                    dir={dir}
                    onClick={() => !isEditingHere && startCell('header', 0, idx, cell.children)}
                    className={`px-3 py-2 font-semibold text-slate-900 cursor-text hover:bg-teal-50/70 transition-colors ${alignClass(idx, dir)}`}
                  >
                    {isEditingHere ? (
                      <AutoGrowTextarea
                        value={draft}
                        onChange={setDraft}
                        onCommit={commitCell}
                        onCancel={() => {
                          committedRef.current = true;
                          setEditingCell(null);
                        }}
                        singleLine
                        commitOnEnter
                        className="text-xs font-semibold"
                      />
                    ) : (
                      renderInlines(cell.children)
                    )}
                  </th>
                );
              })}
              <th className="w-8 px-1" aria-label="Row actions" />
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-200">
            {table.rows.map((row, rIdx) => (
              <tr key={rIdx} className="bg-white">
                {row.map((cell, cIdx) => {
                  const isEditingHere =
                    editingCell?.kind === 'body' &&
                    editingCell.rowIdx === rIdx &&
                    editingCell.colIdx === cIdx;
                  const plain = serializeInlinesToEditableText(cell.children);
                  const dir = detectTextDirection(plain);
                  return (
                    <td
                      key={cIdx}
                      dir={dir}
                      onClick={() => !isEditingHere && startCell('body', rIdx, cIdx, cell.children)}
                      className={`px-3 py-2 text-slate-700 cursor-text hover:bg-teal-50/60 transition-colors min-w-[64px] ${alignClass(cIdx, dir)}`}
                    >
                      {isEditingHere ? (
                        <AutoGrowTextarea
                          value={draft}
                          onChange={setDraft}
                          onCommit={commitCell}
                          onCancel={() => {
                            committedRef.current = true;
                            setEditingCell(null);
                          }}
                          singleLine
                          commitOnEnter
                          className="text-xs"
                        />
                      ) : plain ? (
                        renderInlines(cell.children)
                      ) : (
                        <span className="text-xs italic text-slate-400">Empty</span>
                      )}
                    </td>
                  );
                })}
                <td className="px-1 text-center align-middle">
                  <button
                    type="button"
                    onClick={() => handleRemoveRow(rIdx)}
                    title="Delete row"
                    aria-label="Delete row"
                    className="p-1 text-slate-400 hover:text-red-700 rounded transition-colors"
                  >
                    <Trash2 className="w-3 h-3" />
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="flex justify-end">
        <button
          type="button"
          onClick={handleAddRow}
          className="px-2.5 py-1 rounded border border-slate-200 bg-white hover:bg-slate-50 text-[11px] font-medium text-slate-600 hover:text-teal-700 flex items-center gap-1 transition-colors"
        >
          <Plus className="w-3 h-3" />
          <span>Add row</span>
        </button>
      </div>
    </div>
  );
}
