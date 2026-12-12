import type { BlockNode, DocumentSection, InlineNode, SemanticDocument } from '../model/documentModel';

export interface TocEntry {
  /** Deterministic unique anchor ID (e.g. "sec-1-overview") */
  id: string;
  /** Hierarchical section number (e.g. "1", "1.1", "2") */
  number: string;
  /** Clean heading title text */
  title: string;
  /** Heading level (2 = top-level section, 3 = subsection, 4 = sub-subsection) */
  level: 2 | 3 | 4;
  /** Nesting depth (0 = top-level, 1 = child, 2 = grandchild) */
  depth: 0 | 1 | 2;
  /** Corresponding DocumentSection.id if tied to a section, or synthetic block/ref key */
  sectionId?: string;
  /** Optional 1-based page number populated during PDF layout */
  pageNumber?: number;
}

export interface DocumentToc {
  entries: TocEntry[];
  /** Maps DocumentSection.id -> TocEntry */
  sectionEntryMap: Map<string, TocEntry>;
  /** Maps `${sectionId}::block-${blockIdx}` -> TocEntry for inline heading blocks */
  blockHeadingEntryMap: Map<string, TocEntry>;
  /** Anchor ID for the References section if present */
  referencesEntry?: TocEntry;
}

function inlineText(nodes: InlineNode[]): string {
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
          return inlineText(n.children);
        case 'link': {
          const text = inlineText(n.children);
          return text || n.title || n.url || '';
        }
        case 'footnoteRef':
          return '';
        case 'lineBreak':
          return ' ';
        default:
          return '';
      }
    })
    .join('')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * GitHub Flavored Markdown (GFM) Unicode-aware heading slugifier.
 * Preserves Persian/Arabic/CJK/Cyrillic/Latin letters, digits, combining marks, underscores,
 * and hyphens while stripping invisible BiDi marks and punctuation.
 */
export function slugifyHeadingGfm(text: string): string {
  return text
    .normalize('NFC')
    .toLowerCase()
    .replace(/[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g, '')
    .replace(/[^\p{L}\p{N}\p{M}\s_-]/gu, '')
    .trim()
    .replace(/\s+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 72);
}

function extractLeadingBlockHeading(blocks: BlockNode[]): string | null {
  for (const b of blocks) {
    if (b.type === 'heading') {
      const txt = inlineText(b.children);
      if (txt) return txt;
    }
    if (b.type === 'timeline' && b.title) {
      return b.title;
    }
    if (b.type === 'flowDiagram' && b.title) {
      return b.title;
    }
    break;
  }
  return null;
}

/**
 * Builds a deterministic, hierarchical Table of Contents from a SemanticDocument.
 * Shared across PDF generation, HTML rendering, Markdown rendering, and live Preview
 * so numbering, anchor IDs, and hierarchy stay 100% consistent everywhere.
 */
export function buildDocumentToc(doc: SemanticDocument): DocumentToc {
  const entries: TocEntry[] = [];
  const sectionEntryMap = new Map<string, TocEntry>();
  const blockHeadingEntryMap = new Map<string, TocEntry>();
  const usedIds = new Set<string>();
  const baseCounts = new Map<string, number>();

  const allocateId = (rawTitle: string): string => {
    const base = slugifyHeadingGfm(rawTitle) || 'section';
    const seen = baseCounts.get(base) ?? 0;
    baseCounts.set(base, seen + 1);

    let candidate = seen === 0 ? base : `${base}-${seen}`;
    let extra = seen + 1;
    while (usedIds.has(candidate)) {
      candidate = `${base}-${extra++}`;
    }
    usedIds.add(candidate);
    return candidate;
  };

  let topCounter = 0;
  let subCounter = 0;
  let subSubCounter = 0;

  const pushEntry = (
    title: string,
    level: 2 | 3 | 4,
    sectionId?: string
  ): TocEntry => {
    const cleanTitle = title.replace(/\s+/g, ' ').trim();
    let depth: 0 | 1 | 2;
    let number: string;

    if (level === 2 || topCounter === 0) {
      topCounter += 1;
      subCounter = 0;
      subSubCounter = 0;
      depth = 0;
      number = `${topCounter}`;
      level = 2;
    } else if (level === 3 || subCounter === 0) {
      subCounter += 1;
      subSubCounter = 0;
      depth = 1;
      number = `${topCounter}.${subCounter}`;
      level = 3;
    } else {
      subSubCounter += 1;
      depth = 2;
      number = `${topCounter}.${subCounter}.${subSubCounter}`;
      level = 4;
    }

    const entry: TocEntry = {
      id: allocateId(cleanTitle),
      number,
      title: cleanTitle,
      level,
      depth,
      sectionId,
    };
    entries.push(entry);
    return entry;
  };

  const walkSections = (sections: DocumentSection[], fallbackDepthLevel: 2 | 3 | 4): void => {
    for (const section of sections) {
      const clampedLevel = (Math.max(2, Math.min(4, section.level || fallbackDepthLevel)) as
        | 2
        | 3
        | 4);

      if (section.heading && section.heading.trim()) {
        const entry = pushEntry(section.heading, clampedLevel, section.id);
        sectionEntryMap.set(section.id, entry);
      }

      // Also include explicit H2/H3/H4 heading blocks nested directly inside the section
      section.blocks.forEach((block, blockIdx) => {
        if (block.type !== 'heading') return;
        const text = inlineText(block.children);
        if (!text) return;
        // Skip duplicate if identical to the section's own heading right above it
        if (
          blockIdx === 0 &&
          section.heading &&
          section.heading.trim().toLowerCase() === text.toLowerCase()
        ) {
          return;
        }
        const blockLevel = (Math.max(2, Math.min(4, block.level)) as 2 | 3 | 4);
        const entry = pushEntry(text, blockLevel, section.id);
        blockHeadingEntryMap.set(`${section.id}::block-${blockIdx}`, entry);
      });

      if (section.subsections.length > 0) {
        const childLevel = (Math.min(4, clampedLevel + 1) as 2 | 3 | 4);
        walkSections(section.subsections, childLevel);
      }
    }
  };

  walkSections(doc.sections, 2);

  // Fallback for single-section documents that have no explicit headings yet (e.g. pure prose answer)
  if (entries.length === 0 && doc.sections.length > 0) {
    doc.sections.forEach((section, idx) => {
      const fallbackTitle =
        section.heading?.trim() ||
        extractLeadingBlockHeading(section.blocks) ||
        (doc.sections.length === 1 ? doc.title || 'Overview' : `Section ${idx + 1}`);
      const entry = pushEntry(fallbackTitle, 2, section.id);
      sectionEntryMap.set(section.id, entry);
    });
  }

  let referencesEntry: TocEntry | undefined;
  if (doc.references.length > 0) {
    referencesEntry = pushEntry('References', 2, '__references__');
  }

  return {
    entries,
    sectionEntryMap,
    blockHeadingEntryMap,
    referencesEntry,
  };
}
