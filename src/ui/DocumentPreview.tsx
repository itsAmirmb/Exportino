import { AlertTriangle, ArrowUpRight, Plus } from 'lucide-react';
import { useMemo } from 'react';
import {
  addSection,
  createEditableParagraph,
  deleteBlockInSection,
  deleteSection,
  insertBlockInSection,
  moveBlockInSection,
  moveSection,
  parseEditableTextToInlines,
  updateBlockInSection,
  updateDocumentTitle,
  updateSectionHeading,
} from '../core/editing/documentEditor';
import type {
  BlockNode,
  DocumentSection,
  ImageBlockNode,
  InlineNode,
  SemanticDocument,
  SourceLinkRef,
  TableBlockNode,
  VectorIconSpec,
  VisualTone,
} from '../core/model/documentModel';
import { isSafeHttpUrl } from '../core/navigation/sourceLinks';
import { detectTextDirection } from '../core/renderers/bidiUtils';
import {
  groupBlocksWithImageRuns,
  planImageRows,
  WEB_IMAGE_LAYOUT_DEFAULTS,
} from '../core/renderers/imageLayoutPlanner';
import { buildDocumentToc, type DocumentToc, type TocEntry } from '../core/renderers/tocBuilder';
import {
  EditableCaptionField,
  EditableCodeBlockView,
  EditableInlineText,
  EditableTableView,
  InlineEditActionBar,
} from './InlineEditableControls';

interface DocumentPreviewProps {
  document: SemanticDocument | null;
  previewAssetUrls: Record<string, string>;
  includeSourceLinks?: boolean;
  showTableOfContents?: boolean;
  tocEntries?: TocEntry[];
  isEditing?: boolean;
  onChangeDocument?: (nextDoc: SemanticDocument) => void;
  onRequestEditMode?: () => void;
  onNavigateToSource?: (source: SourceLinkRef) => void;
}

function countDistinctSourceConversations(sections: DocumentSection[]): number {
  const keys = new Set<string>();
  const walk = (items: DocumentSection[]) => {
    for (const s of items) {
      if (s.sources) {
        for (const src of s.sources) {
          const key = src.conversationId || src.conversationUrl;
          if (key) keys.add(key);
        }
      }
      if (s.subsections.length > 0) {
        walk(s.subsections);
      }
    }
  };
  walk(sections);
  return keys.size;
}

export function DocumentPreview({
  document: doc,
  previewAssetUrls,
  includeSourceLinks = false,
  showTableOfContents = false,
  tocEntries,
  isEditing = false,
  onChangeDocument,
  onRequestEditMode,
  onNavigateToSource,
}: DocumentPreviewProps) {
  const computedToc = useMemo(() => (doc ? buildDocumentToc(doc) : null), [doc]);

  if (!doc || (doc.sections.length === 0 && !doc.title)) {
    return (
      <div className="py-16 px-6 text-center text-sm text-slate-500">
        Select one or more messages to preview the standalone document.
      </div>
    );
  }

  const editActive = Boolean(isEditing && onChangeDocument);
  const isMultiConv = countDistinctSourceConversations(doc.sections) > 1;
  const displayTocEntries: TocEntry[] =
    tocEntries && tocEntries.length > 0 ? tocEntries : (computedToc?.entries ?? []);

  const handleTocJump = (entryId: string) => {
    const target = document.getElementById(`preview-${entryId}`);
    target?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  };

  return (
    <article
      className="max-w-[68ch] mx-auto py-8 px-6 text-slate-900 font-serif"
      onDoubleClick={() => {
        if (!editActive && onRequestEditMode) {
          onRequestEditMode();
        }
      }}
    >
      {editActive && (
        <div className="mb-5 px-3.5 py-2.5 rounded-md border border-teal-200 bg-teal-50/70 font-sans text-xs text-teal-950 flex flex-wrap items-center justify-between gap-2">
          <span>
            Click any title, heading, text, table cell, code block, or caption to edit before exporting.
          </span>
          <span className="text-[11px] text-teal-800 whitespace-nowrap">
            Ctrl+Enter to apply · Esc to cancel
          </span>
        </div>
      )}

      {(doc.title || editActive) && (
        <header className="mb-8 pb-5 border-b border-slate-200">
          {editActive ? (
            <EditableInlineText
              nodes={[{ type: 'text', value: doc.title ?? '' }]}
              singleLine
              placeholder="Document title..."
              className="font-sans text-xl font-bold tracking-tight"
              onSave={(nodes) => {
                const nextTitle = extractPreviewInlinesPlain(nodes);
                onChangeDocument?.(updateDocumentTitle(doc, nextTitle));
              }}
            >
              <h1
                dir={detectTextDirection(doc.title ?? '')}
                className="font-sans text-2xl font-bold tracking-tight text-slate-950 leading-tight"
              >
                {doc.title || <span className="italic text-slate-400">Untitled document (click to name)</span>}
              </h1>
            </EditableInlineText>
          ) : (
            <h1
              dir={detectTextDirection(doc.title ?? '')}
              className="font-sans text-2xl font-bold tracking-tight text-slate-950 leading-tight"
            >
              {doc.title}
            </h1>
          )}
        </header>
      )}

      {showTableOfContents && displayTocEntries.length > 0 && (
        <nav
          aria-label="Table of contents"
          className="mb-8 p-4 rounded-lg border border-slate-200 bg-slate-50/90 font-sans"
        >
          <p className="text-[11px] font-bold uppercase tracking-wider text-teal-800 mb-2.5">
            Table of Contents
          </p>
          <ol className="space-y-1.5">
            {displayTocEntries.map((entry) => (
              <li
                key={entry.id}
                style={{ paddingLeft: `${entry.depth * 14}px` }}
                className="flex items-baseline gap-2 text-xs"
              >
                <span className="font-mono text-[11px] font-semibold text-teal-700 shrink-0 tabular-nums">
                  {entry.number}
                </span>
                <button
                  type="button"
                  onClick={() => handleTocJump(entry.id)}
                  className={`text-left hover:text-teal-700 hover:underline underline-offset-2 truncate ${
                    entry.depth === 0
                      ? 'font-semibold text-slate-900'
                      : 'font-normal text-slate-700'
                  }`}
                >
                  {entry.title}
                </button>
                {entry.pageNumber !== undefined && (
                  <>
                    <span
                      className="flex-1 border-b border-dotted border-slate-300 mx-1"
                      aria-hidden="true"
                    />
                    <span className="font-mono text-[11px] text-slate-500 tabular-nums shrink-0">
                      {entry.pageNumber}
                    </span>
                  </>
                )}
              </li>
            ))}
          </ol>
        </nav>
      )}

      <div className="space-y-8">
        {doc.sections.map((section, secIdx) => (
          <SectionView
            key={section.id}
            section={section}
            sectionIndex={secIdx}
            siblingCount={doc.sections.length}
            assetUrls={previewAssetUrls}
            isMultiConv={isMultiConv}
            includeSourceLinks={includeSourceLinks}
            toc={computedToc}
            isEditing={editActive}
            rootDocument={doc}
            onChangeDocument={onChangeDocument}
            onNavigateToSource={onNavigateToSource}
          />
        ))}
      </div>

      {editActive && (
        <div className="mt-8 pt-4 border-t border-dashed border-slate-200 font-sans">
          <button
            type="button"
            onClick={() => onChangeDocument?.(addSection(doc, 'New Section', 'Add your note here...'))}
            className="w-full py-2.5 px-4 rounded-md border border-dashed border-slate-300 hover:border-teal-700 hover:bg-teal-50/50 text-xs font-medium text-slate-600 hover:text-teal-800 flex items-center justify-center gap-1.5 transition-colors"
          >
            <Plus className="w-3.5 h-3.5" />
            <span>Add section</span>
          </button>
        </div>
      )}

      {doc.references.length > 0 && (
        <section
          id={computedToc?.referencesEntry ? `preview-${computedToc.referencesEntry.id}` : undefined}
          className="mt-10 pt-6 border-t border-slate-200"
        >
          <h2 className="font-sans text-base font-semibold text-slate-900 mb-3">References</h2>
          <ol className="space-y-1.5 text-sm text-slate-700 list-decimal pl-5">
            {doc.references.map((ref) => (
              <li key={ref.id} id={`preview-ref-${ref.id}`}>
                <a
                  href={ref.url}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-teal-700 hover:text-teal-800 underline underline-offset-2 break-all"
                >
                  {ref.title && ref.title !== ref.url ? `${ref.title} — ${ref.url}` : ref.url}
                </a>
              </li>
            ))}
          </ol>
        </section>
      )}
    </article>
  );
}

function SectionView({
  section,
  sectionIndex,
  siblingCount,
  assetUrls,
  isMultiConv,
  includeSourceLinks,
  toc,
  isEditing = false,
  rootDocument,
  onChangeDocument,
  onNavigateToSource,
}: {
  section: DocumentSection;
  sectionIndex: number;
  siblingCount: number;
  assetUrls: Record<string, string>;
  isMultiConv: boolean;
  includeSourceLinks: boolean;
  toc: DocumentToc | null;
  isEditing?: boolean;
  rootDocument?: SemanticDocument;
  onChangeDocument?: (nextDoc: SemanticDocument) => void;
  onNavigateToSource?: (source: SourceLinkRef) => void;
}) {
  const HeadingTag =
    section.level === 2 ? 'h2' : section.level === 3 ? 'h3' : 'h4';
  const headingClass =
    section.level === 2
      ? 'font-sans text-lg font-semibold text-slate-900 tracking-tight mb-2'
      : section.level === 3
        ? 'font-sans text-base font-semibold text-slate-800 mb-2'
        : 'font-sans text-sm font-semibold text-slate-800 mb-1.5';

  const sectionToc = toc?.sectionEntryMap.get(section.id);
  const canEdit = Boolean(isEditing && rootDocument && onChangeDocument);

  const validSources = includeSourceLinks
    ? (section.sources ?? []).filter(
        (src, idx, list) =>
          isSafeHttpUrl(src.deepLinkUrl) &&
          list.findIndex((item) => item.deepLinkUrl === src.deepLinkUrl) === idx
      )
    : [];

  return (
    <section
      id={sectionToc ? `preview-${sectionToc.id}` : undefined}
      className={`space-y-4 scroll-mt-4 ${
        canEdit ? 'p-3.5 -mx-3.5 rounded-lg border border-slate-200/80 bg-slate-50/30' : ''
      }`}
    >
      <div>
        {canEdit ? (
          <div className="flex items-start justify-between gap-2 mb-2">
            <div className="flex-1 min-w-0">
              <EditableInlineText
                nodes={[{ type: 'text', value: section.heading ?? '' }]}
                singleLine
                placeholder="Section heading..."
                className="font-sans text-sm font-semibold"
                onSave={(nodes) => {
                  if (!rootDocument || !onChangeDocument) return;
                  const nextHeading = extractPreviewInlinesPlain(nodes);
                  onChangeDocument(updateSectionHeading(rootDocument, section.id, nextHeading));
                }}
              >
                <HeadingTag
                  dir={detectTextDirection(section.heading ?? '')}
                  className={`${headingClass} mb-0`}
                >
                  {section.heading || (
                    <span className="italic text-slate-400 font-normal text-sm">
                      Untitled section (click to add heading)
                    </span>
                  )}
                </HeadingTag>
              </EditableInlineText>
            </div>
            <InlineEditActionBar
              label="section"
              disableUp={sectionIndex === 0}
              disableDown={sectionIndex >= siblingCount - 1}
              onMoveUp={() =>
                rootDocument && onChangeDocument?.(moveSection(rootDocument, section.id, -1))
              }
              onMoveDown={() =>
                rootDocument && onChangeDocument?.(moveSection(rootDocument, section.id, 1))
              }
              onAddBelow={() =>
                rootDocument &&
                onChangeDocument?.(
                  insertBlockInSection(
                    rootDocument,
                    section.id,
                    -1,
                    createEditableParagraph('New paragraph...')
                  )
                )
              }
              onDelete={() =>
                rootDocument && onChangeDocument?.(deleteSection(rootDocument, section.id))
              }
              extra={
                <select
                  aria-label="Heading level"
                  value={section.level}
                  onChange={(e) => {
                    if (!rootDocument || !onChangeDocument) return;
                    const lvl = Number(e.target.value) as 2 | 3 | 4;
                    onChangeDocument(
                      updateSectionHeading(rootDocument, section.id, section.heading ?? '', lvl)
                    );
                  }}
                  className="px-1 py-0.5 text-[10px] font-mono text-slate-600 bg-transparent rounded hover:bg-slate-100 focus:outline-none cursor-pointer"
                >
                  <option value={2}>H2</option>
                  <option value={3}>H3</option>
                  <option value={4}>H4</option>
                </select>
              }
            />
          </div>
        ) : (
          section.heading && (
            <HeadingTag dir={detectTextDirection(section.heading)} className={headingClass}>
              {section.heading}
            </HeadingTag>
          )
        )}
        {validSources.length > 0 && (
          <div className="flex flex-wrap items-center gap-1.5 font-sans">
            {validSources.map((src) => {
              const roleWord =
                src.role === 'user'
                  ? 'Prompt'
                  : src.role === 'assistant'
                    ? 'Response'
                    : 'Message';
              const titleAttr = src.conversationTitle
                ? `Jump to original ${roleWord.toLowerCase()} in ChatGPT (${src.conversationTitle})`
                : `Jump to original ${roleWord.toLowerCase()} in ChatGPT`;

              return (
                <a
                  key={src.deepLinkUrl}
                  href={src.deepLinkUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  title={titleAttr}
                  onClick={
                    onNavigateToSource
                      ? (e) => {
                          e.preventDefault();
                          onNavigateToSource(src);
                        }
                      : undefined
                  }
                  className="inline-flex items-center gap-1 px-2 py-0.5 rounded border border-slate-200 bg-slate-50 hover:border-teal-300 hover:bg-teal-50/70 text-[11px] font-medium text-slate-600 hover:text-teal-800 transition-colors max-w-full"
                >
                  {isMultiConv && src.conversationTitle ? (
                    <>
                      <span className="font-semibold text-teal-700 shrink-0">{roleWord}</span>
                      <span className="text-slate-300 shrink-0">·</span>
                      <span className="truncate max-w-[180px] text-slate-600">
                        {src.conversationTitle}
                      </span>
                    </>
                  ) : (
                    <span>Original {roleWord.toLowerCase()}</span>
                  )}
                  <ArrowUpRight className="w-3 h-3 shrink-0 opacity-75" />
                </a>
              );
            })}
          </div>
        )}
      </div>
      <BlockSequenceView
        blocks={section.blocks}
        assetUrls={assetUrls}
        availableWidth={680}
        className="space-y-3.5"
        sectionId={section.id}
        toc={toc}
        isEditing={canEdit}
        onUpdateBlock={
          canEdit && rootDocument && onChangeDocument
            ? (idx, nextBlock) =>
                onChangeDocument(
                  updateBlockInSection(rootDocument, section.id, idx, () => nextBlock)
                )
            : undefined
        }
        onDeleteBlock={
          canEdit && rootDocument && onChangeDocument
            ? (idx) => onChangeDocument(deleteBlockInSection(rootDocument, section.id, idx))
            : undefined
        }
        onMoveBlock={
          canEdit && rootDocument && onChangeDocument
            ? (idx, delta) =>
                onChangeDocument(moveBlockInSection(rootDocument, section.id, idx, delta))
            : undefined
        }
        onInsertBlockAfter={
          canEdit && rootDocument && onChangeDocument
            ? (idx) =>
                onChangeDocument(
                  insertBlockInSection(
                    rootDocument,
                    section.id,
                    idx,
                    createEditableParagraph('New paragraph...')
                  )
                )
            : undefined
        }
      />
      {section.subsections.length > 0 && (
        <div className="space-y-6 pt-2">
          {section.subsections.map((sub, subIdx) => (
            <SectionView
              key={sub.id}
              section={sub}
              sectionIndex={subIdx}
              siblingCount={section.subsections.length}
              assetUrls={assetUrls}
              isMultiConv={isMultiConv}
              includeSourceLinks={includeSourceLinks}
              toc={toc}
              isEditing={canEdit}
              rootDocument={rootDocument}
              onChangeDocument={onChangeDocument}
              onNavigateToSource={onNavigateToSource}
            />
          ))}
        </div>
      )}
    </section>
  );
}

function BlockSequenceView({
  blocks,
  assetUrls,
  availableWidth = 640,
  className = 'space-y-2',
  sectionId,
  toc,
  isEditing = false,
  onUpdateBlock,
  onDeleteBlock,
  onMoveBlock,
  onInsertBlockAfter,
}: {
  blocks: BlockNode[];
  assetUrls: Record<string, string>;
  availableWidth?: number;
  className?: string;
  sectionId?: string;
  toc?: DocumentToc | null;
  isEditing?: boolean;
  onUpdateBlock?: (index: number, nextBlock: BlockNode) => void;
  onDeleteBlock?: (index: number) => void;
  onMoveBlock?: (index: number, delta: -1 | 1) => void;
  onInsertBlockAfter?: (index: number) => void;
}) {
  const grouped = useMemo(() => groupBlocksWithImageRuns(blocks), [blocks]);

  return (
    <div className={className}>
      {grouped.map((item) => {
        if (item.kind === 'imageRun') {
          if (isEditing && onUpdateBlock && onDeleteBlock && onMoveBlock) {
            return (
              <div key={`img-run-${item.startIndex}`} className="space-y-3">
                {item.images.map((img, offset) => {
                  const origIdx = item.startIndex + offset;
                  return (
                    <div
                      key={`img-edit-${origIdx}`}
                      className="rounded-md border border-slate-200 bg-white p-2.5 space-y-2"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-sans text-[11px] font-medium text-slate-500">
                          Image {offset + 1}
                        </span>
                        <InlineEditActionBar
                          label="image"
                          disableUp={origIdx === 0}
                          disableDown={origIdx >= blocks.length - 1}
                          onMoveUp={() => onMoveBlock(origIdx, -1)}
                          onMoveDown={() => onMoveBlock(origIdx, 1)}
                          onAddBelow={onInsertBlockAfter ? () => onInsertBlockAfter(origIdx) : undefined}
                          onDelete={() => onDeleteBlock(origIdx)}
                        />
                      </div>
                      <BlockView
                        block={img}
                        assetUrls={assetUrls}
                        isEditing
                        onUpdate={(next) => onUpdateBlock(origIdx, next)}
                      />
                    </div>
                  );
                })}
              </div>
            );
          }

          return (
            <ImageRunView
              key={`img-run-${item.startIndex}`}
              images={item.images}
              assetUrls={assetUrls}
              availableWidth={availableWidth}
            />
          );
        }

        const origIdx = item.originalIndex;
        const blockToc =
          sectionId && toc
            ? toc.blockHeadingEntryMap.get(`${sectionId}::block-${origIdx}`)
            : undefined;

        if (isEditing && onUpdateBlock && onDeleteBlock && onMoveBlock) {
          return (
            <div
              key={`blk-${origIdx}`}
              id={blockToc ? `preview-${blockToc.id}` : undefined}
              className="group relative rounded-md border border-transparent hover:border-slate-200 bg-white/80 hover:bg-white p-2 -mx-2 transition-colors scroll-mt-4"
            >
              <div className="flex justify-end mb-1 opacity-70 group-hover:opacity-100 focus-within:opacity-100 transition-opacity">
                <InlineEditActionBar
                  label={item.block.type}
                  disableUp={origIdx === 0}
                  disableDown={origIdx >= blocks.length - 1}
                  onMoveUp={() => onMoveBlock(origIdx, -1)}
                  onMoveDown={() => onMoveBlock(origIdx, 1)}
                  onAddBelow={onInsertBlockAfter ? () => onInsertBlockAfter(origIdx) : undefined}
                  onDelete={() => onDeleteBlock(origIdx)}
                />
              </div>
              <BlockView
                block={item.block}
                assetUrls={assetUrls}
                isEditing
                onUpdate={(next) => onUpdateBlock(origIdx, next)}
              />
            </div>
          );
        }

        return (
          <div
            key={`blk-${origIdx}`}
            id={blockToc ? `preview-${blockToc.id}` : undefined}
            className={blockToc ? 'scroll-mt-4' : undefined}
          >
            <BlockView block={item.block} assetUrls={assetUrls} />
          </div>
        );
      })}
    </div>
  );
}

function ImageRunView({
  images,
  assetUrls,
  availableWidth,
}: {
  images: ImageBlockNode[];
  assetUrls: Record<string, string>;
  availableWidth: number;
}) {
  if (images.length === 1) {
    return <BlockView block={images[0]} assetUrls={assetUrls} />;
  }

  const rows = planImageRows(
    images.map((img, index) => ({
      index,
      width: img.width ?? img.displayWidth ?? 640,
      height: img.height ?? img.displayHeight ?? 420,
      displayWidth: img.displayWidth,
      displayHeight: img.displayHeight,
      caption: img.caption && img.caption !== img.alt ? img.caption : undefined,
    })),
    {
      ...WEB_IMAGE_LAYOUT_DEFAULTS,
      availableWidth,
    }
  );

  const hasMultiCol = rows.some((r) => r.columns >= 2);
  if (!hasMultiCol) {
    return (
      <div className="space-y-3">
        {images.map((img, idx) => (
          <BlockView key={idx} block={img} assetUrls={assetUrls} />
        ))}
      </div>
    );
  }

  return (
    <div className="space-y-3">
      {rows.map((row, rIdx) => {
        if (row.columns === 1) {
          return (
            <BlockView
              key={`row-${rIdx}`}
              block={images[row.items[0].index]}
              assetUrls={assetUrls}
            />
          );
        }

        return (
          <div
            key={`row-${rIdx}`}
            className="flex flex-col sm:flex-row items-start gap-3 w-full"
          >
            {row.items.map((cell) => {
              const img = images[cell.index];
              const src = img.relativePath ? assetUrls[img.relativePath] : undefined;
              const caption = img.caption || img.alt;
              return (
                <figure
                  key={cell.index}
                  style={{ flex: `${cell.flexWeight.toFixed(3)} 1 0%` }}
                  className="min-w-0 w-full space-y-1.5"
                >
                  <div className="p-1.5 rounded-md border border-slate-200 bg-slate-50 w-full">
                    {src ? (
                      <img
                        src={src}
                        alt={img.alt}
                        referrerPolicy="no-referrer"
                        className={`w-full h-auto object-contain rounded ${
                          row.columns === 3 ? 'max-h-[240px]' : 'max-h-[300px]'
                        }`}
                      />
                    ) : (
                      <div className="px-3 py-5 text-xs font-sans text-slate-500">
                        Asset packaged at {img.relativePath}
                      </div>
                    )}
                  </div>
                  {caption && (
                    <figcaption
                      dir={detectTextDirection(caption)}
                      className="font-sans text-[11px] leading-snug text-slate-500"
                    >
                      {caption}
                    </figcaption>
                  )}
                </figure>
              );
            })}
          </div>
        );
      })}
    </div>
  );
}

function BlockView({
  block,
  assetUrls,
  isEditing = false,
  onUpdate,
}: {
  block: BlockNode;
  assetUrls: Record<string, string>;
  isEditing?: boolean;
  onUpdate?: (nextBlock: BlockNode) => void;
}) {
  const canEdit = Boolean(isEditing && onUpdate);

  switch (block.type) {
    case 'heading': {
      const Tag = block.level <= 2 ? 'h2' : block.level === 3 ? 'h3' : 'h4';
      const dir = detectTextDirection(extractPreviewInlinesPlain(block.children));
      const inner = (
        <Tag dir={dir} className="font-sans text-base font-semibold text-slate-900 pt-1">
          <InlineSequence nodes={block.children} />
        </Tag>
      );
      if (canEdit && onUpdate) {
        return (
          <EditableInlineText
            nodes={block.children}
            singleLine
            className="font-sans text-sm font-semibold"
            onSave={(nextChildren) => onUpdate({ ...block, children: nextChildren })}
          >
            {inner}
          </EditableInlineText>
        );
      }
      return inner;
    }
    case 'paragraph': {
      const dir = detectTextDirection(extractPreviewInlinesPlain(block.children));
      const sizeClass =
        block.size === 'xs'
          ? 'text-[12px] leading-snug'
          : block.size === 'sm'
            ? 'text-[13.5px] leading-relaxed'
            : 'text-[15px] leading-relaxed';
      const toneClass =
        block.tone === 'muted'
          ? 'text-slate-500'
          : block.tone === 'danger'
            ? 'text-red-700'
            : 'text-slate-800';
      const alignClass =
        block.align === 'center'
          ? 'text-center'
          : block.align === 'end'
            ? 'text-end'
            : '';
      const inner = (
        <p dir={dir} className={`${sizeClass} ${toneClass} ${alignClass}`.trim()}>
          <InlineSequence nodes={block.children} />
        </p>
      );
      if (canEdit && onUpdate) {
        return (
          <EditableInlineText
            nodes={block.children}
            className="text-sm font-serif"
            onSave={(nextChildren) => onUpdate({ ...block, children: nextChildren })}
          >
            {inner}
          </EditableInlineText>
        );
      }
      return inner;
    }
    case 'horizontalRule':
      return <hr className="border-slate-200 my-5" />;
    case 'blockquote': {
      const dir = detectTextDirection(extractPreviewBlocksPlain(block.children));
      return (
        <blockquote
          dir={dir}
          className="px-4 py-3 rounded-md bg-slate-50 border border-slate-200 text-slate-700 italic"
        >
          <BlockSequenceView
            blocks={block.children}
            assetUrls={assetUrls}
            availableWidth={600}
            className="space-y-2"
            isEditing={canEdit}
            onUpdateBlock={
              canEdit && onUpdate
                ? (idx, next) =>
                    onUpdate({
                      ...block,
                      children: block.children.map((c, i) => (i === idx ? next : c)),
                    })
                : undefined
            }
            onDeleteBlock={
              canEdit && onUpdate
                ? (idx) =>
                    onUpdate({
                      ...block,
                      children: block.children.filter((_, i) => i !== idx),
                    })
                : undefined
            }
            onMoveBlock={
              canEdit && onUpdate
                ? (idx, delta) => {
                    const dest = idx + delta;
                    if (dest < 0 || dest >= block.children.length) return;
                    const nextChildren = [...block.children];
                    const [moved] = nextChildren.splice(idx, 1);
                    nextChildren.splice(dest, 0, moved);
                    onUpdate({ ...block, children: nextChildren });
                  }
                : undefined
            }
          />
        </blockquote>
      );
    }
    case 'list': {
      const ListTag = block.ordered ? 'ol' : 'ul';
      const listDir = detectTextDirection(
        block.items.map((item) => extractPreviewBlocksPlain(item.blocks)).join(' ')
      );
      const listClass = block.ordered
        ? 'list-decimal ps-5 space-y-1.5 text-[15px] text-slate-800'
        : 'list-disc ps-5 space-y-1.5 text-[15px] text-slate-800';
      return (
        <div className="space-y-1.5">
          <ListTag dir={listDir} start={block.ordered ? block.start : undefined} className={listClass}>
            {block.items.map((item, idx) => (
              <li
                key={idx}
                dir={detectTextDirection(extractPreviewBlocksPlain(item.blocks))}
                className="space-y-1.5"
              >
                <BlockSequenceView
                  blocks={item.blocks}
                  assetUrls={assetUrls}
                  availableWidth={610}
                  className="space-y-1.5"
                  isEditing={canEdit}
                  onUpdateBlock={
                    canEdit && onUpdate
                      ? (bIdx, nextBlock) =>
                          onUpdate({
                            ...block,
                            items: block.items.map((it, i) =>
                              i === idx
                                ? {
                                    ...it,
                                    blocks: it.blocks.map((b, bi) => (bi === bIdx ? nextBlock : b)),
                                  }
                                : it
                            ),
                          })
                      : undefined
                  }
                  onDeleteBlock={
                    canEdit && onUpdate
                      ? (bIdx) => {
                          const nextBlocks = item.blocks.filter((_, bi) => bi !== bIdx);
                          const nextItems =
                            nextBlocks.length > 0
                              ? block.items.map((it, i) =>
                                  i === idx ? { ...it, blocks: nextBlocks } : it
                                )
                              : block.items.filter((_, i) => i !== idx);
                          onUpdate({ ...block, items: nextItems });
                        }
                      : undefined
                  }
                  onMoveBlock={
                    canEdit && onUpdate
                      ? (bIdx, delta) => {
                          const dest = bIdx + delta;
                          if (dest < 0 || dest >= item.blocks.length) return;
                          const nextBlocks = [...item.blocks];
                          const [moved] = nextBlocks.splice(bIdx, 1);
                          nextBlocks.splice(dest, 0, moved);
                          onUpdate({
                            ...block,
                            items: block.items.map((it, i) =>
                              i === idx ? { ...it, blocks: nextBlocks } : it
                            ),
                          });
                        }
                      : undefined
                  }
                />
              </li>
            ))}
          </ListTag>
          {canEdit && onUpdate && (
            <button
              type="button"
              onClick={() =>
                onUpdate({
                  ...block,
                  items: [
                    ...block.items,
                    { blocks: [{ type: 'paragraph', children: parseEditableTextToInlines('New item...') }] },
                  ],
                })
              }
              className="px-2 py-0.5 rounded border border-slate-200 bg-white hover:bg-slate-50 font-sans text-[11px] font-medium text-slate-600 hover:text-teal-700 inline-flex items-center gap-1 transition-colors"
            >
              <Plus className="w-3 h-3" />
              <span>Add item</span>
            </button>
          )}
        </div>
      );
    }
    case 'codeBlock':
      if (canEdit && onUpdate) {
        return <EditableCodeBlockView block={block} onUpdate={onUpdate} />;
      }
      return (
        <div className="rounded-md border border-slate-200 overflow-hidden font-sans">
          {block.language && (
            <div className="px-3 py-1.5 bg-slate-100 border-b border-slate-200 text-[11px] font-mono text-slate-600 flex items-center justify-between">
              <span>{block.language}</span>
              {block.filename && <span>{block.filename}</span>}
            </div>
          )}
          <pre className="p-3.5 bg-slate-950 text-slate-100 font-mono text-xs leading-relaxed overflow-x-auto">
            <code>{block.code}</code>
          </pre>
        </div>
      );
    case 'mathBlock':
      if (canEdit && onUpdate) {
        return (
          <EditableInlineText
            nodes={[{ type: 'text', value: block.latex }]}
            className="font-mono text-xs"
            placeholder="LaTeX expression..."
            onSave={(nodes) =>
              onUpdate({
                ...block,
                latex: extractPreviewInlinesPlain(nodes),
                degraded: false,
              })
            }
          >
            <div className="px-4 py-3 rounded-md border border-slate-200 bg-slate-50 text-center overflow-x-auto">
              <code className="font-mono text-xs whitespace-pre-wrap">{block.latex}</code>
            </div>
          </EditableInlineText>
        );
      }
      return (
        <div
          className={`px-4 py-3 rounded-md border text-center overflow-x-auto ${
            block.degraded
              ? 'bg-amber-50 border-amber-200 text-amber-950'
              : 'bg-slate-50 border-slate-200 text-slate-900'
          }`}
        >
          <code className="font-mono text-xs whitespace-pre-wrap">{block.latex}</code>
          {block.degraded && (
            <p className="mt-1.5 font-sans text-[11px] text-amber-800">
              Fallback rendered text preserved (LaTeX source unavailable)
            </p>
          )}
        </div>
      );
    case 'table':
      if (canEdit && onUpdate) {
        return (
          <EditableTableView
            table={block}
            onUpdate={onUpdate}
            renderInlines={(nodes) => <InlineSequence nodes={nodes} />}
          />
        );
      }
      return <TableView table={block} />;
    case 'image': {
      if (block.status === 'unavailable' || !block.relativePath) {
        return (
          <div className="p-3.5 rounded-md bg-amber-50 border border-amber-200 font-sans text-xs text-amber-900 flex items-start gap-2.5">
            <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
            <div>
              <p className="font-semibold">Image unavailable: {block.alt}</p>
              <p className="text-amber-800 mt-0.5">{block.warningMessage}</p>
            </div>
          </div>
        );
      }
      const src = assetUrls[block.relativePath];
      const maxImgW = block.displayWidth
        ? Math.min(460, Math.max(48, block.displayWidth))
        : 460;
      return (
        <figure className="space-y-2">
          <div className="p-2 rounded-md border border-slate-200 bg-slate-50 inline-block max-w-full">
            {src ? (
              <img
                src={src}
                alt={block.alt}
                referrerPolicy="no-referrer"
                style={{ maxWidth: `${maxImgW}px` }}
                className="w-auto max-w-full max-h-[380px] object-contain h-auto rounded"
              />
            ) : (
              <div className="px-4 py-6 text-xs font-sans text-slate-500">
                Asset packaged at {block.relativePath}
              </div>
            )}
          </div>
          {canEdit && onUpdate ? (
            <EditableCaptionField
              value={block.caption ?? block.alt ?? ''}
              fallbackLabel="Add image caption..."
              onSave={(nextCaption) => onUpdate({ ...block, caption: nextCaption || undefined })}
            />
          ) : (
            (block.caption || block.alt) && (
              <figcaption className="font-sans text-xs text-slate-500">
                {block.caption || block.alt} · <span className="font-mono">{block.relativePath}</span>
              </figcaption>
            )
          )}
        </figure>
      );
    }
    case 'diagram': {
      const visualPath = block.fallbackRelativePath ?? (!block.source ? block.relativePath : undefined);
      const src = visualPath ? assetUrls[visualPath] : undefined;
      return (
        <figure className="space-y-2">
          {src && (
            <div className="p-3 rounded-md border border-slate-200 bg-white overflow-x-auto">
              <img
                src={src}
                alt={block.caption || `${block.diagramType} diagram`}
                referrerPolicy="no-referrer"
                className="max-w-full h-auto"
              />
            </div>
          )}
          {block.source && (
            <div className="rounded-md border border-slate-200 overflow-hidden font-sans">
              <div className="px-3 py-1.5 bg-slate-100 border-b border-slate-200 text-[11px] font-mono text-slate-600">
                mermaid · {block.relativePath}
              </div>
              <pre className="p-3 bg-slate-950 text-slate-100 font-mono text-xs overflow-x-auto">
                <code>{block.source}</code>
              </pre>
            </div>
          )}
          {block.status === 'unavailable' && (
            <div className="p-3 rounded-md bg-amber-50 border border-amber-200 font-sans text-xs text-amber-900">
              Diagram unavailable: {block.caption || block.diagramType}
            </div>
          )}
          {canEdit && onUpdate ? (
            <EditableCaptionField
              value={block.caption ?? ''}
              fallbackLabel="Add diagram caption..."
              onSave={(nextCaption) => onUpdate({ ...block, caption: nextCaption || undefined })}
            />
          ) : (
            block.caption && (
              <figcaption className="font-sans text-xs text-slate-500">{block.caption}</figcaption>
            )
          )}
        </figure>
      );
    }
    case 'callout': {
      const variantStyles: Record<string, string> = {
        warning: 'bg-amber-50/80 border-amber-200 border-l-amber-600',
        tip: 'bg-emerald-50/80 border-emerald-200 border-l-emerald-600',
        info: 'bg-sky-50/80 border-sky-200 border-l-sky-600',
        note: 'bg-slate-50 border-slate-200 border-l-teal-700',
        card: 'bg-slate-50 border-slate-200 border-l-teal-700',
      };
      const calloutContent = (
        <aside
          className={`px-4 py-3.5 rounded-lg border border-l-4 space-y-2 ${variantStyles[block.variant] ?? variantStyles.card}`}
        >
          {canEdit && onUpdate ? (
            <EditableInlineText
              nodes={[{ type: 'text', value: block.title ?? '' }]}
              singleLine
              placeholder="Callout title..."
              className="font-sans text-xs font-bold"
              onSave={(nodes) =>
                onUpdate({ ...block, title: extractPreviewInlinesPlain(nodes).trim() || undefined })
              }
            >
              <div className="font-sans text-sm font-bold text-slate-950 leading-snug">
                {block.title || <span className="italic text-slate-400 font-normal">Add callout title...</span>}
              </div>
            </EditableInlineText>
          ) : (
            block.title && (
              <div className="font-sans text-sm font-bold text-slate-950 leading-snug">
                {block.title}
              </div>
            )
          )}
          <BlockSequenceView
            blocks={block.children}
            assetUrls={assetUrls}
            availableWidth={590}
            className="space-y-2"
            isEditing={canEdit}
            onUpdateBlock={
              canEdit && onUpdate
                ? (idx, next) =>
                    onUpdate({
                      ...block,
                      children: block.children.map((c, i) => (i === idx ? next : c)),
                    })
                : undefined
            }
            onDeleteBlock={
              canEdit && onUpdate
                ? (idx) =>
                    onUpdate({
                      ...block,
                      children: block.children.filter((_, i) => i !== idx),
                    })
                : undefined
            }
            onMoveBlock={
              canEdit && onUpdate
                ? (idx, delta) => {
                    const dest = idx + delta;
                    if (dest < 0 || dest >= block.children.length) return;
                    const nextChildren = [...block.children];
                    const [moved] = nextChildren.splice(idx, 1);
                    nextChildren.splice(dest, 0, moved);
                    onUpdate({ ...block, children: nextChildren });
                  }
                : undefined
            }
          />
        </aside>
      );
      const calloutSnapSrc =
        !canEdit && block.snapshotRelativePath ? assetUrls[block.snapshotRelativePath] : undefined;
      if (calloutSnapSrc) {
        return (
          <figure className="rounded-xl border border-slate-200 bg-white p-4 space-y-3 font-sans">
            <div className="rounded-lg border border-slate-200 bg-white p-2 overflow-x-auto">
              <img
                src={calloutSnapSrc}
                alt={block.title || 'Captured visual card'}
                referrerPolicy="no-referrer"
                className="max-w-full h-auto mx-auto block"
              />
            </div>
            {block.title && (
              <figcaption className="text-xs text-slate-500">{block.title}</figcaption>
            )}
            <details className="pt-2 border-t border-dashed border-slate-200">
              <summary className="cursor-pointer text-xs font-semibold text-slate-600 hover:text-teal-700 select-none">
                Recreated card structure
              </summary>
              <div className="mt-3">{calloutContent}</div>
            </details>
          </figure>
        );
      }
      return calloutContent;
    }
    case 'flowDiagram': {
      const isHorizontal = block.direction === 'horizontal' && block.stages.length <= 4;
      const hasAnyConnector = block.stages.some(
        (s, i) => i < block.stages.length - 1 && (s.connectorAfter === 'arrow' || s.connectorAfter === 'line')
      );
      const figDir = detectTextDirection(
        `${block.title ?? ''} ${block.stages.map((s) => `${s.title} ${extractPreviewBlocksPlain(s.blocks)}`).join(' ')}`
      );
      const containerClass =
        block.outerFramed === false
          ? 'space-y-3 font-sans'
          : 'rounded-xl border border-slate-200 bg-white p-4 space-y-3.5 font-sans';
      return (
        <figure dir={figDir} className={containerClass}>
          {block.title && (
            <figcaption className="text-sm font-bold text-slate-950 pb-2.5 border-b border-slate-100">
              {block.title}
            </figcaption>
          )}
          <div
            className={
              isHorizontal
                ? `flex flex-row flex-wrap items-stretch ${hasAnyConnector ? 'gap-1.5' : 'gap-3'}`
                : `flex flex-col items-stretch ${hasAnyConnector ? '' : 'gap-3'}`
            }
          >
            {block.stages.map((stage, idx) => {
              const hasConnector =
                idx < block.stages.length - 1 &&
                (stage.connectorAfter === 'arrow' || stage.connectorAfter === 'line');
              const needsMixedSpacer = idx < block.stages.length - 1 && !hasConnector && hasAnyConnector;
              const hasExplicitStyle =
                stage.surface !== undefined ||
                stage.hasBorder !== undefined ||
                stage.borderColorRgb !== undefined ||
                stage.borderTone !== undefined ||
                stage.align !== undefined ||
                stage.icon !== undefined ||
                stage.headerBadge !== undefined;
              const stageDir = detectTextDirection(
                `${stage.title} ${stage.subtitle ?? ''} ${extractPreviewBlocksPlain(stage.blocks)}`
              );
              const borderColor = resolvePreviewBorderColor(stage.borderColorRgb, stage.borderTone);
              const stageClass = hasExplicitStyle
                ? [
                    'flex-1 rounded-lg px-3.5 py-3',
                    stage.surface === 'tinted'
                      ? 'bg-slate-100'
                      : stage.surface === 'plain'
                        ? 'bg-transparent'
                        : 'bg-white',
                    borderColor
                      ? 'border'
                      : stage.hasBorder
                        ? 'border border-slate-300'
                        : '',
                    stage.align === 'center'
                      ? 'text-center'
                      : stage.align === 'end'
                        ? 'text-end'
                        : '',
                  ]
                    .filter(Boolean)
                    .join(' ')
                : `flex-1 rounded-lg border border-slate-300 bg-slate-50/90 px-3.5 py-3 ${
                    isHorizontal
                      ? 'border-t-[3px] border-t-teal-700'
                      : 'border-l-[4px] border-l-teal-700'
                  }`;
              return (
                <div
                  key={stage.id}
                  className={
                    isHorizontal
                      ? 'flex flex-row items-center flex-1 min-w-[160px] gap-1.5'
                      : 'flex flex-col items-stretch'
                  }
                >
                  <div
                    dir={stageDir}
                    className={stageClass}
                    style={borderColor ? { borderColor } : undefined}
                  >
                    {stage.badge && (
                      <div className="text-[10px] font-bold uppercase tracking-wider text-teal-700 mb-0.5">
                        {stage.badge}
                      </div>
                    )}
                    {stage.icon && (
                      <div
                        className={`mb-1.5 flex ${stage.align === 'center' ? 'justify-center' : 'justify-start'}`}
                      >
                        <VectorIconView icon={stage.icon} />
                      </div>
                    )}
                    {stage.headerBadge ? (
                      <div className="flex items-center justify-between gap-2 mb-1">
                        <div className="text-[14px] font-bold text-slate-950 leading-snug">
                          {stage.title}
                        </div>
                        <PreviewBadgeView tone={stage.headerBadge.tone} text={stage.headerBadge.text} />
                      </div>
                    ) : (
                      stage.title && (
                        <div className="text-[14px] font-bold text-slate-950 leading-snug">
                          {stage.title}
                        </div>
                      )
                    )}
                    {stage.subtitle && (
                      <div className="text-xs italic text-slate-500 mt-0.5">{stage.subtitle}</div>
                    )}
                    {stage.blocks.length > 0 && (
                      <BlockSequenceView
                        blocks={stage.blocks}
                        assetUrls={assetUrls}
                        availableWidth={isHorizontal ? 300 : 580}
                        className={`mt-2 space-y-1.5 ${hasExplicitStyle ? 'font-sans' : 'font-serif'} text-slate-700`}
                      />
                    )}
                  </div>

                  {hasConnector && (
                    <div
                      className={`flex items-center justify-center shrink-0 text-slate-500 ${
                        isHorizontal ? 'flex-col gap-1 px-0.5' : 'flex-row gap-2 py-1.5'
                      }`}
                    >
                      {stage.connectorLabel && (
                        <span className="px-2 py-0.5 rounded-full bg-slate-100 border border-slate-200 text-[10px] font-semibold text-slate-700">
                          {stage.connectorLabel}
                        </span>
                      )}
                      {stage.connectorAfter === 'arrow' ? (
                        isHorizontal ? (
                          <svg width="24" height="14" viewBox="0 0 24 14" fill="none" aria-hidden="true">
                            <line x1="2" y1="7" x2="18" y2="7" stroke="currentColor" strokeWidth="1.75" />
                            <path
                              d="M15 3L21 7L15 11"
                              stroke="currentColor"
                              strokeWidth="1.75"
                              strokeLinecap="round"
                              strokeLinejoin="round"
                            />
                          </svg>
                        ) : (
                          <svg width="14" height="24" viewBox="0 0 14 24" fill="none" aria-hidden="true">
                            <line x1="7" y1="2" x2="7" y2="18" stroke="currentColor" strokeWidth="1.75" />
                            <path
                              d="M3 15L7 21L11 15"
                              stroke="currentColor"
                              strokeWidth="1.75"
                              strokeLinecap="round"
                              strokeLinejoin="round"
                            />
                          </svg>
                        )
                      ) : isHorizontal ? (
                        <svg width="20" height="14" viewBox="0 0 20 14" fill="none" aria-hidden="true">
                          <line x1="2" y1="7" x2="18" y2="7" stroke="#94a3b8" strokeWidth="1.5" />
                        </svg>
                      ) : (
                        <svg width="14" height="20" viewBox="0 0 14 20" fill="none" aria-hidden="true">
                          <line x1="7" y1="2" x2="7" y2="18" stroke="#94a3b8" strokeWidth="1.5" />
                        </svg>
                      )}
                    </div>
                  )}

                  {needsMixedSpacer && (
                    <div className={isHorizontal ? 'w-3 shrink-0' : 'h-3 shrink-0'} aria-hidden="true" />
                  )}
                </div>
              );
            })}
          </div>
          {block.relativePath && (
            <div className="pt-1 text-[11px] font-mono text-slate-400">
              {hasAnyConnector ? 'Vector diagram' : 'Visual card group'} packaged at {block.relativePath}
            </div>
          )}
        </figure>
      );
    }
    case 'visualBox': {
      const dir = detectTextDirection(
        `${block.title ?? ''} ${extractPreviewBlocksPlain(block.children)}`
      );
      const borderColor = resolvePreviewBorderColor(block.borderColorRgb, block.borderTone);
      const cls = [
        'rounded-lg px-3 py-2.5 space-y-1.5 font-sans',
        block.surface === 'tinted'
          ? 'bg-slate-100'
          : block.surface === 'card'
            ? 'bg-white'
            : 'bg-transparent',
        borderColor
          ? 'border'
          : block.hasBorder
            ? 'border border-slate-300'
            : '',
        block.align === 'center' ? 'text-center' : block.align === 'end' ? 'text-end' : '',
      ]
        .filter(Boolean)
        .join(' ');
      return (
        <div
          dir={dir}
          className={cls}
          style={borderColor ? { borderColor } : undefined}
        >
          {block.icon && (
            <div
              className={`flex ${block.align === 'center' ? 'justify-center' : 'justify-start'}`}
            >
              <VectorIconView icon={block.icon} />
            </div>
          )}
          {(block.title || block.badge) && (
            <div
              className={`flex items-center gap-2 ${block.title && block.badge ? 'justify-between' : block.align === 'center' ? 'justify-center' : 'justify-start'}`}
            >
              {block.title && (
                <div className="text-[13.5px] font-bold text-slate-950 leading-snug">
                  {block.title}
                </div>
              )}
              {block.badge && (
                <PreviewBadgeView tone={block.badge.tone} text={block.badge.text} />
              )}
            </div>
          )}
          {block.children.length > 0 && (
            <BlockSequenceView
              blocks={block.children}
              assetUrls={assetUrls}
              availableWidth={540}
              className="space-y-1.5"
            />
          )}
        </div>
      );
    }
    case 'visualRow': {
      const dir = detectTextDirection(extractPreviewBlocksPlain(block.items));
      const justifyCls =
        block.justify === 'between'
          ? 'justify-between'
          : block.justify === 'center'
            ? 'justify-center'
            : block.justify === 'end'
              ? 'justify-end'
              : 'justify-start';
      return (
        <div dir={dir} className={`flex flex-wrap items-center gap-2 ${justifyCls}`}>
          {block.items.map((item, idx) => (
            <BlockView key={idx} block={item} assetUrls={assetUrls} />
          ))}
        </div>
      );
    }
    case 'visualGrid': {
      const cols = Math.max(1, Math.min(6, Math.round(block.columns || 2)));
      const dir = detectTextDirection(extractPreviewBlocksPlain(block.items));
      return (
        <div
          dir={dir}
          className="grid gap-2"
          style={{ gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))` }}
        >
          {block.items.map((item, idx) => (
            <BlockView key={idx} block={item} assetUrls={assetUrls} />
          ))}
        </div>
      );
    }
    case 'timeline': {
      return (
        <section className="rounded-xl border border-slate-200 bg-white p-4 space-y-4">
          {(block.title || block.subtitle) && (
            <div className="pb-2.5 border-b border-slate-100 space-y-0.5 font-sans">
              {block.title && (
                <div className="text-sm font-bold text-slate-950">{block.title}</div>
              )}
              {block.subtitle && (
                <div className="text-xs text-slate-500">{block.subtitle}</div>
              )}
            </div>
          )}
          <ol className="list-none m-0 p-0">
            {block.items.map((item, idx) => {
              const isLast = idx === block.items.length - 1;
              return (
                <li key={idx} className="flex items-stretch gap-3">
                  <div className="flex flex-col items-center shrink-0 w-6">
                    {block.ordered ? (
                      <div className="w-6 h-6 rounded-full bg-slate-100 border border-slate-300 text-slate-900 font-sans text-[11px] font-bold flex items-center justify-center shrink-0">
                        {item.marker || idx + 1}
                      </div>
                    ) : (
                      <div className="w-2.5 h-2.5 mt-1.5 rounded-full bg-teal-700 shrink-0" />
                    )}
                    {!isLast && block.connector !== 'none' && (
                      <div
                        className={`flex-1 w-0 min-h-4 my-1 border-l ${
                          block.connector === 'dashed'
                            ? 'border-dashed border-slate-300'
                            : 'border-slate-300'
                        }`}
                        aria-hidden="true"
                      />
                    )}
                  </div>
                  <div className={`flex-1 min-w-0 ${isLast ? 'pb-0' : 'pb-4'}`}>
                    {item.title && (
                      <div className="font-sans text-[13.5px] font-bold text-slate-950 leading-snug mb-1.5">
                        {item.title}
                      </div>
                    )}
                    <BlockSequenceView
                      blocks={item.blocks}
                      assetUrls={assetUrls}
                      availableWidth={580}
                      className="space-y-1.5"
                    />
                  </div>
                </li>
              );
            })}
          </ol>
          {block.footerBlocks && block.footerBlocks.length > 0 && (
            <div className="pt-2.5 border-t border-slate-100 font-sans text-xs text-slate-500">
              <BlockSequenceView
                blocks={block.footerBlocks}
                assetUrls={assetUrls}
                availableWidth={580}
                className="space-y-1"
              />
            </div>
          )}
        </section>
      );
    }
    case 'chart': {
      const src = block.relativePath ? assetUrls[block.relativePath] : undefined;
      return (
        <div className="space-y-3">
          {src ? (
            <figure className="space-y-2">
              <div className="p-2 rounded-md border border-slate-200 bg-white inline-block max-w-full">
                <img
                  src={src}
                  alt={block.title || 'Chart'}
                  referrerPolicy="no-referrer"
                  className="max-w-full h-auto"
                />
              </div>
              <figcaption className="font-sans text-xs text-slate-500 space-y-0.5">
                <div>
                  {block.title || 'Chart'} · <span className="font-mono">{block.relativePath}</span>
                </div>
                {block.description && <div className="text-slate-400">{block.description}</div>}
              </figcaption>
            </figure>
          ) : (
            <div className="p-3 rounded-md bg-amber-50 border border-amber-200 font-sans text-xs text-amber-900">
              Chart visual unavailable: {block.title || 'Chart'}
            </div>
          )}
          {block.dataTable && <TableView table={block.dataTable} />}
        </div>
      );
    }
    case 'placeholder':
      return (
        <div className="p-3 rounded-md bg-amber-50 border border-amber-200 font-sans text-xs text-amber-900">
          Unextracted {block.originalType}: {block.reason}
        </div>
      );
  }
}

function TableView({ table }: { table: TableBlockNode }) {
  const alignClass = (idx: number, dir: 'rtl' | 'ltr') => {
    const a = table.alignments[idx];
    if (a === 'right') return 'text-right tabular-nums';
    if (a === 'center') return 'text-center';
    if (a === 'left') return 'text-left';
    return dir === 'rtl' ? 'text-right' : 'text-left';
  };

  return (
    <div className="overflow-x-auto rounded-md border border-slate-200 font-sans">
      <table className="w-full text-sm border-collapse">
        <thead>
          <tr className="bg-slate-50 border-b border-slate-200">
            {table.headers.map((cell, idx) => {
              const dir = detectTextDirection(extractPreviewInlinesPlain(cell.children));
              return (
                <th
                  key={idx}
                  dir={dir}
                  className={`px-3 py-2 font-semibold text-slate-900 ${alignClass(idx, dir)}`}
                >
                  <InlineSequence nodes={cell.children} />
                </th>
              );
            })}
          </tr>
        </thead>
        <tbody className="divide-y divide-slate-200">
          {table.rows.map((row, rIdx) => (
            <tr key={rIdx} className="bg-white">
              {row.map((cell, cIdx) => {
                const dir = detectTextDirection(extractPreviewInlinesPlain(cell.children));
                return (
                  <td
                    key={cIdx}
                    dir={dir}
                    className={`px-3 py-2 text-slate-700 ${alignClass(cIdx, dir)}`}
                  >
                    <InlineSequence nodes={cell.children} />
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function InlineSequence({ nodes }: { nodes: InlineNode[] }) {
  return (
    <>
      {nodes.map((node, idx) => {
        switch (node.type) {
          case 'text':
            return <span key={idx}>{node.value}</span>;
          case 'strong':
            return (
              <strong key={idx} className="font-semibold text-slate-950">
                <InlineSequence nodes={node.children} />
              </strong>
            );
          case 'emphasis':
            return (
              <em key={idx}>
                <InlineSequence nodes={node.children} />
              </em>
            );
          case 'underline':
            return (
              <u key={idx} className="underline underline-offset-2">
                <InlineSequence nodes={node.children} />
              </u>
            );
          case 'strikethrough':
            return (
              <del key={idx} className="text-slate-500">
                <InlineSequence nodes={node.children} />
              </del>
            );
          case 'inlineCode':
            return (
              <code
                key={idx}
                dir="ltr"
                className="px-1.5 py-0.5 rounded bg-slate-100 border border-slate-200 font-mono text-[12px] text-slate-800"
              >
                {node.value}
              </code>
            );
          case 'inlineMath':
            return (
              <code
                key={idx}
                dir="ltr"
                className={`px-1 py-0.5 rounded font-mono text-[12px] ${
                  node.degraded
                    ? 'bg-amber-100 text-amber-900'
                    : 'bg-teal-50 text-teal-900'
                }`}
                title={node.degraded ? 'Fallback rendered text' : 'Preserved LaTeX'}
              >
                ${node.latex}$
              </code>
            );
          case 'link': {
            const hasChildren = extractPreviewInlinesPlain(node.children).trim().length > 0;
            return (
              <a
                key={idx}
                href={node.url}
                target="_blank"
                rel="noopener noreferrer"
                className="text-teal-700 hover:text-teal-800 underline underline-offset-2"
              >
                {hasChildren ? <InlineSequence nodes={node.children} /> : node.title || node.url}
              </a>
            );
          }
          case 'footnoteRef':
            return (
              <sup key={idx} className="font-sans text-[11px] font-semibold text-teal-700 ml-0.5">
                [{node.id}]
              </sup>
            );
          case 'badge': {
            const toneStyles: Record<string, string> = {
              success: 'bg-emerald-50 border-emerald-200 text-emerald-800',
              info: 'bg-sky-50 border-sky-200 text-sky-800',
              warning: 'bg-amber-50 border-amber-200 text-amber-800',
              danger: 'bg-rose-50 border-rose-200 text-rose-800',
              neutral: 'bg-slate-100 border-slate-200 text-slate-700',
            };
            return (
              <span
                key={idx}
                className={`inline-block font-sans text-[11px] font-semibold px-2 py-0.5 rounded-full border align-middle ${toneStyles[node.tone] ?? toneStyles.neutral}`}
              >
                {node.text}
              </span>
            );
          }
          case 'lineBreak':
            return <br key={idx} />;
        }
      })}
    </>
  );
}

function extractPreviewInlinesPlain(nodes: InlineNode[]): string {
  return nodes
    .map((n) => {
      switch (n.type) {
        case 'text':
        case 'inlineCode':
          return n.value;
        case 'inlineMath':
          return n.latex;
        case 'badge':
          return n.text;
        case 'strong':
        case 'emphasis':
        case 'underline':
        case 'strikethrough':
        case 'link':
          return extractPreviewInlinesPlain(n.children);
        case 'footnoteRef':
          return '';
        case 'lineBreak':
          return ' ';
      }
    })
    .join('');
}

function extractPreviewBlocksPlain(blocks: BlockNode[]): string {
  return blocks
    .map((b) => {
      if (b.type === 'paragraph' || b.type === 'heading') {
        return extractPreviewInlinesPlain(b.children);
      }
      if (b.type === 'blockquote' || b.type === 'callout') {
        return extractPreviewBlocksPlain(b.children);
      }
      if (b.type === 'visualBox') {
        return `${b.title ?? ''} ${extractPreviewBlocksPlain(b.children)}`;
      }
      if (b.type === 'visualRow' || b.type === 'visualGrid') {
        return extractPreviewBlocksPlain(b.items);
      }
      if (b.type === 'list') {
        return b.items.map((i) => extractPreviewBlocksPlain(i.blocks)).join(' ');
      }
      return '';
    })
    .filter(Boolean)
    .join(' ');
}

function clampPreviewByte(n: number): number {
  return Math.max(0, Math.min(255, Math.round(n)));
}

function resolvePreviewToneColor(tone: VisualTone | undefined): string | null {
  switch (tone) {
    case 'success':
      return '#16a34a';
    case 'danger':
      return '#dc2626';
    case 'warning':
      return '#d97706';
    case 'info':
      return '#0284c7';
    default:
      return null;
  }
}

function resolvePreviewBorderColor(
  rgb: [number, number, number] | undefined,
  tone: VisualTone | undefined
): string | null {
  if (rgb) {
    return `rgb(${clampPreviewByte(rgb[0])}, ${clampPreviewByte(rgb[1])}, ${clampPreviewByte(rgb[2])})`;
  }
  return resolvePreviewToneColor(tone);
}

function PreviewBadgeView({ tone, text }: { tone: string; text: string }) {
  const toneStyles: Record<string, string> = {
    success: 'bg-emerald-50 border-emerald-200 text-emerald-800',
    info: 'bg-sky-50 border-sky-200 text-sky-800',
    warning: 'bg-amber-50 border-amber-200 text-amber-800',
    danger: 'bg-rose-50 border-rose-200 text-rose-800',
    neutral: 'bg-slate-100 border-slate-200 text-slate-700',
  };
  return (
    <span
      className={`inline-block font-sans text-[11px] font-semibold px-2 py-0.5 rounded-full border shrink-0 ${toneStyles[tone] ?? toneStyles.neutral}`}
    >
      {text}
    </span>
  );
}

function VectorIconView({ icon }: { icon: VectorIconSpec }) {
  const size = Math.max(14, Math.min(36, Math.round(icon.sizePx ?? 20)));
  const color = icon.colorRgb
    ? `rgb(${clampPreviewByte(icon.colorRgb[0])}, ${clampPreviewByte(icon.colorRgb[1])}, ${clampPreviewByte(icon.colorRgb[2])})`
    : resolvePreviewToneColor(icon.tone) ?? '#334155';
  return (
    <svg
      width={size}
      height={size}
      viewBox={icon.viewBox || '0 0 24 24'}
      fill="none"
      aria-hidden="true"
    >
      {icon.paths.map((p, i) => (
        <path
          key={`p-${i}`}
          d={p.d}
          fillRule={p.fillRule}
          clipRule={p.clipRule}
          fill={p.stroke ? 'none' : color}
          stroke={p.stroke ? color : undefined}
          strokeWidth={p.stroke ? p.strokeWidth || 1.75 : undefined}
          strokeLinecap={p.stroke ? 'round' : undefined}
          strokeLinejoin={p.stroke ? 'round' : undefined}
        />
      ))}
      {(icon.circles ?? []).map((c, i) => (
        <circle
          key={`c-${i}`}
          cx={c.cx}
          cy={c.cy}
          r={c.r}
          fill={c.stroke ? 'none' : color}
          stroke={c.stroke ? color : undefined}
          strokeWidth={c.stroke ? c.strokeWidth || 1.75 : undefined}
        />
      ))}
      {(icon.rects ?? []).map((r, i) => (
        <rect
          key={`r-${i}`}
          x={r.x}
          y={r.y}
          width={r.width}
          height={r.height}
          rx={r.rx}
          fill={r.stroke ? 'none' : color}
          stroke={r.stroke ? color : undefined}
          strokeWidth={r.stroke ? r.strokeWidth || 1.75 : undefined}
        />
      ))}
      {(icon.lines ?? []).map((l, i) => (
        <line
          key={`l-${i}`}
          x1={l.x1}
          y1={l.y1}
          x2={l.x2}
          y2={l.y2}
          stroke={color}
          strokeWidth={l.strokeWidth || 1.75}
          strokeLinecap="round"
        />
      ))}
      {(icon.polygons ?? []).map((pg, i) => (
        <polygon
          key={`pg-${i}`}
          points={pg.points}
          fill={pg.stroke ? 'none' : color}
          stroke={pg.stroke ? color : undefined}
          strokeWidth={pg.stroke ? 1.75 : undefined}
          strokeLinejoin={pg.stroke ? 'round' : undefined}
        />
      ))}
      {(icon.polylines ?? []).map((pl, i) => (
        <polyline
          key={`pl-${i}`}
          points={pl.points}
          fill="none"
          stroke={color}
          strokeWidth={pl.strokeWidth || 1.75}
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      ))}
    </svg>
  );
}
