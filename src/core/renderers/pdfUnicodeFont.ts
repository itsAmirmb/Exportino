/**
 * Lazy-loaded, cached Unicode TrueType font loader (`DejaVuSans` Regular & Bold) for jsPDF.
 *
 * - Fonts live in `public/fonts/` so they add zero weight to JS bundles and work 100% offline
 *   in both the web workbench and Chrome Manifest V3 extension (`chrome.runtime.getURL`).
 * - jsPDF 4.x automatically subsets the embedded TTF to ONLY the glyphs used in the document
 *   (~45-85 KB total inside the PDF) instead of flattening text into multi-megabyte JPEG images.
 * - Normalizes `font.metadata.toUnicode` entries from Arabic Presentation Forms-A/B back to
 *   canonical Unicode (`U+0600-U+06FF`) before PDF serialization so search and copy work reliably.
 */

import type { jsPDF } from 'jspdf';
import { PRESENTATION_TO_CANONICAL_CODEPOINT } from './persianPdfShaper';

export const UNICODE_PDF_FONT_FAMILY = 'DejaVuSans';
export const UNICODE_PDF_FONT_FAMILY_BOLD = 'DejaVuSansBold';

export interface LoadedUnicodeFontBundle {
  regularBase64: string;
  boldBase64: string;
}

let cachedFontBundle: LoadedUnicodeFontBundle | null = null;
let inflightLoad: Promise<LoadedUnicodeFontBundle | null> | null = null;

/**
 * Scripts that DejaVuSans does NOT cover and therefore still require the compact canvas fallback
 * (CJK Unified Ideographs, Hiragana, Katakana, Hangul, Devanagari/Indic, Thai, Khmer, Myanmar).
 */
const UNSUPPORTED_BY_DEJAVU_RE =
  /[\u0900-\u0FFF\u1000-\u109F\u1780-\u17FF\u3000-\u9FFF\uAC00-\uD7AF\uF900-\uFAFF]/;

/**
 * Returns true if the given string contains characters outside built-in PDF WinAnsi encoding
 * that ARE supported as crisp selectable vector glyphs by our embedded DejaVuSans TTF font
 * (Persian, Arabic, Hebrew, Cyrillic, Greek, Latin Extended, typographic arrows/math symbols).
 */
export function needsUnicodeVectorFont(text: string): boolean {
  if (!text) return false;
  // eslint-disable-next-line no-control-regex
  if (/^[\x09\x0A\x20-\x7E]*$/.test(text)) return false;
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0;
    if (cp === 9 || cp === 10 || (cp >= 32 && cp <= 126)) continue;
    // Skip zero-width control chars and emoji (emoji aren't in DejaVuSans)
    if (cp >= 0x1f000) continue;
    if (cp >= 0x0100) return true;
  }
  return false;
}

/**
 * Returns true ONLY when text contains scripts genuinely absent from DejaVuSans (e.g. CJK, Thai,
 * Devanagari) so Persian, Arabic, Hebrew, Cyrillic, Greek, and mixed RTL/LTR NEVER get flattened
 * to unselectable images when the Unicode TTF font is loaded!
 */
export function requiresCanvasRasterFallback(text: string, unicodeFontReady: boolean): boolean {
  if (!text || typeof document === 'undefined') return false;
  if (UNSUPPORTED_BY_DEJAVU_RE.test(text)) return true;
  if (!unicodeFontReady) {
    return /[\u0370-\u1FFF\u2C00-\uD7FF\uF900-\uFEFF]/.test(text);
  }
  return false;
}

function uint8ArrayToBase64(bytes: Uint8Array): string {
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

function resolveFontAssetUrls(filename: string): string[] {
  const candidates: string[] = [];

  // Chrome Manifest V3 extension context (sidepanel.html / popup.html)
  const chromeRuntime = (
    globalThis as unknown as {
      chrome?: { runtime?: { getURL?: (path: string) => string } };
    }
  ).chrome?.runtime;
  if (chromeRuntime && typeof chromeRuntime.getURL === 'function') {
    try {
      candidates.push(chromeRuntime.getURL(`fonts/${filename}`));
    } catch {
      // Ignore if called outside active extension runtime
    }
  }

  // Relative to current document base URI (works under subpaths, file://, and Vite dev/preview)
  if (typeof document !== 'undefined' && document.baseURI) {
    try {
      candidates.push(new URL(`fonts/${filename}`, document.baseURI).toString());
    } catch {
      // Ignore invalid base URI
    }
  }

  candidates.push(`/fonts/${filename}`);
  return Array.from(new Set(candidates));
}

async function fetchFontAsBase64(filename: string): Promise<string | null> {
  if (typeof fetch !== 'function') return null;

  for (const url of resolveFontAssetUrls(filename)) {
    try {
      const resp = await fetch(url);
      if (!resp.ok) continue;
      const buf = await resp.arrayBuffer();
      if (buf.byteLength < 10_000) continue; // Guard against SPA HTML fallback responses
      const bytes = new Uint8Array(buf);
      // Verify TrueType signature (0x00010000 or 'true' or 'OTTO')
      const isTtf =
        (bytes[0] === 0x00 && bytes[1] === 0x01 && bytes[2] === 0x00 && bytes[3] === 0x00) ||
        (bytes[0] === 0x4f && bytes[1] === 0x54 && bytes[2] === 0x54 && bytes[3] === 0x4f);
      if (!isTtf) continue;
      return uint8ArrayToBase64(bytes);
    } catch {
      // Try next URL candidate
    }
  }
  return null;
}

/**
 * Allows pre-seeding font data directly (e.g. in Node.js verification scripts or tests).
 */
export function primeUnicodePdfFontCache(bundle: LoadedUnicodeFontBundle): void {
  cachedFontBundle = bundle;
}

/**
 * Returns the cached font bundle synchronously if already loaded (used by sync PdfDocumentRenderer).
 */
export function getCachedUnicodePdfFonts(): LoadedUnicodeFontBundle | null {
  return cachedFontBundle;
}

/**
 * Lazily fetches and caches `DejaVuSans.ttf` and `DejaVuSans-Bold.ttf` for selectable vector PDF text.
 */
export async function loadUnicodePdfFonts(): Promise<LoadedUnicodeFontBundle | null> {
  if (cachedFontBundle) return cachedFontBundle;
  if (inflightLoad) return inflightLoad;

  inflightLoad = (async () => {
    const [regularBase64, boldBase64] = await Promise.all([
      fetchFontAsBase64('DejaVuSans.ttf'),
      fetchFontAsBase64('DejaVuSans-Bold.ttf'),
    ]);
    if (!regularBase64) return null;
    cachedFontBundle = {
      regularBase64,
      boldBase64: boldBase64 ?? regularBase64,
    };
    return cachedFontBundle;
  })();

  try {
    return await inflightLoad;
  } finally {
    inflightLoad = null;
  }
}

/**
 * Registers `DejaVuSans` (regular) and `DejaVuSansBold` (bold) under distinct PDF `/BaseFont`
 * names so embedded subset FontDescriptors never collide across PDF viewers.
 */
export function registerUnicodeFontsOnPdf(
  pdf: jsPDF,
  bundle: LoadedUnicodeFontBundle
): boolean {
  try {
    pdf.addFileToVFS('DejaVuSans.ttf', bundle.regularBase64);
    pdf.addFont('DejaVuSans.ttf', UNICODE_PDF_FONT_FAMILY, 'normal');

    if (bundle.boldBase64 && bundle.boldBase64 !== bundle.regularBase64) {
      pdf.addFileToVFS('DejaVuSans-Bold.ttf', bundle.boldBase64);
      pdf.addFont('DejaVuSans-Bold.ttf', UNICODE_PDF_FONT_FAMILY_BOLD, 'normal');
    } else {
      pdf.addFont('DejaVuSans.ttf', UNICODE_PDF_FONT_FAMILY_BOLD, 'normal');
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Normalizes `font.metadata.toUnicode` on all embedded Unicode TTF fonts in `pdf`
 * so Arabic/Persian Presentation Forms-A/B glyphs (`U+FB50-U+FEFF`) map back to their
 * canonical Unicode characters (`U+0600-U+06FF`) inside the PDF's `/ToUnicode` CMap.
 *
 * Must be called right before `pdf.output(...)`.
 */
export function normalizePdfUnicodeFontCMaps(pdf: jsPDF): void {
  const targets: Array<[string, string]> = [
    [UNICODE_PDF_FONT_FAMILY, 'normal'],
    [UNICODE_PDF_FONT_FAMILY_BOLD, 'normal'],
  ];

  for (const [family, style] of targets) {
    try {
      const font = (
        pdf as unknown as {
          getFont?: (
            family?: string,
            style?: string
          ) => { metadata?: { toUnicode?: Record<string, number> } } | undefined;
        }
      ).getFont?.(family, style);
      const toUnicode = font?.metadata?.toUnicode;
      if (!toUnicode) continue;

      for (const gid of Object.keys(toUnicode)) {
        const cp = toUnicode[gid];
        const canonical = PRESENTATION_TO_CANONICAL_CODEPOINT[cp];
        if (canonical !== undefined) {
          toUnicode[gid] = canonical;
        }
      }
    } catch {
      // Font style not registered on this document; skip cleanly
    }
  }
}
