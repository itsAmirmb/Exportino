import { jsPDF } from 'jspdf';
import type {
  BadgeTone,
  BlockNode,
  DocumentSection,
  ExtractionProgressEvent,
  InlineNode,
  SemanticDocument,
  SourceLinkRef,
  TableAlignment,
  TableBlockNode,
  TableCellNode,
  TimelineBlockNode,
} from '../model/documentModel';
import { isSafeHttpUrl } from '../navigation/sourceLinks';
import type { AssetManager, StoredAsset } from '../packaging/assetManager';
import {
  detectDocumentDirection,
  detectTextDirection,
  NON_LATIN_SCRIPT_RE,
  prepareCanvasBidiLine,
  type TextDirection,
} from './bidiUtils';
import type { DocumentRenderer, RenderOptions, RenderedOutput } from './rendererInterface';
import { buildDocumentToc, type DocumentToc, type TocEntry } from './tocBuilder';

// A4 geometry in PostScript points (72 pt = 1 inch)
const PAGE_WIDTH = 595.28;
const PAGE_HEIGHT = 841.89;
const MARGIN_X = 50;
const MARGIN_TOP = 56;
const MARGIN_BOTTOM = 52;
const CONTENT_WIDTH = PAGE_WIDTH - MARGIN_X * 2;
const MAX_Y = PAGE_HEIGHT - MARGIN_BOTTOM;

// Fixed width reserved on the right side of every TOC row so deferred page-number stamping
// never alters title wrapping or page breaks (accommodates up to 4-digit page numbers cleanly).
const TOC_PAGE_NUM_COLUMN_WIDTH = 28;

// Browser PNGs larger than these thresholds are transcoded onto a white canvas as crisp JPEG
// so jsPDF embeds them via fast raw DCT passthrough instead of pure-JS PNG decode + re-deflate.
const LARGE_PNG_BYTE_THRESHOLD = 180 * 1024;
const LARGE_PNG_DIM_THRESHOLD = 1200;
const MAX_RASTER_DIM_PX = 1400;
const ASSET_PREP_CONCURRENCY = 5;

type Rgb = [number, number, number];
type FontFamily = 'helvetica' | 'courier';
type FontStyle = 'normal' | 'bold' | 'italic' | 'bolditalic';

const COLORS = {
  ink: [15, 23, 42] as Rgb,
  body: [30, 41, 59] as Rgb,
  muted: [100, 116, 139] as Rgb,
  subtleText: [148, 163, 184] as Rgb,
  accent: [15, 118, 110] as Rgb,
  accentSoft: [240, 253, 250] as Rgb,
  border: [226, 232, 240] as Rgb,
  borderStrong: [203, 213, 225] as Rgb,
  surface: [248, 250, 252] as Rgb,
  codeBg: [15, 23, 42] as Rgb,
  codeHeaderBg: [30, 41, 59] as Rgb,
  codeInk: [248, 250, 252] as Rgb,
  codeInlineBg: [241, 245, 249] as Rgb,
  white: [255, 255, 255] as Rgb,
};

const CALLOUT_STYLES: Record<string, { border: Rgb; accent: Rgb; bg: Rgb }> = {
  warning: { border: [253, 230, 138], accent: [217, 119, 6], bg: [255, 251, 235] },
  tip: { border: [167, 243, 208], accent: [5, 150, 105], bg: [236, 253, 245] },
  info: { border: [186, 230, 253], accent: [2, 132, 199], bg: [240, 249, 255] },
  note: { border: [203, 213, 225], accent: [15, 118, 110], bg: [248, 250, 252] },
  summary: { border: [203, 213, 225], accent: [15, 118, 110], bg: [248, 250, 252] },
};

const BADGE_STYLES: Record<BadgeTone, { bg: Rgb; border: Rgb; ink: Rgb }> = {
  success: { bg: [236, 253, 245], border: [167, 243, 208], ink: [4, 120, 87] },
  info: { bg: [240, 249, 255], border: [186, 230, 253], ink: [3, 105, 161] },
  warning: { bg: [255, 251, 235], border: [253, 230, 138], ink: [180, 83, 9] },
  danger: { bg: [254, 242, 242], border: [254, 202, 202], ink: [185, 28, 28] },
  neutral: { bg: [241, 245, 249], border: [203, 213, 225], ink: [51, 65, 85] },
};

export interface CanvasLinkHitbox {
  xPt: number;
  yPt: number;
  wPt: number;
  hPt: number;
  url: string;
}

export interface PreparedPdfImage {
  dataUrl: string;
  format: 'PNG' | 'JPEG';
  width: number;
  height: number;
  links?: CanvasLinkHitbox[];
}

export interface PdfGenerationOptions extends RenderOptions {
  onProgress?: (event: ExtractionProgressEvent) => void;
}

export interface PdfGenerationResult {
  bytes: Uint8Array;
  blob: Blob;
  pageCount: number;
  tocEntries: TocEntry[];
  summaryText: string;
}

interface InlineSegment {
  text: string;
  bold?: boolean;
  italic?: boolean;
  code?: boolean;
  href?: string;
  badgeTone?: BadgeTone;
  lineBreak?: boolean;
}

interface PendingTocRow {
  entry: TocEntry;
  tocPage: number;
  rowTopY: number;
  baselineY: number;
  indent: number;
  titleX: number;
  renderedTitleWidth: number;
  fontSize: number;
  rowHeight: number;
  isTop: boolean;
}

interface MediaLayoutOptions {
  kind: 'image' | 'diagram' | 'chart';
  displayWidth?: number;
  displayHeight?: number;
  align?: 'left' | 'right' | 'center';
}

// Fast-path check for pure printable ASCII (covers the majority of English text in O(1))
// eslint-disable-next-line no-control-regex
const PURE_ASCII_RE = /^[\x09\x0A\x20-\x7E]*$/;

const SYMBOL_REPLACEMENTS: Record<string, string> = {
  '\u2192': '->',
  '\u2190': '<-',
  '\u2194': '<->',
  '\u21D2': '=>',
  '\u21D0': '<=',
  '\u21D4': '<=>',
  '\u2191': '^',
  '\u2193': 'v',
  '\u2197': '^',
  '\u27A1': '->',
  '\u2B05': '<-',
  '\u2B06': '^',
  '\u2B07': 'v',
  '\u2264': '<=',
  '\u2265': '>=',
  '\u2260': '!=',
  '\u2248': '~=',
  '\u221E': 'inf',
  '\u2211': 'Sum',
  '\u220F': 'Prod',
  '\u222B': 'Integral',
  '\u221A': 'sqrt',
  '\u2208': 'in',
  '\u2209': 'not in',
  '\u2282': 'subset',
  '\u2286': 'subseteq',
  '\u2229': 'cap',
  '\u222A': 'cup',
  '\u2705': '[OK]',
  '\u274C': '[X]',
  '\u274E': '[X]',
  '\u26A0': '[!]',
  '\u2139': '[i]',
  '\u2B50': '*',
  '\u2713': '[v]',
  '\u2714': '[v]',
  '\u2715': '[x]',
  '\u2716': '[x]',
  '\u2717': '[x]',
  '\u2718': '[x]',
  '\u2795': '+',
  '\u2796': '-',
  '\u2757': '[!]',
  '\u2753': '[?]',
  '\u26A1': '[!]',
  '\u{1F7E2}': '[Green]',
  '\u{1F534}': '[Red]',
  '\u{1F7E1}': '[Yellow]',
  '\u{1F7E0}': '[Orange]',
  '\u{1F535}': '[Blue]',
  '\u26AA': '[White]',
  '\u26AB': '[Black]',
  '\u{1F517}': '[link]',
  '\u{1F4C4}': '[doc]',
  '\u{1F525}': '[*]',
  '\u{1F44D}': '[+]',
  '\u{1F44E}': '[-]',
  '\u{1F31F}': '*',
  '\u{1F4A1}': '[i]',
  '\u{1F4CC}': '[*]',
  '\u{1F680}': '[>]',
  '\u2022': '-',
  '\u25CF': '*',
  '\u25CB': 'o',
  '\u25AA': '-',
  '\u25AB': '-',
  '\u25B8': '>',
  '\u25B6': '>',
  '\u{1F539}': '-',
  '\u{1F538}': '-',
  '\u2010': '-',
  '\u2011': '-',
  '\u2012': '-',
  '\u2013': '-',
  '\u2014': '--',
  '\u2018': "'",
  '\u2019': "'",
  '\u201C': '"',
  '\u201D': '"',
  '\u2026': '...',
  '\u00A0': ' ',
  '\u200B': '',
  '\u200C': '',
  '\u200D': '',
  '\u200E': '',
  '\u200F': '',
  '\u2066': '',
  '\u2067': '',
  '\u2068': '',
  '\u2069': '',
  '\uFE0E': '',
  '\uFE0F': '',
  '\uFEFF': '',
};

/**
 * Validates and trims link URLs supported in PDF annotations (`http:`, `https:`, `mailto:`).
 */
function sanitizePdfLinkUrl(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (isSafeHttpUrl(trimmed)) return trimmed;
  if (/^mailto:[^\s]+$/i.test(trimmed)) return trimmed;
  return undefined;
}

/**
 * Normalizes text safely for standard PDF Type1 fonts (WinAnsi encoding)
 * so symbols and emojis never turn into broken glyphs or silently empty cells.
 */
function sanitizePdfText(raw: string): string {
  if (!raw || PURE_ASCII_RE.test(raw)) return raw;

  let out = '';
  for (const ch of raw) {
    const mapped = SYMBOL_REPLACEMENTS[ch];
    if (mapped !== undefined) {
      out += mapped;
      continue;
    }
    const cp = ch.codePointAt(0) ?? 0;
    if (cp === 9 || cp === 10 || (cp >= 32 && cp <= 126) || (cp >= 160 && cp <= 255)) {
      out += ch;
    } else if (cp >= 0x1f000 || (cp >= 0x2600 && cp <= 0x27bf)) {
      continue;
    } else {
      out += ' ';
    }
  }
  return out.replace(/[ \t]{2,}/g, ' ');
}

function needsCanvasTextFallback(text: string): boolean {
  return typeof document !== 'undefined' && NON_LATIN_SCRIPT_RE.test(text);
}

// Reused module-level scratch canvas so genuine non-Latin documents avoid allocating
// hundreds of temporary <canvas> DOM elements and triggering GC pauses.
let sharedTextCanvas: HTMLCanvasElement | null = null;

function getSharedTextCanvas(): HTMLCanvasElement | null {
  if (typeof document === 'undefined') return null;
  if (!sharedTextCanvas) {
    sharedTextCanvas = document.createElement('canvas');
  }
  return sharedTextCanvas;
}

interface WrappedCanvasLine {
  text: string;
  urls: Array<{ url: string; label: string }>;
}

/**
 * Renders genuine non-Latin text (Persian/Arabic/Hebrew/CJK/Cyrillic/Greek/Thai/Devanagari)
 * into one or more page-sized crisp 192 DPI JPEG slices for instant jsPDF DCT passthrough,
 * with full UAX #9 BiDi RTL isolation and optional clickable link hitbox tracking.
 */
function renderUnicodeBlockToImages(
  text: string,
  maxWidthPt: number,
  options: {
    fontSizePt: number;
    fontWeight?: 'normal' | 'bold';
    colorCss?: string;
    bgColorCss?: string;
    lineHeight?: number;
    maxSliceHeightPt?: number;
    direction?: TextDirection;
    align?: 'left' | 'center' | 'right';
    links?: Array<{ text: string; url: string }>;
  }
): PreparedPdfImage[] {
  const canvas = getSharedTextCanvas();
  if (!canvas) return [];
  const ctx = canvas.getContext('2d');
  if (!ctx) return [];

  // 2x scale = 192 DPI (crisp print quality, 2.25x fewer pixels than 3x)
  const scale = 2;
  const pxPerPt = 96 / 72;
  const maxWidthPx = Math.max(40, Math.round(maxWidthPt * pxPerPt));
  const fontSizePx = options.fontSizePt * pxPerPt;
  const lineHeightPx = fontSizePx * (options.lineHeight ?? 1.45);
  const weight = options.fontWeight === 'bold' ? '700' : '400';
  const fontSpec = `${weight} ${fontSizePx}px system-ui, -apple-system, "Vazirmatn", "Segoe UI", Tahoma, Arial, sans-serif`;

  ctx.font = fontSpec;
  const direction: TextDirection = options.direction ?? detectTextDirection(text);
  const effectiveAlign: 'left' | 'center' | 'right' =
    options.align ?? (direction === 'rtl' ? 'right' : 'left');

  const paragraphs = text.split('\n');
  const wrappedLines: WrappedCanvasLine[] = [];
  const linkHints = (options.links ?? []).filter((l) => Boolean(l.url && l.text.trim()));

  const matchLinksForLine = (lineText: string): Array<{ url: string; label: string }> => {
    if (linkHints.length === 0 || !lineText.trim()) return [];
    const matched: Array<{ url: string; label: string }> = [];
    const seen = new Set<string>();
    for (const hint of linkHints) {
      if (seen.has(hint.url)) continue;
      const cleanLabel = hint.text.trim();
      if (!cleanLabel) continue;
      // Match full link label or first significant token if wrapped across lines
      const firstToken = cleanLabel.split(/\s+/)[0] ?? '';
      if (
        lineText.includes(cleanLabel) ||
        (firstToken.length >= 3 && lineText.includes(firstToken))
      ) {
        seen.add(hint.url);
        matched.push({ url: hint.url, label: cleanLabel });
      }
    }
    return matched;
  };

  for (const para of paragraphs) {
    const words = para.split(/\s+/).filter(Boolean);
    if (words.length === 0) {
      wrappedLines.push({ text: '', urls: [] });
      continue;
    }

    const pushLine = (lineStr: string) => {
      wrappedLines.push({
        text: lineStr,
        urls: matchLinksForLine(lineStr),
      });
    };

    let current = words[0];
    // Handle single ultra-long token (e.g. URL inside narrow table cell)
    if (ctx.measureText(current).width > maxWidthPx - 4) {
      let piece = '';
      for (const ch of current) {
        if (piece && ctx.measureText(piece + ch).width > maxWidthPx - 4) {
          pushLine(piece);
          piece = ch;
        } else {
          piece += ch;
        }
      }
      current = piece;
    }

    for (let i = 1; i < words.length; i++) {
      const candidate = `${current} ${words[i]}`;
      if (ctx.measureText(candidate).width <= maxWidthPx - 4) {
        current = candidate;
      } else {
        pushLine(current);
        current = words[i];
        if (ctx.measureText(current).width > maxWidthPx - 4) {
          let piece = '';
          for (const ch of current) {
            if (piece && ctx.measureText(piece + ch).width > maxWidthPx - 4) {
              pushLine(piece);
              piece = ch;
            } else {
              piece += ch;
            }
          }
          current = piece;
        }
      }
    }
    pushLine(current);
  }

  // Fallback: if links existed on this block/cell but none matched substring tokens,
  // attach the first link to the first non-empty line so no link destination is ever lost.
  if (linkHints.length > 0 && wrappedLines.every((l) => l.urls.length === 0)) {
    const firstNonEmpty = wrappedLines.find((l) => l.text.trim().length > 0);
    if (firstNonEmpty) {
      firstNonEmpty.urls.push({ url: linkHints[0].url, label: linkHints[0].text });
    }
  }

  const maxSlicePt = options.maxSliceHeightPt ?? MAX_Y - MARGIN_TOP - 16;
  const maxLinesPerSlice = Math.max(1, Math.floor((maxSlicePt * pxPerPt - 4) / lineHeightPx));
  const slices: PreparedPdfImage[] = [];
  const bgCss = options.bgColorCss ?? '#ffffff';

  for (let start = 0; start < wrappedLines.length; start += maxLinesPerSlice) {
    const chunk = wrappedLines.slice(start, start + maxLinesPerSlice);
    const totalHeightPx = Math.max(lineHeightPx, chunk.length * lineHeightPx + 4);
    canvas.width = Math.ceil(maxWidthPx * scale);
    canvas.height = Math.ceil(totalHeightPx * scale);

    const drawCtx = canvas.getContext('2d');
    if (!drawCtx) break;
    drawCtx.setTransform(scale, 0, 0, scale, 0, 0);
    drawCtx.fillStyle = bgCss;
    drawCtx.fillRect(0, 0, maxWidthPx, totalHeightPx);
    drawCtx.font = fontSpec;
    drawCtx.textBaseline = 'top';
    drawCtx.direction = direction;
    drawCtx.textAlign = effectiveAlign;

    const anchorX =
      effectiveAlign === 'right'
        ? maxWidthPx - 2
        : effectiveAlign === 'center'
          ? maxWidthPx / 2
          : 1;

    const sliceLinks: CanvasLinkHitbox[] = [];
    const baseColor = options.colorCss ?? '#1e293b';

    for (let idx = 0; idx < chunk.length; idx++) {
      const lineObj = chunk[idx];
      const drawnText = prepareCanvasBidiLine(lineObj.text, direction);
      const isEntireLineSingleLink =
        lineObj.urls.length === 1 &&
        lineObj.text.trim() === lineObj.urls[0].label.trim();

      drawCtx.fillStyle = isEntireLineSingleLink ? '#0f766e' : baseColor;
      const lineY = idx * lineHeightPx + 1;
      drawCtx.fillText(drawnText, anchorX, lineY);

      if (isEntireLineSingleLink) {
        const measuredW = Math.min(maxWidthPx - 4, drawCtx.measureText(drawnText).width);
        const startX =
          effectiveAlign === 'right'
            ? anchorX - measuredW
            : effectiveAlign === 'center'
              ? anchorX - measuredW / 2
              : anchorX;
        drawCtx.strokeStyle = '#0f766e';
        drawCtx.lineWidth = 0.75;
        drawCtx.beginPath();
        drawCtx.moveTo(startX, lineY + fontSizePx + 1);
        drawCtx.lineTo(startX + measuredW, lineY + fontSizePx + 1);
        drawCtx.stroke();
      }

      if (lineObj.urls.length > 0) {
        const measuredLineW = Math.min(maxWidthPx - 2, Math.max(24, drawCtx.measureText(drawnText).width));
        const lineStartX =
          effectiveAlign === 'right'
            ? Math.max(0, anchorX - measuredLineW)
            : effectiveAlign === 'center'
              ? Math.max(0, anchorX - measuredLineW / 2)
              : anchorX;
        const segmentW = measuredLineW / lineObj.urls.length;
        for (let uIdx = 0; uIdx < lineObj.urls.length; uIdx++) {
          sliceLinks.push({
            xPt: (lineStartX + uIdx * segmentW) / pxPerPt,
            yPt: lineY / pxPerPt,
            wPt: segmentW / pxPerPt,
            hPt: lineHeightPx / pxPerPt,
            url: lineObj.urls[uIdx].url,
          });
        }
      }
    }

    try {
      // JPEG 0.92 allows jsPDF raw DCT passthrough (<1ms) instead of pure-JS PNG inflate/deflate
      slices.push({
        dataUrl: canvas.toDataURL('image/jpeg', 0.92),
        format: 'JPEG',
        width: maxWidthPt,
        height: totalHeightPx / pxPerPt,
        links: sliceLinks.length > 0 ? sliceLinks : undefined,
      });
    } catch {
      break;
    }
  }

  return slices;
}

function uint8ArrayToBase64Local(bytes: Uint8Array): string {
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const chunk = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...chunk);
  }
  if (typeof btoa === 'function') {
    return btoa(binary);
  }
  return Buffer.from(bytes).toString('base64');
}

function readPngDimensions(bytes: Uint8Array): { width: number; height: number } | null {
  if (bytes.length < 24) return null;
  if (bytes[0] !== 0x89 || bytes[1] !== 0x50 || bytes[2] !== 0x4e || bytes[3] !== 0x47) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const width = view.getUint32(16, false);
  const height = view.getUint32(20, false);
  return width > 0 && height > 0 ? { width, height } : null;
}

function readJpegDimensions(bytes: Uint8Array): { width: number; height: number } | null {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
  let offset = 2;
  while (offset + 8 < bytes.length) {
    if (bytes[offset] !== 0xff) {
      offset += 1;
      continue;
    }
    const marker = bytes[offset + 1];
    if (marker === 0xd9 || marker === 0xda) break;
    const length = (bytes[offset + 2] << 8) | bytes[offset + 3];
    if (
      (marker >= 0xc0 && marker <= 0xc3) ||
      (marker >= 0xc5 && marker <= 0xc7) ||
      (marker >= 0xc9 && marker <= 0xcb) ||
      (marker >= 0xcd && marker <= 0xcf)
    ) {
      const height = (bytes[offset + 5] << 8) | bytes[offset + 6];
      const width = (bytes[offset + 7] << 8) | bytes[offset + 8];
      return width > 0 && height > 0 ? { width, height } : null;
    }
    if (length < 2) break;
    offset += 2 + length;
  }
  return null;
}

/**
 * Rasterizes SVGs, WebPs, GIFs, or oversized PNGs onto a white background as a crisp JPEG (0.92),
 * capped at MAX_RASTER_DIM_PX so jsPDF embeds it via fast raw DCT passthrough with zero PNG re-encoding.
 */
async function rasterizeImageBlobToJpeg(
  bytes: Uint8Array,
  mimeType: string
): Promise<PreparedPdfImage | null> {
  if (typeof document === 'undefined' || typeof Image === 'undefined') return null;

  let srcUrl: string;
  let revoke = false;
  if (mimeType.includes('svg')) {
    const svgText = new TextDecoder().decode(bytes);
    const normalizedSvg = svgText.includes('xmlns=')
      ? svgText
      : svgText.replace('<svg', '<svg xmlns="http://www.w3.org/2000/svg"');
    srcUrl = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(normalizedSvg)}`;
  } else {
    const copy = new Uint8Array(bytes);
    srcUrl = URL.createObjectURL(new Blob([copy], { type: mimeType }));
    revoke = true;
  }

  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('Image load failed'));
      el.src = srcUrl;
    });

    const natW = img.naturalWidth || img.width || 640;
    const natH = img.naturalHeight || img.height || 360;
    const maxEdge = Math.max(natW, natH);
    const scale = mimeType.includes('svg')
      ? Math.min(2, MAX_RASTER_DIM_PX / maxEdge)
      : Math.min(1, MAX_RASTER_DIM_PX / maxEdge);

    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(natW * scale));
    canvas.height = Math.max(1, Math.round(natH * scale));
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);

    return {
      dataUrl: canvas.toDataURL('image/jpeg', 0.92),
      format: 'JPEG',
      width: natW,
      height: natH,
    };
  } catch {
    return null;
  } finally {
    if (revoke) {
      URL.revokeObjectURL(srcUrl);
    }
  }
}

async function prepareSingleAsset(stored: StoredAsset): Promise<[string, PreparedPdfImage] | null> {
  const mime = stored.metadata.mimeType.toLowerCase();
  const rel = stored.metadata.relativePath;

  if (mime === 'image/jpeg' || mime === 'image/jpg') {
    const dims = readJpegDimensions(stored.bytes) ?? { width: 640, height: 360 };
    const b64 = uint8ArrayToBase64Local(stored.bytes);
    return [
      rel,
      {
        dataUrl: `data:image/jpeg;base64,${b64}`,
        format: 'JPEG',
        width: dims.width,
        height: dims.height,
      },
    ];
  }

  if (mime === 'image/png') {
    const dims = readPngDimensions(stored.bytes) ?? { width: 640, height: 360 };
    const isLargePng =
      stored.bytes.byteLength > LARGE_PNG_BYTE_THRESHOLD ||
      Math.max(dims.width, dims.height) > LARGE_PNG_DIM_THRESHOLD;

    if (isLargePng && typeof document !== 'undefined') {
      const transcoded = await rasterizeImageBlobToJpeg(stored.bytes, mime);
      if (transcoded) {
        return [rel, transcoded];
      }
    }

    const b64 = uint8ArrayToBase64Local(stored.bytes);
    return [
      rel,
      {
        dataUrl: `data:image/png;base64,${b64}`,
        format: 'PNG',
        width: dims.width,
        height: dims.height,
      },
    ];
  }

  if (mime.includes('svg') || mime.includes('webp') || mime.includes('gif')) {
    const rasterized = await rasterizeImageBlobToJpeg(stored.bytes, mime);
    if (rasterized) {
      return [rel, rasterized];
    }
  }

  return null;
}

export async function preparePdfImagesFromAssets(
  assets: StoredAsset[]
): Promise<Map<string, PreparedPdfImage>> {
  const map = new Map<string, PreparedPdfImage>();
  if (assets.length === 0) return map;

  let nextIdx = 0;
  const workerCount = Math.min(ASSET_PREP_CONCURRENCY, assets.length);
  const workers = Array.from({ length: workerCount }, async () => {
    while (nextIdx < assets.length) {
      const current = assets[nextIdx++];
      const prepared = await prepareSingleAsset(current);
      if (prepared) {
        map.set(prepared[0], prepared[1]);
      }
    }
  });
  await Promise.all(workers);
  return map;
}

function flattenInlines(
  nodes: InlineNode[],
  style: { bold?: boolean; italic?: boolean; href?: string } = {},
  refUrlMap?: Map<string, string>
): InlineSegment[] {
  const out: InlineSegment[] = [];
  for (const node of nodes) {
    switch (node.type) {
      case 'text':
        if (node.value) out.push({ text: node.value, ...style });
        break;
      case 'strong':
        out.push(...flattenInlines(node.children, { ...style, bold: true }, refUrlMap));
        break;
      case 'emphasis':
        out.push(...flattenInlines(node.children, { ...style, italic: true }, refUrlMap));
        break;
      case 'underline':
      case 'strikethrough':
        out.push(...flattenInlines(node.children, style, refUrlMap));
        break;
      case 'inlineCode':
        out.push({ text: node.value, code: true, href: style.href });
        break;
      case 'inlineMath':
        out.push({ text: node.latex, italic: true, code: true, href: style.href });
        break;
      case 'badge':
        out.push({ text: node.text, badgeTone: node.tone, href: style.href });
        break;
      case 'link': {
        const href = sanitizePdfLinkUrl(node.url);
        const childSegs = flattenInlines(
          node.children,
          { ...style, href },
          refUrlMap
        );
        const hasVisible = childSegs.some((s) => !s.lineBreak && s.text.trim().length > 0);
        if (hasVisible) {
          out.push(...childSegs);
        } else {
          const fallbackLabel = node.title?.trim() || node.url?.trim() || '';
          if (fallbackLabel) {
            out.push({ text: fallbackLabel, ...style, href });
          }
        }
        break;
      }
      case 'footnoteRef': {
        const refHref = sanitizePdfLinkUrl(refUrlMap?.get(node.id));
        out.push({ text: `[${node.label || node.id}]`, italic: true, href: refHref ?? style.href });
        break;
      }
      case 'lineBreak':
        out.push({ text: '', lineBreak: true });
        break;
    }
  }
  return out;
}

function inlinesToPlainText(nodes: InlineNode[], refUrlMap?: Map<string, string>): string {
  return flattenInlines(nodes, {}, refUrlMap)
    .map((s) => (s.lineBreak ? '\n' : s.text))
    .join('')
    .replace(/[ \t]+/g, ' ')
    .trim();
}

function extractBlockPlainText(blocks: BlockNode[]): string {
  const parts: string[] = [];
  for (const b of blocks) {
    if (b.type === 'paragraph' || b.type === 'heading') {
      parts.push(inlinesToPlainText(b.children));
    } else if (b.type === 'blockquote' || b.type === 'callout') {
      if (b.type === 'callout' && b.title) parts.push(b.title);
      parts.push(extractBlockPlainText(b.children));
    } else if (b.type === 'list') {
      for (const item of b.items) {
        parts.push(extractBlockPlainText(item.blocks));
      }
    }
  }
  return parts.filter(Boolean).join(' ');
}

function collectDocumentTextSamples(doc: SemanticDocument): string[] {
  const samples: string[] = [];
  if (doc.title) samples.push(doc.title);
  const walk = (sections: DocumentSection[]) => {
    for (const s of sections) {
      if (s.heading) samples.push(s.heading);
      for (const b of s.blocks) {
        if (b.type === 'paragraph' || b.type === 'heading') {
          const txt = inlinesToPlainText(b.children);
          if (txt) samples.push(txt);
        }
        if (samples.length >= 24) return;
      }
      if (s.subsections.length > 0) walk(s.subsections);
      if (samples.length >= 24) return;
    }
  };
  walk(doc.sections);
  return samples;
}

function collectSegmentLinkHints(segments: InlineSegment[]): Array<{ text: string; url: string }> {
  const hints: Array<{ text: string; url: string }> = [];
  let currentUrl: string | undefined;
  let currentText = '';

  const flush = () => {
    if (currentUrl && currentText.trim()) {
      hints.push({ url: currentUrl, text: currentText.trim() });
    }
    currentUrl = undefined;
    currentText = '';
  };

  for (const seg of segments) {
    if (seg.lineBreak) {
      flush();
      continue;
    }
    if (seg.href) {
      if (seg.href === currentUrl) {
        currentText += seg.text;
      } else {
        flush();
        currentUrl = seg.href;
        currentText = seg.text;
      }
    } else {
      flush();
    }
  }
  flush();
  return hints;
}

/**
 * Computes proportional ChatGPT-like PDF dimensions for embedded images, diagrams, and charts
 * so regular photos/screenshots stay compact alongside text while diagrams remain legible.
 */
export function computePdfMediaDimensions(
  prepared: { width: number; height: number },
  availableWidth: number,
  opts: MediaLayoutOptions
): { drawW: number; drawH: number } {
  const natW = Math.max(1, prepared.width);
  const natH = Math.max(1, prepared.height);
  const aspect = natW / natH;

  const isDiagramOrChart = opts.kind === 'diagram' || opts.kind === 'chart';
  const maxW = isDiagramOrChart
    ? Math.min(availableWidth * 0.92, 445)
    : Math.min(availableWidth * 0.72, 330);
  const maxH = isDiagramOrChart ? 255 : 215;

  let desiredW: number;
  if (opts.displayWidth && opts.displayWidth >= 24) {
    // Convert live CSS pixels (~96dpi) to compact PDF points
    desiredW = opts.displayWidth * 0.66;
  } else if (!isDiagramOrChart && Math.max(natW, natH) >= 768) {
    // High-res 2x retina screenshot or 1024x1024 generated image
    desiredW = natW * 0.36;
  } else {
    desiredW = natW * (isDiagramOrChart ? 0.72 : 0.66);
  }

  // Never upscale beyond ~75% of natural pixel size
  desiredW = Math.min(desiredW, natW * 0.75, maxW);
  let drawW = Math.max(36, desiredW);
  let drawH = drawW / aspect;

  if (drawH > maxH) {
    drawH = maxH;
    drawW = drawH * aspect;
  }
  if (drawW > maxW) {
    drawW = maxW;
    drawH = drawW / aspect;
  }

  return {
    drawW: Math.max(36, drawW),
    drawH: Math.max(24, drawH),
  };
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
      if (s.subsections.length > 0) walk(s.subsections);
    }
  };
  walk(sections);
  return keys.size;
}

function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function nowMs(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

class PdfLayoutContext {
  public pdf: jsPDF;
  public y = MARGIN_TOP;
  public readonly tocPositions = new Map<string, { pageNumber: number; y: number }>();

  private readonly pendingTocRows: PendingTocRow[] = [];
  private readonly refUrlMap = new Map<string, string>();
  private readonly docDirection: TextDirection;
  private activeFontFamily: FontFamily | null = null;
  private activeFontStyle: FontStyle | null = null;
  private activeFontSize = -1;
  private activeTextColorKey = '';

  constructor(
    private readonly doc: SemanticDocument,
    private readonly toc: DocumentToc,
    private readonly images: Map<string, PreparedPdfImage>,
    private readonly includeSourceLinks: boolean,
    private readonly includeToc: boolean,
    private readonly isMultiConv: boolean
  ) {
    for (const ref of doc.references) {
      if (ref.id && ref.url) {
        this.refUrlMap.set(ref.id, ref.url);
      }
    }
    this.docDirection = detectDocumentDirection(collectDocumentTextSamples(doc));

    this.pdf = new jsPDF({
      orientation: 'portrait',
      unit: 'pt',
      format: 'a4',
      compress: true,
    });
    this.pdf.setProperties({
      title: sanitizePdfText(doc.title || 'Exported Document') || 'Exported Document',
      subject: 'Exported structured document',
      creator: 'Exportino',
    });
  }

  public getCurrentPage(): number {
    return this.pdf.getNumberOfPages();
  }

  private resetTextStateCache(): void {
    this.activeFontFamily = null;
    this.activeFontStyle = null;
    this.activeFontSize = -1;
    this.activeTextColorKey = '';
  }

  private setPage(pageNumber: number): void {
    this.pdf.setPage(pageNumber);
    this.resetTextStateCache();
  }

  public ensureSpace(neededPt: number): void {
    if (this.y + neededPt > MAX_Y && this.y > MARGIN_TOP + 2) {
      this.addPage();
    }
  }

  public addPage(): void {
    this.pdf.addPage('a4', 'portrait');
    this.y = MARGIN_TOP;
    this.resetTextStateCache();
  }

  private setFontStyle(style: FontStyle, family: FontFamily = 'helvetica'): void {
    if (this.activeFontFamily !== family || this.activeFontStyle !== style) {
      this.pdf.setFont(family, style);
      this.activeFontFamily = family;
      this.activeFontStyle = style;
    }
  }

  private setFontSizeCached(size: number): void {
    if (this.activeFontSize !== size) {
      this.pdf.setFontSize(size);
      this.activeFontSize = size;
    }
  }

  private setTextColorCached(rgb: Rgb): void {
    const key = `${rgb[0]},${rgb[1]},${rgb[2]}`;
    if (this.activeTextColorKey !== key) {
      this.pdf.setTextColor(rgb[0], rgb[1], rgb[2]);
      this.activeTextColorKey = key;
    }
  }

  private applyTextStyle(family: FontFamily, style: FontStyle, size: number, color?: Rgb): void {
    this.setFontStyle(style, family);
    this.setFontSizeCached(size);
    if (color) {
      this.setTextColorCached(color);
    }
  }

  /**
   * Renders a plain string block using canvas fallback whenever it contains non-Latin script
   * (Persian, Arabic, Hebrew, CJK, Cyrillic, etc.) and fast vector PDF text otherwise.
   */
  private renderPlainOrUnicodeText(
    text: string,
    x: number,
    width: number,
    opts: {
      fontSize: number;
      lineHeight: number;
      bold?: boolean;
      italic?: boolean;
      color: Rgb;
      colorCss: string;
      align?: 'left' | 'center' | 'right';
      bgColorCss?: string;
    }
  ): void {
    const trimmed = text.trim();
    if (!trimmed) return;

    const dir = detectTextDirection(trimmed);
    const align = opts.align ?? (dir === 'rtl' ? 'right' : 'left');

    if (needsCanvasTextFallback(trimmed)) {
      const slices = renderUnicodeBlockToImages(trimmed, width, {
        fontSizePt: opts.fontSize,
        fontWeight: opts.bold ? 'bold' : 'normal',
        colorCss: opts.colorCss,
        bgColorCss: opts.bgColorCss,
        lineHeight: opts.lineHeight / opts.fontSize,
        direction: dir,
        align,
      });
      if (slices.length > 0) {
        for (const img of slices) {
          this.ensureSpace(Math.min(img.height + 4, MAX_Y - MARGIN_TOP));
          this.pdf.addImage(
            img.dataUrl,
            img.format,
            x,
            this.y,
            img.width,
            img.height,
            undefined,
            'FAST'
          );
          this.y += img.height + 2;
        }
        return;
      }
    }

    const sanitized = sanitizePdfText(trimmed);
    if (!sanitized) return;
    const style: FontStyle =
      opts.bold && opts.italic
        ? 'bolditalic'
        : opts.bold
          ? 'bold'
          : opts.italic
            ? 'italic'
            : 'normal';
    this.applyTextStyle('helvetica', style, opts.fontSize, opts.color);
    const lines = this.pdf.splitTextToSize(sanitized, width) as string[];
    for (const line of lines) {
      this.ensureSpace(opts.lineHeight + 2);
      if (align === 'right') {
        this.pdf.text(line, x + width, this.y + opts.fontSize, { align: 'right' });
      } else if (align === 'center') {
        this.pdf.text(line, x + width / 2, this.y + opts.fontSize, { align: 'center' });
      } else {
        this.pdf.text(line, x, this.y + opts.fontSize);
      }
      this.y += opts.lineHeight;
    }
  }

  /**
   * Single-pass synchronous document layout with deferred TOC page-number stamping.
   */
  public renderDocumentSync(): void {
    this.renderTitleHeader();
    this.renderTocPlaceholderPass();

    for (const section of this.doc.sections) {
      this.renderSection(section);
    }

    if (this.doc.references.length > 0) {
      this.renderReferences();
    }

    this.stampDeferredTocPageNumbers();
    this.stampRunningHeadersAndFooters();
    this.buildNativeOutline();
  }

  /**
   * Single-pass cooperative async document layout: yields periodically to the event loop
   * so long chats never freeze the browser UI and progress updates paint smoothly.
   */
  public async renderDocumentAsync(
    onProgress?: (event: ExtractionProgressEvent) => void
  ): Promise<void> {
    this.renderTitleHeader();
    this.renderTocPlaceholderPass();

    const totalSections = Math.max(1, this.doc.sections.length);
    let lastYield = nowMs();

    for (let i = 0; i < this.doc.sections.length; i++) {
      this.renderSection(this.doc.sections[i]);

      const elapsed = nowMs() - lastYield;
      if (elapsed >= 24) {
        const pct = 84 + Math.min(10, Math.round(((i + 1) / totalSections) * 10));
        onProgress?.({
          stage: 'rendering',
          percent: pct,
          detail: `Rendering section ${i + 1} of ${totalSections}`,
        });
        await yieldToEventLoop();
        lastYield = nowMs();
      }
    }

    if (this.doc.references.length > 0) {
      this.renderReferences();
    }

    onProgress?.({
      stage: 'rendering',
      percent: 95,
      detail: 'Finalizing Table of Contents and page numbers',
    });
    await yieldToEventLoop();

    this.stampDeferredTocPageNumbers();
    this.stampRunningHeadersAndFooters();
    this.buildNativeOutline();
  }

  private renderTocPlaceholderPass(): void {
    if (!this.includeToc || this.toc.entries.length === 0) return;

    this.renderTableOfContentsPlaceholders();
    if (this.toc.entries.length >= 3 || this.y > PAGE_HEIGHT * 0.45) {
      this.addPage();
    } else {
      this.y += 14;
    }
  }

  private renderTitleHeader(): void {
    const title = this.doc.title || 'Exported Document';
    const titleDir = detectTextDirection(title);
    const isRtlTitle = titleDir === 'rtl';
    this.y = MARGIN_TOP - 6;

    // Accent bar above title (aligned to reading direction)
    this.pdf.setFillColor(...COLORS.accent);
    const barX = isRtlTitle ? MARGIN_X + CONTENT_WIDTH - 38 : MARGIN_X;
    this.pdf.rect(barX, this.y, 38, 3, 'F');
    this.y += 14;

    if (needsCanvasTextFallback(title)) {
      const slices = renderUnicodeBlockToImages(title, CONTENT_WIDTH, {
        fontSizePt: 21,
        fontWeight: 'bold',
        colorCss: '#0f172a',
        lineHeight: 1.28,
        direction: titleDir,
        align: isRtlTitle ? 'right' : 'left',
      });
      for (const img of slices) {
        this.pdf.addImage(
          img.dataUrl,
          img.format,
          MARGIN_X,
          this.y,
          img.width,
          img.height,
          undefined,
          'FAST'
        );
        this.y += img.height + 4;
      }
      if (slices.length > 0) this.y += 4;
    } else {
      this.applyTextStyle('helvetica', 'bold', 21, COLORS.ink);
      const lines = this.pdf.splitTextToSize(sanitizePdfText(title), CONTENT_WIDTH) as string[];
      for (const line of lines) {
        this.pdf.text(line, MARGIN_X, this.y + 16);
        this.y += 24;
      }
      this.y += 2;
    }

    // Subtle metadata line (date + section count + merged conversations)
    const metaParts: string[] = [];
    const dateStr = new Date().toLocaleDateString('en-US', {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
    });
    metaParts.push(dateStr);
    if (this.toc.entries.length > 0) {
      metaParts.push(
        `${this.toc.entries.length} ${this.toc.entries.length === 1 ? 'section' : 'sections'}`
      );
    }
    const distinctConvCount = countDistinctSourceConversations(this.doc.sections);
    if (distinctConvCount > 1) {
      metaParts.push(`${distinctConvCount} conversations merged`);
    }

    this.applyTextStyle('helvetica', 'normal', 9, COLORS.muted);
    if (isRtlTitle) {
      this.pdf.text(
        sanitizePdfText(metaParts.join('   |   ')),
        MARGIN_X + CONTENT_WIDTH,
        this.y + 8,
        { align: 'right' }
      );
    } else {
      this.pdf.text(sanitizePdfText(metaParts.join('   |   ')), MARGIN_X, this.y + 8);
    }
    this.y += 18;

    this.pdf.setDrawColor(...COLORS.borderStrong);
    this.pdf.setLineWidth(0.85);
    this.pdf.line(MARGIN_X, this.y, MARGIN_X + CONTENT_WIDTH, this.y);
    this.y += 18;
  }

  /**
   * Lays out TOC section numbers and titles in Pass 1 while recording exact row geometry.
   * Dotted leaders, right-aligned page numbers, and clickable links are stamped once content
   * finishes rendering.
   */
  private renderTableOfContentsPlaceholders(): void {
    const entries = this.toc.entries;
    if (entries.length === 0) return;

    this.ensureSpace(48);
    this.applyTextStyle('helvetica', 'bold', 9.5, COLORS.accent);
    this.pdf.text('TABLE OF CONTENTS', MARGIN_X, this.y + 8);
    this.y += 15;

    this.pdf.setDrawColor(...COLORS.border);
    this.pdf.setLineWidth(0.6);
    this.pdf.line(MARGIN_X, this.y, MARGIN_X + CONTENT_WIDTH, this.y);
    this.y += 10;

    for (const entry of entries) {
      const isTop = entry.depth === 0;
      const fontSize = isTop ? 10.5 : entry.depth === 1 ? 9.5 : 8.8;
      const rowHeight = isTop ? 20 : 17;
      const indent = entry.depth === 0 ? 0 : entry.depth === 1 ? 16 : 30;

      this.ensureSpace(rowHeight + 4);
      const tocPage = this.getCurrentPage();
      const rowTopY = this.y;
      const baselineY = rowTopY + fontSize + 2;

      this.applyTextStyle('helvetica', isTop ? 'bold' : 'normal', fontSize - 0.5, COLORS.accent);
      const numText = sanitizePdfText(entry.number);
      const numWidth = Math.max(22, this.pdf.getTextWidth(numText) + 8);
      this.pdf.text(numText, MARGIN_X + indent, baselineY);

      const titleX = MARGIN_X + indent + numWidth;
      const maxTitleWidth = Math.max(
        120,
        CONTENT_WIDTH - indent - numWidth - TOC_PAGE_NUM_COLUMN_WIDTH - 18
      );

      this.applyTextStyle('helvetica', isTop ? 'bold' : 'normal', fontSize, isTop ? COLORS.ink : COLORS.body);

      let renderedTitleWidth = 0;
      if (needsCanvasTextFallback(entry.title)) {
        const entryDir = detectTextDirection(entry.title);
        const slices = renderUnicodeBlockToImages(entry.title, maxTitleWidth, {
          fontSizePt: fontSize,
          fontWeight: isTop ? 'bold' : 'normal',
          colorCss: isTop ? '#0f172a' : '#334155',
          lineHeight: 1.25,
          maxSliceHeightPt: rowHeight - 2,
          direction: entryDir,
          align: entryDir === 'rtl' ? 'right' : 'left',
        });
        const img = slices[0];
        if (img) {
          const drawH = Math.min(rowHeight - 2, img.height);
          const drawW = Math.min(maxTitleWidth, (img.width / img.height) * drawH);
          this.pdf.addImage(
            img.dataUrl,
            img.format,
            titleX,
            rowTopY + 1,
            drawW,
            drawH,
            undefined,
            'FAST'
          );
          renderedTitleWidth = drawW;
        }
      } else {
        const cleanTitle = sanitizePdfText(entry.title);
        const fitted = this.truncateToWidth(cleanTitle, maxTitleWidth);
        this.pdf.text(fitted, titleX, baselineY);
        renderedTitleWidth = this.pdf.getTextWidth(fitted);
      }

      this.pendingTocRows.push({
        entry,
        tocPage,
        rowTopY,
        baselineY,
        indent,
        titleX,
        renderedTitleWidth,
        fontSize,
        rowHeight,
        isTop,
      });

      this.y += rowHeight;
    }

    this.y += 8;
    this.pdf.setDrawColor(...COLORS.border);
    this.pdf.setLineWidth(0.5);
    this.pdf.line(MARGIN_X, this.y, MARGIN_X + CONTENT_WIDTH, this.y);
  }

  private stampDeferredTocPageNumbers(): void {
    if (this.pendingTocRows.length === 0) return;

    let currentPage = -1;
    let cachedDotWidth = 0;

    for (const row of this.pendingTocRows) {
      if (row.tocPage !== currentPage) {
        this.setPage(row.tocPage);
        currentPage = row.tocPage;
      }

      const pageNum = this.tocPositions.get(row.entry.id)?.pageNumber;
      const pageLabel = pageNum ? String(pageNum) : '';

      this.applyTextStyle('helvetica', row.isTop ? 'bold' : 'normal', row.fontSize);
      const pageLabelWidth = Math.max(18, (pageLabel ? this.pdf.getTextWidth(pageLabel) : 0) + 6);

      const leaderStart = row.titleX + row.renderedTitleWidth + 6;
      const leaderEnd = MARGIN_X + CONTENT_WIDTH - pageLabelWidth - 4;
      if (leaderEnd - leaderStart > 12) {
        this.applyTextStyle('helvetica', 'normal', 8.5, COLORS.subtleText);
        if (cachedDotWidth <= 0) {
          cachedDotWidth = Math.max(2, this.pdf.getTextWidth(' .'));
        }
        const dotCount = Math.max(2, Math.floor((leaderEnd - leaderStart) / cachedDotWidth));
        this.pdf.text(' .'.repeat(dotCount), leaderStart, row.baselineY);
      }

      if (pageNum) {
        this.applyTextStyle(
          'helvetica',
          row.isTop ? 'bold' : 'normal',
          row.fontSize,
          row.isTop ? COLORS.ink : COLORS.muted
        );
        this.pdf.text(pageLabel, MARGIN_X + CONTENT_WIDTH, row.baselineY, { align: 'right' });

        this.pdf.link(MARGIN_X + row.indent, row.rowTopY, CONTENT_WIDTH - row.indent, row.rowHeight, {
          pageNumber: pageNum,
        });
      }
    }
  }

  private truncateToWidth(text: string, maxWidth: number): string {
    if (this.pdf.getTextWidth(text) <= maxWidth) return text;
    let lo = 0;
    let hi = text.length;
    while (lo < hi) {
      const mid = (lo + hi + 1) >>> 1;
      if (this.pdf.getTextWidth(`${text.slice(0, mid).trimEnd()}...`) <= maxWidth) {
        lo = mid;
      } else {
        hi = mid - 1;
      }
    }
    return `${text.slice(0, lo).trimEnd()}...`;
  }

  private renderSection(section: DocumentSection): void {
    const sectionToc = this.toc.sectionEntryMap.get(section.id);

    if (section.heading) {
      this.renderHeading(section.heading, section.level, sectionToc);
    } else if (sectionToc) {
      this.tocPositions.set(sectionToc.id, { pageNumber: this.getCurrentPage(), y: this.y });
    }

    if (this.includeSourceLinks && section.sources && section.sources.length > 0) {
      this.renderSourceLinks(section.sources);
    }

    for (let blockIdx = 0; blockIdx < section.blocks.length; blockIdx++) {
      const block = section.blocks[blockIdx];
      const blockToc = this.toc.blockHeadingEntryMap.get(`${section.id}::block-${blockIdx}`);
      if (block.type === 'heading') {
        const headingText = inlinesToPlainText(block.children, this.refUrlMap);
        if (headingText) {
          this.renderHeading(headingText, block.level, blockToc);
        }
      } else {
        this.renderBlock(block, MARGIN_X, CONTENT_WIDTH);
      }
    }

    for (const sub of section.subsections) {
      this.renderSection(sub);
    }
  }

  private renderHeading(text: string, level: number, tocEntry?: TocEntry): void {
    const clamped = Math.max(2, Math.min(4, level));
    const fontSize = clamped === 2 ? 14.5 : clamped === 3 ? 12 : 10.8;
    const spaceBefore = clamped === 2 ? 16 : clamped === 3 ? 12 : 9;
    const lineHeight = fontSize * 1.32;

    this.ensureSpace(spaceBefore + lineHeight * 2 + 28);
    if (this.y > MARGIN_TOP + 2) {
      this.y += spaceBefore;
    }

    if (tocEntry) {
      this.tocPositions.set(tocEntry.id, { pageNumber: this.getCurrentPage(), y: this.y });
    }

    const dir = detectTextDirection(text);
    const prefix = tocEntry && this.includeToc ? `${tocEntry.number}. ` : '';
    const fullTitle = `${prefix}${text}`;

    if (needsCanvasTextFallback(fullTitle)) {
      const slices = renderUnicodeBlockToImages(fullTitle, CONTENT_WIDTH, {
        fontSizePt: fontSize,
        fontWeight: 'bold',
        colorCss: clamped === 2 ? '#0f172a' : '#1e293b',
        lineHeight: 1.3,
        direction: dir,
        align: dir === 'rtl' ? 'right' : 'left',
      });
      for (const img of slices) {
        this.ensureSpace(img.height + 16);
        this.pdf.addImage(
          img.dataUrl,
          img.format,
          MARGIN_X,
          this.y,
          img.width,
          img.height,
          undefined,
          'FAST'
        );
        this.y += img.height + 4;
      }
      if (slices.length > 0) this.y += 1;
    } else {
      const headingColor = clamped === 2 ? COLORS.ink : COLORS.body;
      this.applyTextStyle('helvetica', 'bold', fontSize, headingColor);

      const lines = this.pdf.splitTextToSize(sanitizePdfText(fullTitle), CONTENT_WIDTH) as string[];
      for (let idx = 0; idx < lines.length; idx++) {
        const line = lines[idx];
        if (idx === 0 && prefix) {
          const cleanPrefix = sanitizePdfText(prefix);
          this.setTextColorCached(COLORS.accent);
          this.pdf.text(cleanPrefix, MARGIN_X, this.y + fontSize);
          const pWidth = this.pdf.getTextWidth(cleanPrefix);
          this.setTextColorCached(headingColor);
          this.pdf.text(line.slice(cleanPrefix.length), MARGIN_X + pWidth, this.y + fontSize);
        } else {
          this.pdf.text(line, MARGIN_X, this.y + fontSize);
        }
        this.y += lineHeight;
      }
    }

    if (clamped === 2) {
      this.y += 2;
      this.pdf.setDrawColor(...COLORS.border);
      this.pdf.setLineWidth(0.5);
      this.pdf.line(MARGIN_X, this.y, MARGIN_X + CONTENT_WIDTH, this.y);
      this.y += 8;
    } else {
      this.y += 5;
    }
  }

  private renderSourceLinks(sources: SourceLinkRef[]): void {
    const seen = new Set<string>();
    const links: Array<{ label: string; url: string }> = [];

    for (const ref of sources) {
      if (!ref.deepLinkUrl || !isSafeHttpUrl(ref.deepLinkUrl)) continue;
      if (seen.has(ref.deepLinkUrl)) continue;
      seen.add(ref.deepLinkUrl);

      const roleWord =
        ref.role === 'user' ? 'Prompt' : ref.role === 'assistant' ? 'Response' : 'Message';
      const label =
        this.isMultiConv && ref.conversationTitle
          ? `${roleWord} - ${ref.conversationTitle}`
          : `Original ${roleWord.toLowerCase()}`;
      links.push({ label, url: ref.deepLinkUrl });
    }

    if (links.length === 0) return;

    this.ensureSpace(18);
    let cursorX = MARGIN_X;
    const pillH = 15;

    for (const item of links) {
      this.applyTextStyle('helvetica', 'normal', 8);
      const sanitized = sanitizePdfText(item.label).trim() || 'Original source';
      const pillW = Math.min(CONTENT_WIDTH, this.pdf.getTextWidth(sanitized) + 14);
      if (cursorX + pillW > MARGIN_X + CONTENT_WIDTH) {
        this.y += pillH + 4;
        this.ensureSpace(pillH + 4);
        cursorX = MARGIN_X;
      }

      this.pdf.setFillColor(...COLORS.accentSoft);
      this.pdf.setDrawColor(...COLORS.borderStrong);
      this.pdf.setLineWidth(0.5);
      this.pdf.roundedRect(cursorX, this.y, pillW, pillH, 3, 3, 'FD');

      this.setTextColorCached(COLORS.accent);
      this.pdf.text(this.truncateToWidth(sanitized, pillW - 10), cursorX + 7, this.y + 10.5);
      this.pdf.link(cursorX, this.y, pillW, pillH, { url: item.url });

      cursorX += pillW + 6;
    }

    this.y += pillH + 8;
  }

  private renderBlock(block: BlockNode, x: number, width: number): void {
    switch (block.type) {
      case 'heading': {
        const txt = inlinesToPlainText(block.children, this.refUrlMap);
        if (txt) this.renderHeading(txt, block.level);
        return;
      }
      case 'paragraph': {
        this.renderRichInlines(block.children, x, width, 10, 15, COLORS.body);
        this.y += 7;
        return;
      }
      case 'horizontalRule': {
        this.ensureSpace(16);
        this.y += 6;
        this.pdf.setDrawColor(...COLORS.borderStrong);
        this.pdf.setLineWidth(0.6);
        this.pdf.line(x, this.y, x + width, this.y);
        this.y += 10;
        return;
      }
      case 'blockquote': {
        this.renderBlockquote(block.children, x, width);
        return;
      }
      case 'callout': {
        this.renderCallout(block.variant, block.title, block.children, x, width);
        return;
      }
      case 'list': {
        const start = block.start ?? 1;
        for (let idx = 0; idx < block.items.length; idx++) {
          const item = block.items[idx];
          const itemPlain = extractBlockPlainText(item.blocks);
          const isRtlItem = detectTextDirection(itemPlain) === 'rtl';
          const marker = block.ordered ? `${start + idx}.` : '-';
          this.ensureSpace(16);
          const markerW = block.ordered ? 18 : 12;
          this.applyTextStyle('helvetica', 'bold', 9.5, COLORS.accent);

          if (isRtlItem) {
            this.pdf.text(marker, x + width - 2, this.y + 10.5, { align: 'right' });
          } else {
            this.pdf.text(marker, x + 2, this.y + 10.5);
          }

          const contentX = isRtlItem ? x : x + markerW;
          const contentW = Math.max(40, width - markerW);

          for (let cIdx = 0; cIdx < item.blocks.length; cIdx++) {
            const child = item.blocks[cIdx];
            if (cIdx === 0 && child.type === 'paragraph') {
              this.renderRichInlines(child.children, contentX, contentW, 10, 14.5, COLORS.body);
              this.y += 3;
            } else {
              this.renderBlock(child, contentX, contentW);
            }
          }
        }
        this.y += 5;
        return;
      }
      case 'codeBlock': {
        this.renderCodeBlock(block.code, block.language ?? undefined, x, width);
        return;
      }
      case 'mathBlock': {
        this.renderMathBlock(block.latex, x, width);
        return;
      }
      case 'table': {
        this.renderTable(block, x, width);
        return;
      }
      case 'image': {
        this.renderEmbeddedMedia(
          block.relativePath,
          block.caption && block.caption !== block.alt ? block.caption : undefined,
          block.status === 'unavailable' ? block.warningMessage || `Image unavailable: ${block.alt}` : undefined,
          x,
          width,
          {
            kind: 'image',
            displayWidth: block.displayWidth,
            displayHeight: block.displayHeight,
            align: this.docDirection === 'rtl' ? 'right' : 'left',
          }
        );
        return;
      }
      case 'diagram': {
        this.renderEmbeddedMedia(
          block.relativePath ?? block.fallbackRelativePath,
          block.caption || `${block.diagramType.toUpperCase()} diagram`,
          block.status === 'unavailable' ? block.warningMessage : undefined,
          x,
          width,
          { kind: 'diagram', align: 'center' }
        );
        if (!block.relativePath && !block.fallbackRelativePath && block.source) {
          this.renderCodeBlock(block.source, block.diagramType, x, width);
        }
        return;
      }
      case 'chart': {
        const captionParts = [block.title, block.description].filter(Boolean);
        this.renderEmbeddedMedia(
          block.relativePath,
          captionParts.join(' - ') || 'Chart',
          block.status === 'unavailable' ? block.warningMessage : undefined,
          x,
          width,
          { kind: 'chart', align: 'center' }
        );
        if (!block.relativePath && block.dataTable) {
          this.renderTable(block.dataTable, x, width);
        }
        return;
      }
      case 'flowDiagram': {
        this.renderFlowDiagram(block, x, width);
        return;
      }
      case 'timeline': {
        this.renderTimeline(block, x, width);
        return;
      }
      case 'placeholder': {
        this.renderCallout(
          'warning',
          `Unextracted ${block.originalType}`,
          [{ type: 'paragraph', children: [{ type: 'text', value: block.reason }] }],
          x,
          width
        );
        return;
      }
    }
  }

  /**
   * High-performance rich-inline renderer:
   * 1. Genuine non-Latin scripts render via paginated 192 DPI JPEG slices (raw DCT passthrough)
   *    with UAX #9 BiDi RTL isolation AND clickable `pdf.link()` annotations preserved!
   * 2. Uniform plain-text paragraphs use `splitTextToSize` + 1 `pdf.text()` per line (~15x faster).
   * 3. Mixed-style paragraphs buffer contiguous runs of matching style per line, preserving
   *    clickable links across plain text, inline code, badges, and citations.
   */
  private renderRichInlines(
    nodes: InlineNode[],
    x: number,
    width: number,
    fontSize: number,
    lineHeight: number,
    defaultColor: Rgb,
    bgColorCss = '#ffffff',
    explicitAlign?: 'left' | 'center' | 'right'
  ): void {
    const segments = flattenInlines(nodes, {}, this.refUrlMap);
    if (segments.length === 0) return;

    const plain = segments
      .map((s) => (s.lineBreak ? '\n' : s.text))
      .join('')
      .replace(/[ \t]+/g, ' ')
      .trim();
    if (!plain) return;

    if (needsCanvasTextFallback(plain)) {
      const dir = detectTextDirection(plain);
      const linkHints = collectSegmentLinkHints(segments);
      const slices = renderUnicodeBlockToImages(plain, width, {
        fontSizePt: fontSize,
        colorCss: '#1e293b',
        bgColorCss,
        lineHeight: lineHeight / fontSize,
        direction: dir,
        align: explicitAlign ?? (dir === 'rtl' ? 'right' : 'left'),
        links: linkHints,
      });
      if (slices.length > 0) {
        for (const img of slices) {
          this.ensureSpace(Math.min(img.height, MAX_Y - MARGIN_TOP));
          const drawY = this.y;
          this.pdf.addImage(
            img.dataUrl,
            img.format,
            x,
            drawY,
            img.width,
            img.height,
            undefined,
            'FAST'
          );
          if (img.links) {
            for (const lk of img.links) {
              this.pdf.link(x + lk.xPt, drawY + lk.yPt, lk.wPt, lk.hPt, { url: lk.url });
            }
          }
          this.y += img.height + 2;
        }
        return;
      }
    }

    // Fast path: uniform plain text (no badges, inline code, links, line breaks, or style switches)
    const first = segments[0];
    let isUniformPlain = !first.code && !first.badgeTone && !first.href && !first.lineBreak;
    if (isUniformPlain) {
      for (let i = 1; i < segments.length; i++) {
        const s = segments[i];
        if (
          s.code ||
          s.badgeTone ||
          s.href ||
          s.lineBreak ||
          Boolean(s.bold) !== Boolean(first.bold) ||
          Boolean(s.italic) !== Boolean(first.italic)
        ) {
          isUniformPlain = false;
          break;
        }
      }
    }

    if (isUniformPlain) {
      const uniformStyle: FontStyle =
        first.bold && first.italic
          ? 'bolditalic'
          : first.bold
            ? 'bold'
            : first.italic
              ? 'italic'
              : 'normal';
      const sanitized = sanitizePdfText(plain);
      if (!sanitized) return;

      this.applyTextStyle('helvetica', uniformStyle, fontSize, defaultColor);
      const lines = this.pdf.splitTextToSize(sanitized, width) as string[];
      for (const line of lines) {
        this.ensureSpace(lineHeight + 2);
        if (explicitAlign === 'right') {
          this.pdf.text(line, x + width, this.y + fontSize, { align: 'right' });
        } else if (explicitAlign === 'center') {
          this.pdf.text(line, x + width / 2, this.y + fontSize, { align: 'center' });
        } else {
          this.pdf.text(line, x, this.y + fontSize);
        }
        this.y += lineHeight;
      }
      return;
    }

    // Mixed-style line-buffered path
    let cursorX = x;
    this.ensureSpace(lineHeight + 2);

    let runText = '';
    let runStartX = x;
    let runWidth = 0;
    let runFamily: FontFamily = 'helvetica';
    let runStyle: FontStyle = 'normal';
    let runFontSize = fontSize;
    let runHref: string | undefined;

    const flushRun = () => {
      if (!runText) return;
      const trimmedEnd = runText.trimEnd();
      if (trimmedEnd) {
        this.applyTextStyle(runFamily, runStyle, runFontSize, runHref ? COLORS.accent : defaultColor);
        this.pdf.text(trimmedEnd, runStartX, this.y + fontSize);
        if (runHref) {
          const linkW =
            trimmedEnd.length === runText.length ? runWidth : this.pdf.getTextWidth(trimmedEnd);
          if (linkW > 0) {
            this.pdf.setDrawColor(...COLORS.accent);
            this.pdf.setLineWidth(0.35);
            this.pdf.line(
              runStartX,
              this.y + fontSize + 1.5,
              runStartX + linkW,
              this.y + fontSize + 1.5
            );
            this.pdf.link(runStartX, this.y, linkW, lineHeight, { url: runHref });
          }
        }
      }
      runText = '';
      runWidth = 0;
      runHref = undefined;
    };

    const nextLine = () => {
      flushRun();
      this.y += lineHeight;
      this.ensureSpace(lineHeight + 2);
      cursorX = x;
    };

    for (const seg of segments) {
      if (seg.lineBreak) {
        nextLine();
        continue;
      }

      if (seg.badgeTone) {
        flushRun();
        const tone = BADGE_STYLES[seg.badgeTone] ?? BADGE_STYLES.neutral;
        const badgeText = sanitizePdfText(seg.text) || seg.href || '';
        if (!badgeText) continue;
        this.applyTextStyle('helvetica', 'bold', fontSize - 1.8);
        const pillW = Math.min(width, this.pdf.getTextWidth(badgeText) + 12);
        const pillH = fontSize + 3.5;

        if (cursorX > x && cursorX + pillW > x + width) {
          nextLine();
        }
        this.pdf.setFillColor(...tone.bg);
        this.pdf.setDrawColor(...tone.border);
        this.pdf.setLineWidth(0.5);
        this.pdf.roundedRect(cursorX, this.y + 1, pillW, pillH, 3, 3, 'FD');
        this.setTextColorCached(seg.href ? COLORS.accent : tone.ink);
        this.pdf.text(badgeText, cursorX + 6, this.y + fontSize + 0.5);
        if (seg.href) {
          this.pdf.link(cursorX, this.y + 1, pillW, pillH, { url: seg.href });
        }
        cursorX += pillW + 5;
        continue;
      }

      let text = sanitizePdfText(seg.text);
      // Never silently drop a link whose display text sanitized to empty (e.g. emoji/symbol link)
      if (!text.trim() && seg.href) {
        text = sanitizePdfText(seg.href);
      }
      if (!text) continue;

      const family: FontFamily = seg.code ? 'courier' : 'helvetica';
      const style: FontStyle =
        seg.bold && seg.italic
          ? 'bolditalic'
          : seg.bold
            ? 'bold'
            : seg.italic
              ? 'italic'
              : 'normal';
      const segFontSize = seg.code ? fontSize - 0.8 : fontSize;

      if (
        runText &&
        (seg.code ||
          runFamily !== family ||
          runStyle !== style ||
          runFontSize !== segFontSize ||
          runHref !== seg.href)
      ) {
        flushRun();
      }

      this.applyTextStyle(family, style, segFontSize, seg.href ? COLORS.accent : defaultColor);
      const singleSpaceW = this.pdf.getTextWidth(' ');

      const tokens = text.split(/(\s+)/);
      for (const token of tokens) {
        if (!token) continue;
        const isSpace = token.charCodeAt(0) <= 32 && /^\s+$/.test(token);
        if (isSpace && cursorX === x) continue;

        const normalizedToken = isSpace ? ' ' : token;
        const tokenW = isSpace ? singleSpaceW : this.pdf.getTextWidth(normalizedToken);
        const extraPad = seg.code && !isSpace ? 5 : 0;

        if (!isSpace && cursorX > x && cursorX + tokenW + extraPad > x + width) {
          nextLine();
          this.applyTextStyle(family, style, segFontSize, seg.href ? COLORS.accent : defaultColor);
        }

        if (!isSpace && tokenW > width) {
          flushRun();
          const chunks = this.pdf.splitTextToSize(normalizedToken, width) as string[];
          for (const chunk of chunks) {
            if (cursorX > x) {
              nextLine();
              this.applyTextStyle(
                family,
                style,
                segFontSize,
                seg.href ? COLORS.accent : defaultColor
              );
            }
            this.pdf.text(chunk, cursorX, this.y + fontSize);
            const cw = this.pdf.getTextWidth(chunk);
            if (seg.href) {
              this.pdf.setDrawColor(...COLORS.accent);
              this.pdf.setLineWidth(0.35);
              this.pdf.line(cursorX, this.y + fontSize + 1.5, cursorX + cw, this.y + fontSize + 1.5);
              this.pdf.link(cursorX, this.y, cw, lineHeight, { url: seg.href });
            }
            cursorX += cw;
          }
          continue;
        }

        if (seg.code && !isSpace) {
          flushRun();
          const pillW = tokenW + 5;
          const pillH = fontSize + 3;
          this.pdf.setFillColor(...COLORS.codeInlineBg);
          this.pdf.setDrawColor(...(seg.href ? COLORS.accent : COLORS.border));
          this.pdf.setLineWidth(0.35);
          this.pdf.roundedRect(cursorX, this.y + 1, pillW, pillH, 2, 2, 'FD');
          this.applyTextStyle('courier', style, segFontSize, seg.href ? COLORS.accent : COLORS.ink);
          this.pdf.text(normalizedToken, cursorX + 2.5, this.y + fontSize);
          if (seg.href) {
            this.pdf.link(cursorX, this.y + 1, pillW, pillH, { url: seg.href });
          }
          cursorX += tokenW + 6;
        } else {
          if (!runText) {
            runStartX = cursorX;
            runFamily = family;
            runStyle = style;
            runFontSize = segFontSize;
            runHref = seg.href;
          }
          runText += normalizedToken;
          runWidth += tokenW;
          cursorX += tokenW;
        }
      }
    }

    flushRun();
    this.y += lineHeight;
  }

  private renderBlockquote(children: BlockNode[], x: number, width: number): void {
    const isRtl = detectTextDirection(extractBlockPlainText(children)) === 'rtl';
    const startPage = this.getCurrentPage();
    this.ensureSpace(26);
    const startY = this.y;
    this.y += 4;
    const innerX = isRtl ? x + 2 : x + 14;
    for (const child of children) {
      this.renderBlock(child, innerX, width - 16);
    }
    const endY = this.y;
    if (this.getCurrentPage() === startPage) {
      this.pdf.setFillColor(...COLORS.borderStrong);
      const barX = isRtl ? x + width - 3 : x;
      this.pdf.rect(barX, startY, 3, Math.max(14, endY - startY - 2), 'F');
    }
    this.y += 4;
  }

  private renderCallout(
    variant: string,
    title: string | undefined,
    children: BlockNode[],
    x: number,
    width: number
  ): void {
    const style = CALLOUT_STYLES[variant] ?? CALLOUT_STYLES.note;
    const sample = `${title ?? ''} ${extractBlockPlainText(children)}`;
    const isRtl = detectTextDirection(sample) === 'rtl';
    this.ensureSpace(44);
    const startPage = this.getCurrentPage();
    const startY = this.y;

    const innerX = isRtl ? x + 10 : x + 14;
    const innerW = width - 24;

    this.y += 10;
    if (title) {
      this.renderPlainOrUnicodeText(title, innerX, innerW, {
        fontSize: 10,
        lineHeight: 14,
        bold: true,
        color: COLORS.ink,
        colorCss: '#0f172a',
        align: isRtl ? 'right' : 'left',
      });
      this.y += 2;
    }

    for (const child of children) {
      this.renderBlock(child, innerX, innerW);
    }

    const endY = this.y + 4;
    if (this.getCurrentPage() === startPage) {
      const boxH = Math.max(26, endY - startY);
      this.pdf.setDrawColor(...style.border);
      this.pdf.setLineWidth(0.7);
      this.pdf.roundedRect(x, startY, width, boxH, 5, 5, 'S');
      this.pdf.setFillColor(...style.accent);
      const barX = isRtl ? x + width - 3.5 : x;
      this.pdf.rect(barX, startY + 2, 3.5, boxH - 4, 'F');
    }
    this.y = endY + 8;
  }

  private renderCodeBlock(code: string, language: string | undefined, x: number, width: number): void {
    const fontSize = 8.4;
    const lineHeight = 12;
    const padX = 10;
    const headerH = language ? 18 : 0;

    this.applyTextStyle('courier', 'normal', fontSize);

    const rawLines = code.replace(/\r\n/g, '\n').split('\n');
    const wrappedLines: string[] = [];
    for (const rawLine of rawLines) {
      const safe = sanitizePdfText(rawLine.replace(/\t/g, '  '));
      if (!safe) {
        wrappedLines.push('');
      } else {
        const split = this.pdf.splitTextToSize(safe, width - padX * 2) as string[];
        wrappedLines.push(...split);
      }
    }

    let lineIdx = 0;
    let isFirstChunk = true;

    while (lineIdx < wrappedLines.length) {
      const topBarH = isFirstChunk ? headerH : 0;
      const availableH = MAX_Y - this.y - topBarH - 16;
      let maxLinesHere = Math.floor(availableH / lineHeight);
      if (maxLinesHere < 2) {
        this.addPage();
        maxLinesHere = Math.floor((MAX_Y - this.y - topBarH - 16) / lineHeight);
      }

      const chunk = wrappedLines.slice(lineIdx, lineIdx + Math.max(1, maxLinesHere));
      const boxH = topBarH + chunk.length * lineHeight + 14;
      const boxY = this.y;

      this.pdf.setFillColor(...COLORS.codeBg);
      this.pdf.roundedRect(x, boxY, width, boxH, 5, 5, 'F');

      if (topBarH > 0 && language) {
        this.pdf.setFillColor(...COLORS.codeHeaderBg);
        this.pdf.roundedRect(x, boxY, width, topBarH, 5, 5, 'F');
        this.pdf.rect(x, boxY + topBarH - 5, width, 5, 'F');
        this.applyTextStyle('helvetica', 'bold', 7.5, COLORS.subtleText);
        this.pdf.text(sanitizePdfText(language.toUpperCase()), x + padX, boxY + 12);
      }

      this.applyTextStyle('courier', 'normal', fontSize, COLORS.codeInk);

      let textY = boxY + topBarH + 16;
      for (const line of chunk) {
        if (line) {
          this.pdf.text(line, x + padX, textY);
        }
        textY += lineHeight;
      }

      this.y = boxY + boxH + 8;
      lineIdx += chunk.length;
      isFirstChunk = false;
    }
  }

  private renderMathBlock(latex: string, x: number, width: number): void {
    this.applyTextStyle('courier', 'italic', 9.5);
    const lines = this.pdf.splitTextToSize(sanitizePdfText(latex), width - 24) as string[];
    const boxH = Math.max(26, lines.length * 14 + 14);
    this.ensureSpace(boxH + 8);

    this.pdf.setFillColor(...COLORS.surface);
    this.pdf.setDrawColor(...COLORS.border);
    this.pdf.setLineWidth(0.6);
    this.pdf.roundedRect(x, this.y, width, boxH, 4, 4, 'FD');

    this.applyTextStyle('courier', 'italic', 9.5, COLORS.ink);
    for (let idx = 0; idx < lines.length; idx++) {
      this.pdf.text(lines[idx], x + width / 2, this.y + 17 + idx * 14, { align: 'center' });
    }
    this.y += boxH + 8;
  }

  /**
   * Computes balanced proportional column widths so short key/status columns stay compact
   * while rich text/link columns get comfortable horizontal room without clipping.
   */
  private computeTableColumnWidths(table: TableBlockNode, colCount: number, totalWidth: number): number[] {
    if (colCount <= 1) return [totalWidth];

    const weights = new Array<number>(colCount).fill(8);
    const sampleRows: TableCellNode[][] = [];
    if (table.headers.length > 0) sampleRows.push(table.headers);
    for (let r = 0; r < Math.min(table.rows.length, 30); r++) {
      sampleRows.push(table.rows[r]);
    }

    for (const row of sampleRows) {
      for (let c = 0; c < colCount; c++) {
        const cell = row[c];
        if (!cell) continue;
        const len = inlinesToPlainText(cell.children, this.refUrlMap).length;
        // Sub-linear weighting so one massive cell doesn't crush sibling columns
        weights[c] = Math.max(weights[c], Math.min(48, Math.max(6, Math.sqrt(len) * 4.5)));
      }
    }

    const minColW = Math.min(54, totalWidth / colCount);
    const weightSum = weights.reduce((acc, w) => acc + w, 0) || colCount;
    const rawWidths = weights.map((w) => Math.max(minColW, (w / weightSum) * totalWidth));
    const rawSum = rawWidths.reduce((acc, w) => acc + w, 0);
    return rawWidths.map((w) => (w / rawSum) * totalWidth);
  }

  /**
   * Full-fidelity table renderer supporting:
   * - Persian/Arabic/CJK/non-Latin cells rendered via BiDi-aware canvas slices with exact row fills
   * - Clickable links (`pdf.link` + teal underline) in BOTH Latin and non-Latin table cells
   * - Preserved bold/italic/code/link/status-symbol content with zero blank cells
   */
  private renderTable(table: TableBlockNode, x: number, width: number): void {
    const colCount = Math.max(
      table.headers.length,
      ...table.rows.map((r) => r.length),
      1
    );
    const colWidths = this.computeTableColumnWidths(table, colCount, width);
    const colOffsets: number[] = [];
    let accX = x;
    for (let c = 0; c < colCount; c++) {
      colOffsets.push(accX);
      accX += colWidths[c];
    }

    const cellPadX = 6;
    const cellPadY = 5;
    const fontSize = 8.6;
    const lineHeight = 12;

    type PreparedCell =
      | {
          mode: 'canvas';
          slice: PreparedPdfImage;
          heightPt: number;
          align: 'left' | 'center' | 'right';
        }
      | {
          mode: 'vector';
          lines: Array<Array<{ text: string; width: number; bold: boolean; italic: boolean; code: boolean; href?: string }>>;
          heightPt: number;
          align: 'left' | 'center' | 'right';
        };

    const prepareCell = (
      cell: TableCellNode | undefined,
      colIdx: number,
      isHeader: boolean,
      rowBgCss: string
    ): PreparedCell => {
      const colW = colWidths[colIdx];
      const innerW = Math.max(22, colW - cellPadX * 2);
      const explicitAlign: TableAlignment = table.alignments[colIdx] ?? null;

      if (!cell || cell.children.length === 0) {
        return { mode: 'vector', lines: [], heightPt: lineHeight, align: explicitAlign ?? 'left' };
      }

      const segments = flattenInlines(cell.children, {}, this.refUrlMap);
      const rawPlain = segments
        .map((s) => (s.lineBreak ? '\n' : s.text))
        .join('')
        .replace(/[ \t]+/g, ' ')
        .trim();

      if (!rawPlain) {
        return { mode: 'vector', lines: [], heightPt: lineHeight, align: explicitAlign ?? 'left' };
      }

      const dir = detectTextDirection(rawPlain);
      const resolvedAlign: 'left' | 'center' | 'right' =
        explicitAlign ?? (dir === 'rtl' ? 'right' : 'left');

      // Non-Latin / Persian / Arabic / CJK cell: render crisp BiDi canvas slice with link hitboxes
      if (needsCanvasTextFallback(rawPlain)) {
        const linkHints = collectSegmentLinkHints(segments);
        const slices = renderUnicodeBlockToImages(rawPlain, innerW, {
          fontSizePt: fontSize,
          fontWeight: isHeader ? 'bold' : 'normal',
          colorCss: isHeader ? '#0f172a' : '#1e293b',
          bgColorCss: rowBgCss,
          lineHeight: lineHeight / fontSize,
          maxSliceHeightPt: MAX_Y - MARGIN_TOP - 40,
          direction: dir,
          align: resolvedAlign,
          links: linkHints,
        });
        if (slices[0]) {
          return {
            mode: 'canvas',
            slice: slices[0],
            heightPt: Math.max(lineHeight, slices[0].height),
            align: resolvedAlign,
          };
        }
      }

      // Vector rich cell layout: preserves clickable links, bold, italic, code, and line breaks
      type CellToken = {
        text: string;
        width: number;
        bold: boolean;
        italic: boolean;
        code: boolean;
        href?: string;
      };
      const lines: CellToken[][] = [[]];
      let lineW = 0;

      const pushNewLine = () => {
        lines.push([]);
        lineW = 0;
      };

      for (const seg of segments) {
        if (seg.lineBreak) {
          pushNewLine();
          continue;
        }
        let text = sanitizePdfText(seg.text);
        if (!text.trim() && seg.href) {
          text = sanitizePdfText(seg.href);
        }
        if (!text) continue;

        const bold = isHeader || Boolean(seg.bold) || Boolean(seg.badgeTone);
        const italic = Boolean(seg.italic);
        const code = Boolean(seg.code);
        const family: FontFamily = code ? 'courier' : 'helvetica';
        const style: FontStyle =
          bold && italic ? 'bolditalic' : bold ? 'bold' : italic ? 'italic' : 'normal';
        const size = code ? fontSize - 0.6 : fontSize;
        this.applyTextStyle(family, style, size);

        const parts = text.split(/(\s+)/);
        for (const part of parts) {
          if (!part) continue;
          const isSpace = /^\s+$/.test(part);
          if (isSpace && lines[lines.length - 1].length === 0) continue;

          const norm = isSpace ? ' ' : part;
          const partW = this.pdf.getTextWidth(norm);

          if (!isSpace && partW > innerW) {
            // Hard-wrap ultra-long URL or unbroken identifier cleanly inside cell
            if (lines[lines.length - 1].length > 0) pushNewLine();
            const chunks = this.pdf.splitTextToSize(norm, innerW) as string[];
            for (let ci = 0; ci < chunks.length; ci++) {
              if (ci > 0) pushNewLine();
              const cw = this.pdf.getTextWidth(chunks[ci]);
              lines[lines.length - 1].push({
                text: chunks[ci],
                width: cw,
                bold,
                italic,
                code,
                href: seg.href,
              });
              lineW = cw;
            }
            continue;
          }

          if (!isSpace && lineW > 0 && lineW + partW > innerW) {
            pushNewLine();
          }
          if (isSpace && lines[lines.length - 1].length === 0) continue;

          lines[lines.length - 1].push({
            text: norm,
            width: partW,
            bold,
            italic,
            code,
            href: seg.href,
          });
          lineW += partW;
        }
      }

      // Trim trailing whitespace-only tokens on each line for crisp center/right alignment
      for (const ln of lines) {
        while (ln.length > 0 && /^\s+$/.test(ln[ln.length - 1].text)) {
          ln.pop();
        }
      }

      // Defensive non-empty fallback if rawPlain had unmapped symbols
      const hasAnyToken = lines.some((ln) => ln.length > 0);
      if (!hasAnyToken && rawPlain) {
        const fallbackStr = sanitizePdfText(rawPlain).trim() || '*';
        this.applyTextStyle('helvetica', isHeader ? 'bold' : 'normal', fontSize);
        lines[0].push({
          text: fallbackStr,
          width: this.pdf.getTextWidth(fallbackStr),
          bold: isHeader,
          italic: false,
          code: false,
        });
      }

      const lineCount = Math.max(1, lines.length);
      return {
        mode: 'vector',
        lines,
        heightPt: lineCount * lineHeight,
        align: resolvedAlign,
      };
    };

    const drawRow = (cells: TableCellNode[], isHeader: boolean, rowIndex: number) => {
      const rowBgCss = isHeader ? '#f8fafc' : rowIndex % 2 === 1 ? '#fcfdfe' : '#ffffff';
      const preparedCells: PreparedCell[] = Array.from({ length: colCount }, (_, c) =>
        prepareCell(cells[c], c, isHeader, rowBgCss)
      );

      const maxContentH = Math.max(lineHeight, ...preparedCells.map((p) => p.heightPt));
      const rowH = maxContentH + cellPadY * 2;

      if (this.y + rowH > MAX_Y && this.y > MARGIN_TOP + 2) {
        this.addPage();
        if (!isHeader && table.headers.length > 0) {
          drawRow(table.headers, true, -1);
        }
      }

      const rowY = this.y;
      if (isHeader) {
        this.pdf.setFillColor(...COLORS.surface);
        this.pdf.rect(x, rowY, width, rowH, 'F');
      } else if (rowIndex % 2 === 1) {
        this.pdf.setFillColor(252, 253, 254);
        this.pdf.rect(x, rowY, width, rowH, 'F');
      }

      this.pdf.setDrawColor(...COLORS.borderStrong);
      this.pdf.setLineWidth(0.45);
      this.pdf.rect(x, rowY, width, rowH, 'S');

      for (let c = 0; c < colCount; c++) {
        const cellX = colOffsets[c];
        const colW = colWidths[c];
        if (c > 0) {
          this.pdf.setDrawColor(...COLORS.borderStrong);
          this.pdf.setLineWidth(0.45);
          this.pdf.line(cellX, rowY, cellX, rowY + rowH);
        }

        const prep = preparedCells[c];
        if (prep.mode === 'canvas') {
          const drawX = cellX + cellPadX;
          const drawY = rowY + cellPadY;
          this.pdf.addImage(
            prep.slice.dataUrl,
            prep.slice.format,
            drawX,
            drawY,
            prep.slice.width,
            prep.slice.height,
            undefined,
            'FAST'
          );
          if (prep.slice.links) {
            for (const lk of prep.slice.links) {
              this.pdf.link(drawX + lk.xPt, drawY + lk.yPt, lk.wPt, lk.hPt, { url: lk.url });
            }
          }
          continue;
        }

        const innerW = Math.max(22, colW - cellPadX * 2);
        for (let lIdx = 0; lIdx < prep.lines.length; lIdx++) {
          const lineTokens = prep.lines[lIdx];
          if (lineTokens.length === 0) continue;

          const totalLineW = lineTokens.reduce((sum, t) => sum + t.width, 0);
          let cursorX = cellX + cellPadX;
          if (prep.align === 'right') {
            cursorX = cellX + cellPadX + Math.max(0, innerW - totalLineW);
          } else if (prep.align === 'center') {
            cursorX = cellX + cellPadX + Math.max(0, (innerW - totalLineW) / 2);
          }

          const lineTopY = rowY + cellPadY + lIdx * lineHeight;
          const baselineY = lineTopY + fontSize;

          // Merge contiguous tokens with identical style/href into a single pdf.text() call
          let tIdx = 0;
          while (tIdx < lineTokens.length) {
            const first = lineTokens[tIdx];
            let mergedText = first.text;
            let mergedW = first.width;
            let endIdx = tIdx + 1;
            while (
              endIdx < lineTokens.length &&
              lineTokens[endIdx].bold === first.bold &&
              lineTokens[endIdx].italic === first.italic &&
              lineTokens[endIdx].code === first.code &&
              lineTokens[endIdx].href === first.href
            ) {
              mergedText += lineTokens[endIdx].text;
              mergedW += lineTokens[endIdx].width;
              endIdx += 1;
            }

            const family: FontFamily = first.code ? 'courier' : 'helvetica';
            const style: FontStyle =
              first.bold && first.italic
                ? 'bolditalic'
                : first.bold
                  ? 'bold'
                  : first.italic
                    ? 'italic'
                    : 'normal';
            const size = first.code ? fontSize - 0.6 : fontSize;
            const color = first.href ? COLORS.accent : isHeader ? COLORS.ink : COLORS.body;
            this.applyTextStyle(family, style, size, color);
            this.pdf.text(mergedText, cursorX, baselineY);

            if (first.href && mergedText.trim()) {
              this.pdf.setDrawColor(...COLORS.accent);
              this.pdf.setLineWidth(0.35);
              this.pdf.line(cursorX, baselineY + 1.3, cursorX + mergedW, baselineY + 1.3);
              this.pdf.link(cursorX, lineTopY, mergedW, lineHeight, { url: first.href });
            }

            cursorX += mergedW;
            tIdx = endIdx;
          }
        }
      }

      this.y += rowH;
    };

    this.ensureSpace(38);
    if (table.headers.length > 0) {
      drawRow(table.headers, true, -1);
    }
    for (let rIdx = 0; rIdx < table.rows.length; rIdx++) {
      drawRow(table.rows[rIdx], false, rIdx);
    }
    this.y += 10;
  }

  private renderEmbeddedMedia(
    relativePath: string | undefined,
    caption: string | undefined,
    unavailableReason: string | undefined,
    x: number,
    width: number,
    mediaOpts: MediaLayoutOptions = { kind: 'image' }
  ): void {
    const prepared = relativePath ? this.images.get(relativePath) : undefined;
    if (!prepared) {
      const note = unavailableReason || (caption ? `[Media: ${caption}]` : '[Media asset]');
      this.ensureSpace(22);
      this.renderPlainOrUnicodeText(note, x, width, {
        fontSize: 9,
        lineHeight: 13,
        italic: true,
        color: COLORS.muted,
        colorCss: '#64748b',
      });
      this.y += 5;
      return;
    }

    const { drawW, drawH } = computePdfMediaDimensions(prepared, width, mediaOpts);
    const captionReserve = caption ? 20 : 0;

    this.ensureSpace(drawH + captionReserve + 12);

    const isWideOrDiagram =
      mediaOpts.kind === 'diagram' ||
      mediaOpts.kind === 'chart' ||
      drawW >= width * 0.78 ||
      mediaOpts.align === 'center';

    let drawX: number;
    let captionAlign: 'left' | 'center' | 'right';
    if (isWideOrDiagram) {
      drawX = x + (width - drawW) / 2;
      captionAlign = 'center';
    } else if (mediaOpts.align === 'right') {
      drawX = x + width - drawW;
      captionAlign = 'right';
    } else {
      drawX = x;
      captionAlign = 'left';
    }

    this.pdf.addImage(
      prepared.dataUrl,
      prepared.format,
      drawX,
      this.y,
      drawW,
      drawH,
      relativePath,
      'FAST'
    );
    this.pdf.setDrawColor(...COLORS.border);
    this.pdf.setLineWidth(0.5);
    this.pdf.rect(drawX, this.y, drawW, drawH, 'S');
    this.y += drawH + 5;

    if (caption) {
      this.renderPlainOrUnicodeText(caption, drawX, Math.max(drawW, Math.min(width, 220)), {
        fontSize: 8.5,
        lineHeight: 12,
        italic: true,
        color: COLORS.muted,
        colorCss: '#64748b',
        align: captionAlign,
      });
    }
    this.y += 8;
  }

  private renderFlowDiagram(
    block: Extract<BlockNode, { type: 'flowDiagram' }>,
    x: number,
    width: number
  ): void {
    if (block.relativePath && this.images.has(block.relativePath)) {
      this.renderEmbeddedMedia(block.relativePath, block.title, undefined, x, width, {
        kind: 'diagram',
        align: 'center',
      });
      return;
    }

    this.ensureSpace(64);
    if (block.title) {
      this.renderPlainOrUnicodeText(block.title, x, width, {
        fontSize: 10.5,
        lineHeight: 15,
        bold: true,
        color: COLORS.ink,
        colorCss: '#0f172a',
      });
      this.y += 4;
    }

    for (let idx = 0; idx < block.stages.length; idx++) {
      const stage = block.stages[idx];
      this.ensureSpace(44);
      const cardStartY = this.y;
      const cardStartPage = this.getCurrentPage();
      this.y += 8;

      if (stage.title) {
        this.renderPlainOrUnicodeText(stage.title, x + 12, width - 24, {
          fontSize: 10,
          lineHeight: 14,
          bold: true,
          color: COLORS.ink,
          colorCss: '#0f172a',
        });
      }

      for (const child of stage.blocks) {
        this.renderBlock(child, x + 12, width - 24);
      }

      const cardEndY = this.y + 4;
      if (this.getCurrentPage() === cardStartPage) {
        this.pdf.setDrawColor(...COLORS.borderStrong);
        this.pdf.setLineWidth(0.75);
        this.pdf.roundedRect(x, cardStartY, width, Math.max(26, cardEndY - cardStartY), 5, 5, 'S');
      }
      this.y = cardEndY;

      const connector = stage.connectorAfter;
      if (idx < block.stages.length - 1 && (connector === 'arrow' || connector === 'line')) {
        const midX = x + width / 2;
        this.ensureSpace(22);
        this.pdf.setDrawColor(...COLORS.accent);
        this.pdf.setLineWidth(1.2);
        this.pdf.line(midX, this.y + 2, midX, this.y + 14);
        if (connector === 'arrow') {
          this.pdf.setFillColor(...COLORS.accent);
          this.pdf.triangle(midX - 3.5, this.y + 12, midX + 3.5, this.y + 12, midX, this.y + 18, 'F');
        }
        if (stage.connectorLabel) {
          if (needsCanvasTextFallback(stage.connectorLabel)) {
            const slices = renderUnicodeBlockToImages(stage.connectorLabel, Math.max(80, width / 2 - 12), {
              fontSizePt: 8,
              fontWeight: 'bold',
              colorCss: '#0f766e',
              lineHeight: 1.2,
              maxSliceHeightPt: 16,
            });
            if (slices[0]) {
              this.pdf.addImage(
                slices[0].dataUrl,
                slices[0].format,
                midX + 8,
                this.y + 3,
                slices[0].width,
                Math.min(14, slices[0].height),
                undefined,
                'FAST'
              );
            }
          } else {
            this.applyTextStyle('helvetica', 'bold', 8, COLORS.accent);
            this.pdf.text(sanitizePdfText(stage.connectorLabel), midX + 8, this.y + 12);
          }
        }
        this.y += 20;
      } else {
        this.y += 8;
      }
    }
  }

  private renderTimeline(block: TimelineBlockNode, x: number, width: number): void {
    this.ensureSpace(56);
    const tlSample = `${block.title ?? ''} ${block.subtitle ?? ''} ${block.items.map((i) => i.title ?? '').join(' ')}`;
    const isRtl = detectTextDirection(tlSample) === 'rtl';

    if (block.title) {
      this.renderPlainOrUnicodeText(block.title, x + 8, width - 16, {
        fontSize: 11,
        lineHeight: 15,
        bold: true,
        color: COLORS.ink,
        colorCss: '#0f172a',
        align: isRtl ? 'right' : 'left',
      });
    }
    if (block.subtitle) {
      this.renderPlainOrUnicodeText(block.subtitle, x + 8, width - 16, {
        fontSize: 8.8,
        lineHeight: 13,
        color: COLORS.muted,
        colorCss: '#64748b',
        align: isRtl ? 'right' : 'left',
      });
    }
    this.y += 6;

    const railX = isRtl ? x + width - 16 : x + 16;
    const contentX = isRtl ? x + 6 : x + 36;
    const contentW = width - 42;

    for (let idx = 0; idx < block.items.length; idx++) {
      const item = block.items[idx];
      this.ensureSpace(34);
      const itemStartY = this.y;
      const itemStartPage = this.getCurrentPage();

      const markerCenterY = itemStartY + 8;
      if (block.ordered) {
        this.pdf.setFillColor(...COLORS.accentSoft);
        this.pdf.setDrawColor(...COLORS.accent);
        this.pdf.setLineWidth(0.8);
        this.pdf.circle(railX, markerCenterY, 8, 'FD');
        this.applyTextStyle('helvetica', 'bold', 8, COLORS.accent);
        this.pdf.text(sanitizePdfText(item.marker || String(idx + 1)), railX, markerCenterY + 2.8, {
          align: 'center',
        });
      } else {
        this.pdf.setFillColor(...COLORS.accent);
        this.pdf.circle(railX, markerCenterY, 3.2, 'F');
      }

      if (item.title) {
        this.renderPlainOrUnicodeText(item.title, contentX, contentW, {
          fontSize: 10,
          lineHeight: 14,
          bold: true,
          color: COLORS.ink,
          colorCss: '#0f172a',
          align: isRtl ? 'right' : 'left',
        });
      }

      for (const child of item.blocks) {
        this.renderBlock(child, contentX, contentW);
      }

      const itemEndY = this.y + 4;
      const isLast = idx === block.items.length - 1;
      if (!isLast && block.connector !== 'none' && this.getCurrentPage() === itemStartPage) {
        this.pdf.setDrawColor(...COLORS.borderStrong);
        this.pdf.setLineWidth(1.1);
        const lineTop = markerCenterY + (block.ordered ? 9 : 5);
        if (itemEndY > lineTop + 2) {
          if (block.connector === 'dashed') {
            for (let dy = lineTop; dy < itemEndY - 2; dy += 6) {
              this.pdf.line(railX, dy, railX, Math.min(dy + 3, itemEndY));
            }
          } else {
            this.pdf.line(railX, lineTop, railX, itemEndY);
          }
        }
      }

      this.y = itemEndY + 2;
    }

    if (block.footerBlocks && block.footerBlocks.length > 0) {
      this.y += 4;
      this.pdf.setDrawColor(...COLORS.border);
      this.pdf.setLineWidth(0.5);
      this.pdf.line(x + 8, this.y, x + width - 8, this.y);
      this.y += 8;
      for (const fb of block.footerBlocks) {
        this.renderBlock(fb, x + 8, width - 16);
      }
    }
    this.y += 6;
  }

  private renderReferences(): void {
    this.renderHeading('References', 2, this.toc.referencesEntry);
    for (let idx = 0; idx < this.doc.references.length; idx++) {
      const ref = this.doc.references[idx];
      this.ensureSpace(16);
      const label = ref.title && ref.title !== ref.url ? `${ref.title} - ${ref.url}` : ref.url;
      this.renderRichInlines(
        [
          { type: 'text', value: `${idx + 1}. ` },
          {
            type: 'link',
            url: ref.url,
            children: [{ type: 'text', value: label }],
          },
        ],
        MARGIN_X,
        CONTENT_WIDTH,
        9,
        13.5,
        COLORS.muted
      );
      this.y += 2;
    }
  }

  private stampRunningHeadersAndFooters(): void {
    const totalPages = this.pdf.getNumberOfPages();
    const rawTitle = this.doc.title || 'Exported Document';
    const isNonLatinHeader = needsCanvasTextFallback(rawTitle);
    const headerDir = detectTextDirection(rawTitle);

    let headerCanvasSlice: PreparedPdfImage | null = null;
    let fittedHeader = '';
    if (isNonLatinHeader) {
      const slices = renderUnicodeBlockToImages(rawTitle, CONTENT_WIDTH - 40, {
        fontSizePt: 8,
        colorCss: '#94a3b8',
        lineHeight: 1.25,
        maxSliceHeightPt: 14,
        direction: headerDir,
        align: headerDir === 'rtl' ? 'right' : 'left',
      });
      headerCanvasSlice = slices[0] ?? null;
    } else {
      const headerTitle = sanitizePdfText(rawTitle).trim();
      this.applyTextStyle('helvetica', 'normal', 8);
      fittedHeader = headerTitle ? this.truncateToWidth(headerTitle, CONTENT_WIDTH - 40) : '';
    }

    for (let page = 1; page <= totalPages; page++) {
      this.setPage(page);

      if (page > 1 && (headerCanvasSlice || fittedHeader)) {
        if (headerCanvasSlice) {
          const drawH = Math.min(13, headerCanvasSlice.height);
          const drawW = Math.min(CONTENT_WIDTH - 40, (headerCanvasSlice.width / headerCanvasSlice.height) * drawH);
          const drawX = headerDir === 'rtl' ? MARGIN_X + CONTENT_WIDTH - drawW : MARGIN_X;
          this.pdf.addImage(
            headerCanvasSlice.dataUrl,
            headerCanvasSlice.format,
            drawX,
            22,
            drawW,
            drawH,
            'running-header',
            'FAST'
          );
        } else {
          this.applyTextStyle('helvetica', 'normal', 8, COLORS.subtleText);
          this.pdf.text(fittedHeader, MARGIN_X, 32);
        }
        this.pdf.setDrawColor(...COLORS.border);
        this.pdf.setLineWidth(0.4);
        this.pdf.line(MARGIN_X, 38, MARGIN_X + CONTENT_WIDTH, 38);
      }

      this.pdf.setDrawColor(...COLORS.border);
      this.pdf.setLineWidth(0.4);
      this.pdf.line(MARGIN_X, PAGE_HEIGHT - 36, MARGIN_X + CONTENT_WIDTH, PAGE_HEIGHT - 36);

      this.applyTextStyle('helvetica', 'normal', 8, COLORS.muted);
      this.pdf.text(`Page ${page} of ${totalPages}`, MARGIN_X + CONTENT_WIDTH, PAGE_HEIGHT - 23, {
        align: 'right',
      });
    }
  }

  private buildNativeOutline(): void {
    const outlineApi = (
      this.pdf as unknown as {
        outline?: {
          add: (parent: unknown, title: string, options: { pageNumber: number }) => unknown;
        };
      }
    ).outline;
    if (!outlineApi || typeof outlineApi.add !== 'function') return;

    let currentTopNode: unknown = null;
    let currentSubNode: unknown = null;

    for (const entry of this.toc.entries) {
      const pos = this.tocPositions.get(entry.id);
      if (!pos) continue;
      // PDF outline supports UTF-16BE natively via jsPDF; fall back gracefully only for control chars
      const label = `${entry.number} ${entry.title}`.replace(/[\u200B-\u200F\u2066-\u2069]/g, '').trim();
      if (entry.depth === 0) {
        currentTopNode = outlineApi.add(null, label, { pageNumber: pos.pageNumber });
        currentSubNode = null;
      } else if (entry.depth === 1) {
        currentSubNode = outlineApi.add(currentTopNode, label, { pageNumber: pos.pageNumber });
      } else {
        outlineApi.add(currentSubNode ?? currentTopNode, label, { pageNumber: pos.pageNumber });
      }
    }
  }
}

/**
 * Generates a real, selectable vector PDF in a single pass with deferred exact Table of Contents
 * page-number stamping, clickable internal jump links, native PDF sidebar bookmarks (Outline),
 * full BiDi/RTL support, full-fidelity tables and links, proportional image sizing,
 * running headers/footers, and parallelized fast image embedding.
 */
export async function generatePdfDocument(
  doc: SemanticDocument,
  assetManager?: AssetManager,
  options: PdfGenerationOptions = {}
): Promise<PdfGenerationResult> {
  const includeSourceLinks = options.includeSourceLinks === true;
  const includeToc = options.includeTableOfContents !== false;
  const isMultiConv = countDistinctSourceConversations(doc.sections) > 1;
  const toc = buildDocumentToc(doc);

  const allAssets = assetManager ? assetManager.getAllAssets() : [];
  if (allAssets.length > 0) {
    options.onProgress?.({
      stage: 'resolving_assets',
      percent: 82,
      detail: `Preparing ${allAssets.length} visual asset${allAssets.length === 1 ? '' : 's'} for PDF`,
    });
  }

  const images =
    allAssets.length > 0
      ? await preparePdfImagesFromAssets(allAssets)
      : new Map<string, PreparedPdfImage>();

  const ctx = new PdfLayoutContext(doc, toc, images, includeSourceLinks, includeToc, isMultiConv);
  await ctx.renderDocumentAsync(options.onProgress);

  const finalTocEntries: TocEntry[] = toc.entries.map((entry) => ({
    ...entry,
    pageNumber: ctx.tocPositions.get(entry.id)?.pageNumber,
  }));

  options.onProgress?.({
    stage: 'packaging',
    percent: 97,
    detail: 'Compressing PDF document',
  });
  await yieldToEventLoop();

  const arrayBuffer = ctx.pdf.output('arraybuffer');
  const bytes = new Uint8Array(arrayBuffer);
  const blob = new Blob([bytes], { type: 'application/pdf' });
  const pageCount = ctx.getCurrentPage();

  const tocSummaryLines = finalTocEntries.map(
    (e) =>
      `${'  '.repeat(e.depth)}${e.number}. ${e.title}${e.pageNumber ? `  ......  p. ${e.pageNumber}` : ''}`
  );
  const summaryText = [
    `PDF Document: ${doc.title || 'Exported Document'}`,
    `Pages: ${pageCount} · Size: ${(bytes.byteLength / 1024).toFixed(1)} KB`,
    includeToc && tocSummaryLines.length > 0
      ? `\nTable of Contents:\n${tocSummaryLines.join('\n')}`
      : '',
  ]
    .filter(Boolean)
    .join('\n');

  return {
    bytes,
    blob,
    pageCount,
    tocEntries: finalTocEntries,
    summaryText,
  };
}

/**
 * Synchronous DocumentRenderer adapter for registry completeness & lightweight inspection.
 * Full binary PDF generation with embedded images runs via `generatePdfDocument(...)`.
 */
export class PdfDocumentRenderer implements DocumentRenderer {
  public readonly format = 'pdf' as const;
  public readonly displayName = 'PDF (with TOC)';
  public readonly fileExtension = 'pdf';

  public render(doc: SemanticDocument, options: RenderOptions = {}): RenderedOutput {
    const includeSourceLinks = options.includeSourceLinks === true;
    const includeToc = options.includeTableOfContents !== false;
    const isMultiConv = countDistinctSourceConversations(doc.sections) > 1;
    const toc = buildDocumentToc(doc);
    const emptyImages = new Map<string, PreparedPdfImage>();

    const ctx = new PdfLayoutContext(
      doc,
      toc,
      emptyImages,
      includeSourceLinks,
      includeToc,
      isMultiConv
    );
    ctx.renderDocumentSync();

    const bytes = new Uint8Array(ctx.pdf.output('arraybuffer'));
    const pageCount = ctx.getCurrentPage();
    const finalTocEntries: TocEntry[] = toc.entries.map((entry) => ({
      ...entry,
      pageNumber: ctx.tocPositions.get(entry.id)?.pageNumber,
    }));

    return {
      format: this.format,
      primaryFilename: 'document.pdf',
      mimeType: 'application/pdf',
      content: [
        `PDF Document: ${doc.title || 'Exported Document'}`,
        `Pages: ${pageCount}`,
        includeToc
          ? `\nTable of Contents:\n${finalTocEntries
              .map(
                (e) =>
                  `${'  '.repeat(e.depth)}${e.number}. ${e.title} ...... p. ${e.pageNumber ?? 1}`
              )
              .join('\n')}`
          : '',
      ]
        .filter(Boolean)
        .join('\n'),
      binaryBytes: bytes,
      tocEntries: finalTocEntries,
      pageCount,
    };
  }
}
