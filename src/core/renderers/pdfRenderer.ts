import { jsPDF } from 'jspdf';
import type {
  BadgeTone,
  BlockNode,
  DocumentSection,
  InlineNode,
  SemanticDocument,
  SourceLinkRef,
  TableBlockNode,
  TableCellNode,
  TimelineBlockNode,
} from '../model/documentModel';
import { isSafeHttpUrl } from '../navigation/sourceLinks';
import type { AssetManager, StoredAsset } from '../packaging/assetManager';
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

type Rgb = [number, number, number];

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

export interface PreparedPdfImage {
  dataUrl: string;
  format: 'PNG' | 'JPEG';
  width: number;
  height: number;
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

const NON_LATIN_SCRIPT_RE =
  /[\u0370-\u03FF\u0400-\u052F\u0590-\u05FF\u0600-\u06FF\u0750-\u077F\u0900-\u097F\u0E00-\u0E7F\u3000-\u9FFF\uAC00-\uD7AF\u{1F300}-\u{1FAFF}]/u;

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
  '\u2713': '[x]',
  '\u2714': '[x]',
  '\u2715': '[ ]',
  '\u2717': '[ ]',
  '\u2022': '-',
  '\u25CF': '*',
  '\u25CB': 'o',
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
  '\uFEFF': '',
};

/**
 * Normalizes text safely for standard PDF Type1 fonts (WinAnsi encoding)
 * so symbols never turn into broken glyphs or garbled characters.
 */
function sanitizePdfText(raw: string): string {
  let out = '';
  for (const ch of raw) {
    if (SYMBOL_REPLACEMENTS[ch] !== undefined) {
      out += SYMBOL_REPLACEMENTS[ch];
      continue;
    }
    const code = ch.charCodeAt(0);
    if (code === 9 || code === 10 || (code >= 32 && code <= 126) || (code >= 160 && code <= 255)) {
      out += ch;
    } else {
      out += ' ';
    }
  }
  return out;
}

function needsCanvasTextFallback(text: string): boolean {
  return typeof document !== 'undefined' && NON_LATIN_SCRIPT_RE.test(text);
}

function renderUnicodeBlockToImage(
  text: string,
  maxWidthPt: number,
  options: {
    fontSizePt: number;
    fontWeight?: 'normal' | 'bold';
    colorCss?: string;
    lineHeight?: number;
  }
): PreparedPdfImage | null {
  if (typeof document === 'undefined') return null;
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;

  const scale = 3;
  const pxPerPt = 96 / 72;
  const maxWidthPx = Math.max(80, Math.round(maxWidthPt * pxPerPt));
  const fontSizePx = options.fontSizePt * pxPerPt;
  const lineHeightPx = fontSizePx * (options.lineHeight ?? 1.45);
  const weight = options.fontWeight === 'bold' ? '700' : '400';
  const fontSpec = `${weight} ${fontSizePx}px system-ui, -apple-system, "Segoe UI", Tahoma, Arial, sans-serif`;

  ctx.font = fontSpec;
  const isRtl = /[\u0590-\u06FF\u0750-\u077F]/.test(text);
  const paragraphs = text.split('\n');
  const lines: string[] = [];

  for (const para of paragraphs) {
    const words = para.split(/\s+/).filter(Boolean);
    if (words.length === 0) {
      lines.push('');
      continue;
    }
    let current = words[0];
    for (let i = 1; i < words.length; i++) {
      const candidate = `${current} ${words[i]}`;
      if (ctx.measureText(candidate).width <= maxWidthPx - 4) {
        current = candidate;
      } else {
        lines.push(current);
        current = words[i];
      }
    }
    lines.push(current);
  }

  const totalHeightPx = Math.max(lineHeightPx, lines.length * lineHeightPx + 4);
  canvas.width = Math.ceil(maxWidthPx * scale);
  canvas.height = Math.ceil(totalHeightPx * scale);

  const drawCtx = canvas.getContext('2d');
  if (!drawCtx) return null;
  drawCtx.scale(scale, scale);
  drawCtx.font = fontSpec;
  drawCtx.fillStyle = options.colorCss ?? '#1e293b';
  drawCtx.textBaseline = 'top';
  if (isRtl) {
    drawCtx.direction = 'rtl';
    drawCtx.textAlign = 'right';
  } else {
    drawCtx.direction = 'ltr';
    drawCtx.textAlign = 'left';
  }

  lines.forEach((line, idx) => {
    const x = isRtl ? maxWidthPx - 2 : 0;
    drawCtx.fillText(line, x, idx * lineHeightPx + 1);
  });

  try {
    return {
      dataUrl: canvas.toDataURL('image/png'),
      format: 'PNG',
      width: maxWidthPt,
      height: totalHeightPx / pxPerPt,
    };
  } catch {
    return null;
  }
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

async function rasterizeImageBlobToPng(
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
    const scale = mimeType.includes('svg') ? 2.5 : Math.min(2, 1600 / Math.max(natW, natH));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(natW * scale));
    canvas.height = Math.max(1, Math.round(natH * scale));
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);

    return {
      dataUrl: canvas.toDataURL('image/png'),
      format: 'PNG',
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

export async function preparePdfImagesFromAssets(
  assets: StoredAsset[]
): Promise<Map<string, PreparedPdfImage>> {
  const map = new Map<string, PreparedPdfImage>();

  for (const stored of assets) {
    const mime = stored.metadata.mimeType.toLowerCase();
    const rel = stored.metadata.relativePath;

    if (mime === 'image/png') {
      const dims = readPngDimensions(stored.bytes) ?? { width: 640, height: 360 };
      const b64 = uint8ArrayToBase64Local(stored.bytes);
      map.set(rel, {
        dataUrl: `data:image/png;base64,${b64}`,
        format: 'PNG',
        width: dims.width,
        height: dims.height,
      });
      continue;
    }

    if (mime === 'image/jpeg' || mime === 'image/jpg') {
      const dims = readJpegDimensions(stored.bytes) ?? { width: 640, height: 360 };
      const b64 = uint8ArrayToBase64Local(stored.bytes);
      map.set(rel, {
        dataUrl: `data:image/jpeg;base64,${b64}`,
        format: 'JPEG',
        width: dims.width,
        height: dims.height,
      });
      continue;
    }

    if (mime.includes('svg') || mime.includes('webp') || mime.includes('gif')) {
      const rasterized = await rasterizeImageBlobToPng(stored.bytes, mime);
      if (rasterized) {
        map.set(rel, rasterized);
      }
    }
  }

  return map;
}

function flattenInlines(
  nodes: InlineNode[],
  style: { bold?: boolean; italic?: boolean; href?: string } = {}
): InlineSegment[] {
  const out: InlineSegment[] = [];
  for (const node of nodes) {
    switch (node.type) {
      case 'text':
        if (node.value) out.push({ text: node.value, ...style });
        break;
      case 'strong':
        out.push(...flattenInlines(node.children, { ...style, bold: true }));
        break;
      case 'emphasis':
        out.push(...flattenInlines(node.children, { ...style, italic: true }));
        break;
      case 'underline':
      case 'strikethrough':
        out.push(...flattenInlines(node.children, style));
        break;
      case 'inlineCode':
        out.push({ text: node.value, code: true, href: style.href });
        break;
      case 'inlineMath':
        out.push({ text: node.latex, italic: true, code: true });
        break;
      case 'badge':
        out.push({ text: node.text, badgeTone: node.tone });
        break;
      case 'link':
        out.push(
          ...flattenInlines(node.children, {
            ...style,
            href: isSafeHttpUrl(node.url) ? node.url : undefined,
          })
        );
        break;
      case 'footnoteRef':
        out.push({ text: `[${node.label || node.id}]`, italic: true });
        break;
      case 'lineBreak':
        out.push({ text: '', lineBreak: true });
        break;
    }
  }
  return out;
}

function inlinesToPlainText(nodes: InlineNode[]): string {
  return flattenInlines(nodes)
    .map((s) => (s.lineBreak ? '\n' : s.text))
    .join('')
    .replace(/[ \t]+/g, ' ')
    .trim();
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

class PdfLayoutContext {
  public pdf: jsPDF;
  public y = MARGIN_TOP;
  public readonly tocPositions = new Map<string, { pageNumber: number; y: number }>();

  constructor(
    private readonly doc: SemanticDocument,
    private readonly toc: DocumentToc,
    private readonly images: Map<string, PreparedPdfImage>,
    private readonly includeSourceLinks: boolean,
    private readonly includeToc: boolean,
    private readonly isMultiConv: boolean
  ) {
    this.pdf = new jsPDF({
      orientation: 'portrait',
      unit: 'pt',
      format: 'a4',
      compress: true,
    });
    this.pdf.setProperties({
      title: sanitizePdfText(doc.title || 'Exported Document'),
      subject: 'Exported structured document',
      creator: 'Exportino',
    });
  }

  public getCurrentPage(): number {
    return this.pdf.getNumberOfPages();
  }

  public ensureSpace(neededPt: number): void {
    if (this.y + neededPt > MAX_Y && this.y > MARGIN_TOP + 2) {
      this.addPage();
    }
  }

  public addPage(): void {
    this.pdf.addPage('a4', 'portrait');
    this.y = MARGIN_TOP;
  }

  private setFontStyle(style: 'normal' | 'bold' | 'italic' | 'bolditalic', family: 'helvetica' | 'courier' = 'helvetica'): void {
    this.pdf.setFont(family, style);
  }

  public renderDocument(knownTocPages?: Map<string, number>): void {
    this.renderTitleHeader();

    if (this.includeToc && this.toc.entries.length > 0) {
      this.renderTableOfContents(knownTocPages);
      // Give multi-section documents a clean page break after TOC; keep tiny 1-2 section notes compact
      if (this.toc.entries.length >= 3 || this.y > PAGE_HEIGHT * 0.45) {
        this.addPage();
      } else {
        this.y += 14;
      }
    }

    for (const section of this.doc.sections) {
      this.renderSection(section);
    }

    if (this.doc.references.length > 0) {
      this.renderReferences();
    }

    this.stampRunningHeadersAndFooters();
    this.buildNativeOutline();
  }

  private renderTitleHeader(): void {
    const title = this.doc.title || 'Exported Document';
    this.y = MARGIN_TOP - 6;

    // Accent bar above title
    this.pdf.setFillColor(...COLORS.accent);
    this.pdf.rect(MARGIN_X, this.y, 38, 3, 'F');
    this.y += 14;

    if (needsCanvasTextFallback(title)) {
      const img = renderUnicodeBlockToImage(title, CONTENT_WIDTH, {
        fontSizePt: 21,
        fontWeight: 'bold',
        colorCss: '#0f172a',
        lineHeight: 1.25,
      });
      if (img) {
        this.pdf.addImage(img.dataUrl, 'PNG', MARGIN_X, this.y, img.width, img.height);
        this.y += img.height + 8;
      }
    } else {
      this.setFontStyle('bold');
      this.pdf.setFontSize(21);
      this.pdf.setTextColor(...COLORS.ink);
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

    this.setFontStyle('normal');
    this.pdf.setFontSize(9);
    this.pdf.setTextColor(...COLORS.muted);
    this.pdf.text(sanitizePdfText(metaParts.join('   |   ')), MARGIN_X, this.y + 8);
    this.y += 18;

    this.pdf.setDrawColor(...COLORS.borderStrong);
    this.pdf.setLineWidth(0.85);
    this.pdf.line(MARGIN_X, this.y, MARGIN_X + CONTENT_WIDTH, this.y);
    this.y += 18;
  }

  private renderTableOfContents(knownTocPages?: Map<string, number>): void {
    const entries = this.toc.entries;
    if (entries.length === 0) return;

    // Header label
    this.ensureSpace(48);
    this.setFontStyle('bold');
    this.pdf.setFontSize(9.5);
    this.pdf.setTextColor(...COLORS.accent);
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
      const rowTopY = this.y;
      const baselineY = rowTopY + fontSize + 2;

      const pageNum = knownTocPages?.get(entry.id);
      const pageLabel = pageNum ? String(pageNum) : ' ';

      // Section number
      this.setFontStyle(isTop ? 'bold' : 'normal');
      this.pdf.setFontSize(fontSize - 0.5);
      this.pdf.setTextColor(...COLORS.accent);
      const numText = sanitizePdfText(entry.number);
      const numWidth = Math.max(22, this.pdf.getTextWidth(numText) + 8);
      this.pdf.text(numText, MARGIN_X + indent, baselineY);

      // Page number width reservation
      this.setFontStyle(isTop ? 'bold' : 'normal');
      this.pdf.setFontSize(fontSize);
      const pageLabelWidth = Math.max(18, this.pdf.getTextWidth(pageLabel) + 6);
      const titleX = MARGIN_X + indent + numWidth;
      const maxTitleWidth = Math.max(120, CONTENT_WIDTH - indent - numWidth - pageLabelWidth - 18);

      // Title text (truncated cleanly with ellipsis if ultra-long)
      this.setFontStyle(isTop ? 'bold' : 'normal');
      this.pdf.setFontSize(fontSize);
      this.pdf.setTextColor(...(isTop ? COLORS.ink : COLORS.body));

      let renderedTitleWidth = 0;
      if (needsCanvasTextFallback(entry.title)) {
        const img = renderUnicodeBlockToImage(entry.title, maxTitleWidth, {
          fontSizePt: fontSize,
          fontWeight: isTop ? 'bold' : 'normal',
          colorCss: isTop ? '#0f172a' : '#334155',
          lineHeight: 1.25,
        });
        if (img) {
          const drawH = Math.min(rowHeight - 2, img.height);
          const drawW = (img.width / img.height) * drawH;
          this.pdf.addImage(img.dataUrl, 'PNG', titleX, rowTopY + 1, Math.min(maxTitleWidth, drawW), drawH);
          renderedTitleWidth = Math.min(maxTitleWidth, drawW);
        }
      } else {
        const cleanTitle = sanitizePdfText(entry.title);
        const fitted = this.truncateToWidth(cleanTitle, maxTitleWidth);
        this.pdf.text(fitted, titleX, baselineY);
        renderedTitleWidth = this.pdf.getTextWidth(fitted);
      }

      // Dotted leader between title and page number
      const leaderStart = titleX + renderedTitleWidth + 6;
      const leaderEnd = MARGIN_X + CONTENT_WIDTH - pageLabelWidth - 4;
      if (leaderEnd - leaderStart > 12) {
        this.setFontStyle('normal');
        this.pdf.setFontSize(8.5);
        this.pdf.setTextColor(...COLORS.subtleText);
        const dotWidth = this.pdf.getTextWidth(' .');
        const dotCount = Math.max(2, Math.floor((leaderEnd - leaderStart) / dotWidth));
        this.pdf.text(' .'.repeat(dotCount), leaderStart, baselineY);
      }

      // Right-aligned page number
      if (pageNum) {
        this.setFontStyle(isTop ? 'bold' : 'normal');
        this.pdf.setFontSize(fontSize);
        this.pdf.setTextColor(...(isTop ? COLORS.ink : COLORS.muted));
        this.pdf.text(pageLabel, MARGIN_X + CONTENT_WIDTH, baselineY, { align: 'right' });

        // Clickable internal PDF jump link directly to the target page
        this.pdf.link(MARGIN_X + indent, rowTopY, CONTENT_WIDTH - indent, rowHeight, {
          pageNumber: pageNum,
        });
      }

      this.y += rowHeight;
    }

    this.y += 8;
    this.pdf.setDrawColor(...COLORS.border);
    this.pdf.setLineWidth(0.5);
    this.pdf.line(MARGIN_X, this.y, MARGIN_X + CONTENT_WIDTH, this.y);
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

    section.blocks.forEach((block, blockIdx) => {
      const blockToc = this.toc.blockHeadingEntryMap.get(`${section.id}::block-${blockIdx}`);
      if (block.type === 'heading') {
        const headingText = inlinesToPlainText(block.children);
        if (headingText) {
          this.renderHeading(headingText, block.level, blockToc);
        }
      } else {
        this.renderBlock(block, MARGIN_X, CONTENT_WIDTH);
      }
    });

    for (const sub of section.subsections) {
      this.renderSection(sub);
    }
  }

  private renderHeading(text: string, level: number, tocEntry?: TocEntry): void {
    const clamped = Math.max(2, Math.min(4, level));
    const fontSize = clamped === 2 ? 14.5 : clamped === 3 ? 12 : 10.8;
    const spaceBefore = clamped === 2 ? 16 : clamped === 3 ? 12 : 9;
    const lineHeight = fontSize * 1.32;

    // Keep-with-next: ensure heading + at least 2 lines of following content fit on page
    this.ensureSpace(spaceBefore + lineHeight * 2 + 28);
    if (this.y > MARGIN_TOP + 2) {
      this.y += spaceBefore;
    }

    if (tocEntry) {
      this.tocPositions.set(tocEntry.id, { pageNumber: this.getCurrentPage(), y: this.y });
    }

    const prefix = tocEntry && this.includeToc ? `${tocEntry.number}  ` : '';
    const fullTitle = `${prefix}${text}`;

    if (needsCanvasTextFallback(fullTitle)) {
      const img = renderUnicodeBlockToImage(fullTitle, CONTENT_WIDTH, {
        fontSizePt: fontSize,
        fontWeight: 'bold',
        colorCss: clamped === 2 ? '#0f172a' : '#1e293b',
        lineHeight: 1.3,
      });
      if (img) {
        this.ensureSpace(img.height + 16);
        this.pdf.addImage(img.dataUrl, 'PNG', MARGIN_X, this.y, img.width, img.height);
        this.y += img.height + 5;
      }
    } else {
      this.setFontStyle('bold');
      this.pdf.setFontSize(fontSize);
      this.pdf.setTextColor(...(clamped === 2 ? COLORS.ink : COLORS.body));

      const lines = this.pdf.splitTextToSize(sanitizePdfText(fullTitle), CONTENT_WIDTH) as string[];
      lines.forEach((line, idx) => {
        if (idx === 0 && prefix) {
          const cleanPrefix = sanitizePdfText(prefix);
          this.pdf.setTextColor(...COLORS.accent);
          this.pdf.text(cleanPrefix, MARGIN_X, this.y + fontSize);
          const pWidth = this.pdf.getTextWidth(cleanPrefix);
          this.pdf.setTextColor(...(clamped === 2 ? COLORS.ink : COLORS.body));
          this.pdf.text(line.slice(cleanPrefix.length), MARGIN_X + pWidth, this.y + fontSize);
        } else {
          this.pdf.text(line, MARGIN_X, this.y + fontSize);
        }
        this.y += lineHeight;
      });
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
      this.setFontStyle('normal');
      this.pdf.setFontSize(8);
      const text = sanitizePdfText(item.label);
      const pillW = Math.min(CONTENT_WIDTH, this.pdf.getTextWidth(text) + 14);
      if (cursorX + pillW > MARGIN_X + CONTENT_WIDTH) {
        this.y += pillH + 4;
        this.ensureSpace(pillH + 4);
        cursorX = MARGIN_X;
      }

      this.pdf.setFillColor(...COLORS.accentSoft);
      this.pdf.setDrawColor(...COLORS.borderStrong);
      this.pdf.setLineWidth(0.5);
      this.pdf.roundedRect(cursorX, this.y, pillW, pillH, 3, 3, 'FD');

      this.pdf.setTextColor(...COLORS.accent);
      this.pdf.text(this.truncateToWidth(text, pillW - 10), cursorX + 7, this.y + 10.5);
      this.pdf.link(cursorX, this.y, pillW, pillH, { url: item.url });

      cursorX += pillW + 6;
    }

    this.y += pillH + 8;
  }

  private renderBlock(block: BlockNode, x: number, width: number): void {
    switch (block.type) {
      case 'heading': {
        const txt = inlinesToPlainText(block.children);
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
        block.items.forEach((item, idx) => {
          const marker = block.ordered ? `${start + idx}.` : '-';
          this.ensureSpace(16);
          const markerW = block.ordered ? 18 : 12;
          this.setFontStyle('bold');
          this.pdf.setFontSize(9.5);
          this.pdf.setTextColor(...COLORS.accent);
          this.pdf.text(marker, x + 2, this.y + 10.5);

          item.blocks.forEach((child, cIdx) => {
            if (cIdx === 0 && child.type === 'paragraph') {
              this.renderRichInlines(child.children, x + markerW, width - markerW, 10, 14.5, COLORS.body);
              this.y += 3;
            } else {
              this.renderBlock(child, x + markerW, width - markerW);
            }
          });
        });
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
          block.caption || block.alt,
          block.status === 'unavailable' ? block.warningMessage || 'Image unavailable' : undefined,
          x,
          width
        );
        return;
      }
      case 'diagram': {
        this.renderEmbeddedMedia(
          block.relativePath,
          block.caption || `${block.diagramType.toUpperCase()} diagram`,
          block.status === 'unavailable' ? block.warningMessage : undefined,
          x,
          width
        );
        if (!block.relativePath && block.source) {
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
          width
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

  private renderRichInlines(
    nodes: InlineNode[],
    x: number,
    width: number,
    fontSize: number,
    lineHeight: number,
    defaultColor: Rgb
  ): void {
    const plain = inlinesToPlainText(nodes);
    if (!plain) return;

    if (needsCanvasTextFallback(plain)) {
      const img = renderUnicodeBlockToImage(plain, width, {
        fontSizePt: fontSize,
        colorCss: '#1e293b',
        lineHeight: lineHeight / fontSize,
      });
      if (img) {
        this.ensureSpace(Math.min(img.height, MAX_Y - MARGIN_TOP));
        this.pdf.addImage(img.dataUrl, 'PNG', x, this.y, img.width, img.height);
        this.y += img.height + 2;
        return;
      }
    }

    const segments = flattenInlines(nodes);
    let cursorX = x;
    this.ensureSpace(lineHeight + 2);

    const nextLine = () => {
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
        const tone = BADGE_STYLES[seg.badgeTone] ?? BADGE_STYLES.neutral;
        const badgeText = sanitizePdfText(seg.text);
        this.setFontStyle('bold');
        this.pdf.setFontSize(fontSize - 1.8);
        const pillW = Math.min(width, this.pdf.getTextWidth(badgeText) + 12);
        const pillH = fontSize + 3.5;

        if (cursorX > x && cursorX + pillW > x + width) {
          nextLine();
        }
        this.pdf.setFillColor(...tone.bg);
        this.pdf.setDrawColor(...tone.border);
        this.pdf.setLineWidth(0.5);
        this.pdf.roundedRect(cursorX, this.y + 1, pillW, pillH, 3, 3, 'FD');
        this.pdf.setTextColor(...tone.ink);
        this.pdf.text(badgeText, cursorX + 6, this.y + fontSize + 0.5);
        cursorX += pillW + 5;
        continue;
      }

      const text = sanitizePdfText(seg.text);
      if (!text) continue;

      const family: 'helvetica' | 'courier' = seg.code ? 'courier' : 'helvetica';
      const style: 'normal' | 'bold' | 'italic' | 'bolditalic' =
        seg.bold && seg.italic
          ? 'bolditalic'
          : seg.bold
            ? 'bold'
            : seg.italic
              ? 'italic'
              : 'normal';
      const segFontSize = seg.code ? fontSize - 0.8 : fontSize;

      this.setFontStyle(style, family);
      this.pdf.setFontSize(segFontSize);
      this.pdf.setTextColor(...(seg.href ? COLORS.accent : defaultColor));

      const tokens = text.split(/(\s+)/);
      for (const token of tokens) {
        if (!token) continue;
        const isSpace = /^\s+$/.test(token);
        if (isSpace && cursorX === x) continue;

        const tokenW = this.pdf.getTextWidth(token);
        const extraPad = seg.code && !isSpace ? 5 : 0;

        if (!isSpace && cursorX > x && cursorX + tokenW + extraPad > x + width) {
          nextLine();
        }

        // Handle ultra-long unbroken tokens (e.g. URLs)
        if (!isSpace && tokenW > width) {
          const chunks = this.pdf.splitTextToSize(token, width) as string[];
          for (const chunk of chunks) {
            if (cursorX > x) nextLine();
            this.pdf.text(chunk, cursorX, this.y + fontSize);
            const cw = this.pdf.getTextWidth(chunk);
            if (seg.href) {
              this.pdf.link(cursorX, this.y, cw, lineHeight, { url: seg.href });
            }
            cursorX += cw;
          }
          continue;
        }

        if (seg.code && !isSpace) {
          this.pdf.setFillColor(...COLORS.codeInlineBg);
          this.pdf.setDrawColor(...COLORS.border);
          this.pdf.setLineWidth(0.35);
          this.pdf.roundedRect(cursorX, this.y + 1, tokenW + 5, fontSize + 3, 2, 2, 'FD');
          this.pdf.setTextColor(...COLORS.ink);
          this.pdf.text(token, cursorX + 2.5, this.y + fontSize);
          cursorX += tokenW + 6;
        } else {
          this.pdf.text(token, cursorX, this.y + fontSize);
          if (seg.href && !isSpace) {
            this.pdf.setDrawColor(...COLORS.accent);
            this.pdf.setLineWidth(0.35);
            this.pdf.line(cursorX, this.y + fontSize + 1.5, cursorX + tokenW, this.y + fontSize + 1.5);
            this.pdf.link(cursorX, this.y, tokenW, lineHeight, { url: seg.href });
          }
          cursorX += tokenW;
        }
      }
    }

    this.y += lineHeight;
  }

  private renderBlockquote(children: BlockNode[], x: number, width: number): void {
    const startPage = this.getCurrentPage();
    this.ensureSpace(26);
    const startY = this.y;
    this.y += 4;
    for (const child of children) {
      this.renderBlock(child, x + 14, width - 16);
    }
    const endY = this.y;
    if (this.getCurrentPage() === startPage) {
      this.pdf.setFillColor(...COLORS.borderStrong);
      this.pdf.rect(x, startY, 3, Math.max(14, endY - startY - 2), 'F');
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
    this.ensureSpace(44);
    const startPage = this.getCurrentPage();
    const startY = this.y;

    this.y += 10;
    if (title) {
      this.setFontStyle('bold');
      this.pdf.setFontSize(10);
      this.pdf.setTextColor(...COLORS.ink);
      const lines = this.pdf.splitTextToSize(sanitizePdfText(title), width - 26) as string[];
      for (const line of lines) {
        this.pdf.text(line, x + 14, this.y + 10);
        this.y += 14;
      }
      this.y += 2;
    }

    for (const child of children) {
      this.renderBlock(child, x + 14, width - 24);
    }

    const endY = this.y + 4;
    if (this.getCurrentPage() === startPage) {
      const boxH = Math.max(26, endY - startY);
      this.pdf.setDrawColor(...style.border);
      this.pdf.setLineWidth(0.7);
      this.pdf.roundedRect(x, startY, width, boxH, 5, 5, 'S');
      this.pdf.setFillColor(...style.accent);
      this.pdf.rect(x, startY + 2, 3.5, boxH - 4, 'F');
    }
    this.y = endY + 8;
  }

  private renderCodeBlock(code: string, language: string | undefined, x: number, width: number): void {
    const fontSize = 8.4;
    const lineHeight = 12;
    const padX = 10;
    const headerH = language ? 18 : 0;

    this.setFontStyle('normal', 'courier');
    this.pdf.setFontSize(fontSize);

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
        this.setFontStyle('bold', 'helvetica');
        this.pdf.setFontSize(7.5);
        this.pdf.setTextColor(...COLORS.subtleText);
        this.pdf.text(sanitizePdfText(language.toUpperCase()), x + padX, boxY + 12);
      }

      this.setFontStyle('normal', 'courier');
      this.pdf.setFontSize(fontSize);
      this.pdf.setTextColor(...COLORS.codeInk);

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
    this.setFontStyle('italic', 'courier');
    this.pdf.setFontSize(9.5);
    const lines = this.pdf.splitTextToSize(sanitizePdfText(latex), width - 24) as string[];
    const boxH = Math.max(26, lines.length * 14 + 14);
    this.ensureSpace(boxH + 8);

    this.pdf.setFillColor(...COLORS.surface);
    this.pdf.setDrawColor(...COLORS.border);
    this.pdf.setLineWidth(0.6);
    this.pdf.roundedRect(x, this.y, width, boxH, 4, 4, 'FD');

    this.pdf.setTextColor(...COLORS.ink);
    lines.forEach((line, idx) => {
      this.pdf.text(line, x + width / 2, this.y + 17 + idx * 14, { align: 'center' });
    });
    this.y += boxH + 8;
  }

  private renderTable(table: TableBlockNode, x: number, width: number): void {
    const colCount = Math.max(
      table.headers.length,
      ...table.rows.map((r) => r.length),
      1
    );
    const colWidth = width / colCount;
    const cellPadX = 6;
    const cellPadY = 5;
    const fontSize = 8.8;
    const lineHeight = 12;

    const measureRow = (cells: TableCellNode[], isHeader: boolean) => {
      this.setFontStyle(isHeader ? 'bold' : 'normal');
      this.pdf.setFontSize(fontSize);
      let maxLines = 1;
      const cellLines = cells.map((cell) => {
        const text = sanitizePdfText(inlinesToPlainText(cell.children));
        const lines = text ? (this.pdf.splitTextToSize(text, Math.max(24, colWidth - cellPadX * 2)) as string[]) : [''];
        maxLines = Math.max(maxLines, lines.length);
        return lines;
      });
      return { cellLines, height: maxLines * lineHeight + cellPadY * 2 };
    };

    const drawRow = (
      cells: TableCellNode[],
      isHeader: boolean,
      rowIndex: number
    ) => {
      const { cellLines, height } = measureRow(cells, isHeader);
      if (this.y + height > MAX_Y) {
        this.addPage();
        if (!isHeader && table.headers.length > 0) {
          drawRow(table.headers, true, -1);
        }
      }

      const rowY = this.y;
      if (isHeader) {
        this.pdf.setFillColor(...COLORS.surface);
        this.pdf.rect(x, rowY, width, height, 'F');
      } else if (rowIndex % 2 === 1) {
        this.pdf.setFillColor(252, 253, 254);
        this.pdf.rect(x, rowY, width, height, 'F');
      }

      this.pdf.setDrawColor(...COLORS.borderStrong);
      this.pdf.setLineWidth(0.45);
      this.pdf.rect(x, rowY, width, height, 'S');

      for (let c = 0; c < colCount; c++) {
        const cellX = x + c * colWidth;
        if (c > 0) {
          this.pdf.line(cellX, rowY, cellX, rowY + height);
        }
        const lines = cellLines[c] ?? [''];
        const align = table.alignments[c] ?? 'left';
        this.setFontStyle(isHeader ? 'bold' : 'normal');
        this.pdf.setFontSize(fontSize);
        this.pdf.setTextColor(...(isHeader ? COLORS.ink : COLORS.body));

        lines.forEach((line, lIdx) => {
          const textY = rowY + cellPadY + fontSize + lIdx * lineHeight;
          if (align === 'right') {
            this.pdf.text(line, cellX + colWidth - cellPadX, textY, { align: 'right' });
          } else if (align === 'center') {
            this.pdf.text(line, cellX + colWidth / 2, textY, { align: 'center' });
          } else {
            this.pdf.text(line, cellX + cellPadX, textY);
          }
        });
      }

      this.y += height;
    };

    this.ensureSpace(38);
    if (table.headers.length > 0) {
      drawRow(table.headers, true, -1);
    }
    table.rows.forEach((row, rIdx) => drawRow(row, false, rIdx));
    this.y += 10;
  }

  private renderEmbeddedMedia(
    relativePath: string | undefined,
    caption: string | undefined,
    unavailableReason: string | undefined,
    x: number,
    width: number
  ): void {
    const prepared = relativePath ? this.images.get(relativePath) : undefined;
    if (!prepared) {
      const note = unavailableReason || (caption ? `[Media: ${caption}]` : '[Media asset]');
      this.ensureSpace(22);
      this.setFontStyle('italic');
      this.pdf.setFontSize(9);
      this.pdf.setTextColor(...COLORS.muted);
      const lines = this.pdf.splitTextToSize(sanitizePdfText(note), width) as string[];
      for (const line of lines) {
        this.pdf.text(line, x, this.y + 10);
        this.y += 13;
      }
      this.y += 5;
      return;
    }

    const maxImgH = 340;
    const scale = Math.min(1, width / prepared.width, maxImgH / prepared.height);
    const drawW = Math.max(40, prepared.width * scale);
    const drawH = Math.max(24, prepared.height * scale);
    const captionReserve = caption ? 20 : 0;

    this.ensureSpace(drawH + captionReserve + 12);
    const drawX = x + (width - drawW) / 2;
    this.pdf.addImage(prepared.dataUrl, prepared.format, drawX, this.y, drawW, drawH);
    this.pdf.setDrawColor(...COLORS.border);
    this.pdf.setLineWidth(0.5);
    this.pdf.rect(drawX, this.y, drawW, drawH, 'S');
    this.y += drawH + 5;

    if (caption) {
      this.setFontStyle('italic');
      this.pdf.setFontSize(8.5);
      this.pdf.setTextColor(...COLORS.muted);
      const capLines = this.pdf.splitTextToSize(sanitizePdfText(caption), width) as string[];
      for (const line of capLines) {
        this.pdf.text(line, x + width / 2, this.y + 9, { align: 'center' });
        this.y += 12;
      }
    }
    this.y += 8;
  }

  private renderFlowDiagram(
    block: Extract<BlockNode, { type: 'flowDiagram' }>,
    x: number,
    width: number
  ): void {
    if (block.relativePath && this.images.has(block.relativePath)) {
      this.renderEmbeddedMedia(block.relativePath, block.title, undefined, x, width);
      return;
    }

    // Vector fallback rendering real stage cards + directional arrows
    this.ensureSpace(64);
    if (block.title) {
      this.setFontStyle('bold');
      this.pdf.setFontSize(10.5);
      this.pdf.setTextColor(...COLORS.ink);
      this.pdf.text(sanitizePdfText(block.title), x, this.y + 11);
      this.y += 18;
    }

    block.stages.forEach((stage, idx) => {
      this.ensureSpace(44);
      const cardStartY = this.y;
      const cardStartPage = this.getCurrentPage();
      this.y += 8;

      if (stage.title) {
        this.setFontStyle('bold');
        this.pdf.setFontSize(10);
        this.pdf.setTextColor(...COLORS.ink);
        this.pdf.text(sanitizePdfText(stage.title), x + 12, this.y + 10);
        this.y += 14;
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
          this.setFontStyle('bold');
          this.pdf.setFontSize(8);
          this.pdf.setTextColor(...COLORS.accent);
          this.pdf.text(sanitizePdfText(stage.connectorLabel), midX + 8, this.y + 12);
        }
        this.y += 20;
      } else {
        this.y += 8;
      }
    });
  }

  private renderTimeline(block: TimelineBlockNode, x: number, width: number): void {
    this.ensureSpace(56);

    if (block.title) {
      this.setFontStyle('bold');
      this.pdf.setFontSize(11);
      this.pdf.setTextColor(...COLORS.ink);
      const titleLines = this.pdf.splitTextToSize(sanitizePdfText(block.title), width - 16) as string[];
      for (const line of titleLines) {
        this.pdf.text(line, x + 8, this.y + 12);
        this.y += 15;
      }
    }
    if (block.subtitle) {
      this.setFontStyle('normal');
      this.pdf.setFontSize(8.8);
      this.pdf.setTextColor(...COLORS.muted);
      const subLines = this.pdf.splitTextToSize(sanitizePdfText(block.subtitle), width - 16) as string[];
      for (const line of subLines) {
        this.pdf.text(line, x + 8, this.y + 10);
        this.y += 13;
      }
    }
    this.y += 6;

    const railX = x + 16;
    const contentX = x + 36;
    const contentW = width - 42;

    block.items.forEach((item, idx) => {
      this.ensureSpace(34);
      const itemStartY = this.y;
      const itemStartPage = this.getCurrentPage();

      // Circular milestone marker (numbered or dot — never arrows!)
      const markerCenterY = itemStartY + 8;
      if (block.ordered) {
        this.pdf.setFillColor(...COLORS.accentSoft);
        this.pdf.setDrawColor(...COLORS.accent);
        this.pdf.setLineWidth(0.8);
        this.pdf.circle(railX, markerCenterY, 8, 'FD');
        this.setFontStyle('bold');
        this.pdf.setFontSize(8);
        this.pdf.setTextColor(...COLORS.accent);
        this.pdf.text(sanitizePdfText(item.marker || String(idx + 1)), railX, markerCenterY + 2.8, {
          align: 'center',
        });
      } else {
        this.pdf.setFillColor(...COLORS.accent);
        this.pdf.circle(railX, markerCenterY, 3.2, 'F');
      }

      if (item.title) {
        this.setFontStyle('bold');
        this.pdf.setFontSize(10);
        this.pdf.setTextColor(...COLORS.ink);
        const lines = this.pdf.splitTextToSize(sanitizePdfText(item.title), contentW) as string[];
        for (const line of lines) {
          this.pdf.text(line, contentX, this.y + 11);
          this.y += 14;
        }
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
    });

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
    this.doc.references.forEach((ref, idx) => {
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
    });
  }

  private stampRunningHeadersAndFooters(): void {
    const totalPages = this.pdf.getNumberOfPages();
    const headerTitle = sanitizePdfText(this.doc.title || 'Exported Document');

    for (let page = 1; page <= totalPages; page++) {
      this.pdf.setPage(page);

      // Subtle running header on pages 2+
      if (page > 1) {
        this.setFontStyle('normal');
        this.pdf.setFontSize(8);
        this.pdf.setTextColor(...COLORS.subtleText);
        const fittedHeader = this.truncateToWidth(headerTitle, CONTENT_WIDTH - 40);
        this.pdf.text(fittedHeader, MARGIN_X, 32);
        this.pdf.setDrawColor(...COLORS.border);
        this.pdf.setLineWidth(0.4);
        this.pdf.line(MARGIN_X, 38, MARGIN_X + CONTENT_WIDTH, 38);
      }

      // Subtle running footer with Page X of Y on every page
      this.pdf.setDrawColor(...COLORS.border);
      this.pdf.setLineWidth(0.4);
      this.pdf.line(MARGIN_X, PAGE_HEIGHT - 36, MARGIN_X + CONTENT_WIDTH, PAGE_HEIGHT - 36);

      this.setFontStyle('normal');
      this.pdf.setFontSize(8);
      this.pdf.setTextColor(...COLORS.muted);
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
      const label = sanitizePdfText(`${entry.number} ${entry.title}`);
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
 * Generates a real, selectable vector PDF with a two-pass exact Table of Contents,
 * clickable internal jump links, native PDF sidebar bookmarks (Outline), running headers/footers,
 * and embedded visual assets.
 */
export async function generatePdfDocument(
  doc: SemanticDocument,
  assetManager?: AssetManager,
  options: RenderOptions = {}
): Promise<PdfGenerationResult> {
  const includeSourceLinks = options.includeSourceLinks === true;
  const includeToc = options.includeTableOfContents !== false;
  const isMultiConv = countDistinctSourceConversations(doc.sections) > 1;
  const toc = buildDocumentToc(doc);

  const images = assetManager
    ? await preparePdfImagesFromAssets(assetManager.getAllAssets())
    : new Map<string, PreparedPdfImage>();

  // Pass 1: Measure exact 1-based page numbers for every TOC entry
  const pass1 = new PdfLayoutContext(doc, toc, images, includeSourceLinks, includeToc, isMultiConv);
  pass1.renderDocument();

  const measuredPages = new Map<string, number>();
  for (const [id, pos] of pass1.tocPositions.entries()) {
    measuredPages.set(id, pos.pageNumber);
  }

  // Pass 2: Emit final PDF with exact page numbers, clickable TOC links, and native Outline bookmarks
  let finalCtx = new PdfLayoutContext(doc, toc, images, includeSourceLinks, includeToc, isMultiConv);
  finalCtx.renderDocument(measuredPages);

  // Guard convergence in the rare event a page-number width shift pushed a TOC row across a page break
  let converged = true;
  for (const [id, pos] of finalCtx.tocPositions.entries()) {
    if (measuredPages.get(id) !== pos.pageNumber) {
      measuredPages.set(id, pos.pageNumber);
      converged = false;
    }
  }
  if (!converged) {
    finalCtx = new PdfLayoutContext(doc, toc, images, includeSourceLinks, includeToc, isMultiConv);
    finalCtx.renderDocument(measuredPages);
  }

  const finalTocEntries: TocEntry[] = toc.entries.map((entry) => ({
    ...entry,
    pageNumber: finalCtx.tocPositions.get(entry.id)?.pageNumber ?? measuredPages.get(entry.id),
  }));

  const arrayBuffer = finalCtx.pdf.output('arraybuffer');
  const bytes = new Uint8Array(arrayBuffer);
  const blob = new Blob([bytes], { type: 'application/pdf' });
  const pageCount = finalCtx.getCurrentPage();

  const tocSummaryLines = finalTocEntries.map(
    (e) => `${'  '.repeat(e.depth)}${e.number}. ${e.title}${e.pageNumber ? `  ......  p. ${e.pageNumber}` : ''}`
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

    const pass1 = new PdfLayoutContext(doc, toc, emptyImages, includeSourceLinks, includeToc, isMultiConv);
    pass1.renderDocument();
    const measuredPages = new Map<string, number>();
    for (const [id, pos] of pass1.tocPositions.entries()) {
      measuredPages.set(id, pos.pageNumber);
    }

    const finalCtx = new PdfLayoutContext(doc, toc, emptyImages, includeSourceLinks, includeToc, isMultiConv);
    finalCtx.renderDocument(measuredPages);
    const bytes = new Uint8Array(finalCtx.pdf.output('arraybuffer'));
    const pageCount = finalCtx.getCurrentPage();
    const finalTocEntries: TocEntry[] = toc.entries.map((entry) => ({
      ...entry,
      pageNumber: finalCtx.tocPositions.get(entry.id)?.pageNumber ?? measuredPages.get(entry.id),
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
              .map((e) => `${'  '.repeat(e.depth)}${e.number}. ${e.title} ...... p. ${e.pageNumber ?? 1}`)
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
