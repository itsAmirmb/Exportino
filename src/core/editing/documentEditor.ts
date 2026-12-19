import type {
  BlockNode,
  DocumentSection,
  InlineNode,
  SemanticDocument,
} from '../model/documentModel';
import { isSafeHttpUrl } from '../navigation/sourceLinks';

/**
 * Safely clones a SemanticDocument so every edit operation is pure and undo/redo-friendly.
 */
export function cloneSemanticDocument(doc: SemanticDocument): SemanticDocument {
  if (typeof structuredClone === 'function') {
    return structuredClone(doc);
  }
  return JSON.parse(JSON.stringify(doc)) as SemanticDocument;
}

/**
 * Serializes typed InlineNode[] into clean, human-readable inline Markdown text
 * so users can tweak prose and formatting without fighting raw HTML or losing structure.
 */
export function serializeInlinesToEditableText(nodes: InlineNode[]): string {
  return nodes
    .map((node) => {
      switch (node.type) {
        case 'text':
          return node.value;
        case 'strong':
          return `**${serializeInlinesToEditableText(node.children)}**`;
        case 'emphasis':
          return `*${serializeInlinesToEditableText(node.children)}*`;
        case 'underline':
          return serializeInlinesToEditableText(node.children);
        case 'strikethrough':
          return `~~${serializeInlinesToEditableText(node.children)}~~`;
        case 'inlineCode':
          return `\`${node.value}\``;
        case 'inlineMath':
          return `$${node.latex}$`;
        case 'link': {
          const label = serializeInlinesToEditableText(node.children).trim() || node.title || node.url;
          return `[${label}](${node.url})`;
        }
        case 'footnoteRef':
          return `[^${node.label || node.id}]`;
        case 'badge':
          return node.text;
        case 'lineBreak':
          return '\n';
      }
    })
    .join('');
}

/**
 * Parses lightweight inline Markdown (`**bold**`, `*italic*`, `` `code` ``, `~~strike~~`,
 * `$math$`, `[label](url)`, and newlines) back into typed SemanticDocument InlineNode[].
 * Preserves Persian/Arabic/mixed RTL+LTR text verbatim without altering characters or ZWNJ.
 */
export function parseEditableTextToInlines(raw: string): InlineNode[] {
  if (!raw) return [{ type: 'text', value: '' }];

  const result: InlineNode[] = [];
  let buffer = '';

  const flushBuffer = () => {
    if (buffer) {
      result.push({ type: 'text', value: buffer });
      buffer = '';
    }
  };

  let i = 0;
  const len = raw.length;

  while (i < len) {
    const ch = raw[i];

    // Line break
    if (ch === '\n') {
      flushBuffer();
      result.push({ type: 'lineBreak' });
      i += 1;
      continue;
    }

    // Inline code: `code`
    if (ch === '`') {
      const end = raw.indexOf('`', i + 1);
      if (end > i + 1 && !raw.slice(i + 1, end).includes('\n')) {
        flushBuffer();
        result.push({ type: 'inlineCode', value: raw.slice(i + 1, end) });
        i = end + 1;
        continue;
      }
    }

    // Inline math: $latex$
    if (ch === '$' && raw[i + 1] !== '$' && raw[i + 1] !== ' ') {
      const end = raw.indexOf('$', i + 1);
      if (end > i + 1 && raw[end - 1] !== ' ' && !raw.slice(i + 1, end).includes('\n')) {
        flushBuffer();
        result.push({ type: 'inlineMath', latex: raw.slice(i + 1, end) });
        i = end + 1;
        continue;
      }
    }

    // Link: [label](url)
    if (ch === '[') {
      const closeBracket = raw.indexOf(']', i + 1);
      if (closeBracket > i + 1 && raw[closeBracket + 1] === '(') {
        const closeParen = raw.indexOf(')', closeBracket + 2);
        if (closeParen > closeBracket + 2) {
          const label = raw.slice(i + 1, closeBracket);
          const url = raw.slice(closeBracket + 2, closeParen).trim();
          if (isSafeHttpUrl(url)) {
            flushBuffer();
            result.push({
              type: 'link',
              url,
              children: parseEditableTextToInlines(label),
            });
            i = closeParen + 1;
            continue;
          }
        }
      }
      // Footnote ref: [^label]
      if (raw[i + 1] === '^' && closeBracket > i + 2) {
        const refLabel = raw.slice(i + 2, closeBracket).trim();
        if (refLabel) {
          flushBuffer();
          result.push({ type: 'footnoteRef', id: refLabel, label: refLabel });
          i = closeBracket + 1;
          continue;
        }
      }
    }

    // Bold: **text**
    if (ch === '*' && raw[i + 1] === '*') {
      const end = raw.indexOf('**', i + 2);
      if (end > i + 2) {
        flushBuffer();
        result.push({
          type: 'strong',
          children: parseEditableTextToInlines(raw.slice(i + 2, end)),
        });
        i = end + 2;
        continue;
      }
    }

    // Strikethrough: ~~text~~
    if (ch === '~' && raw[i + 1] === '~') {
      const end = raw.indexOf('~~', i + 2);
      if (end > i + 2) {
        flushBuffer();
        result.push({
          type: 'strikethrough',
          children: parseEditableTextToInlines(raw.slice(i + 2, end)),
        });
        i = end + 2;
        continue;
      }
    }

    // Italic: *text* (avoid matching literal math multiplication with surrounding spaces)
    if (ch === '*' && raw[i + 1] !== '*' && raw[i + 1] !== ' ') {
      const end = raw.indexOf('*', i + 1);
      if (end > i + 1 && raw[end - 1] !== ' ' && raw[end + 1] !== '*' && !raw.slice(i + 1, end).includes('\n')) {
        flushBuffer();
        result.push({
          type: 'emphasis',
          children: parseEditableTextToInlines(raw.slice(i + 1, end)),
        });
        i = end + 1;
        continue;
      }
    }

    buffer += ch;
    i += 1;
  }

  flushBuffer();
  return result.length > 0 ? result : [{ type: 'text', value: '' }];
}

/**
 * Recursively maps a section by ID inside a cloned document tree.
 */
function mapSectionById(
  sections: DocumentSection[],
  targetId: string,
  updater: (section: DocumentSection) => DocumentSection
): { sections: DocumentSection[]; changed: boolean } {
  let changed = false;
  const next = sections.map((sec) => {
    if (sec.id === targetId) {
      changed = true;
      return updater(sec);
    }
    if (sec.subsections.length > 0) {
      const childRes = mapSectionById(sec.subsections, targetId, updater);
      if (childRes.changed) {
        changed = true;
        return { ...sec, subsections: childRes.sections };
      }
    }
    return sec;
  });
  return { sections: changed ? next : sections, changed };
}

function removeSectionById(
  sections: DocumentSection[],
  targetId: string
): { sections: DocumentSection[]; changed: boolean } {
  let changed = false;
  const next: DocumentSection[] = [];
  for (const sec of sections) {
    if (sec.id === targetId) {
      changed = true;
      continue;
    }
    if (sec.subsections.length > 0) {
      const childRes = removeSectionById(sec.subsections, targetId);
      if (childRes.changed) {
        changed = true;
        next.push({ ...sec, subsections: childRes.sections });
        continue;
      }
    }
    next.push(sec);
  }
  return { sections: changed ? next : sections, changed };
}

function moveSectionById(
  sections: DocumentSection[],
  targetId: string,
  delta: -1 | 1
): { sections: DocumentSection[]; changed: boolean } {
  const idx = sections.findIndex((s) => s.id === targetId);
  if (idx !== -1) {
    const dest = idx + delta;
    if (dest < 0 || dest >= sections.length) {
      return { sections, changed: false };
    }
    const next = [...sections];
    const [moved] = next.splice(idx, 1);
    next.splice(dest, 0, moved);
    return { sections: next, changed: true };
  }

  let changed = false;
  const next = sections.map((sec) => {
    if (sec.subsections.length === 0) return sec;
    const childRes = moveSectionById(sec.subsections, targetId, delta);
    if (childRes.changed) {
      changed = true;
      return { ...sec, subsections: childRes.sections };
    }
    return sec;
  });
  return { sections: changed ? next : sections, changed };
}

export function updateDocumentTitle(
  doc: SemanticDocument,
  newTitle: string
): SemanticDocument {
  const next = cloneSemanticDocument(doc);
  next.title = newTitle.trim() || null;
  return next;
}

export function updateSectionHeading(
  doc: SemanticDocument,
  sectionId: string,
  heading: string,
  level?: 2 | 3 | 4 | 5 | 6
): SemanticDocument {
  const next = cloneSemanticDocument(doc);
  const res = mapSectionById(next.sections, sectionId, (sec) => ({
    ...sec,
    heading: heading.trim() || null,
    level: level ?? sec.level,
  }));
  next.sections = res.sections;
  return next;
}

export function deleteSection(doc: SemanticDocument, sectionId: string): SemanticDocument {
  const next = cloneSemanticDocument(doc);
  next.sections = removeSectionById(next.sections, sectionId).sections;
  return next;
}

export function moveSection(
  doc: SemanticDocument,
  sectionId: string,
  delta: -1 | 1
): SemanticDocument {
  const next = cloneSemanticDocument(doc);
  next.sections = moveSectionById(next.sections, sectionId, delta).sections;
  return next;
}

export function addSection(
  doc: SemanticDocument,
  heading = 'New Section',
  bodyText = 'Write your note here...'
): SemanticDocument {
  const next = cloneSemanticDocument(doc);
  const uniqueId = `edited-sec-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  next.sections.push({
    id: uniqueId,
    heading: heading.trim() || 'New Section',
    level: 2,
    kind: 'neutral',
    blocks: [
      {
        type: 'paragraph',
        children: parseEditableTextToInlines(bodyText),
      },
    ],
    subsections: [],
  });
  return next;
}

export function updateBlockInSection(
  doc: SemanticDocument,
  sectionId: string,
  blockIndex: number,
  updater: (block: BlockNode) => BlockNode
): SemanticDocument {
  const next = cloneSemanticDocument(doc);
  const res = mapSectionById(next.sections, sectionId, (sec) => {
    if (blockIndex < 0 || blockIndex >= sec.blocks.length) return sec;
    const blocks = [...sec.blocks];
    blocks[blockIndex] = updater(blocks[blockIndex]);
    return { ...sec, blocks };
  });
  next.sections = res.sections;
  return next;
}

export function deleteBlockInSection(
  doc: SemanticDocument,
  sectionId: string,
  blockIndex: number
): SemanticDocument {
  const next = cloneSemanticDocument(doc);
  const res = mapSectionById(next.sections, sectionId, (sec) => {
    if (blockIndex < 0 || blockIndex >= sec.blocks.length) return sec;
    return {
      ...sec,
      blocks: sec.blocks.filter((_, idx) => idx !== blockIndex),
    };
  });
  next.sections = res.sections;
  return next;
}

export function moveBlockInSection(
  doc: SemanticDocument,
  sectionId: string,
  blockIndex: number,
  delta: -1 | 1
): SemanticDocument {
  const next = cloneSemanticDocument(doc);
  const res = mapSectionById(next.sections, sectionId, (sec) => {
    const dest = blockIndex + delta;
    if (blockIndex < 0 || blockIndex >= sec.blocks.length || dest < 0 || dest >= sec.blocks.length) {
      return sec;
    }
    const blocks = [...sec.blocks];
    const [moved] = blocks.splice(blockIndex, 1);
    blocks.splice(dest, 0, moved);
    return { ...sec, blocks };
  });
  next.sections = res.sections;
  return next;
}

export function insertBlockInSection(
  doc: SemanticDocument,
  sectionId: string,
  afterIndex: number,
  block: BlockNode
): SemanticDocument {
  const next = cloneSemanticDocument(doc);
  const res = mapSectionById(next.sections, sectionId, (sec) => {
    const insertAt = Math.max(0, Math.min(sec.blocks.length, afterIndex + 1));
    const blocks = [...sec.blocks];
    blocks.splice(insertAt, 0, block);
    return { ...sec, blocks };
  });
  next.sections = res.sections;
  return next;
}

export function createEditableParagraph(text = 'New paragraph...'): BlockNode {
  return {
    type: 'paragraph',
    children: parseEditableTextToInlines(text),
  };
}
