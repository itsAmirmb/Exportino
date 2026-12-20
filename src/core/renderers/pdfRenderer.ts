import { jsPDF } from 'jspdf';
import type {
  BadgeTone,
  BlockNode,
  DocumentSection,
  ExtractionProgressEvent,
  ImageBlockNode,
  InlineNode,
  SemanticDocument,
  SourceLinkRef,
  TableAlignment,
  TableBlockNode,
  TableCellNode,
  TimelineBlockNode,
  VectorIconSpec,
  VisualBoxBlockNode,
  VisualGridBlockNode,
  VisualRowBlockNode,
  VisualTone,
} from '../model/documentModel';
import { isSafeHttpUrl } from '../navigation/sourceLinks';
import type { AssetManager, StoredAsset } from '../packaging/assetManager';
import { normalizeSvgForLightTheme, parseSvgDimensions } from '../utils/svgNormalizer';
import {
  detectDocumentDirection,
  detectTextDirection,
  prepareCanvasBidiLine,
  type TextDirection,
} from './bidiUtils';
import {
  groupBlocksWithImageRuns,
  PDF_IMAGE_LAYOUT_DEFAULTS,
  planImageRows,
  type ImageLayoutInput,
} from './imageLayoutPlanner';
import {
  disableJsPdfBuiltinArabicProcessing,
  EXTENDED_UNICODE_PDF_FONT_FAMILY,
  EXTENDED_UNICODE_PDF_FONT_FAMILY_BOLD,
  getCachedUnicodePdfFonts,
  loadUnicodePdfFonts,
  needsExtendedUnicodeFont,
  needsUnicodeVectorFont,
  normalizePdfUnicodeFontCMaps,
  registerUnicodeFontsOnPdf,
  requiresCanvasRasterFallback,
  UNICODE_PDF_FONT_FAMILY,
  UNICODE_PDF_FONT_FAMILY_BOLD,
  type LoadedUnicodeFontBundle,
} from './pdfUnicodeFont';
import {
  encodePdfActualTextHex,
  layoutBidiLineLogical,
  layoutBidiRichLine,
  tokenizeLineForPdfBidi,
  type RichLineBidiInputUnit,
} from './persianPdfShaper';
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

// Adaptive PDF image optimization thresholds (balances sharp readability with compact file size)
const PHOTO_MAX_DIM_PX = 1100;
const DIAGRAM_MAX_DIM_PX = 1350;
const PHOTO_JPEG_QUALITY = 0.82;
const DIAGRAM_JPEG_QUALITY = 0.88;
const SMALL_JPEG_PASSTHROUGH_BYTES = 110 * 1024;
const SMALL_PNG_PASSTHROUGH_BYTES = 35 * 1024;
const SMALL_PNG_PASSTHROUGH_DIM = 600;
const ASSET_PREP_CONCURRENCY = 5;

const VISUAL_TEXT_OPTS = {
  isInputVisual: true,
  isOutputVisual: true,
  isInputRtl: false,
  isOutputRtl: false,
} as const;

type Rgb = [number, number, number];
type FontFamily =
  | 'helvetica'
  | 'courier'
  | typeof UNICODE_PDF_FONT_FAMILY
  | typeof EXTENDED_UNICODE_PDF_FONT_FAMILY;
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
  isSvg?: boolean;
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
  insideBox?: boolean;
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

/**
 * Sanitizes Unicode text for embedded Vazirmatn / DejaVuSans TTF fonts: preserves Persian, Arabic,
 * Hebrew, Cyrillic, Greek, Latin Extended, ZWNJ (\u200C), and explicit BiDi marks (LRM/RLM/isolates
 * consumed by UAX #9 BiDi analysis and stripped before glyph drawing), while replacing unsupported
 * SMP emoji cleanly so zero missing-glyph boxes ever appear.
 */
function sanitizeUnicodeVectorText(raw: string): string {
  if (!raw || PURE_ASCII_RE.test(raw)) return raw;

  let out = '';
  for (const ch of raw) {
    const cp = ch.codePointAt(0) ?? 0;
    if (
      cp === 0x200c ||
      cp === 0x200e ||
      cp === 0x200f ||
      (cp >= 0x2066 && cp <= 0x2069)
    ) {
      out += ch; // Preserve Persian ZWNJ & UAX #9 BiDi marks/isolates
      continue;
    }
    if (
      cp === 0x200b ||
      cp === 0x200d ||
      cp === 0xfe0e ||
      cp === 0xfe0f ||
      cp === 0xfeff
    ) {
      continue;
    }
    if (cp === 0x00a0) {
      out += ' ';
      continue;
    }
    // Emoji range (SMP) — replace with crisp readable token or omit cleanly
    if (cp >= 0x1f000) {
      const mapped = SYMBOL_REPLACEMENTS[ch];
      if (mapped) out += mapped;
      continue;
    }
    out += ch;
  }
  return out.replace(/[ \t]{2,}/g, ' ');
}

// Reused module-level scratch canvas for rare non-DejaVu scripts (CJK/Thai/Devanagari)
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
 * Compact raster fallback used ONLY for scripts genuinely absent from DejaVuSans
 * (e.g. CJK Unified Ideographs, Japanese, Korean, Devanagari, Thai).
 * Persian, Arabic, Hebrew, Cyrillic, Greek, and mixed RTL/LTR render as real selectable
 * vector TrueType text and NEVER enter this function when Unicode fonts are loaded!
 */
function renderRareScriptBlockToImages(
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

  const scale = 1.75; // 168 DPI crisp text at compact size
  const pxPerPt = 96 / 72;
  const maxWidthPx = Math.max(40, Math.round(maxWidthPt * pxPerPt));
  const fontSizePx = options.fontSizePt * pxPerPt;
  const lineHeightPx = fontSizePx * (options.lineHeight ?? 1.45);
  const weight = options.fontWeight === 'bold' ? '700' : '400';
  const fontSpec = `${weight} ${fontSizePx}px system-ui, -apple-system, "Segoe UI", Tahoma, Arial, sans-serif`;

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
        lineObj.urls.length === 1 && lineObj.text.trim() === lineObj.urls[0].label.trim();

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
        const measuredLineW = Math.min(
          maxWidthPx - 2,
          Math.max(24, drawCtx.measureText(drawnText).width)
        );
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
      slices.push({
        dataUrl: canvas.toDataURL('image/jpeg', 0.84),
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

function estimateBase64ByteLength(dataUrl: string): number {
  const commaIdx = dataUrl.indexOf(',');
  const b64Len = commaIdx >= 0 ? dataUrl.length - commaIdx - 1 : dataUrl.length;
  return Math.floor((b64Len * 3) / 4);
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
 * Downscales and compresses images onto a crisp white background as JPEG so PDF exports stay
 * compact and fast while preserving sharpness (240+ DPI at rendered PDF dimensions).
 */
async function optimizeRasterToJpeg(
  bytes: Uint8Array,
  mimeType: string,
  options: { maxDimPx: number; quality: number }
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
      ? Math.min(2, options.maxDimPx / maxEdge)
      : Math.min(1, options.maxDimPx / maxEdge);

    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(natW * scale));
    canvas.height = Math.max(1, Math.round(natH * scale));
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);

    return {
      dataUrl: canvas.toDataURL('image/jpeg', options.quality),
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

/**
 * Rasterizes vector SVGs onto a crisp white background as lossless supersampled PNG after
 * normalizing dark-mode baked foreground colors and `width="100%"` / `viewBox` dimensions.
 */
async function renderSvgToCrispPng(
  bytes: Uint8Array,
  maxDimPx: number
): Promise<PreparedPdfImage | null> {
  if (typeof document === 'undefined' || typeof Image === 'undefined') return null;

  const rawSvg = new TextDecoder('utf-8', { fatal: false }).decode(bytes);
  const normalizedSvg = normalizeSvgForLightTheme(rawSvg);
  const vbDims = parseSvgDimensions(normalizedSvg);
  const srcUrl = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(normalizedSvg)}`;

  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('SVG load failed'));
      el.src = srcUrl;
    });

    const natW = vbDims?.width || img.naturalWidth || img.width || 640;
    const natH = vbDims?.height || img.naturalHeight || img.height || 360;
    const maxEdge = Math.max(natW, natH, 1);
    const scale = Math.max(1, Math.min(4, maxDimPx / maxEdge));

    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(natW * scale));
    canvas.height = Math.max(1, Math.round(natH * scale));
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);

    return {
      dataUrl: canvas.toDataURL('image/png'),
      format: 'PNG',
      width: natW,
      height: natH,
      isSvg: true,
    };
  } catch {
    return null;
  }
}

async function prepareSingleAsset(stored: StoredAsset): Promise<[string, PreparedPdfImage] | null> {
  const mime = stored.metadata.mimeType.toLowerCase();
  const rel = stored.metadata.relativePath;
  const isDiagramOrChart =
    stored.metadata.category === 'diagrams' || stored.metadata.category === 'charts';
  const maxDimPx = isDiagramOrChart ? DIAGRAM_MAX_DIM_PX : PHOTO_MAX_DIM_PX;
  const quality = isDiagramOrChart ? DIAGRAM_JPEG_QUALITY : PHOTO_JPEG_QUALITY;

  if (mime === 'image/jpeg' || mime === 'image/jpg') {
    const dims = readJpegDimensions(stored.bytes) ?? { width: 640, height: 360 };
    const maxEdge = Math.max(dims.width, dims.height);
    const needsOptimize =
      maxEdge > maxDimPx || stored.bytes.byteLength > SMALL_JPEG_PASSTHROUGH_BYTES;

    if (needsOptimize && typeof document !== 'undefined') {
      const optimized = await optimizeRasterToJpeg(stored.bytes, mime, { maxDimPx, quality });
      if (optimized && estimateBase64ByteLength(optimized.dataUrl) < stored.bytes.byteLength) {
        return [rel, optimized];
      }
    }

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
    // jsPDF inflates PNGs into raw RGB + alpha streams; transcode non-trivial PNGs to crisp JPEG
    const keepRawPng =
      stored.bytes.byteLength <= SMALL_PNG_PASSTHROUGH_BYTES &&
      Math.max(dims.width, dims.height) <= SMALL_PNG_PASSTHROUGH_DIM;

    if (!keepRawPng && typeof document !== 'undefined') {
      const transcoded = await optimizeRasterToJpeg(stored.bytes, mime, {
        maxDimPx,
        quality: isDiagramOrChart ? DIAGRAM_JPEG_QUALITY : 0.84,
      });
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

  if (mime.includes('svg')) {
    const crispPng = await renderSvgToCrispPng(stored.bytes, Math.max(maxDimPx, 1440));
    if (crispPng) {
      return [rel, crispPng];
    }
    const rawSvg = new TextDecoder('utf-8', { fatal: false }).decode(stored.bytes);
    const normalizedBytes = new TextEncoder().encode(normalizeSvgForLightTheme(rawSvg));
    const rasterized = await optimizeRasterToJpeg(normalizedBytes, mime, { maxDimPx, quality });
    if (rasterized) {
      return [rel, { ...rasterized, isSvg: true }];
    }
  }

  if (mime.includes('webp') || mime.includes('gif')) {
    const rasterized = await optimizeRasterToJpeg(stored.bytes, mime, { maxDimPx, quality });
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

function resolveIconColorRgb(icon: VectorIconSpec): Rgb {
  if (icon.colorRgb) return icon.colorRgb;
  switch (icon.tone) {
    case 'danger':
      return [220, 38, 38];
    case 'success':
      return [22, 163, 74];
    case 'warning':
      return [217, 119, 6];
    case 'info':
      return [37, 99, 235];
    default:
      return [51, 65, 85];
  }
}

function rgbToHex(rgb: Rgb): string {
  return `#${rgb.map((v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0')).join('')}`;
}

function escapeSvgAttr(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function getVectorIconCacheKey(icon: VectorIconSpec): string {
  const colorHex = rgbToHex(resolveIconColorRgb(icon));
  const payload = JSON.stringify({
    v: icon.viewBox,
    c: colorHex,
    p: icon.paths,
    ci: icon.circles,
    r: icon.rects,
    l: icon.lines,
    pg: icon.polygons,
    pl: icon.polylines,
  });
  let hash = 5381;
  for (let i = 0; i < payload.length; i++) {
    hash = ((hash << 5) + hash + payload.charCodeAt(i)) | 0;
  }
  return `__icon_${(hash >>> 0).toString(36)}_${payload.length}`;
}

function buildVectorIconSvg(icon: VectorIconSpec): string {
  const hex = rgbToHex(resolveIconColorRgb(icon));
  const parts: string[] = [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${escapeSvgAttr(icon.viewBox || '0 0 24 24')}" width="96" height="96">`,
  ];
  for (const p of icon.paths) {
    const attrs: string[] = [`d="${escapeSvgAttr(p.d)}"`];
    if (p.stroke) {
      attrs.push(`fill="none"`, `stroke="${hex}"`, `stroke-width="${p.strokeWidth ?? 1.8}"`, `stroke-linecap="round"`, `stroke-linejoin="round"`);
    } else {
      attrs.push(`fill="${hex}"`);
    }
    if (p.fillRule) attrs.push(`fill-rule="${p.fillRule}"`);
    if (p.clipRule) attrs.push(`clip-rule="${p.clipRule}"`);
    parts.push(`  <path ${attrs.join(' ')} />`);
  }
  for (const c of icon.circles ?? []) {
    parts.push(
      c.stroke
        ? `  <circle cx="${c.cx}" cy="${c.cy}" r="${c.r}" fill="none" stroke="${hex}" stroke-width="${c.strokeWidth ?? 1.8}" />`
        : `  <circle cx="${c.cx}" cy="${c.cy}" r="${c.r}" fill="${hex}" />`
    );
  }
  for (const rc of icon.rects ?? []) {
    const rx = rc.rx ? ` rx="${rc.rx}"` : '';
    parts.push(
      rc.stroke
        ? `  <rect x="${rc.x}" y="${rc.y}" width="${rc.width}" height="${rc.height}"${rx} fill="none" stroke="${hex}" stroke-width="${rc.strokeWidth ?? 1.8}" />`
        : `  <rect x="${rc.x}" y="${rc.y}" width="${rc.width}" height="${rc.height}"${rx} fill="${hex}" />`
    );
  }
  for (const l of icon.lines ?? []) {
    parts.push(
      `  <line x1="${l.x1}" y1="${l.y1}" x2="${l.x2}" y2="${l.y2}" stroke="${hex}" stroke-width="${l.strokeWidth ?? 1.8}" stroke-linecap="round" />`
    );
  }
  for (const pg of icon.polygons ?? []) {
    parts.push(
      pg.stroke
        ? `  <polygon points="${escapeSvgAttr(pg.points)}" fill="none" stroke="${hex}" stroke-width="1.8" stroke-linejoin="round" />`
        : `  <polygon points="${escapeSvgAttr(pg.points)}" fill="${hex}" />`
    );
  }
  for (const pl of icon.polylines ?? []) {
    parts.push(
      `  <polyline points="${escapeSvgAttr(pl.points)}" fill="none" stroke="${hex}" stroke-width="${pl.strokeWidth ?? 1.8}" stroke-linecap="round" stroke-linejoin="round" />`
    );
  }
  parts.push(`</svg>`);
  return parts.join('\n');
}

function collectDocumentVectorIcons(doc: SemanticDocument): Map<string, VectorIconSpec> {
  const map = new Map<string, VectorIconSpec>();
  const add = (icon?: VectorIconSpec) => {
    if (!icon) return;
    const key = getVectorIconCacheKey(icon);
    if (!map.has(key)) map.set(key, icon);
  };
  const walkBlocks = (blocks: BlockNode[]) => {
    for (const b of blocks) {
      switch (b.type) {
        case 'flowDiagram':
          for (const st of b.stages) {
            add(st.icon);
            walkBlocks(st.blocks);
          }
          break;
        case 'visualBox':
          add(b.icon);
          walkBlocks(b.children);
          break;
        case 'visualRow':
          walkBlocks(b.items);
          break;
        case 'visualGrid':
          walkBlocks(b.items);
          break;
        case 'blockquote':
        case 'callout':
          walkBlocks(b.children);
          break;
        case 'list':
          for (const it of b.items) walkBlocks(it.blocks);
          break;
        case 'timeline':
          for (const it of b.items) walkBlocks(it.blocks);
          if (b.footerBlocks) walkBlocks(b.footerBlocks);
          break;
      }
    }
  };
  const walkSections = (sections: DocumentSection[]) => {
    for (const s of sections) {
      walkBlocks(s.blocks);
      if (s.subsections.length > 0) walkSections(s.subsections);
    }
  };
  walkSections(doc.sections);
  return map;
}

async function rasterizeVectorIconToPng(icon: VectorIconSpec): Promise<PreparedPdfImage | null> {
  if (typeof document === 'undefined' || typeof Image === 'undefined') return null;
  const svgStr = buildVectorIconSvg(icon);
  const srcUrl = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svgStr)}`;
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('Icon SVG load failed'));
      el.src = srcUrl;
    });
    const size = 96;
    const canvas = document.createElement('canvas');
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    ctx.clearRect(0, 0, size, size);
    ctx.drawImage(img, 0, 0, size, size);
    return {
      dataUrl: canvas.toDataURL('image/png'),
      format: 'PNG',
      width: size,
      height: size,
    };
  } catch {
    return null;
  }
}

async function prepareVectorIconsForPdf(
  doc: SemanticDocument
): Promise<Map<string, PreparedPdfImage>> {
  const icons = collectDocumentVectorIcons(doc);
  const out = new Map<string, PreparedPdfImage>();
  if (icons.size === 0 || typeof document === 'undefined') return out;
  await Promise.all(
    Array.from(icons.entries()).map(async ([key, spec]) => {
      const png = await rasterizeVectorIconToPng(spec);
      if (png) out.set(key, png);
    })
  );
  return out;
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
        const childSegs = flattenInlines(node.children, { ...style, href }, refUrlMap);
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
    } else if (b.type === 'visualBox') {
      if (b.title) parts.push(b.title);
      if (b.badge) parts.push(b.badge.text);
      parts.push(extractBlockPlainText(b.children));
    } else if (b.type === 'visualRow') {
      parts.push(extractBlockPlainText(b.items));
    } else if (b.type === 'visualGrid') {
      parts.push(extractBlockPlainText(b.items));
    } else if (b.type === 'list') {
      for (const item of b.items) {
        parts.push(extractBlockPlainText(item.blocks));
      }
    } else if (b.type === 'table') {
      for (const h of b.headers) parts.push(inlinesToPlainText(h.children));
      for (const r of b.rows) {
        for (const c of r) parts.push(inlinesToPlainText(c.children));
      }
    } else if (b.type === 'codeBlock') {
      parts.push(b.code);
    } else if (b.type === 'image' && b.caption) {
      parts.push(b.caption);
    } else if (b.type === 'timeline') {
      if (b.title) parts.push(b.title);
      if (b.subtitle) parts.push(b.subtitle);
      for (const it of b.items) {
        if (it.title) parts.push(it.title);
        parts.push(extractBlockPlainText(it.blocks));
      }
      if (b.footerBlocks) parts.push(extractBlockPlainText(b.footerBlocks));
    } else if (b.type === 'flowDiagram') {
      if (b.title) parts.push(b.title);
      for (const st of b.stages) {
        if (st.title) parts.push(st.title);
        if (st.headerBadge) parts.push(st.headerBadge.text);
        if (st.connectorLabel) parts.push(st.connectorLabel);
        parts.push(extractBlockPlainText(st.blocks));
      }
    }
  }
  return parts.filter(Boolean).join(' ');
}

function documentNeedsUnicodeFont(doc: SemanticDocument): boolean {
  if (doc.title && needsUnicodeVectorFont(doc.title)) return true;
  for (const ref of doc.references) {
    if (needsUnicodeVectorFont(ref.title || ref.label || '')) return true;
  }
  const walk = (sections: DocumentSection[]): boolean => {
    for (const s of sections) {
      if (s.heading && needsUnicodeVectorFont(s.heading)) return true;
      const txt = extractBlockPlainText(s.blocks);
      if (txt && needsUnicodeVectorFont(txt)) return true;
      if (s.subsections.length > 0 && walk(s.subsections)) return true;
    }
    return false;
  };
  return walk(doc.sections);
}

function documentNeedsExtendedUnicodeFont(doc: SemanticDocument): boolean {
  if (doc.title && needsExtendedUnicodeFont(doc.title)) return true;
  for (const ref of doc.references) {
    if (needsExtendedUnicodeFont(ref.title || ref.label || '')) return true;
  }
  const walk = (sections: DocumentSection[]): boolean => {
    for (const s of sections) {
      if (s.heading && needsExtendedUnicodeFont(s.heading)) return true;
      const txt = extractBlockPlainText(s.blocks);
      if (txt && needsExtendedUnicodeFont(txt)) return true;
      if (s.subsections.length > 0 && walk(s.subsections)) return true;
    }
    return false;
  };
  return walk(doc.sections);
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
  prepared: { width: number; height: number; isSvg?: boolean },
  availableWidth: number,
  opts: MediaLayoutOptions
): { drawW: number; drawH: number } {
  const natW = Math.max(1, prepared.width);
  const natH = Math.max(1, prepared.height);
  const aspect = natW / natH;

  const isVectorDiagram = Boolean(prepared.isSvg && Math.max(natW, natH) >= 80);
  const isDiagramOrChart = opts.kind === 'diagram' || opts.kind === 'chart' || isVectorDiagram;
  const maxW = isDiagramOrChart
    ? Math.min(availableWidth * (opts.insideBox ? 0.98 : 0.92), 445)
    : aspect >= 1.85
      ? Math.min(availableWidth * 0.94, 460)
      : Math.min(availableWidth * 0.72, 340);
  const maxH = isDiagramOrChart ? 260 : 225;

  let desiredW: number;
  if (isVectorDiagram) {
    // Vector SVGs stay razor-sharp at larger widths; scale up gently so small SVG labels (9–11px) stay legible
    desiredW = Math.min(maxW, Math.max(natW * 0.92, Math.min(availableWidth * (opts.insideBox ? 0.96 : 0.88), 430)));
  } else if (opts.displayWidth && opts.displayWidth >= 24) {
    desiredW = opts.displayWidth * 0.66;
  } else if (!isDiagramOrChart && Math.max(natW, natH) >= 768) {
    desiredW = natW * 0.36;
  } else {
    desiredW = natW * (isDiagramOrChart ? 0.72 : 0.66);
  }

  desiredW = isVectorDiagram
    ? Math.min(desiredW, maxW)
    : Math.min(desiredW, natW * 0.75, maxW);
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

interface StyledRichUnit {
  logical: string;
  width: number;
  isSpace: boolean;
  isAtomic: boolean;
  atomicDir?: TextDirection;
  bold: boolean;
  italic: boolean;
  code: boolean;
  href?: string;
  badgeTone?: BadgeTone;
}

class PdfLayoutContext {
  public pdf: jsPDF;
  public y = MARGIN_TOP;
  public readonly tocPositions = new Map<string, { pageNumber: number; y: number }>();
  public readonly unicodeFontReady: boolean;
  public readonly extendedFontReady: boolean;

  private readonly pendingTocRows: PendingTocRow[] = [];
  private readonly refUrlMap = new Map<string, string>();
  private readonly docDirection: TextDirection;
  private activeFontFamily: string | null = null;
  private activeFontStyle: FontStyle | null = null;
  private activeFontSize = -1;
  private activeTextColorKey = '';

  constructor(
    private readonly doc: SemanticDocument,
    private readonly toc: DocumentToc,
    private readonly images: Map<string, PreparedPdfImage>,
    private readonly includeSourceLinks: boolean,
    private readonly includeToc: boolean,
    private readonly isMultiConv: boolean,
    unicodeFontBundle: LoadedUnicodeFontBundle | null,
    includeExtendedUnicode = false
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
      putOnlyUsedFonts: true,
      floatPrecision: 2,
    });
    disableJsPdfBuiltinArabicProcessing(this.pdf);

    const registeredFonts = unicodeFontBundle
      ? registerUnicodeFontsOnPdf(this.pdf, unicodeFontBundle, includeExtendedUnicode)
      : { primaryReady: false, extendedReady: false };
    this.unicodeFontReady = registeredFonts.primaryReady;
    this.extendedFontReady = registeredFonts.extendedReady;

    this.pdf.setProperties({
      title: sanitizePdfText(doc.title || 'Exported Document') || 'Exported Document',
      subject: 'Exported structured document',
      creator: 'Exportino',
    });
  }

  public finalizeForOutput(): void {
    if (this.unicodeFontReady || this.extendedFontReady) {
      normalizePdfUnicodeFontCMaps(this.pdf);
    }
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
    const isBold = style === 'bold' || style === 'bolditalic';
    let actualFamily: string = family;
    let resolvedStyle: FontStyle = style;
    if (family === UNICODE_PDF_FONT_FAMILY) {
      actualFamily = isBold ? UNICODE_PDF_FONT_FAMILY_BOLD : UNICODE_PDF_FONT_FAMILY;
      resolvedStyle = 'normal';
    } else if (family === EXTENDED_UNICODE_PDF_FONT_FAMILY) {
      actualFamily = isBold
        ? EXTENDED_UNICODE_PDF_FONT_FAMILY_BOLD
        : EXTENDED_UNICODE_PDF_FONT_FAMILY;
      resolvedStyle = 'normal';
    }
    if (this.activeFontFamily !== actualFamily || this.activeFontStyle !== resolvedStyle) {
      this.pdf.setFont(actualFamily, resolvedStyle);
      this.activeFontFamily = actualFamily;
      this.activeFontStyle = resolvedStyle;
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

  private pickUnicodeFamily(text: string): FontFamily {
    return this.extendedFontReady && needsExtendedUnicodeFont(text)
      ? EXTENDED_UNICODE_PDF_FONT_FAMILY
      : UNICODE_PDF_FONT_FAMILY;
  }

  /**
   * Resolves paragraph/heading base direction with document-context awareness so mixed
   * citations in Persian/RTL documents (like `۳. Vosoughi, Roy و Aral (2018)`) stay naturally
   * RTL even when Latin author names outnumber Persian words.
   */
  private resolveBlockDirection(text: string): TextDirection {
    const detected = detectTextDirection(text);
    if (detected === 'rtl') return 'rtl';
    if (this.docDirection === 'rtl' && /[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF]/.test(text)) {
      const ltrWords = (text.match(/[A-Za-z]{2,}/g) ?? []).length;
      const rtlChars = (text.match(/[\u0600-\u06FF]/g) ?? []).length;
      if (!(ltrWords >= 8 && rtlChars <= 1)) {
        return 'rtl';
      }
    }
    return detected;
  }

  private shouldUseUnicodeVector(text: string): boolean {
    return (
      this.unicodeFontReady &&
      needsUnicodeVectorFont(text) &&
      !requiresCanvasRasterFallback(text, true)
    );
  }

  private emitVisualToken(
    visual: string,
    logical: string,
    needsActualText: boolean,
    x: number,
    baselineY: number
  ): void {
    if (!visual) return;
    if (needsActualText && logical) {
      const pdfInternal = this.pdf.internal as unknown as { out?: (s: string) => void };
      if (typeof pdfInternal?.out === 'function') {
        pdfInternal.out(`/Span << /ActualText ${encodePdfActualTextHex(logical)} >> BDC`);
        this.pdf.text(visual, x, baselineY, VISUAL_TEXT_OPTS);
        pdfInternal.out('EMC');
        return;
      }
    }
    this.pdf.text(visual, x, baselineY, VISUAL_TEXT_OPTS);
  }

  /**
   * Wraps Unicode text (Persian/Arabic/mixed RTL+LTR) into visual lines using real Vazirmatn
   * (or DejaVuSans extended) shaped glyph metrics so wrapping never overflows or clips.
   */
  private wrapUnicodeLines(
    text: string,
    maxWidth: number,
    fontSize: number,
    bold: boolean,
    baseDir: TextDirection
  ): string[] {
    const style: FontStyle = bold ? 'bold' : 'normal';
    const safeWidth = Math.max(20, maxWidth);

    const measureCandidate = (candidate: string): number => {
      const tokens = tokenizeLineForPdfBidi(candidate, baseDir);
      let sum = 0;
      for (const tok of tokens) {
        this.applyTextStyle(this.pickUnicodeFamily(tok.visual), style, fontSize);
        sum += this.pdf.getTextWidth(tok.visual);
      }
      return sum;
    };

    const lines: string[] = [];
    for (const para of text.split('\n')) {
      const words = para.split(/\s+/).filter(Boolean);
      if (words.length === 0) {
        lines.push('');
        continue;
      }

      const pushBrokenLongWord = (longWord: string): string => {
        const chars = Array.from(longWord);
        let piece = '';
        for (const ch of chars) {
          if (piece && measureCandidate(piece + ch) > safeWidth) {
            lines.push(piece);
            piece = ch;
          } else {
            piece += ch;
          }
        }
        return piece;
      };

      let current = words[0];
      if (measureCandidate(current) > safeWidth) {
        current = pushBrokenLongWord(current);
      }

      for (let i = 1; i < words.length; i++) {
        const nextWord = words[i];
        const candidate = `${current} ${nextWord}`;
        if (measureCandidate(candidate) <= safeWidth) {
          current = candidate;
        } else {
          if (current) lines.push(current);
          current = nextWord;
          if (measureCandidate(current) > safeWidth) {
            current = pushBrokenLongWord(current);
          }
        }
      }
      if (current) lines.push(current);
    }

    return lines;
  }

  /**
   * Draws a single line of selectable, searchable vector Unicode text with full UAX #9 BiDi
   * layout and per-RTL-word `/ActualText` preservation. Returns rendered line width in points.
   */
  private drawUnicodeVectorLine(
    line: string,
    x: number,
    baselineY: number,
    width: number,
    opts: {
      fontSize: number;
      bold?: boolean;
      color: Rgb;
      direction: TextDirection;
      align: 'left' | 'center' | 'right';
    }
  ): number {
    const style: FontStyle = opts.bold ? 'bold' : 'normal';
    const { positioned, totalWidth } = layoutBidiLineLogical(
      line,
      opts.direction,
      opts.align,
      x,
      width,
      (vis) => {
        this.applyTextStyle(this.pickUnicodeFamily(vis), style, opts.fontSize);
        return this.pdf.getTextWidth(vis);
      }
    );

    for (const item of positioned) {
      this.applyTextStyle(
        this.pickUnicodeFamily(item.token.visual),
        style,
        opts.fontSize,
        opts.color
      );
      this.emitVisualToken(
        item.token.visual,
        item.token.logical,
        item.token.needsActualText,
        item.x,
        baselineY
      );
    }

    return totalWidth;
  }

  /**
   * Truncates a Unicode string cleanly to fit within `maxWidth` in Vazirmatn / DejaVuSans.
   */
  private truncateUnicodeToWidth(
    text: string,
    maxWidth: number,
    fontSize: number,
    bold: boolean,
    dir: TextDirection
  ): { fitted: string; width: number } {
    const style: FontStyle = bold ? 'bold' : 'normal';
    const measure = (s: string) => {
      const toks = tokenizeLineForPdfBidi(s, dir);
      let sum = 0;
      for (const t of toks) {
        this.applyTextStyle(this.pickUnicodeFamily(t.visual), style, fontSize);
        sum += this.pdf.getTextWidth(t.visual);
      }
      return sum;
    };

    const fullW = measure(text);
    if (fullW <= maxWidth) return { fitted: text, width: fullW };

    const chars = Array.from(text);
    let lo = 0;
    let hi = chars.length;
    while (lo < hi) {
      const mid = (lo + hi + 1) >>> 1;
      const cand = `${chars.slice(0, mid).join('').trimEnd()}...`;
      if (measure(cand) <= maxWidth) {
        lo = mid;
      } else {
        hi = mid - 1;
      }
    }
    const fitted = `${chars.slice(0, lo).join('').trimEnd()}...`;
    return { fitted, width: measure(fitted) };
  }

  /**
   * Measures wrapped height of a plain/Unicode string without drawing (used for atomic image
   * row + caption page-break calculations).
   */
  private measurePlainOrUnicodeHeight(
    text: string,
    width: number,
    fontSize: number,
    lineHeight: number,
    bold = false
  ): number {
    const trimmed = text.trim();
    if (!trimmed) return 0;

    if (this.shouldUseUnicodeVector(trimmed)) {
      const cleaned = sanitizeUnicodeVectorText(trimmed);
      const dir = this.resolveBlockDirection(cleaned);
      const lines = this.wrapUnicodeLines(cleaned, width, fontSize, bold, dir);
      return Math.max(1, lines.length) * lineHeight;
    }

    const sanitized = sanitizePdfText(trimmed);
    if (!sanitized) return 0;
    this.applyTextStyle('helvetica', bold ? 'bold' : 'normal', fontSize);
    const lines = this.pdf.splitTextToSize(sanitized, Math.max(24, width)) as string[];
    return Math.max(1, lines.length) * lineHeight;
  }

  /**
   * Renders a plain string block as real selectable vector text:
   * - Embedded subsetted `Vazirmatn` for Persian, Arabic & mixed RTL/LTR (with `DejaVuSans` fallback for Hebrew/Cyrillic/Greek)
   * - Built-in `helvetica` for pure Latin/WinAnsi
   * - Compact canvas fallback ONLY for rare scripts absent from bundled fonts (CJK/Thai/Indic)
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

    const dir = this.resolveBlockDirection(trimmed);
    const align = opts.align ?? (dir === 'rtl' ? 'right' : 'left');

    if (requiresCanvasRasterFallback(trimmed, this.unicodeFontReady)) {
      const slices = renderRareScriptBlockToImages(trimmed, width, {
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
            'MEDIUM'
          );
          this.y += img.height + 2;
        }
        return;
      }
    }

    if (this.shouldUseUnicodeVector(trimmed)) {
      const cleaned = sanitizeUnicodeVectorText(trimmed);
      if (!cleaned) return;
      const lines = this.wrapUnicodeLines(cleaned, width, opts.fontSize, Boolean(opts.bold), dir);
      for (const line of lines) {
        this.ensureSpace(opts.lineHeight + 2);
        if (line) {
          this.drawUnicodeVectorLine(line, x, this.y + opts.fontSize, width, {
            fontSize: opts.fontSize,
            bold: opts.bold,
            color: opts.color,
            direction: dir,
            align,
          });
        }
        this.y += opts.lineHeight;
      }
      return;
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
    // Only force a dedicated TOC page when the TOC is substantial; compact TOCs flow cleanly
    // into Section 1 on Page 1 without leaving half of Page 1 blank!
    if (this.toc.entries.length >= 8 || this.y > PAGE_HEIGHT * 0.52) {
      this.addPage();
    } else {
      this.y += 18;
    }
  }

  private renderTitleHeader(): void {
    const title = this.doc.title || 'Exported Document';
    const titleDir = this.resolveBlockDirection(title);
    const isRtlTitle = titleDir === 'rtl';
    this.y = MARGIN_TOP - 6;

    // Accent bar above title (aligned to reading direction)
    this.pdf.setFillColor(...COLORS.accent);
    const barX = isRtlTitle ? MARGIN_X + CONTENT_WIDTH - 38 : MARGIN_X;
    this.pdf.rect(barX, this.y, 38, 3, 'F');
    this.y += 14;

    if (requiresCanvasRasterFallback(title, this.unicodeFontReady)) {
      const slices = renderRareScriptBlockToImages(title, CONTENT_WIDTH, {
        fontSizePt: 20,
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
          'MEDIUM'
        );
        this.y += img.height + 4;
      }
      if (slices.length > 0) this.y += 4;
    } else if (this.shouldUseUnicodeVector(title)) {
      const cleaned = sanitizeUnicodeVectorText(title);
      const lines = this.wrapUnicodeLines(cleaned, CONTENT_WIDTH, 19, true, titleDir);
      for (const line of lines) {
        this.drawUnicodeVectorLine(line, MARGIN_X, this.y + 16, CONTENT_WIDTH, {
          fontSize: 19,
          bold: true,
          color: COLORS.ink,
          direction: titleDir,
          align: isRtlTitle ? 'right' : 'left',
        });
        this.y += 24;
      }
      this.y += 2;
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

    const isRtlDoc = this.docDirection === 'rtl';
    this.ensureSpace(48);
    if (isRtlDoc && this.unicodeFontReady) {
      this.drawUnicodeVectorLine('فهرست مطالب', MARGIN_X, this.y + 8, CONTENT_WIDTH, {
        fontSize: 10.5,
        bold: true,
        color: COLORS.accent,
        direction: 'rtl',
        align: 'right',
      });
    } else {
      this.applyTextStyle('helvetica', 'bold', 9.5, COLORS.accent);
      this.pdf.text('TABLE OF CONTENTS', MARGIN_X, this.y + 8);
    }
    this.y += 15;

    this.pdf.setDrawColor(...COLORS.border);
    this.pdf.setLineWidth(0.6);
    this.pdf.line(MARGIN_X, this.y, MARGIN_X + CONTENT_WIDTH, this.y);
    this.y += 10;

    for (const entry of entries) {
      const isTop = entry.depth === 0;
      const fontSize = isTop ? 10.2 : entry.depth === 1 ? 9.3 : 8.7;
      const rowHeight = isTop ? 20 : 17;
      const indent = entry.depth === 0 ? 0 : entry.depth === 1 ? 16 : 30;

      this.ensureSpace(rowHeight + 4);
      const tocPage = this.getCurrentPage();
      const rowTopY = this.y;
      const baselineY = rowTopY + fontSize + 2;

      this.applyTextStyle('helvetica', isTop ? 'bold' : 'normal', fontSize - 0.5, COLORS.accent);
      const numText = sanitizePdfText(entry.number);
      const numWidth = Math.max(22, this.pdf.getTextWidth(numText) + 8);
      if (isRtlDoc) {
        this.pdf.text(numText, MARGIN_X + CONTENT_WIDTH - indent, baselineY, { align: 'right' });
      } else {
        this.pdf.text(numText, MARGIN_X + indent, baselineY);
      }

      const maxTitleWidth = Math.max(
        120,
        CONTENT_WIDTH - indent - numWidth - TOC_PAGE_NUM_COLUMN_WIDTH - 18
      );
      const titleX = isRtlDoc
        ? MARGIN_X + TOC_PAGE_NUM_COLUMN_WIDTH + 18
        : MARGIN_X + indent + numWidth;

      let renderedTitleWidth = 0;
      if (requiresCanvasRasterFallback(entry.title, this.unicodeFontReady)) {
        const entryDir = this.resolveBlockDirection(entry.title);
        const slices = renderRareScriptBlockToImages(entry.title, maxTitleWidth, {
          fontSizePt: fontSize,
          fontWeight: isTop ? 'bold' : 'normal',
          colorCss: isTop ? '#0f172a' : '#334155',
          lineHeight: 1.25,
          maxSliceHeightPt: rowHeight - 2,
          direction: entryDir,
          align: isRtlDoc || entryDir === 'rtl' ? 'right' : 'left',
        });
        const img = slices[0];
        if (img) {
          const drawH = Math.min(rowHeight - 2, img.height);
          const drawW = Math.min(maxTitleWidth, (img.width / img.height) * drawH);
          const drawX = isRtlDoc ? titleX + maxTitleWidth - drawW : titleX;
          this.pdf.addImage(
            img.dataUrl,
            img.format,
            drawX,
            rowTopY + 1,
            drawW,
            drawH,
            undefined,
            'MEDIUM'
          );
          renderedTitleWidth = drawW;
        }
      } else if (this.shouldUseUnicodeVector(entry.title)) {
        const cleanedTitle = sanitizeUnicodeVectorText(entry.title);
        const entryDir = this.resolveBlockDirection(cleanedTitle);
        const { fitted } = this.truncateUnicodeToWidth(
          cleanedTitle,
          maxTitleWidth,
          fontSize,
          isTop,
          entryDir
        );
        renderedTitleWidth = this.drawUnicodeVectorLine(fitted, titleX, baselineY, maxTitleWidth, {
          fontSize,
          bold: isTop,
          color: isTop ? COLORS.ink : COLORS.body,
          direction: entryDir,
          align: isRtlDoc ? 'right' : 'left',
        });
      } else {
        this.applyTextStyle(
          'helvetica',
          isTop ? 'bold' : 'normal',
          fontSize,
          isTop ? COLORS.ink : COLORS.body
        );
        const cleanTitle = sanitizePdfText(entry.title);
        const fitted = this.truncateToWidth(cleanTitle, maxTitleWidth);
        if (isRtlDoc) {
          this.pdf.text(fitted, titleX + maxTitleWidth, baselineY, { align: 'right' });
        } else {
          this.pdf.text(fitted, titleX, baselineY);
        }
        renderedTitleWidth = this.pdf.getTextWidth(fitted);
      }

      this.pendingTocRows.push({
        entry,
        tocPage,
        rowTopY,
        baselineY,
        indent,
        titleX: isRtlDoc ? titleX + maxTitleWidth - renderedTitleWidth : titleX,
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

    const isRtlDoc = this.docDirection === 'rtl';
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

      const leaderStart = isRtlDoc
        ? MARGIN_X + pageLabelWidth + 4
        : row.titleX + row.renderedTitleWidth + 6;
      const leaderEnd = isRtlDoc
        ? row.titleX - 6
        : MARGIN_X + CONTENT_WIDTH - pageLabelWidth - 4;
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
        if (isRtlDoc) {
          this.pdf.text(pageLabel, MARGIN_X, row.baselineY);
        } else {
          this.pdf.text(pageLabel, MARGIN_X + CONTENT_WIDTH, row.baselineY, { align: 'right' });
        }

        this.pdf.link(
          MARGIN_X + (isRtlDoc ? 0 : row.indent),
          row.rowTopY,
          CONTENT_WIDTH - row.indent,
          row.rowHeight,
          { pageNumber: pageNum }
        );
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

    this.renderBlockSequence(section.blocks, MARGIN_X, CONTENT_WIDTH, section.id);

    for (const sub of section.subsections) {
      this.renderSection(sub);
    }
  }

  /**
   * Renders a sequence of BlockNodes while grouping consecutive preserved images
   * into intelligent multi-column rows when space and aspect ratios permit.
   */
  private renderBlockSequence(
    blocks: BlockNode[],
    x: number,
    width: number,
    sectionId?: string,
    opts?: { compact?: boolean; alignOverride?: 'left' | 'center' | 'right'; bgColorCss?: string }
  ): void {
    const grouped = groupBlocksWithImageRuns(blocks);
    for (let idx = 0; idx < grouped.length; idx++) {
      const entry = grouped[idx];
      if (entry.kind === 'imageRun') {
        this.renderImageRun(entry.images, x, width);
      } else {
        const block = entry.block;
        // Keep short introductory lead-in paragraphs attached to the image run immediately following them
        const nextEntry = grouped[idx + 1];
        if (block.type === 'paragraph' && nextEntry?.kind === 'imageRun') {
          const introText = inlinesToPlainText(block.children, this.refUrlMap).trim();
          if (introText.length > 0 && introText.length <= 150) {
            const firstRowEstH = this.estimateFirstImageRowHeight(nextEntry.images, width);
            const introEstH = introText.length > 75 ? 36 : 22;
            if (
              this.y + introEstH + firstRowEstH > MAX_Y &&
              this.y > MARGIN_TOP + 2 &&
              introEstH + firstRowEstH <= MAX_Y - MARGIN_TOP
            ) {
              this.addPage();
            }
          }
        }
        if (block.type === 'heading' && sectionId) {
          const blockToc = this.toc.blockHeadingEntryMap.get(
            `${sectionId}::block-${entry.originalIndex}`
          );
          const headingText = inlinesToPlainText(block.children, this.refUrlMap);
          if (headingText) {
            this.renderHeading(headingText, block.level, blockToc);
          }
        } else {
          this.renderBlock(block, x, width, opts);
        }
      }
    }
  }

  private estimateFirstImageRowHeight(images: ImageBlockNode[], width: number): number {
    if (images.length === 0) return 0;
    const rows = planImageRows(
      images.map((img, idx) => {
        const prep = img.relativePath ? this.images.get(img.relativePath) : undefined;
        const caption = img.caption && img.caption !== img.alt ? img.caption : undefined;
        return {
          index: idx,
          width: prep?.width ?? img.width ?? img.displayWidth ?? 640,
          height: prep?.height ?? img.height ?? img.displayHeight ?? 420,
          displayWidth: img.displayWidth,
          displayHeight: img.displayHeight,
          caption,
        };
      }),
      {
        ...PDF_IMAGE_LAYOUT_DEFAULTS,
        availableWidth: width,
      }
    );
    const first = rows[0];
    if (!first) return 0;
    const hasCap = first.items.some((c) => {
      const img = images[c.index];
      return Boolean(img.caption && img.caption !== img.alt);
    });
    return first.rowHeight + (hasCap ? 20 : 0) + 12;
  }

  private renderHeading(text: string, level: number, tocEntry?: TocEntry): void {
    const clamped = Math.max(2, Math.min(4, level));
    const fontSize = clamped === 2 ? 14 : clamped === 3 ? 11.8 : 10.6;
    const spaceBefore = clamped === 2 ? 16 : clamped === 3 ? 12 : 9;
    const lineHeight = fontSize * 1.35;

    this.ensureSpace(spaceBefore + lineHeight * 2 + 28);
    if (this.y > MARGIN_TOP + 2) {
      this.y += spaceBefore;
    }

    if (tocEntry) {
      this.tocPositions.set(tocEntry.id, { pageNumber: this.getCurrentPage(), y: this.y });
    }

    const dir = this.resolveBlockDirection(text);
    const prefix =
      tocEntry && this.includeToc
        ? dir === 'rtl'
          ? `${tocEntry.number}.\u200F `
          : `${tocEntry.number}. `
        : '';
    const fullTitle = `${prefix}${text}`;

    if (requiresCanvasRasterFallback(fullTitle, this.unicodeFontReady)) {
      const slices = renderRareScriptBlockToImages(fullTitle, CONTENT_WIDTH, {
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
          'MEDIUM'
        );
        this.y += img.height + 4;
      }
      if (slices.length > 0) this.y += 1;
    } else if (this.shouldUseUnicodeVector(fullTitle)) {
      const headingColor = clamped === 2 ? COLORS.ink : COLORS.body;
      const cleaned = sanitizeUnicodeVectorText(fullTitle);
      const lines = this.wrapUnicodeLines(cleaned, CONTENT_WIDTH, fontSize, true, dir);
      for (const line of lines) {
        this.ensureSpace(lineHeight + 8);
        this.drawUnicodeVectorLine(line, MARGIN_X, this.y + fontSize, CONTENT_WIDTH, {
          fontSize,
          bold: true,
          color: headingColor,
          direction: dir,
          align: dir === 'rtl' ? 'right' : 'left',
        });
        this.y += lineHeight;
      }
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
      const useUni = this.shouldUseUnicodeVector(item.label);
      const displayLabel = useUni
        ? sanitizeUnicodeVectorText(item.label).trim() || 'Original source'
        : sanitizePdfText(item.label).trim() || 'Original source';

      let pillW: number;
      if (useUni) {
        const dir = detectTextDirection(displayLabel);
        const { width: w } = this.truncateUnicodeToWidth(displayLabel, CONTENT_WIDTH - 14, 8, false, dir);
        pillW = Math.min(CONTENT_WIDTH, w + 14);
      } else {
        this.applyTextStyle('helvetica', 'normal', 8);
        pillW = Math.min(CONTENT_WIDTH, this.pdf.getTextWidth(displayLabel) + 14);
      }

      if (cursorX + pillW > MARGIN_X + CONTENT_WIDTH) {
        this.y += pillH + 4;
        this.ensureSpace(pillH + 4);
        cursorX = MARGIN_X;
      }

      this.pdf.setFillColor(...COLORS.accentSoft);
      this.pdf.setDrawColor(...COLORS.borderStrong);
      this.pdf.setLineWidth(0.5);
      this.pdf.roundedRect(cursorX, this.y, pillW, pillH, 3, 3, 'FD');

      if (useUni) {
        const dir = detectTextDirection(displayLabel);
        const { fitted } = this.truncateUnicodeToWidth(displayLabel, pillW - 10, 8, false, dir);
        this.drawUnicodeVectorLine(fitted, cursorX + 5, this.y + 10.5, pillW - 10, {
          fontSize: 8,
          bold: false,
          color: COLORS.accent,
          direction: dir,
          align: 'center',
        });
      } else {
        this.setTextColorCached(COLORS.accent);
        this.pdf.text(this.truncateToWidth(displayLabel, pillW - 10), cursorX + 7, this.y + 10.5);
      }
      this.pdf.link(cursorX, this.y, pillW, pillH, { url: item.url });

      cursorX += pillW + 6;
    }

    this.y += pillH + 8;
  }

  private renderBlock(
    block: BlockNode,
    x: number,
    width: number,
    opts?: { compact?: boolean; alignOverride?: 'left' | 'center' | 'right'; bgColorCss?: string }
  ): void {
    switch (block.type) {
      case 'heading': {
        const txt = inlinesToPlainText(block.children, this.refUrlMap);
        if (txt) {
          if (opts?.compact) {
            const hDir = this.resolveBlockDirection(txt);
            this.renderPlainOrUnicodeText(txt, x, width, {
              fontSize: 10.5,
              lineHeight: 14.5,
              bold: true,
              color: COLORS.ink,
              colorCss: '#0f172a',
              align: opts.alignOverride ?? (hDir === 'rtl' ? 'right' : 'left'),
              bgColorCss: opts.bgColorCss,
            });
            this.y += 3;
          } else {
            this.renderHeading(txt, block.level);
          }
        }
        return;
      }
      case 'paragraph': {
        const fontSize = block.size === 'xs' ? 8.1 : block.size === 'sm' ? 9.0 : opts?.compact ? 9.2 : 10;
        const lineHeight = block.size === 'xs' ? 11.8 : block.size === 'sm' ? 13.2 : opts?.compact ? 13.4 : 15.2;
        const color: Rgb =
          block.tone === 'danger'
            ? [185, 28, 28]
            : block.tone === 'muted'
              ? COLORS.muted
              : COLORS.body;
        const explicitAlign: 'left' | 'center' | 'right' | undefined =
          block.align === 'center'
            ? 'center'
            : block.align === 'end'
              ? 'right'
              : opts?.alignOverride;
        this.renderRichInlines(
          block.children,
          x,
          width,
          fontSize,
          lineHeight,
          color,
          opts?.bgColorCss ?? '#ffffff',
          explicitAlign
        );
        this.y += opts?.compact ? 2.5 : 7;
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
        if (block.snapshotRelativePath && this.images.has(block.snapshotRelativePath)) {
          this.renderEmbeddedMedia(block.snapshotRelativePath, block.title, undefined, x, width, {
            kind: 'diagram',
            align: 'center',
          });
          return;
        }
        this.renderCallout(block.variant, block.title, block.children, x, width);
        return;
      }
      case 'list': {
        const start = block.start ?? 1;
        const listFontSize = opts?.compact ? 9.1 : 10;
        const listLineH = opts?.compact ? 13.2 : 14.8;
        const itemGap = opts?.compact ? 2 : 3;
        for (let idx = 0; idx < block.items.length; idx++) {
          const item = block.items[idx];
          const itemPlain = extractBlockPlainText(item.blocks);
          const isRtlItem = this.resolveBlockDirection(itemPlain) === 'rtl';
          const marker = block.ordered ? `${start + idx}.` : '-';
          this.ensureSpace(listLineH + 2);
          const markerW = block.ordered ? 18 : 12;
          this.applyTextStyle('helvetica', 'bold', opts?.compact ? 8.8 : 9.5, COLORS.accent);

          if (isRtlItem) {
            this.pdf.text(marker, x + width - 2, this.y + listFontSize + 0.5, { align: 'right' });
          } else {
            this.pdf.text(marker, x + 2, this.y + listFontSize + 0.5);
          }

          const contentX = isRtlItem ? x : x + markerW;
          const contentW = Math.max(40, width - markerW);

          if (item.blocks.length > 0 && item.blocks[0].type === 'paragraph') {
            this.renderRichInlines(
              item.blocks[0].children,
              contentX,
              contentW,
              listFontSize,
              listLineH,
              COLORS.body,
              opts?.bgColorCss ?? '#ffffff'
            );
            this.y += itemGap;
            if (item.blocks.length > 1) {
              this.renderBlockSequence(item.blocks.slice(1), contentX, contentW, undefined, opts);
            }
          } else {
            this.renderBlockSequence(item.blocks, contentX, contentW, undefined, opts);
          }
        }
        this.y += opts?.compact ? 2 : 5;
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
        const prepared = block.relativePath ? this.images.get(block.relativePath) : undefined;
        const isVectorImg = Boolean(
          block.isSvg || (prepared?.isSvg && Math.max(prepared.width, prepared.height) >= 80)
        );
        this.renderEmbeddedMedia(
          block.relativePath,
          block.caption && block.caption !== block.alt ? block.caption : undefined,
          block.status === 'unavailable'
            ? block.warningMessage || `Image unavailable: ${block.alt}`
            : undefined,
          x,
          width,
          {
            kind: isVectorImg ? 'diagram' : 'image',
            displayWidth: block.displayWidth,
            displayHeight: block.displayHeight,
            align: isVectorImg ? 'center' : opts?.alignOverride ?? (this.docDirection === 'rtl' ? 'right' : 'left'),
            insideBox: opts?.compact,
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
      case 'visualBox': {
        this.renderVisualBox(block, x, width, opts?.compact);
        return;
      }
      case 'visualRow': {
        this.renderVisualRow(block, x, width, opts?.compact);
        return;
      }
      case 'visualGrid': {
        this.renderVisualGrid(block, x, width, opts?.compact);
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
   * Lays out a contiguous run of preserved images using the context-aware multi-column planner.
   * Balances readability, aspect-ratio compatibility, caption clarity, and atomic page breaks.
   */
  private renderImageRun(images: ImageBlockNode[], x: number, width: number): void {
    if (images.length === 0) return;

    if (images.length === 1) {
      this.renderBlock(images[0], x, width);
      return;
    }

    const layoutInputs: ImageLayoutInput[] = images.map((img, idx) => {
      const prep = img.relativePath ? this.images.get(img.relativePath) : undefined;
      const caption = img.caption && img.caption !== img.alt ? img.caption : undefined;
      return {
        index: idx,
        width: prep?.width ?? img.width ?? img.displayWidth ?? 640,
        height: prep?.height ?? img.height ?? img.displayHeight ?? 420,
        displayWidth: img.displayWidth,
        displayHeight: img.displayHeight,
        caption,
      };
    });

    const rows = planImageRows(layoutInputs, {
      ...PDF_IMAGE_LAYOUT_DEFAULTS,
      availableWidth: width,
    });

    for (const row of rows) {
      if (row.columns === 1) {
        const imgBlock = images[row.items[0].index];
        this.renderBlock(imgBlock, x, width);
        continue;
      }

      // Multi-column (2 or 3 across) equal-height row
      const captionFontSize = 8.2;
      const captionLineHeight = 11.5;

      // Check if all images in this row have prepared binary payloads; fallback individually if not
      const resolvedCells = row.items.map((cell) => {
        const block = images[cell.index];
        const prepared = block.relativePath ? this.images.get(block.relativePath) : undefined;
        const caption = block.caption && block.caption !== block.alt ? block.caption : undefined;
        return { cell, block, prepared, caption };
      });

      if (resolvedCells.some((c) => !c.prepared)) {
        for (const c of resolvedCells) {
          this.renderBlock(c.block, x, width);
        }
        continue;
      }

      // Compute exact max caption height across columns so the entire row + captions break atomically
      let maxCaptionH = 0;
      for (const c of resolvedCells) {
        if (c.caption) {
          const capH = this.measurePlainOrUnicodeHeight(
            c.caption,
            c.cell.drawWidth,
            captionFontSize,
            captionLineHeight,
            false
          );
          if (capH > maxCaptionH) maxCaptionH = capH;
        }
      }

      const captionBlockH = maxCaptionH > 0 ? 5 + maxCaptionH : 0;
      const totalRowH = row.rowHeight + captionBlockH + 10;
      this.ensureSpace(totalRowH);

      const rowStartY = this.y;
      const rowStartX = x + Math.max(0, (width - row.totalWidth) / 2);

      // In RTL documents, flow row columns right-to-left (1st image on right, 2nd on left)
      const orderedCells =
        this.docDirection === 'rtl' ? [...resolvedCells].reverse() : resolvedCells;

      let cursorX = rowStartX;
      let deepestCaptionY = rowStartY + row.rowHeight;

      for (const entry of orderedCells) {
        const { cell, block, prepared, caption } = entry;
        if (!prepared) continue;

        this.pdf.addImage(
          prepared.dataUrl,
          prepared.format,
          cursorX,
          rowStartY,
          cell.drawWidth,
          cell.drawHeight,
          block.relativePath,
          prepared.format === 'PNG' ? 'MEDIUM' : 'FAST'
        );
        this.pdf.setDrawColor(...COLORS.border);
        this.pdf.setLineWidth(0.5);
        this.pdf.rect(cursorX, rowStartY, cell.drawWidth, cell.drawHeight, 'S');

        if (caption) {
          const savedY = this.y;
          this.y = rowStartY + row.rowHeight + 4;
          const capDir = this.resolveBlockDirection(caption);
          this.renderPlainOrUnicodeText(caption, cursorX, cell.drawWidth, {
            fontSize: captionFontSize,
            lineHeight: captionLineHeight,
            italic: true,
            color: COLORS.muted,
            colorCss: '#64748b',
            align: capDir === 'rtl' ? 'right' : 'center',
          });
          if (this.y > deepestCaptionY) deepestCaptionY = this.y;
          this.y = savedY;
        }

        cursorX += cell.drawWidth + row.gap;
      }

      this.y = Math.max(rowStartY + row.rowHeight, deepestCaptionY) + 9;
    }
  }

  /**
   * Builds wrapped lines of logical styled units for Unicode/Persian/mixed RTL+LTR rich
   * paragraphs and table cells. Word-by-word wrapping uses real shaped glyph widths while
   * final UAX #9 BiDi + Paired Bracket reordering runs across each complete wrapped line in
   * `drawUnicodeRichLine`.
   */
  private buildUnicodeRichLines(
    segments: InlineSegment[],
    maxWidth: number,
    fontSize: number,
    baseDir: TextDirection,
    forceBold = false
  ): StyledRichUnit[][] {
    const safeWidth = Math.max(22, maxWidth);
    const allUnits: Array<StyledRichUnit | { lineBreak: true }> = [];

    const measureUnicodeWord = (word: string, bold: boolean, size: number, dir: TextDirection): number => {
      const style: FontStyle = bold ? 'bold' : 'normal';
      const toks = tokenizeLineForPdfBidi(word, dir);
      let sum = 0;
      for (const tok of toks) {
        this.applyTextStyle(this.pickUnicodeFamily(tok.visual), style, size);
        sum += this.pdf.getTextWidth(tok.visual);
      }
      return sum;
    };

    for (const seg of segments) {
      if (seg.lineBreak) {
        allUnits.push({ lineBreak: true });
        continue;
      }

      if (seg.badgeTone) {
        const badgeText = sanitizeUnicodeVectorText(seg.text) || seg.href || '';
        const trimmedBadge = badgeText.trim();
        if (!trimmedBadge) continue;
        const badgeDir = this.resolveBlockDirection(trimmedBadge);
        const w = Math.min(safeWidth, measureUnicodeWord(trimmedBadge, true, fontSize - 1.5, badgeDir) + 12);
        allUnits.push({
          logical: trimmedBadge,
          width: w,
          isSpace: false,
          isAtomic: true,
          atomicDir: badgeDir,
          bold: true,
          italic: false,
          code: false,
          href: seg.href,
          badgeTone: seg.badgeTone,
        });
        continue;
      }

      let raw = sanitizeUnicodeVectorText(seg.text);
      if (!raw.trim() && seg.href) {
        raw = sanitizeUnicodeVectorText(seg.href);
      }
      if (!raw) continue;

      const bold = forceBold || Boolean(seg.bold);
      const italic = Boolean(seg.italic);
      const code = Boolean(seg.code);

      if (code) {
        const trimmedCode = raw.trim();
        if (!trimmedCode) continue;
        const isAsciiCode = PURE_ASCII_RE.test(trimmedCode);
        const codeSize = fontSize - 0.8;
        let textW: number;
        if (isAsciiCode) {
          this.applyTextStyle('courier', bold ? 'bold' : 'normal', codeSize);
          textW = this.pdf.getTextWidth(trimmedCode);
        } else {
          textW = measureUnicodeWord(trimmedCode, bold, codeSize, 'ltr');
        }
        const w = Math.min(safeWidth, textW + 6);
        allUnits.push({
          logical: trimmedCode,
          width: w,
          isSpace: false,
          isAtomic: true,
          atomicDir: 'ltr',
          bold,
          italic,
          code: true,
          href: seg.href,
        });
        continue;
      }

      const style: FontStyle = bold ? 'bold' : 'normal';
      this.applyTextStyle(UNICODE_PDF_FONT_FAMILY, style, fontSize);
      const spaceWidth = this.pdf.getTextWidth(' ');

      const parts = raw.split(/(\s+)/);
      for (const part of parts) {
        if (!part) continue;
        if (/^\s+$/.test(part)) {
          allUnits.push({
            logical: ' ',
            width: spaceWidth,
            isSpace: true,
            isAtomic: false,
            bold,
            italic,
            code: false,
            href: seg.href,
          });
          continue;
        }

        const w = measureUnicodeWord(part, bold, fontSize, baseDir);
        if (w <= safeWidth) {
          allUnits.push({
            logical: part,
            width: w,
            isSpace: false,
            isAtomic: false,
            bold,
            italic,
            code: false,
            href: seg.href,
          });
        } else {
          // Break single oversized token (e.g. long URL in a narrow table cell)
          const chars = Array.from(part);
          let piece = '';
          for (const ch of chars) {
            if (piece && measureUnicodeWord(piece + ch, bold, fontSize, baseDir) > safeWidth) {
              allUnits.push({
                logical: piece,
                width: measureUnicodeWord(piece, bold, fontSize, baseDir),
                isSpace: false,
                isAtomic: false,
                bold,
                italic,
                code: false,
                href: seg.href,
              });
              piece = ch;
            } else {
              piece += ch;
            }
          }
          if (piece) {
            allUnits.push({
              logical: piece,
              width: measureUnicodeWord(piece, bold, fontSize, baseDir),
              isSpace: false,
              isAtomic: false,
              bold,
              italic,
              code: false,
              href: seg.href,
            });
          }
        }
      }
    }

    // Wrap styled units into lines fitting `safeWidth`
    const lines: StyledRichUnit[][] = [[]];
    let currentW = 0;

    for (const item of allUnits) {
      if ('lineBreak' in item) {
        lines.push([]);
        currentW = 0;
        continue;
      }

      const curLine = lines[lines.length - 1];
      if (item.isSpace && curLine.length === 0) continue;

      const extraGap = item.isAtomic ? 2.4 : 0;
      if (!item.isSpace && curLine.length > 0 && currentW + item.width + extraGap > safeWidth) {
        while (curLine.length > 0 && curLine[curLine.length - 1].isSpace) {
          curLine.pop();
        }
        lines.push([item]);
        currentW = item.width + extraGap;
      } else {
        curLine.push(item);
        currentW += item.width + extraGap;
      }
    }

    for (const ln of lines) {
      while (ln.length > 0 && ln[ln.length - 1].isSpace) {
        ln.pop();
      }
    }

    return lines;
  }

  /**
   * Draws a single wrapped line of `StyledRichUnit`s using full Unicode UAX #9 BiDi +
   * Paired Bracket Algorithm across the entire line, keeping PDF emission in exact logical
   * reading order at visual UAX #9 coordinates.
   */
  private drawUnicodeRichLine(
    units: StyledRichUnit[],
    x: number,
    lineTopY: number,
    width: number,
    fontSize: number,
    lineHeight: number,
    defaultColor: Rgb,
    baseDir: TextDirection,
    align: 'left' | 'center' | 'right'
  ): void {
    if (units.length === 0) return;

    const bidiInputs: Array<RichLineBidiInputUnit<StyledRichUnit>> = units.map((u) => ({
      logical: u.logical,
      isAtomic: u.isAtomic,
      atomicDir: u.atomicDir,
      meta: u,
    }));

    const { positioned } = layoutBidiRichLine(
      bidiInputs,
      baseDir,
      align,
      x,
      width,
      (vis, isAtomic, meta) => {
        if (isAtomic) return meta.width;
        this.applyTextStyle(
          this.pickUnicodeFamily(vis),
          meta.bold ? 'bold' : 'normal',
          fontSize
        );
        return this.pdf.getTextWidth(vis);
      },
      2.4
    );

    const baselineY = lineTopY + fontSize;

    for (const slice of positioned) {
      const unit = slice.meta;
      const ux = slice.x;

      if (unit.badgeTone) {
        const tone = BADGE_STYLES[unit.badgeTone] ?? BADGE_STYLES.neutral;
        const pillH = fontSize + 3.5;
        this.pdf.setFillColor(...tone.bg);
        this.pdf.setDrawColor(...tone.border);
        this.pdf.setLineWidth(0.5);
        this.pdf.roundedRect(ux, lineTopY + 0.8, slice.width, pillH, 3, 3, 'FD');
        this.applyTextStyle(
          this.pickUnicodeFamily(slice.visual),
          'bold',
          fontSize - 1.5,
          unit.href ? COLORS.accent : tone.ink
        );
        this.emitVisualToken(
          slice.visual,
          slice.logical,
          slice.needsActualText,
          ux + 6,
          baselineY + 0.3
        );
        if (unit.href) {
          this.pdf.link(ux, lineTopY + 0.8, slice.width, pillH, { url: unit.href });
        }
        continue;
      }

      if (unit.code) {
        const isAsciiCode = PURE_ASCII_RE.test(slice.logical);
        const pillH = fontSize + 3;
        this.pdf.setFillColor(...COLORS.codeInlineBg);
        this.pdf.setDrawColor(...(unit.href ? COLORS.accent : COLORS.border));
        this.pdf.setLineWidth(0.35);
        this.pdf.roundedRect(ux, lineTopY + 1, slice.width, pillH, 2, 2, 'FD');
        this.applyTextStyle(
          isAsciiCode ? 'courier' : this.pickUnicodeFamily(slice.visual),
          unit.bold ? 'bold' : 'normal',
          fontSize - 0.8,
          unit.href ? COLORS.accent : COLORS.ink
        );
        this.emitVisualToken(
          slice.visual,
          slice.logical,
          slice.needsActualText,
          ux + 3,
          baselineY
        );
        if (unit.href) {
          this.pdf.link(ux, lineTopY + 1, slice.width, pillH, { url: unit.href });
        }
        continue;
      }

      this.applyTextStyle(
        this.pickUnicodeFamily(slice.visual),
        unit.bold ? 'bold' : 'normal',
        fontSize,
        unit.href ? COLORS.accent : defaultColor
      );
      this.emitVisualToken(slice.visual, slice.logical, slice.needsActualText, ux, baselineY);

      if (unit.href && !slice.isSpace) {
        this.pdf.setDrawColor(...COLORS.accent);
        this.pdf.setLineWidth(0.35);
        this.pdf.line(ux, baselineY + 1.5, ux + slice.width, baselineY + 1.5);
        this.pdf.link(ux, lineTopY, slice.width, lineHeight, { url: unit.href });
      }
    }
  }

  /**
   * High-performance rich-inline vector renderer:
   * 1. Persian, Arabic & mixed RTL/LTR render as REAL SELECTABLE vector TrueType text
   *    (`Vazirmatn` Regular & Bold, with lazy `DejaVuSans` fallback for Hebrew/Cyrillic/Greek)
   *    using full Unicode UAX #9 BiDi, `/ActualText`, inline code pills, badges, and links!
   * 2. Rare CJK/Thai/Indic scripts fall back to compact raster slices with preserved links.
   * 3. Pure Latin/ASCII uses ultra-fast built-in `helvetica` & `courier` vector text.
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

    if (requiresCanvasRasterFallback(plain, this.unicodeFontReady)) {
      const dir = this.resolveBlockDirection(plain);
      const linkHints = collectSegmentLinkHints(segments);
      const slices = renderRareScriptBlockToImages(plain, width, {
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
            'MEDIUM'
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

    if (this.shouldUseUnicodeVector(plain)) {
      const dir = this.resolveBlockDirection(plain);
      const align = explicitAlign ?? (dir === 'rtl' ? 'right' : 'left');
      const lines = this.buildUnicodeRichLines(segments, width, fontSize, dir, false);
      for (const lineUnits of lines) {
        this.ensureSpace(lineHeight + 2);
        this.drawUnicodeRichLine(
          lineUnits,
          x,
          this.y,
          width,
          fontSize,
          lineHeight,
          defaultColor,
          dir,
          align
        );
        this.y += lineHeight;
      }
      return;
    }

    // Fast path: uniform plain Latin text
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

    // Mixed-style Latin line-buffered path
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
    const isRtl = this.resolveBlockDirection(extractBlockPlainText(children)) === 'rtl';
    this.ensureSpace(32);
    const startPage = this.getCurrentPage();
    const startY = this.y;
    this.y += 4;
    const innerX = isRtl ? x + 2 : x + 14;
    this.renderBlockSequence(children, innerX, width - 16);
    const endY = this.y;
    const barX = isRtl ? x + width - 3 : x;
    this.pdf.setFillColor(...COLORS.borderStrong);
    if (this.getCurrentPage() === startPage) {
      this.pdf.rect(barX, startY, 3, Math.max(14, endY - startY - 2), 'F');
    } else {
      // Draw accent bar on the ending page so multi-page blockquotes remain visually framed
      this.pdf.rect(barX, MARGIN_TOP, 3, Math.max(14, endY - MARGIN_TOP - 2), 'F');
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
    const isRtl = this.resolveBlockDirection(sample) === 'rtl';

    // Keep compact callouts intact on one page instead of splitting them awkwardly near the footer
    const innerW = width - 24;
    const estChildrenH = this.measureBlockSequenceHeight(children, Math.max(40, innerW), false);
    const estTitleH = title
      ? this.measurePlainOrUnicodeHeight(title, Math.max(40, innerW), 10, 14, true) + 2
      : 0;
    const estBoxH = estTitleH + estChildrenH + 20;
    this.ensureSpace(Math.min(MAX_Y - MARGIN_TOP - 4, Math.max(48, estBoxH)));

    const startPage = this.getCurrentPage();
    const startY = this.y;
    const innerX = isRtl ? x + 10 : x + 14;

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

    this.renderBlockSequence(children, innerX, innerW);

    const endY = this.y + 4;
    const barX = isRtl ? x + width - 3.5 : x;
    if (this.getCurrentPage() === startPage) {
      const boxH = Math.max(26, endY - startY);
      this.pdf.setDrawColor(...style.border);
      this.pdf.setLineWidth(0.7);
      this.pdf.roundedRect(x, startY, width, boxH, 5, 5, 'S');
      this.pdf.setFillColor(...style.accent);
      this.pdf.rect(barX, startY + 2, 3.5, boxH - 4, 'F');
    } else {
      // Frame the continuation fragment on the current page cleanly
      const contH = Math.max(20, endY - MARGIN_TOP);
      this.pdf.setDrawColor(...style.border);
      this.pdf.setLineWidth(0.7);
      this.pdf.rect(x, MARGIN_TOP, width, contH, 'S');
      this.pdf.setFillColor(...style.accent);
      this.pdf.rect(barX, MARGIN_TOP, 3.5, contH, 'F');
    }
    this.y = endY + 8;
  }

  private renderCodeBlock(code: string, language: string | undefined, x: number, width: number): void {
    const fontSize = 8.4;
    const lineHeight = 12;
    const padX = 10;
    const headerH = language ? 18 : 0;
    const maxCodeW = Math.max(40, width - padX * 2);

    const rawLines = code.replace(/\r\n/g, '\n').split('\n');
    const wrappedLines: Array<{ text: string; isUnicode: boolean }> = [];

    for (const rawLine of rawLines) {
      const expanded = rawLine.replace(/\t/g, '  ');
      if (!expanded) {
        wrappedLines.push({ text: '', isUnicode: false });
        continue;
      }

      if (this.shouldUseUnicodeVector(expanded)) {
        const cleaned = sanitizeUnicodeVectorText(expanded);
        const split = this.wrapUnicodeLines(cleaned, maxCodeW, fontSize, false, 'ltr');
        for (const s of split) {
          wrappedLines.push({ text: s, isUnicode: true });
        }
      } else {
        this.applyTextStyle('courier', 'normal', fontSize);
        const safe = sanitizePdfText(expanded);
        if (!safe) {
          wrappedLines.push({ text: '', isUnicode: false });
        } else {
          const split = this.pdf.splitTextToSize(safe, maxCodeW) as string[];
          for (const s of split) {
            wrappedLines.push({ text: s, isUnicode: false });
          }
        }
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

      let textY = boxY + topBarH + 16;
      for (const line of chunk) {
        if (line.text) {
          if (line.isUnicode) {
            this.drawUnicodeVectorLine(line.text, x + padX, textY, maxCodeW, {
              fontSize,
              bold: false,
              color: COLORS.codeInk,
              direction: 'ltr',
              align: 'left',
            });
          } else {
            this.applyTextStyle('courier', 'normal', fontSize, COLORS.codeInk);
            this.pdf.text(line.text, x + padX, textY);
          }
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
  private computeTableColumnWidths(
    table: TableBlockNode,
    colCount: number,
    totalWidth: number
  ): number[] {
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
   * Full-fidelity vector table renderer supporting:
   * - Real selectable, searchable Persian/Arabic/Hebrew/mixed RTL+LTR cells via `DejaVuSans`
   * - Clickable links (`pdf.link` + teal underline), bold, inline code & badges in ALL cells
   * - Automatic header repetition on page breaks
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
    const lineHeight = 12.2;

    type PreparedCell =
      | {
          mode: 'canvas';
          slice: PreparedPdfImage;
          heightPt: number;
          align: 'left' | 'center' | 'right';
        }
      | {
          mode: 'unicodeVector';
          lines: StyledRichUnit[][];
          heightPt: number;
          dir: TextDirection;
          align: 'left' | 'center' | 'right';
        }
      | {
          mode: 'vector';
          lines: Array<
            Array<{
              text: string;
              width: number;
              bold: boolean;
              italic: boolean;
              code: boolean;
              href?: string;
            }>
          >;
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

      const dir = this.resolveBlockDirection(rawPlain);
      const resolvedAlign: 'left' | 'center' | 'right' =
        explicitAlign ?? (dir === 'rtl' ? 'right' : 'left');

      // Rare CJK/Thai/Indic scripts absent from DejaVuSans -> compact raster fallback
      if (requiresCanvasRasterFallback(rawPlain, this.unicodeFontReady)) {
        const linkHints = collectSegmentLinkHints(segments);
        const slices = renderRareScriptBlockToImages(rawPlain, innerW, {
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

      // Real selectable vector Unicode cell (Persian, Arabic, Hebrew, Cyrillic, Greek, mixed RTL/LTR)
      if (this.shouldUseUnicodeVector(rawPlain)) {
        const richLines = this.buildUnicodeRichLines(segments, innerW, fontSize, dir, isHeader);
        return {
          mode: 'unicodeVector',
          lines: richLines,
          heightPt: Math.max(1, richLines.length) * lineHeight,
          dir,
          align: resolvedAlign,
        };
      }

      // Fast Latin vector rich cell layout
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

      for (const ln of lines) {
        while (ln.length > 0 && /^\s+$/.test(ln[ln.length - 1].text)) {
          ln.pop();
        }
      }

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
            'MEDIUM'
          );
          if (prep.slice.links) {
            for (const lk of prep.slice.links) {
              this.pdf.link(drawX + lk.xPt, drawY + lk.yPt, lk.wPt, lk.hPt, { url: lk.url });
            }
          }
          continue;
        }

        const innerW = Math.max(22, colW - cellPadX * 2);

        if (prep.mode === 'unicodeVector') {
          const defaultColor = isHeader ? COLORS.ink : COLORS.body;
          for (let lIdx = 0; lIdx < prep.lines.length; lIdx++) {
            const lineTopY = rowY + cellPadY + lIdx * lineHeight;
            this.drawUnicodeRichLine(
              prep.lines[lIdx],
              cellX + cellPadX,
              lineTopY,
              innerW,
              fontSize,
              lineHeight,
              defaultColor,
              prep.dir,
              prep.align
            );
          }
          continue;
        }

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
    const captionW = Math.max(drawW, Math.min(width, 240));
    const captionH = caption ? this.measurePlainOrUnicodeHeight(caption, captionW, 8.5, 12, false) + 5 : 0;

    // Atomic page break: keep image and its caption together on the same page
    this.ensureSpace(drawH + captionH + 12);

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
      prepared.format === 'PNG' ? 'MEDIUM' : 'FAST'
    );
    if (!mediaOpts.insideBox) {
      this.pdf.setDrawColor(...COLORS.border);
      this.pdf.setLineWidth(0.5);
      this.pdf.rect(drawX, this.y, drawW, drawH, 'S');
    }
    this.y += drawH + (mediaOpts.insideBox ? 4 : 5);

    if (caption) {
      const capX =
        captionAlign === 'center'
          ? x + (width - captionW) / 2
          : captionAlign === 'right'
            ? x + width - captionW
            : drawX;
      this.renderPlainOrUnicodeText(caption, capX, captionW, {
        fontSize: 8.5,
        lineHeight: 12,
        italic: true,
        color: COLORS.muted,
        colorCss: '#64748b',
        align: captionAlign,
      });
    }
    this.y += mediaOpts.insideBox ? 3 : 8;
  }

  private resolveToneBorderColor(tone?: VisualTone, customRgb?: Rgb): Rgb {
    if (customRgb) return customRgb;
    switch (tone) {
      case 'success':
        return [22, 163, 74];
      case 'danger':
        return [220, 38, 38];
      case 'warning':
        return [217, 119, 6];
      case 'info':
        return [37, 99, 235];
      default:
        return COLORS.borderStrong;
    }
  }

  private measureRichInlinesHeight(
    nodes: InlineNode[],
    width: number,
    fontSize: number,
    lineHeight: number
  ): number {
    const segments = flattenInlines(nodes, {}, this.refUrlMap);
    const plain = segments
      .map((s) => (s.lineBreak ? '\n' : s.text))
      .join('')
      .replace(/[ \t]+/g, ' ')
      .trim();
    if (!plain) return 0;
    const safeW = Math.max(20, width);
    if (this.shouldUseUnicodeVector(plain)) {
      const dir = this.resolveBlockDirection(plain);
      const lines = this.buildUnicodeRichLines(segments, safeW, fontSize, dir, false);
      return Math.max(1, lines.length) * lineHeight;
    }

    // Check if mixed inline styling/pills exist so wrapped line count matches renderRichInlines
    const hasMixedStyle = segments.some((s) => s.code || s.badgeTone || s.bold || s.italic || s.lineBreak);
    if (!hasMixedStyle) {
      this.applyTextStyle('helvetica', 'normal', fontSize);
      const lines = this.pdf.splitTextToSize(sanitizePdfText(plain), safeW) as string[];
      return Math.max(1, lines.length) * lineHeight;
    }

    let lineCount = 1;
    let cursorX = 0;
    for (const seg of segments) {
      if (seg.lineBreak) {
        lineCount += 1;
        cursorX = 0;
        continue;
      }
      if (seg.badgeTone) {
        const badgeText = sanitizePdfText(seg.text) || seg.href || '';
        if (!badgeText) continue;
        this.applyTextStyle('helvetica', 'bold', Math.max(6, fontSize - 1.8));
        const pillW = Math.min(safeW, this.pdf.getTextWidth(badgeText) + 12);
        if (cursorX > 0 && cursorX + pillW > safeW) {
          lineCount += 1;
          cursorX = 0;
        }
        cursorX += pillW + 5;
        continue;
      }
      const txt = sanitizePdfText(seg.text);
      if (!txt) continue;
      const family: FontFamily = seg.code ? 'courier' : 'helvetica';
      const style: FontStyle =
        seg.bold && seg.italic
          ? 'bolditalic'
          : seg.bold
            ? 'bold'
            : seg.italic
              ? 'italic'
              : 'normal';
      const segFontSize = seg.code ? Math.max(6, fontSize - 0.8) : fontSize;
      this.applyTextStyle(family, style, segFontSize);
      const spaceW = this.pdf.getTextWidth(' ');
      const tokens = txt.split(/(\s+)/);
      for (const token of tokens) {
        if (!token) continue;
        const isSpace = /^\s+$/.test(token);
        if (isSpace && cursorX === 0) continue;
        const tokenW = isSpace ? spaceW : this.pdf.getTextWidth(token);
        const extraPad = seg.code && !isSpace ? 5 : 0;
        if (!isSpace && cursorX > 0 && cursorX + tokenW + extraPad > safeW) {
          lineCount += 1;
          cursorX = 0;
        }
        cursorX += tokenW + extraPad;
        if (!isSpace && tokenW > safeW) {
          const extraLines = Math.max(0, Math.ceil(tokenW / safeW) - 1);
          lineCount += extraLines;
          cursorX = tokenW % safeW;
        }
      }
    }
    return Math.max(1, lineCount) * lineHeight;
  }

  private measureBadgePillWidth(text: string, fontSize: number): number {
    const cleaned = this.shouldUseUnicodeVector(text)
      ? sanitizeUnicodeVectorText(text).trim()
      : sanitizePdfText(text).trim();
    if (!cleaned) return 0;
    if (this.shouldUseUnicodeVector(cleaned)) {
      const dir = this.resolveBlockDirection(cleaned);
      const toks = tokenizeLineForPdfBidi(cleaned, dir);
      let w = 0;
      for (const tok of toks) {
        this.applyTextStyle(this.pickUnicodeFamily(tok.visual), 'bold', fontSize);
        w += this.pdf.getTextWidth(tok.visual);
      }
      return w + 14;
    }
    this.applyTextStyle('helvetica', 'bold', fontSize);
    return this.pdf.getTextWidth(cleaned) + 14;
  }

  private drawBadgePill(
    text: string,
    tone: BadgeTone,
    x: number,
    topY: number,
    fontSize = 7.8,
    maxWidth?: number
  ): number {
    const style = BADGE_STYLES[tone] ?? BADGE_STYLES.neutral;
    const pillH = fontSize + 5.6;
    const rawW = this.measureBadgePillWidth(text, fontSize);
    if (rawW <= 0) return 0;
    const pillW = maxWidth !== undefined ? Math.max(24, Math.min(rawW, maxWidth)) : rawW;
    const rx = pillH / 2;

    this.pdf.setFillColor(...style.bg);
    this.pdf.setDrawColor(...style.border);
    this.pdf.setLineWidth(0.55);
    this.pdf.roundedRect(x, topY, pillW, pillH, rx, rx, 'FD');

    const baselineY = topY + (pillH + fontSize * 0.72) / 2;
    const innerTextW = Math.max(10, pillW - 10);
    if (this.shouldUseUnicodeVector(text)) {
      const cleaned = sanitizeUnicodeVectorText(text).trim();
      const dir = this.resolveBlockDirection(cleaned);
      const displayText =
        rawW > pillW
          ? this.truncateUnicodeToWidth(cleaned, innerTextW, fontSize, true, dir).fitted
          : cleaned;
      this.drawUnicodeVectorLine(displayText, x, baselineY, pillW, {
        fontSize,
        bold: true,
        color: style.ink,
        direction: dir,
        align: 'center',
      });
    } else {
      this.applyTextStyle('helvetica', 'bold', fontSize, style.ink);
      const cleaned = sanitizePdfText(text).trim();
      const displayText = rawW > pillW ? this.truncateToWidth(cleaned, innerTextW) : cleaned;
      this.pdf.text(displayText, x + pillW / 2, baselineY, { align: 'center' });
    }
    return pillW;
  }

  private drawVectorIcon(
    icon: VectorIconSpec,
    centerX: number,
    topY: number,
    displaySizePt: number
  ): void {
    const key = getVectorIconCacheKey(icon);
    const prepared = this.images.get(key);
    if (!prepared) return;
    this.pdf.addImage(
      prepared.dataUrl,
      'PNG',
      centerX - displaySizePt / 2,
      topY,
      displaySizePt,
      displaySizePt,
      key,
      'FAST'
    );
  }

  private drawHeaderRowWithBadge(
    title: string,
    badge: { text: string; tone: BadgeTone } | undefined,
    x: number,
    topY: number,
    width: number,
    fontSize = 9.8
  ): number {
    const dir = this.resolveBlockDirection(`${title} ${badge?.text ?? ''}`);
    const isRtl = dir === 'rtl';
    const lineH = Math.max(fontSize * 1.42, badge ? 16 : 13.5);
    const badgeFontSize = 7.7;

    if (!badge) {
      const savedY = this.y;
      this.y = topY;
      this.renderPlainOrUnicodeText(title, x, width, {
        fontSize,
        lineHeight: fontSize * 1.38,
        bold: true,
        color: COLORS.ink,
        colorCss: '#0f172a',
        align: isRtl ? 'right' : 'left',
      });
      const used = this.y - topY;
      this.y = savedY;
      return used;
    }

    const maxPillW = Math.max(28, width * 0.42);
    const pillW = Math.min(maxPillW, this.measureBadgePillWidth(badge.text, badgeFontSize));
    const pillH = badgeFontSize + 5.6;
    const gap = 8;
    const titleW = Math.max(40, width - pillW - gap);

    const badgeX = isRtl ? x : x + width - pillW;
    const titleX = isRtl ? x + width - titleW : x;

    const titleH = this.measurePlainOrUnicodeHeight(title, titleW, fontSize, fontSize * 1.38, true);
    const rowH = Math.max(lineH, pillH, titleH);

    // Draw pill badge vertically centered on the header row, strictly clamped to maxPillW
    this.drawBadgePill(
      badge.text,
      badge.tone,
      badgeX,
      topY + (Math.min(rowH, 18) - pillH) / 2,
      badgeFontSize,
      maxPillW
    );

    // Draw title aligned to reading-direction start
    const savedY = this.y;
    this.y = topY + Math.max(0, (Math.min(rowH, 18) - fontSize * 1.32) / 2);
    this.renderPlainOrUnicodeText(title, titleX, titleW, {
      fontSize,
      lineHeight: fontSize * 1.38,
      bold: true,
      color: COLORS.ink,
      colorCss: '#0f172a',
      align: isRtl ? 'right' : 'left',
    });
    this.y = savedY;

    return rowH;
  }

  private measureHeaderRowWithBadgeHeight(
    title: string,
    badge: { text: string; tone: BadgeTone } | undefined,
    width: number,
    fontSize = 9.8
  ): number {
    const lineH = Math.max(fontSize * 1.42, badge ? 16 : 13.5);
    if (!badge) {
      return Math.max(lineH, this.measurePlainOrUnicodeHeight(title, width, fontSize, fontSize * 1.38, true));
    }
    const pillW = Math.min(Math.max(28, width * 0.42), this.measureBadgePillWidth(badge.text, 7.7));
    const titleW = Math.max(40, width - pillW - 8);
    const titleH = this.measurePlainOrUnicodeHeight(title, titleW, fontSize, fontSize * 1.38, true);
    return Math.max(lineH, 13.3, titleH);
  }

  private isSwatchVisualBox(block: VisualBoxBlockNode): boolean {
    return Boolean(
      block.children.length === 0 &&
        !block.title &&
        !block.badge &&
        !block.icon &&
        block.widthPx &&
        block.heightPx &&
        block.fillColorRgb
    );
  }

  private getSwatchPointSize(block: VisualBoxBlockNode): { w: number; h: number } {
    const w = Math.min(18, Math.max(4, (block.widthPx ?? 9) * 0.78));
    const h = Math.min(18, Math.max(4, (block.heightPx ?? 9) * 0.78));
    return { w, h };
  }

  private measureInlineRowItemWidth(block: BlockNode, maxWidth: number): number {
    if (block.type === 'visualBox' && this.isSwatchVisualBox(block)) {
      return this.getSwatchPointSize(block).w;
    }
    if (block.type === 'paragraph') {
      const fontSize = block.size === 'xs' ? 8.1 : block.size === 'sm' ? 9.0 : 9.2;
      const segments = flattenInlines(block.children, {}, this.refUrlMap);
      let totalW = 0;
      for (const seg of segments) {
        if (seg.badgeTone) {
          totalW += this.measureBadgePillWidth(seg.text, Math.max(6.8, fontSize - 1.2));
          continue;
        }
        const txt = seg.text.trim();
        if (!txt) continue;
        if (this.shouldUseUnicodeVector(txt)) {
          const clean = sanitizeUnicodeVectorText(txt);
          const dir = this.resolveBlockDirection(clean);
          const toks = tokenizeLineForPdfBidi(clean, dir);
          for (const t of toks) {
            this.applyTextStyle(this.pickUnicodeFamily(t.visual), seg.bold ? 'bold' : 'normal', fontSize);
            totalW += this.pdf.getTextWidth(t.visual);
          }
        } else {
          this.applyTextStyle(seg.code ? 'courier' : 'helvetica', seg.bold ? 'bold' : 'normal', seg.code ? fontSize - 0.6 : fontSize);
          totalW += this.pdf.getTextWidth(sanitizePdfText(txt)) + (seg.code ? 5 : 0);
        }
      }
      return Math.min(maxWidth, Math.max(8, totalW + 2));
    }
    return Math.min(maxWidth, Math.max(36, maxWidth * 0.5));
  }

  private shouldUseInlineRowLayout(block: VisualRowBlockNode): boolean {
    if (block.items.length < 2) return false;
    if (block.justify === 'between') return false;
    const hasSwatch = block.items.some((it) => it.type === 'visualBox' && this.isSwatchVisualBox(it));
    if (hasSwatch) return true;
    return block.items.every(
      (it) =>
        it.type === 'paragraph' &&
        inlinesToPlainText(it.children, this.refUrlMap).trim().length <= 36
    );
  }

  private measureEmbeddedMediaBlockHeight(
    relativePath: string | undefined,
    caption: string | undefined,
    width: number,
    mediaOpts: MediaLayoutOptions
  ): number {
    const prepared = relativePath ? this.images.get(relativePath) : undefined;
    if (!prepared) {
      return caption ? this.measurePlainOrUnicodeHeight(caption, width, 9, 13, false) + 6 : 22;
    }
    const { drawW, drawH } = computePdfMediaDimensions(prepared, width, mediaOpts);
    const captionW = Math.max(drawW, Math.min(width, 240));
    const captionH = caption ? this.measurePlainOrUnicodeHeight(caption, captionW, 8.5, 12, false) + 5 : 0;
    return drawH + captionH + (mediaOpts.insideBox ? 7 : 13);
  }

  private measureBlockHeight(block: BlockNode, width: number, compact = false): number {
    switch (block.type) {
      case 'paragraph': {
        const fontSize = block.size === 'xs' ? 8.1 : block.size === 'sm' ? 9.0 : compact ? 9.2 : 10;
        const lineHeight = block.size === 'xs' ? 11.8 : block.size === 'sm' ? 13.2 : compact ? 13.4 : 15.2;
        return this.measureRichInlinesHeight(block.children, width, fontSize, lineHeight) + (compact ? 2.5 : 7);
      }
      case 'heading': {
        const txt = inlinesToPlainText(block.children, this.refUrlMap);
        if (!txt) return 0;
        return this.measurePlainOrUnicodeHeight(txt, width, compact ? 10.5 : 12, compact ? 14.5 : 16, true) + (compact ? 3 : 8);
      }
      case 'visualBox': {
        return this.measureVisualBoxHeight(block, width, compact);
      }
      case 'visualGrid': {
        return this.measureVisualGridHeight(block, width, compact);
      }
      case 'visualRow': {
        return this.measureVisualRowHeight(block, width, compact);
      }
      case 'image': {
        const prepared = block.relativePath ? this.images.get(block.relativePath) : undefined;
        const isVectorImg = Boolean(
          block.isSvg || (prepared?.isSvg && Math.max(prepared.width, prepared.height) >= 80)
        );
        return this.measureEmbeddedMediaBlockHeight(
          block.relativePath,
          block.caption && block.caption !== block.alt ? block.caption : undefined,
          width,
          {
            kind: isVectorImg ? 'diagram' : 'image',
            displayWidth: block.displayWidth,
            displayHeight: block.displayHeight,
            insideBox: compact,
          }
        );
      }
      case 'diagram': {
        const h = this.measureEmbeddedMediaBlockHeight(
          block.relativePath ?? block.fallbackRelativePath,
          block.caption || `${block.diagramType.toUpperCase()} diagram`,
          width,
          { kind: 'diagram', insideBox: compact }
        );
        if (!block.relativePath && !block.fallbackRelativePath && block.source) {
          const lineCount = block.source.split('\n').length;
          return h + lineCount * 12 + 34;
        }
        return h;
      }
      case 'chart': {
        const captionParts = [block.title, block.description].filter(Boolean);
        return this.measureEmbeddedMediaBlockHeight(
          block.relativePath,
          captionParts.join(' - ') || 'Chart',
          width,
          { kind: 'chart', insideBox: compact }
        );
      }
      case 'codeBlock': {
        const lines = block.code.replace(/\r\n/g, '\n').split('\n').length;
        return (block.language ? 18 : 0) + Math.max(1, lines) * 12 + 24;
      }
      case 'mathBlock': {
        return Math.max(30, this.measurePlainOrUnicodeHeight(block.latex, Math.max(40, width - 20), 10, 14, false) + 20);
      }
      case 'blockquote': {
        return this.measureBlockSequenceHeight(block.children, Math.max(40, width - 16), compact) + 10;
      }
      case 'callout': {
        const tH = block.title ? this.measurePlainOrUnicodeHeight(block.title, Math.max(40, width - 24), 10, 14, true) + 2 : 0;
        return tH + this.measureBlockSequenceHeight(block.children, Math.max(40, width - 24), false) + 22;
      }
      case 'table': {
        const rowsCount = (block.headers.length > 0 ? 1 : 0) + block.rows.length;
        return rowsCount * 22 + 16;
      }
      case 'horizontalRule':
        return 16;
      case 'list': {
        const listFontSize = compact ? 9.1 : 10;
        const listLineH = compact ? 13.2 : 14.8;
        const itemGap = compact ? 2 : 3;
        const markerW = block.ordered ? 18 : 12;
        const contentW = Math.max(40, width - markerW);
        let sum = compact ? 2 : 5;
        for (const item of block.items) {
          if (item.blocks.length > 0 && item.blocks[0].type === 'paragraph') {
            sum += this.measureRichInlinesHeight(item.blocks[0].children, contentW, listFontSize, listLineH) + itemGap;
            if (item.blocks.length > 1) {
              sum += this.measureBlockSequenceHeight(item.blocks.slice(1), contentW, compact);
            }
          } else {
            sum += this.measureBlockSequenceHeight(item.blocks, contentW, compact);
          }
        }
        return sum;
      }
      case 'flowDiagram': {
        const innerW = Math.max(80, width - (block.outerFramed ? 28 : 0));
        const tH = block.title ? this.measurePlainOrUnicodeHeight(block.title, innerW, 11.5, 16, true) + 9 : 0;
        const stagesH = block.stages.reduce(
          (acc, st, idx) =>
            acc +
            Math.max(36, this.measureBlockSequenceHeight(st.blocks, Math.max(40, innerW - 24), true) + 34) +
            (idx < block.stages.length - 1 ? 22 : 0),
          0
        );
        return tH + stagesH + (block.outerFramed ? 26 : 10);
      }
      case 'timeline': {
        let h = (block.title ? 20 : 0) + (block.subtitle ? 15 : 0) + 8;
        for (const item of block.items) {
          h += (item.title ? 16 : 0) + this.measureBlockSequenceHeight(item.blocks, Math.max(40, width - 42), true) + 10;
        }
        return h;
      }
      default: {
        const txt = extractBlockPlainText([block]);
        return txt ? this.measurePlainOrUnicodeHeight(txt, width, 9, 13, false) + 6 : 16;
      }
    }
  }

  private measureBlockSequenceHeight(blocks: BlockNode[], width: number, compact = false): number {
    let total = 0;
    for (const b of blocks) {
      total += this.measureBlockHeight(b, width, compact);
    }
    return total;
  }

  private measureVisualBoxHeight(block: VisualBoxBlockNode, width: number, compact = false): number {
    if (this.isSwatchVisualBox(block)) {
      return this.getSwatchPointSize(block).h;
    }
    const isPlain = block.surface === 'plain' && !block.hasBorder;
    const padX = isPlain ? 0 : compact ? 9 : 11;
    const padY = isPlain ? 0 : compact ? 8 : 10;
    const innerW = Math.max(24, width - padX * 2);

    let h = padY * 2;
    if (block.icon && this.images.has(getVectorIconCacheKey(block.icon))) {
      const iconPt = Math.min(20, Math.max(13, (block.icon.sizePx ?? 20) * 0.74));
      h += iconPt + 4;
    }
    if (block.title) {
      h += this.measureHeaderRowWithBadgeHeight(block.title, block.badge, innerW, 9.6) + 5;
    }
    h += this.measureBlockSequenceHeight(block.children, innerW, true);
    // Remove trailing compact gap on last child for balanced vertical centering
    if (block.children.length > 0 && block.children[block.children.length - 1].type === 'paragraph') {
      h = Math.max(padY * 2 + 12, h - 2);
    }
    return h + (compact ? 2 : 6);
  }

  private measureVisualGridHeight(block: VisualGridBlockNode, width: number, _compact = false): number {
    if (block.items.length === 0) return 0;
    const cols = Math.max(2, Math.min(block.columns || 2, 6));
    const gap = 7;
    const cellW = Math.max(36, (width - gap * (cols - 1)) / cols);
    let total = 0;
    for (let r = 0; r < block.items.length; r += cols) {
      const rowItems = block.items.slice(r, r + cols);
      let rowH = 0;
      for (const item of rowItems) {
        rowH = Math.max(rowH, this.measureBlockHeight(item, cellW, true));
      }
      total += rowH;
      if (r + cols < block.items.length) total += gap;
    }
    return total + 6;
  }

  private layoutInlineRowLines(
    block: VisualRowBlockNode,
    width: number
  ): Array<Array<{ item: BlockNode; width: number; height: number; gapBefore: number }>> {
    const lines: Array<Array<{ item: BlockNode; width: number; height: number; gapBefore: number }>> = [[]];
    let cursorW = 0;

    for (let idx = 0; idx < block.items.length; idx++) {
      const item = block.items[idx];
      const prev = idx > 0 ? block.items[idx - 1] : null;
      const isSwatch = item.type === 'visualBox' && this.isSwatchVisualBox(item);
      const prevIsSwatch = prev?.type === 'visualBox' && this.isSwatchVisualBox(prev);
      const itemW = this.measureInlineRowItemWidth(item, width);
      const itemH = isSwatch
        ? this.getSwatchPointSize(item as VisualBoxBlockNode).h
        : item.type === 'paragraph'
          ? Math.max(11.8, this.measureBlockHeight(item, Math.max(24, itemW), true) - 2.5)
          : Math.max(14, this.measureBlockHeight(item, Math.max(24, itemW), true));

      const gapBefore = idx === 0 ? 0 : prevIsSwatch ? 4.5 : isSwatch ? 13 : 10;
      const curLine = lines[lines.length - 1];
      if (curLine.length > 0 && cursorW + gapBefore + itemW > width) {
        lines.push([{ item, width: itemW, height: itemH, gapBefore: 0 }]);
        cursorW = itemW;
      } else {
        curLine.push({ item, width: itemW, height: itemH, gapBefore: curLine.length === 0 ? 0 : gapBefore });
        cursorW += (curLine.length === 1 ? 0 : gapBefore) + itemW;
      }
    }

    return lines;
  }

  private measureVisualRowHeight(block: VisualRowBlockNode, width: number, compact = false): number {
    if (block.items.length === 0) return 0;
    if (this.shouldUseInlineRowLayout(block)) {
      const lines = this.layoutInlineRowLines(block, width);
      const sumH = lines.reduce(
        (acc, ln, idx) => acc + Math.max(12, ...ln.map((entry) => entry.height)) + (idx < lines.length - 1 ? 4 : 0),
        0
      );
      return sumH + (compact ? 3 : 6);
    }
    const gap = 8;
    const estW = Math.max(36, (width - gap * (block.items.length - 1)) / Math.max(1, block.items.length));
    let maxH = 16;
    for (const item of block.items) {
      maxH = Math.max(maxH, this.measureBlockHeight(item, estW, true));
    }
    return maxH + (compact ? 3 : 6);
  }

  private drawSwatchShape(block: VisualBoxBlockNode, x: number, y: number): { w: number; h: number } {
    const { w, h } = this.getSwatchPointSize(block);
    const rgb: Rgb = block.fillColorRgb ?? COLORS.accent;
    this.pdf.setFillColor(...rgb);
    const isCircle = (block.borderRadiusPx ?? 0) >= Math.min(block.widthPx ?? w, block.heightPx ?? h) / 2;
    if (isCircle && Math.abs(w - h) < 0.8) {
      this.pdf.circle(x + w / 2, y + h / 2, Math.min(w, h) / 2, 'F');
    } else {
      const r = Math.min(Math.min(w, h) / 2, (block.borderRadiusPx ?? 2) * 0.78);
      this.pdf.roundedRect(x, y, w, h, r, r, 'F');
    }
    return { w, h };
  }

  private renderVisualBox(
    block: VisualBoxBlockNode,
    x: number,
    width: number,
    compact = false,
    fixedHeight?: number
  ): void {
    if (this.isSwatchVisualBox(block)) {
      const { h } = this.drawSwatchShape(block, x, this.y + 1);
      this.y += h + 2;
      return;
    }

    const isPlain = block.surface === 'plain' && !block.hasBorder;
    const isTinted = block.surface === 'tinted';
    const hasBorder = Boolean(block.hasBorder);
    const padX = isPlain ? 0 : compact ? 9 : 11;
    const padY = isPlain ? 0 : compact ? 8 : 10;
    const innerW = Math.max(24, width - padX * 2);

    const measuredTotal = this.measureVisualBoxHeight(block, width, compact);
    const boxH = fixedHeight ?? Math.max(20, measuredTotal - (compact ? 2 : 6));
    const maxPageH = MAX_Y - MARGIN_TOP - 2;
    const canDrawSinglePageFrame = fixedHeight !== undefined || boxH <= maxPageH;

    if (fixedHeight === undefined && canDrawSinglePageFrame) {
      this.ensureSpace(boxH + 4);
    }

    const startY = this.y;
    const startPage = this.getCurrentPage();
    const bgCss = isTinted ? '#f1f5f9' : '#ffffff';

    if (!isPlain && (isTinted || hasBorder) && canDrawSinglePageFrame) {
      if (isTinted) {
        this.pdf.setFillColor(241, 245, 249);
      } else {
        this.pdf.setFillColor(...COLORS.white);
      }
      if (hasBorder) {
        const bc = this.resolveToneBorderColor(block.borderTone, block.borderColorRgb);
        this.pdf.setDrawColor(...bc);
        this.pdf.setLineWidth(block.borderColorRgb || block.borderTone ? 1.0 : 0.7);
        this.pdf.roundedRect(x, startY, width, boxH, 5.5, 5.5, 'FD');
      } else {
        this.pdf.roundedRect(x, startY, width, boxH, 5.5, 5.5, 'F');
      }
    }

    // Vertically center content inside equal-height grid tiles when extra room exists
    const contentH = measuredTotal - (compact ? 2 : 6) - padY * 2;
    const extraOffset = fixedHeight !== undefined && boxH > measuredTotal - (compact ? 2 : 6)
      ? Math.max(0, (boxH - padY * 2 - contentH) / 2)
      : 0;

    this.y = startY + padY + extraOffset;

    if (block.icon && this.images.has(getVectorIconCacheKey(block.icon))) {
      const iconPt = Math.min(20, Math.max(13, (block.icon.sizePx ?? 20) * 0.74));
      const isCentered = block.align === 'center';
      const iconCx = isCentered
        ? x + width / 2
        : this.docDirection === 'rtl'
          ? x + width - padX - iconPt / 2
          : x + padX + iconPt / 2;
      this.drawVectorIcon(block.icon, iconCx, this.y, iconPt);
      this.y += iconPt + 4;
    }

    if (block.title) {
      const headerH = this.drawHeaderRowWithBadge(block.title, block.badge, x + padX, this.y, innerW, 9.6);
      this.y += headerH + 5;
    }

    const alignOverride: 'left' | 'center' | 'right' | undefined =
      block.align === 'center' ? 'center' : undefined;
    this.renderBlockSequence(block.children, x + padX, innerW, undefined, {
      compact: true,
      alignOverride,
      bgColorCss: bgCss,
    });

    const contentEndY = this.y;
    const trailGap = compact ? 2 : 6;
    if (this.getCurrentPage() === startPage && canDrawSinglePageFrame) {
      this.y = Math.max(startY + boxH, contentEndY + (isPlain ? 0 : padY)) + trailGap;
    } else {
      this.y = contentEndY + (isPlain ? 0 : padY) + trailGap;
    }
  }

  private renderVisualGrid(
    block: VisualGridBlockNode,
    x: number,
    width: number,
    compact = false
  ): void {
    if (block.items.length === 0) return;
    const cols = Math.max(2, Math.min(block.columns || 2, 6));
    const gap = 7;
    const cellW = Math.max(36, (width - gap * (cols - 1)) / cols);
    const isRtl = this.resolveBlockDirection(extractBlockPlainText(block.items)) === 'rtl';

    for (let r = 0; r < block.items.length; r += cols) {
      const rowItems = block.items.slice(r, r + cols);
      const cellHeights = rowItems.map((it) => this.measureBlockHeight(it, cellW, true));
      const uniformH = Math.max(26, ...cellHeights) - 2;
      this.ensureSpace(uniformH + gap);

      const rowY = this.y;
      const ordered = isRtl ? [...rowItems].reverse() : rowItems;
      const padSlots = isRtl ? cols - ordered.length : 0;

      for (let c = 0; c < ordered.length; c++) {
        const cellX = x + (c + padSlots) * (cellW + gap);
        const item = ordered[c];
        this.y = rowY;
        if (item.type === 'visualBox') {
          this.renderVisualBox(item, cellX, cellW, true, uniformH);
        } else {
          this.renderBlock(item, cellX, cellW, { compact: true });
        }
      }

      this.y = rowY + uniformH + gap;
    }
    this.y += compact ? 0 : 4;
  }

  private renderVisualRow(
    block: VisualRowBlockNode,
    x: number,
    width: number,
    compact = false
  ): void {
    if (block.items.length === 0) return;
    // Detect classic [title, badge] header row
    if (block.items.length === 2) {
      let titleText: string | undefined;
      let badgeNode: { text: string; tone: BadgeTone } | undefined;
      for (const it of block.items) {
        if (it.type === 'paragraph' && it.children.length === 1 && it.children[0].type === 'badge') {
          badgeNode = it.children[0];
        } else if (it.type === 'paragraph' || it.type === 'heading') {
          titleText = inlinesToPlainText(it.children, this.refUrlMap).trim();
        }
      }
      if (titleText && badgeNode) {
        const h = this.measureHeaderRowWithBadgeHeight(titleText, badgeNode, width, 9.6);
        this.ensureSpace(h + 4);
        const used = this.drawHeaderRowWithBadge(titleText, badgeNode, x, this.y, width, 9.6);
        this.y += used + (compact ? 4 : 7);
        return;
      }
    }

    const rowSample = extractBlockPlainText(block.items);
    const isRtl = this.resolveBlockDirection(rowSample) === 'rtl';

    // Tightly packed inline row (legend dots + short labels)
    if (this.shouldUseInlineRowLayout(block)) {
      const lines = this.layoutInlineRowLines(block, width);
      const totalH = this.measureVisualRowHeight(block, width, compact);
      this.ensureSpace(totalH + 2);

      let lineY = this.y;
      for (const line of lines) {
        const lineH = Math.max(12, ...line.map((entry) => entry.height));
        const lineContentW = line.reduce((acc, entry, idx) => acc + entry.width + (idx > 0 ? entry.gapBefore : 0), 0);

        let startX: number;
        if (block.justify === 'center') {
          startX = x + Math.max(0, (width - lineContentW) / 2);
        } else if (block.justify === 'end') {
          startX = isRtl ? x : x + Math.max(0, width - lineContentW);
        } else {
          startX = isRtl ? x + Math.max(0, width - lineContentW) : x;
        }

        const ordered = isRtl ? [...line].reverse() : line;
        let cursorX = startX;
        for (let i = 0; i < ordered.length; i++) {
          const entry = ordered[i];
          if (i > 0) {
            // When reversed for RTL, keep the gap that originally sat between the two adjacent items
            const gapAfterLogical = isRtl ? ordered[i - 1].gapBefore : entry.gapBefore;
            cursorX += gapAfterLogical;
          }
          const isSwatch = entry.item.type === 'visualBox' && this.isSwatchVisualBox(entry.item);
          if (isSwatch) {
            const dotTopY = lineY + (lineH - entry.height) / 2 - 0.5;
            this.drawSwatchShape(entry.item as VisualBoxBlockNode, cursorX, dotTopY);
          } else {
            const savedY = this.y;
            this.y = lineY + Math.max(0, (lineH - entry.height) / 2);
            this.renderBlock(entry.item, cursorX, entry.width + 2, {
              compact: true,
              alignOverride: isRtl ? 'right' : 'left',
            });
            this.y = savedY;
          }
          cursorX += entry.width;
        }
        lineY += lineH + 4;
      }

      this.y = lineY + (compact ? 0 : 2);
      return;
    }

    const gap = 8;
    const itemW = Math.max(36, (width - gap * (block.items.length - 1)) / block.items.length);
    const rowH = this.measureVisualRowHeight(block, width, compact);
    this.ensureSpace(rowH + 2);

    const rowY = this.y;
    const ordered = isRtl ? [...block.items].reverse() : block.items;
    let maxEndY = rowY + rowH;
    for (let i = 0; i < ordered.length; i++) {
      this.y = rowY;
      this.renderBlock(ordered[i], x + i * (itemW + gap), itemW, { compact: true });
      maxEndY = Math.max(maxEndY, this.y);
    }
    this.y = maxEndY;
  }

  private renderVerticalConnectorArrow(
    midX: number,
    topY: number,
    height: number,
    kind: 'arrow' | 'line',
    label?: string
  ): void {
    const shaftTop = topY + 2;
    const shaftBottom = kind === 'arrow' ? topY + height - 6 : topY + height - 2;
    this.pdf.setDrawColor(100, 116, 139);
    this.pdf.setLineWidth(1.25);
    this.pdf.line(midX, shaftTop, midX, shaftBottom);
    if (kind === 'arrow') {
      const tipY = topY + height - 2;
      this.pdf.setFillColor(100, 116, 139);
      this.pdf.triangle(midX - 3.6, shaftBottom - 1.5, midX + 3.6, shaftBottom - 1.5, midX, tipY, 'F');
    }
    if (label) {
      const lblW = Math.max(48, this.measureBadgePillWidth(label, 7.6));
      const pillX = midX + 10;
      const pillY = topY + height / 2 - 6.5;
      this.pdf.setFillColor(241, 245, 249);
      this.pdf.setDrawColor(...COLORS.borderStrong);
      this.pdf.setLineWidth(0.5);
      this.pdf.roundedRect(pillX, pillY, lblW, 13, 6.5, 6.5, 'FD');
      const baselineY = pillY + 9.2;
      if (this.shouldUseUnicodeVector(label)) {
        const clean = sanitizeUnicodeVectorText(label);
        this.drawUnicodeVectorLine(clean, pillX, baselineY, lblW, {
          fontSize: 7.6,
          bold: true,
          color: COLORS.muted,
          direction: this.resolveBlockDirection(clean),
          align: 'center',
        });
      } else {
        this.applyTextStyle('helvetica', 'bold', 7.6, COLORS.muted);
        this.pdf.text(sanitizePdfText(label), pillX + lblW / 2, baselineY, { align: 'center' });
      }
    }
  }

  private renderFlowDiagram(
    block: Extract<BlockNode, { type: 'flowDiagram' }>,
    x: number,
    width: number
  ): void {
    const flowSample = extractBlockPlainText([block]);
    const isRtl = this.resolveBlockDirection(flowSample) === 'rtl';
    const outerFramed = Boolean(block.outerFramed);
    const outerPadX = outerFramed ? 14 : 0;
    const outerPadY = outerFramed ? 13 : 0;
    const innerW = Math.max(120, width - outerPadX * 2);

    // Measure a single stage's inner height accurately before drawing fills/borders
    const measureStage = (stage: Extract<BlockNode, { type: 'flowDiagram' }>['stages'][number], stageW: number) => {
      const isTinted = stage.surface === 'tinted';
      const hasCustomStyle = Boolean(
        isTinted || stage.hasBorder !== undefined || stage.borderColorRgb || stage.borderTone || stage.headerBadge || stage.icon || stage.align
      );
      const padX = isTinted ? 12 : hasCustomStyle ? 12 : 14;
      const padY = isTinted ? 10 : hasCustomStyle ? 10 : 9;
      const contentW = Math.max(40, stageW - padX * 2);

      let h = padY * 2;
      if (stage.icon && this.images.has(getVectorIconCacheKey(stage.icon))) {
        const iconPt = Math.min(22, Math.max(15, (stage.icon.sizePx ?? 20) * 0.78));
        h += iconPt + 4;
      }
      if (stage.badge) {
        h += 12;
      }
      if (stage.headerBadge) {
        h += this.measureHeaderRowWithBadgeHeight(stage.title, stage.headerBadge, contentW, 9.8) + 6;
      } else if (stage.title) {
        h += this.measurePlainOrUnicodeHeight(stage.title, contentW, 9.8, 13.6, true) + (stage.blocks.length > 0 || stage.subtitle ? 2 : 0);
      }
      if (stage.subtitle) {
        h += this.measurePlainOrUnicodeHeight(stage.subtitle, contentW, 8.4, 12, false) + (stage.blocks.length > 0 ? 3 : 0);
      }
      if (stage.blocks.length > 0) {
        let blocksH = this.measureBlockSequenceHeight(stage.blocks, contentW, true);
        if (stage.blocks[stage.blocks.length - 1].type === 'paragraph') {
          blocksH = Math.max(0, blocksH - 2.5);
        }
        h += blocksH;
      }
      return { height: Math.max(36, h), padX, padY, contentW, hasCustomStyle, isTinted };
    };

    const drawStageAt = (
      stage: Extract<BlockNode, { type: 'flowDiagram' }>['stages'][number],
      stageX: number,
      stageY: number,
      stageW: number,
      stageH: number,
      measured: ReturnType<typeof measureStage>
    ) => {
      const { padX, padY, contentW, hasCustomStyle, isTinted } = measured;
      const shouldDrawBorder =
        stage.hasBorder === true || (stage.hasBorder === undefined && !isTinted);
      const bgCss = isTinted ? '#f1f5f9' : '#ffffff';

      if (isTinted) {
        this.pdf.setFillColor(241, 245, 249);
      } else {
        this.pdf.setFillColor(...COLORS.white);
      }

      if (shouldDrawBorder) {
        const borderColor = this.resolveToneBorderColor(stage.borderTone, stage.borderColorRgb);
        this.pdf.setDrawColor(...borderColor);
        this.pdf.setLineWidth(stage.borderColorRgb || stage.borderTone ? 1.05 : 0.75);
        this.pdf.roundedRect(stageX, stageY, stageW, stageH, 6.5, 6.5, 'FD');
      } else {
        this.pdf.roundedRect(stageX, stageY, stageW, stageH, 6.5, 6.5, 'F');
      }

      // Subtle teal side accent ONLY for classic unstyled flow stages (keeps Fixture 14 crisp)
      if (!hasCustomStyle) {
        this.pdf.setFillColor(...COLORS.accent);
        const accentX = isRtl ? stageX + stageW - 3.5 : stageX;
        this.pdf.rect(accentX, stageY + 6, 3.5, Math.max(12, stageH - 12), 'F');
      }

      const stageAlign: 'left' | 'center' | 'right' =
        stage.align === 'center' ? 'center' : isRtl ? 'right' : 'left';
      const contentX = stageX + padX;
      this.y = stageY + padY;

      if (stage.icon && this.images.has(getVectorIconCacheKey(stage.icon))) {
        const iconPt = Math.min(22, Math.max(15, (stage.icon.sizePx ?? 20) * 0.78));
        const iconCx =
          stage.align === 'center'
            ? stageX + stageW / 2
            : isRtl
              ? stageX + stageW - padX - iconPt / 2
              : stageX + padX + iconPt / 2;
        this.drawVectorIcon(stage.icon, iconCx, this.y, iconPt);
        this.y += iconPt + 4;
      }

      if (stage.badge) {
        this.renderPlainOrUnicodeText(stage.badge.toUpperCase(), contentX, contentW, {
          fontSize: 7.4,
          lineHeight: 10.5,
          bold: true,
          color: COLORS.accent,
          colorCss: '#0f766e',
          align: stageAlign,
          bgColorCss: bgCss,
        });
        this.y += 1.5;
      }

      if (stage.headerBadge) {
        const headerH = this.drawHeaderRowWithBadge(
          stage.title,
          stage.headerBadge,
          contentX,
          this.y,
          contentW,
          9.8
        );
        this.y += headerH + 6;
      } else if (stage.title) {
        this.renderPlainOrUnicodeText(stage.title, contentX, contentW, {
          fontSize: 9.8,
          lineHeight: 13.6,
          bold: true,
          color: COLORS.ink,
          colorCss: '#0f172a',
          align: stageAlign,
          bgColorCss: bgCss,
        });
        if (stage.blocks.length > 0 || stage.subtitle) {
          this.y += 2;
        }
      }

      if (stage.subtitle) {
        this.renderPlainOrUnicodeText(stage.subtitle, contentX, contentW, {
          fontSize: 8.4,
          lineHeight: 12,
          italic: true,
          color: COLORS.muted,
          colorCss: '#64748b',
          align: stageAlign,
          bgColorCss: bgCss,
        });
        if (stage.blocks.length > 0) this.y += 3;
      }

      if (stage.blocks.length > 0) {
        this.renderBlockSequence(stage.blocks, contentX, contentW, undefined, {
          compact: true,
          alignOverride: stage.align === 'center' ? 'center' : undefined,
          bgColorCss: bgCss,
        });
      }
    };

    const titleH = block.title
      ? this.measurePlainOrUnicodeHeight(block.title, innerW, 11.5, 16, true) + 9
      : 0;

    // Horizontal multi-stage layout when compact enough (2–4 stages)
    const stageCount = block.stages.length;
    const hConnGap = (sIdx: number) =>
      sIdx < stageCount - 1 && (block.stages[sIdx].connectorAfter === 'arrow' || block.stages[sIdx].connectorAfter === 'line')
        ? 24
        : 10;
    const totalHGaps = block.stages.reduce((acc, _, i) => acc + (i < stageCount - 1 ? hConnGap(i) : 0), 0);
    const colW = stageCount > 0 ? (innerW - totalHGaps) / stageCount : innerW;
    const canHorizontal =
      block.direction === 'horizontal' && stageCount >= 2 && stageCount <= 4 && colW >= 100;

    if (canHorizontal) {
      const measuredCols = block.stages.map((st) => measureStage(st, colW));
      const uniformH = Math.max(...measuredCols.map((m) => m.height));
      const totalH = outerPadY * 2 + titleH + uniformH;
      this.ensureSpace(Math.min(totalH + 6, MAX_Y - MARGIN_TOP));

      const frameY = this.y;
      if (outerFramed) {
        this.pdf.setFillColor(...COLORS.white);
        this.pdf.setDrawColor(...COLORS.borderStrong);
        this.pdf.setLineWidth(0.8);
        this.pdf.roundedRect(x, frameY, width, totalH, 7.5, 7.5, 'FD');
      }

      this.y = frameY + outerPadY;
      if (block.title) {
        this.renderPlainOrUnicodeText(block.title, x + outerPadX, innerW, {
          fontSize: 11.5,
          lineHeight: 16,
          bold: true,
          color: COLORS.ink,
          colorCss: '#0f172a',
          align: isRtl ? 'right' : 'left',
        });
        this.y += 9;
      }

      const rowY = this.y;
      let cursorX = x + outerPadX;
      const orderedIndices = isRtl
        ? block.stages.map((_, i) => i).reverse()
        : block.stages.map((_, i) => i);

      for (let pos = 0; pos < orderedIndices.length; pos++) {
        const sIdx = orderedIndices[pos];
        const stage = block.stages[sIdx];
        drawStageAt(stage, cursorX, rowY, colW, uniformH, measuredCols[sIdx]);

        if (pos < orderedIndices.length - 1) {
          const logicalIdx = isRtl ? orderedIndices[pos + 1] : sIdx;
          const conn = block.stages[logicalIdx].connectorAfter;
          const gap = hConnGap(logicalIdx);
          if (conn === 'arrow' || conn === 'line') {
            const cy = rowY + uniformH / 2;
            const x1 = cursorX + colW + 3;
            const x2 = cursorX + colW + gap - 3;
            this.pdf.setDrawColor(100, 116, 139);
            this.pdf.setLineWidth(1.2);
            this.pdf.line(x1, cy, x2, cy);
            if (conn === 'arrow') {
              this.pdf.setFillColor(100, 116, 139);
              if (isRtl) {
                this.pdf.triangle(x1 + 4, cy - 3.2, x1 + 4, cy + 3.2, x1 - 1, cy, 'F');
              } else {
                this.pdf.triangle(x2 - 4, cy - 3.2, x2 - 4, cy + 3.2, x2 + 1, cy, 'F');
              }
            }
          }
          cursorX += colW + gap;
        }
      }

      this.y = frameY + totalH + 10;
      return;
    }

    // Vertical stacked layout (with exact pre-measured height & optional outer rounded frame)
    const measuredStages = block.stages.map((st) => measureStage(st, innerW));
    const connHeight = (idx: number): number => {
      if (idx >= stageCount - 1) return 0;
      const c = block.stages[idx].connectorAfter;
      return c === 'arrow' || c === 'line' ? 22 : 9;
    };
    const totalStagesH = measuredStages.reduce(
      (sum, m, idx) => sum + m.height + connHeight(idx),
      0
    );
    const totalH = outerPadY * 2 + titleH + totalStagesH;
    const fitsOnOnePage = totalH <= MAX_Y - MARGIN_TOP - 2;

    if (fitsOnOnePage) {
      this.ensureSpace(totalH + 6);
    } else {
      this.ensureSpace(72);
    }

    const frameStartY = this.y;
    const frameStartPage = this.getCurrentPage();

    if (outerFramed && fitsOnOnePage) {
      this.pdf.setFillColor(...COLORS.white);
      this.pdf.setDrawColor(...COLORS.borderStrong);
      this.pdf.setLineWidth(0.8);
      this.pdf.roundedRect(x, frameStartY, width, totalH, 7.5, 7.5, 'FD');
    }

    this.y = frameStartY + outerPadY;

    if (block.title) {
      this.renderPlainOrUnicodeText(block.title, x + outerPadX, innerW, {
        fontSize: 11.5,
        lineHeight: 16,
        bold: true,
        color: COLORS.ink,
        colorCss: '#0f172a',
        align: isRtl ? 'right' : 'left',
      });
      this.y += 9;
    }

    for (let idx = 0; idx < block.stages.length; idx++) {
      const stage = block.stages[idx];
      const measured = measuredStages[idx];
      const cH = connHeight(idx);

      if (!fitsOnOnePage) {
        this.ensureSpace(Math.min(measured.height + cH, MAX_Y - MARGIN_TOP));
      }

      const stageY = this.y;
      drawStageAt(stage, x + outerPadX, stageY, innerW, measured.height, measured);
      this.y = stageY + measured.height;

      const connector = stage.connectorAfter;
      if (idx < block.stages.length - 1) {
        if (connector === 'arrow' || connector === 'line') {
          this.renderVerticalConnectorArrow(
            x + outerPadX + innerW / 2,
            this.y,
            cH,
            connector,
            stage.connectorLabel
          );
        }
        this.y += cH;
      }
    }

    if (outerFramed && !fitsOnOnePage && this.getCurrentPage() === frameStartPage) {
      this.pdf.setDrawColor(...COLORS.borderStrong);
      this.pdf.setLineWidth(0.8);
      this.pdf.roundedRect(x, frameStartY, width, this.y + outerPadY - frameStartY, 7.5, 7.5, 'S');
    }

    this.y = (fitsOnOnePage ? frameStartY + totalH : this.y + outerPadY) + 10;
  }

  private renderTimeline(block: TimelineBlockNode, x: number, width: number): void {
    this.ensureSpace(56);
    const tlSample = `${block.title ?? ''} ${block.subtitle ?? ''} ${block.items.map((i) => i.title ?? '').join(' ')}`;
    const isRtl = this.resolveBlockDirection(tlSample) === 'rtl';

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

      this.renderBlockSequence(item.blocks, contentX, contentW);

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
      this.renderBlockSequence(block.footerBlocks, x + 8, width - 16);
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
    const headerDir = this.resolveBlockDirection(rawTitle);
    const useRareCanvas = requiresCanvasRasterFallback(rawTitle, this.unicodeFontReady);
    const useUniVector = !useRareCanvas && this.shouldUseUnicodeVector(rawTitle);

    let headerCanvasSlice: PreparedPdfImage | null = null;
    let fittedHeader = '';
    if (useRareCanvas) {
      const slices = renderRareScriptBlockToImages(rawTitle, CONTENT_WIDTH - 40, {
        fontSizePt: 8,
        colorCss: '#94a3b8',
        lineHeight: 1.25,
        maxSliceHeightPt: 14,
        direction: headerDir,
        align: headerDir === 'rtl' ? 'right' : 'left',
      });
      headerCanvasSlice = slices[0] ?? null;
    } else if (useUniVector) {
      const cleaned = sanitizeUnicodeVectorText(rawTitle).trim();
      fittedHeader = this.truncateUnicodeToWidth(
        cleaned,
        CONTENT_WIDTH - 40,
        8,
        false,
        headerDir
      ).fitted;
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
          const drawW = Math.min(
            CONTENT_WIDTH - 40,
            (headerCanvasSlice.width / headerCanvasSlice.height) * drawH
          );
          const drawX = headerDir === 'rtl' ? MARGIN_X + CONTENT_WIDTH - drawW : MARGIN_X;
          this.pdf.addImage(
            headerCanvasSlice.dataUrl,
            headerCanvasSlice.format,
            drawX,
            22,
            drawW,
            drawH,
            'running-header',
            'MEDIUM'
          );
        } else if (useUniVector) {
          this.drawUnicodeVectorLine(fittedHeader, MARGIN_X, 32, CONTENT_WIDTH, {
            fontSize: 8,
            bold: false,
            color: COLORS.subtleText,
            direction: headerDir,
            align: headerDir === 'rtl' ? 'right' : 'left',
          });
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
      const label = `${entry.number} ${entry.title}`
        .replace(/[\u200B-\u200F\u2066-\u2069]/g, '')
        .trim();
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
 * Generates a compact, selectable, searchable vector PDF in a single pass with:
 * - Real subsetted TrueType Unicode fonts (`DejaVuSans` Regular & Bold) for Persian, Arabic,
 *   Hebrew, Cyrillic, Greek & mixed RTL/LTR with BiDi logical-order `/ActualText` & canonical
 *   `/ToUnicode` CMaps (zero flattened paragraph images!).
 * - Adaptive image resizing & JPEG compression keeping visuals sharp and file sizes compact.
 * - Context-aware multi-column image layout (1-, 2-, or 3-across rows) with atomic page breaks.
 * - Deferred exact Table of Contents page-number stamping, clickable links, and PDF Outline.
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
  const needsUnicode = documentNeedsUnicodeFont(doc);
  const needsExtendedUnicode = needsUnicode && documentNeedsExtendedUnicodeFont(doc);

  if (allAssets.length > 0 || needsUnicode) {
    options.onProgress?.({
      stage: 'resolving_assets',
      percent: 82,
      detail:
        allAssets.length > 0
          ? `Optimizing ${allAssets.length} visual asset${allAssets.length === 1 ? '' : 's'} for PDF`
          : 'Loading Unicode vector fonts for PDF',
    });
  }

  const [images, iconSprites, unicodeFontBundle] = await Promise.all([
    allAssets.length > 0
      ? preparePdfImagesFromAssets(allAssets)
      : Promise.resolve(new Map<string, PreparedPdfImage>()),
    prepareVectorIconsForPdf(doc),
    needsUnicode ? loadUnicodePdfFonts(needsExtendedUnicode) : Promise.resolve(null),
  ]);
  for (const [k, v] of iconSprites.entries()) {
    images.set(k, v);
  }

  const ctx = new PdfLayoutContext(
    doc,
    toc,
    images,
    includeSourceLinks,
    includeToc,
    isMultiConv,
    unicodeFontBundle,
    needsExtendedUnicode
  );
  await ctx.renderDocumentAsync(options.onProgress);
  ctx.finalizeForOutput();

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
 * Full binary PDF generation with embedded images & lazy Unicode font loading runs via `generatePdfDocument(...)`.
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
    const needsUnicode = documentNeedsUnicodeFont(doc);
    const needsExtendedUnicode = needsUnicode && documentNeedsExtendedUnicodeFont(doc);
    const cachedFonts = needsUnicode ? getCachedUnicodePdfFonts() : null;

    const ctx = new PdfLayoutContext(
      doc,
      toc,
      emptyImages,
      includeSourceLinks,
      includeToc,
      isMultiConv,
      cachedFonts,
      needsExtendedUnicode
    );
    ctx.renderDocumentSync();
    ctx.finalizeForOutput();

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
