/**
 * Context-aware, format-independent image layout planner shared across PDF, HTML,
 * Markdown, and Live Document Preview renderers.
 *
 * Groups contiguous preserved images into balanced 1-, 2-, or 3-column rows based on:
 * - Image count (e.g., 2 -> [2], 3 portrait/square -> [3], 3 landscape -> [2, 1], 4 -> [2, 2])
 * - Aspect ratios and intrinsic/display dimensions (keeps wide banners/screenshots full-width)
 * - Aspect-ratio compatibility between adjacent images (avoids pairing ultra-tall with wide)
 * - Caption length (keeps heavily captioned figures spacious)
 * - Available container width (automatically stacks inside narrow callouts or nested lists)
 * - Equal-height justified geometry with zero cropping or distortion
 */

import type { BlockNode, ImageBlockNode } from '../model/documentModel';

export type GroupedBlockItem =
  | {
      kind: 'block';
      block: BlockNode;
      originalIndex: number;
    }
  | {
      kind: 'imageRun';
      images: ImageBlockNode[];
      startIndex: number;
    };

export interface ImageLayoutInput {
  index: number;
  width: number;
  height: number;
  displayWidth?: number;
  displayHeight?: number;
  caption?: string;
}

export interface PlannedImageCell {
  index: number;
  aspectRatio: number;
  drawWidth: number;
  drawHeight: number;
  /** Flex weight for responsive HTML/Preview rows (proportional to aspect ratio) */
  flexWeight: number;
}

export interface PlannedImageRow {
  columns: 1 | 2 | 3;
  items: PlannedImageCell[];
  rowHeight: number;
  totalWidth: number;
  gap: number;
}

export interface ImageRowPlanOptions {
  /** Available width in target units (e.g. ~495pt in PDF, ~760px in HTML/Preview) */
  availableWidth: number;
  /** Horizontal gap between side-by-side images */
  gap: number;
  /** Minimum available width required to consider a 2-column row */
  minTwoColContainerWidth: number;
  /** Minimum available width required to consider a 3-column row */
  minThreeColContainerWidth: number;
  /** Minimum individual image width in a 2-column row */
  minTwoColItemWidth: number;
  /** Minimum individual image width in a 3-column row */
  minThreeColItemWidth: number;
  /** Maximum height for a single-column image */
  maxSingleHeight: number;
  /** Maximum width for a single-column image */
  maxSingleWidth: number;
  /** Maximum row height for a 2-column row */
  maxTwoColHeight: number;
  /** Maximum row height for a 3-column row */
  maxThreeColHeight: number;
  /** Max scale relative to natural pixel dimensions (prevents upscaling tiny icons) */
  maxNaturalScale: number;
}

export const PDF_IMAGE_LAYOUT_DEFAULTS: Omit<ImageRowPlanOptions, 'availableWidth'> = {
  gap: 10,
  minTwoColContainerWidth: 345,
  minThreeColContainerWidth: 420,
  minTwoColItemWidth: 135,
  minThreeColItemWidth: 118,
  maxSingleHeight: 225,
  maxSingleWidth: 345,
  maxTwoColHeight: 205,
  maxThreeColHeight: 185,
  maxNaturalScale: 0.75,
};

export const WEB_IMAGE_LAYOUT_DEFAULTS: Omit<ImageRowPlanOptions, 'availableWidth'> = {
  gap: 12,
  minTwoColContainerWidth: 460,
  minThreeColContainerWidth: 580,
  minTwoColItemWidth: 190,
  minThreeColItemWidth: 165,
  maxSingleHeight: 390,
  maxSingleWidth: 500,
  maxTwoColHeight: 310,
  maxThreeColHeight: 260,
  maxNaturalScale: 1.0,
};

/**
 * Splits a block array into single blocks and contiguous runs of preserved `ImageBlockNode`s,
 * preserving exact document order and surrounding text association.
 */
export function groupBlocksWithImageRuns(blocks: BlockNode[]): GroupedBlockItem[] {
  const result: GroupedBlockItem[] = [];
  let i = 0;

  while (i < blocks.length) {
    const b = blocks[i];
    if (b.type === 'image' && b.status === 'preserved' && b.relativePath) {
      const startIndex = i;
      const run: ImageBlockNode[] = [b];
      i += 1;
      while (i < blocks.length) {
        const next = blocks[i];
        if (next.type === 'image' && next.status === 'preserved' && next.relativePath) {
          run.push(next);
          i += 1;
        } else {
          break;
        }
      }
      result.push({ kind: 'imageRun', images: run, startIndex });
    } else {
      result.push({ kind: 'block', block: b, originalIndex: i });
      i += 1;
    }
  }

  return result;
}

function getEffectiveAspect(item: ImageLayoutInput): {
  natW: number;
  natH: number;
  ar: number;
} {
  const natW = Math.max(1, item.width || item.displayWidth || 640);
  const natH = Math.max(1, item.height || item.displayHeight || 420);
  const ar = Math.max(0.28, Math.min(4.0, natW / natH));
  return { natW, natH, ar };
}

/**
 * Determines whether a single image should remain full-width (1 column) rather than being
 * placed beside another image.
 */
function mustStaySolo(item: ImageLayoutInput): boolean {
  const { natW, ar } = getEffectiveAspect(item);
  // Ultra-wide panoramas, wide banners, wide code/terminal/table screenshots
  if (ar >= 2.05) return true;
  // Dense high-resolution wide UI screenshots captured at wide display widths
  if (ar >= 1.72 && natW >= 1400 && (item.displayWidth ?? 0) >= 600) return true;
  // Long explanatory captions become cramped in narrow multi-column tracks
  if ((item.caption?.trim().length ?? 0) > 95) return true;
  return false;
}

function areAspectRatiosCompatible(items: ImageLayoutInput[], maxSpread: number): boolean {
  if (items.length <= 1) return true;
  let minAr = Infinity;
  let maxAr = 0;
  for (const it of items) {
    const { ar } = getEffectiveAspect(it);
    if (ar < minAr) minAr = ar;
    if (ar > maxAr) maxAr = ar;
  }
  return maxAr / Math.max(0.01, minAr) <= maxSpread;
}

function buildSingleRow(item: ImageLayoutInput, opts: ImageRowPlanOptions): PlannedImageRow {
  const { natW, natH, ar } = getEffectiveAspect(item);
  const maxW = Math.min(opts.availableWidth * 0.92, opts.maxSingleWidth);
  const maxH = opts.maxSingleHeight;

  let desiredW: number;
  if (item.displayWidth && item.displayWidth >= 24) {
    // Scale proportionally to container units
    const scaleHint = opts.maxNaturalScale < 1 ? 0.66 : 1.0;
    desiredW = item.displayWidth * scaleHint;
  } else if (Math.max(natW, natH) >= 768 && opts.maxNaturalScale < 1) {
    desiredW = natW * 0.36;
  } else {
    desiredW = natW * opts.maxNaturalScale;
  }

  // Ultra-wide panoramas benefit from extra horizontal width so details stay legible
  const effectiveMaxW = ar >= 1.85 ? Math.min(opts.availableWidth * 0.96, opts.availableWidth) : maxW;
  desiredW = Math.min(desiredW, natW * opts.maxNaturalScale, effectiveMaxW);

  let drawW = Math.max(36, desiredW);
  let drawH = drawW / ar;

  if (drawH > maxH) {
    drawH = maxH;
    drawW = drawH * ar;
  }
  if (drawW > effectiveMaxW) {
    drawW = effectiveMaxW;
    drawH = drawW / ar;
  }

  drawW = Math.max(36, drawW);
  drawH = Math.max(24, drawH);

  return {
    columns: 1,
    items: [
      {
        index: item.index,
        aspectRatio: ar,
        drawWidth: drawW,
        drawHeight: drawH,
        flexWeight: ar,
      },
    ],
    rowHeight: drawH,
    totalWidth: drawW,
    gap: 0,
  };
}

function tryBuildMultiColRow(
  items: ImageLayoutInput[],
  columns: 2 | 3,
  opts: ImageRowPlanOptions
): PlannedImageRow | null {
  if (items.length !== columns) return null;

  const minContainer =
    columns === 3 ? opts.minThreeColContainerWidth : opts.minTwoColContainerWidth;
  if (opts.availableWidth < minContainer) return null;

  if (columns === 3) {
    // 3-across is only appropriate for portrait/square images with concise captions
    for (const it of items) {
      const { ar } = getEffectiveAspect(it);
      if (ar > 1.28) return null;
      if ((it.caption?.trim().length ?? 0) > 48) return null;
    }
    if (!areAspectRatiosCompatible(items, 1.85)) return null;
  } else {
    if (!areAspectRatiosCompatible(items, 2.25)) return null;
  }

  const metas = items.map((it) => ({ item: it, ...getEffectiveAspect(it) }));
  const totalGap = opts.gap * (columns - 1);
  const usableWidth = opts.availableWidth - totalGap;
  if (usableWidth <= 0) return null;

  const sumAr = metas.reduce((sum, m) => sum + m.ar, 0);
  const idealFullHeight = usableWidth / sumAr;
  const maxRowH = columns === 3 ? opts.maxThreeColHeight : opts.maxTwoColHeight;

  // Never upscale small images beyond maxNaturalScale of their natural pixel height
  const naturalHeightCap = Math.min(
    ...metas.map((m) => Math.max(48, m.natH * opts.maxNaturalScale))
  );

  const rowH = Math.min(idealFullHeight, maxRowH, naturalHeightCap);
  const minItemW = columns === 3 ? opts.minThreeColItemWidth : opts.minTwoColItemWidth;
  const minItemH = columns === 3 ? 68 : 64;

  // If equal-height fitting makes any image too cramped to read comfortably, reject this grouping
  if (rowH < minItemH) return null;

  const cells: PlannedImageCell[] = [];
  let sumW = 0;
  for (const m of metas) {
    const drawW = rowH * m.ar;
    if (drawW < minItemW && m.natW * opts.maxNaturalScale >= minItemW) {
      return null;
    }
    cells.push({
      index: m.item.index,
      aspectRatio: m.ar,
      drawWidth: drawW,
      drawHeight: rowH,
      flexWeight: m.ar,
    });
    sumW += drawW;
  }

  return {
    columns,
    items: cells,
    rowHeight: rowH,
    totalWidth: sumW + totalGap,
    gap: opts.gap,
  };
}

/**
 * Plans balanced, context-aware rows for a contiguous run of images while strictly
 * preserving original image order.
 */
export function planImageRows(
  items: ImageLayoutInput[],
  opts: ImageRowPlanOptions
): PlannedImageRow[] {
  if (items.length === 0) return [];
  if (items.length === 1) {
    return [buildSingleRow(items[0], opts)];
  }

  const rows: PlannedImageRow[] = [];
  let i = 0;

  while (i < items.length) {
    // Solo-required images always get their own full row
    if (mustStaySolo(items[i])) {
      rows.push(buildSingleRow(items[i], opts));
      i += 1;
      continue;
    }

    // Measure length of contiguous pairable sub-run starting at i
    let end = i + 1;
    while (end < items.length && !mustStaySolo(items[end])) {
      end += 1;
    }
    const subCount = end - i;

    if (subCount === 1) {
      rows.push(buildSingleRow(items[i], opts));
      i += 1;
      continue;
    }

    if (subCount === 2) {
      const row2 = tryBuildMultiColRow([items[i], items[i + 1]], 2, opts);
      if (row2) {
        rows.push(row2);
        i += 2;
      } else {
        rows.push(buildSingleRow(items[i], opts));
        i += 1;
      }
      continue;
    }

    if (subCount === 3) {
      // Try 3-across when all 3 are portrait/square and fit comfortably
      const row3 = tryBuildMultiColRow([items[i], items[i + 1], items[i + 2]], 3, opts);
      if (row3) {
        rows.push(row3);
        i += 3;
        continue;
      }
      // Otherwise prefer [2, 1] when first two pair cleanly
      const firstTwo = tryBuildMultiColRow([items[i], items[i + 1]], 2, opts);
      if (firstTwo) {
        rows.push(firstTwo);
        rows.push(buildSingleRow(items[i + 2], opts));
        i += 3;
        continue;
      }
      // Fallback: check if [1, 2] pairs cleanly (e.g., 1 tall portrait followed by 2 landscapes)
      const lastTwo = tryBuildMultiColRow([items[i + 1], items[i + 2]], 2, opts);
      if (lastTwo) {
        rows.push(buildSingleRow(items[i], opts));
        rows.push(lastTwo);
        i += 3;
        continue;
      }
      rows.push(buildSingleRow(items[i], opts));
      i += 1;
      continue;
    }

    if (subCount === 4) {
      const pairA = tryBuildMultiColRow([items[i], items[i + 1]], 2, opts);
      const pairB = tryBuildMultiColRow([items[i + 2], items[i + 3]], 2, opts);
      if (pairA && pairB) {
        rows.push(pairA, pairB);
        i += 4;
        continue;
      }
    }

    // For 5+ consecutive images: prefer 3-across when portrait/square (e.g. 5 -> [3, 2], 6 -> [3, 3])
    if (subCount >= 5) {
      const row3 = tryBuildMultiColRow([items[i], items[i + 1], items[i + 2]], 3, opts);
      if (row3) {
        rows.push(row3);
        i += 3;
        continue;
      }
    }

    // Default step: pair next 2 images side-by-side if compatible
    const pair = tryBuildMultiColRow([items[i], items[i + 1]], 2, opts);
    if (pair) {
      rows.push(pair);
      i += 2;
    } else {
      rows.push(buildSingleRow(items[i], opts));
      i += 1;
    }
  }

  return rows;
}
