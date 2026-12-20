/**
 * Lazy-loaded, cached Unicode TrueType font loader for selectable vector PDF text.
 *
 * - Primary Persian / Arabic / Mixed RTL+LTR typeface: **Vazirmatn** (Regular + Bold, ~120 KB TTF each).
 *   Crisp, modern Persian & Latin typography with native contextual presentation forms, Lam-Alef
 *   ligatures, Persian digits, ZWNJ, and tiny ~25-40 KB subsetted PDF footprint.
 * - Optional extended fallback typeface: **DejaVuSans** (Regular + Bold), loaded ONLY when a
 *   document actually contains Hebrew, Cyrillic, Greek, or arrow/math symbols absent from Vazirmatn.
 * - Fonts live in `public/fonts/` (zero JS bundle bloat, 100% offline in Vite & Chrome MV3).
 * - Normalizes `font.metadata.toUnicode` entries from Arabic Presentation Forms-A/B back to
 *   canonical Unicode (`U+0600-U+06FF`) before PDF serialization so search and copy work reliably.
 */

import type { jsPDF } from 'jspdf';
import { PRESENTATION_TO_CANONICAL_CODEPOINT } from './persianPdfShaper';

export const UNICODE_PDF_FONT_FAMILY = 'Vazirmatn';
export const UNICODE_PDF_FONT_FAMILY_BOLD = 'VazirmatnBold';

export const EXTENDED_UNICODE_PDF_FONT_FAMILY = 'DejaVuSans';
export const EXTENDED_UNICODE_PDF_FONT_FAMILY_BOLD = 'DejaVuSansBold';

export interface LoadedUnicodeFontBundle {
  regularBase64: string;
  boldBase64: string;
  extendedRegularBase64?: string;
  extendedBoldBase64?: string;
}

let cachedFontBundle: LoadedUnicodeFontBundle | null = null;
let inflightLoad: Promise<LoadedUnicodeFontBundle | null> | null = null;
let inflightExtendedLoad: Promise<LoadedUnicodeFontBundle | null> | null = null;

/**
 * Scripts that neither Vazirmatn nor DejaVuSans cover and therefore require the compact canvas fallback
 * (CJK Unified Ideographs, Hiragana, Katakana, Hangul, Devanagari/Indic, Thai, Khmer, Myanmar).
 */
const UNSUPPORTED_BY_VECTOR_FONTS_RE =
  /[\u0900-\u0FFF\u1000-\u109F\u1780-\u17FF\u3000-\u9FFF\uAC00-\uD7AF\uF900-\uFAFF]/;

/**
 * Scripts & symbol ranges absent from Vazirmatn that DejaVuSans covers cleanly
 * (Greek, Cyrillic, Armenian, Hebrew, arrows, mathematical operators, box/geometric symbols).
 */
const EXTENDED_SCRIPT_RE =
  /[\u0370-\u05FF\u1E00-\u1FFF\u2100-\u27FF]/;

/**
 * Returns true if the given string contains characters outside built-in PDF WinAnsi encoding
 * that ARE supported as crisp selectable vector glyphs by our embedded Unicode TTF fonts
 * (Persian, Arabic, Hebrew, Cyrillic, Greek, Latin Extended, typographic arrows/math symbols).
 */
export function needsUnicodeVectorFont(text: string): boolean {
  if (!text) return false;
  // eslint-disable-next-line no-control-regex
  if (/^[\x09\x0A\x20-\x7E]*$/.test(text)) return false;
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0;
    if (cp === 9 || cp === 10 || (cp >= 32 && cp <= 126)) continue;
    // Skip emoji (not in Vazirmatn/DejaVuSans)
    if (cp >= 0x1f000) continue;
    if (cp >= 0x0100) return true;
  }
  return false;
}

/**
 * Returns true if the text contains scripts/symbols (Hebrew, Cyrillic, Greek, arrows, math symbols)
 * that require the secondary DejaVuSans fallback font instead of Vazirmatn.
 */
export function needsExtendedUnicodeFont(text: string): boolean {
  if (!text) return false;
  return EXTENDED_SCRIPT_RE.test(text);
}

/**
 * Returns true ONLY when text contains scripts genuinely absent from our vector fonts (e.g. CJK,
 * Thai, Devanagari) so Persian, Arabic, Hebrew, Cyrillic, Greek, and mixed RTL/LTR NEVER get
 * flattened to unselectable images when the Unicode TTF fonts are loaded!
 */
export function requiresCanvasRasterFallback(text: string, unicodeFontReady: boolean): boolean {
  if (!text || typeof document === 'undefined') return false;
  if (UNSUPPORTED_BY_VECTOR_FONTS_RE.test(text)) return true;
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
      // Verify TrueType/OpenType signature (0x00010000 or 'OTTO')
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
 * Lazily fetches and caches `Vazirmatn-Regular.ttf` & `Vazirmatn-Bold.ttf` for crisp Persian/Arabic
 * & mixed RTL/LTR selectable PDF text. Optionally loads `DejaVuSans` only when extended scripts
 * (Hebrew, Cyrillic, Greek, math/arrows) are present.
 */
export async function loadUnicodePdfFonts(
  includeExtended = false
): Promise<LoadedUnicodeFontBundle | null> {
  if (!cachedFontBundle) {
    if (!inflightLoad) {
      inflightLoad = (async () => {
        const [vazirReg, vazirBold] = await Promise.all([
          fetchFontAsBase64('Vazirmatn-Regular.ttf'),
          fetchFontAsBase64('Vazirmatn-Bold.ttf'),
        ]);
        if (vazirReg) {
          cachedFontBundle = {
            regularBase64: vazirReg,
            boldBase64: vazirBold ?? vazirReg,
          };
          return cachedFontBundle;
        }
        // Fallback to DejaVuSans if Vazirmatn assets aren't present
        const [djReg, djBold] = await Promise.all([
          fetchFontAsBase64('DejaVuSans.ttf'),
          fetchFontAsBase64('DejaVuSans-Bold.ttf'),
        ]);
        if (!djReg) return null;
        cachedFontBundle = {
          regularBase64: djReg,
          boldBase64: djBold ?? djReg,
          extendedRegularBase64: djReg,
          extendedBoldBase64: djBold ?? djReg,
        };
        return cachedFontBundle;
      })();
    }

    try {
      await inflightLoad;
    } finally {
      inflightLoad = null;
    }
  }

  if (!cachedFontBundle) return null;

  if (includeExtended && !cachedFontBundle.extendedRegularBase64) {
    if (!inflightExtendedLoad) {
      inflightExtendedLoad = (async () => {
        const [djReg, djBold] = await Promise.all([
          fetchFontAsBase64('DejaVuSans.ttf'),
          fetchFontAsBase64('DejaVuSans-Bold.ttf'),
        ]);
        if (djReg && cachedFontBundle) {
          cachedFontBundle = {
            ...cachedFontBundle,
            extendedRegularBase64: djReg,
            extendedBoldBase64: djBold ?? djReg,
          };
        }
        return cachedFontBundle;
      })();
    }
    try {
      await inflightExtendedLoad;
    } finally {
      inflightExtendedLoad = null;
    }
  }

  return cachedFontBundle;
}

export interface RegisteredPdfUnicodeFonts {
  primaryReady: boolean;
  extendedReady: boolean;
}

/**
 * Disables jsPDF's built-in `arabicParser` (`preProcessText` hook + `processArabic` method)
 * on a single `jsPDF` instance without mutating `jsPDF.API` globally.
 *
 * Exportino performs full Persian/Arabic contextual shaping and Unicode UAX #9 BiDi *before*
 * calling `pdf.text(...)` and `pdf.getTextWidth(...)`. jsPDF's built-in `resolveLigatures()`
 * runs unconditionally on every string—including already-reversed visual strings—so any
 * word containing Alef followed by Lam (`چالش`, `مقاله`, `عالی`, ...) becomes visual `Lam + Alef`
 * and gets erroneously collapsed into the `لا` (`U+FEFB`) ligature (`چلاش`, `مقلاه`, `علای`).
 */
export function disableJsPdfBuiltinArabicProcessing(pdf: jsPDF): void {
  const anyPdf = pdf as unknown as {
    __arabicParser__?: { processArabic?: unknown };
    processArabic?: unknown;
    internal?: {
      events?: {
        getTopics?: () => Record<string, Record<string, [unknown, boolean]>>;
        unsubscribe?: (token: string) => boolean;
      };
    };
  };

  const targets = new Set<unknown>();
  if (typeof anyPdf.__arabicParser__?.processArabic === 'function') {
    targets.add(anyPdf.__arabicParser__.processArabic);
  }
  if (typeof anyPdf.processArabic === 'function') {
    targets.add(anyPdf.processArabic);
  }

  const events = anyPdf.internal?.events;
  const preProcessListeners = events?.getTopics?.()?.preProcessText;
  if (preProcessListeners && typeof events?.unsubscribe === 'function') {
    for (const [token, entry] of Object.entries(preProcessListeners)) {
      if (entry && targets.has(entry[0])) {
        events.unsubscribe(token);
      }
    }
  }

  // Shadow prototype `processArabic` on this instance so `getTextWidth` / `getStringUnitWidth`
  // never collapse visual Lam + Alef sequences either.
  anyPdf.processArabic = (input: unknown) => {
    if (typeof input === 'string') return input;
    if (input && typeof input === 'object' && 'text' in input) {
      return (input as { text: unknown }).text;
    }
    return input;
  };
}

/**
 * Registers `Vazirmatn` & `VazirmatnBold` (and optionally `DejaVuSans` & `DejaVuSansBold` if
 * `includeExtended` is true) under distinct PDF `/BaseFont` names so FontDescriptors never collide.
 */
export function registerUnicodeFontsOnPdf(
  pdf: jsPDF,
  bundle: LoadedUnicodeFontBundle,
  includeExtended = false
): RegisteredPdfUnicodeFonts {
  disableJsPdfBuiltinArabicProcessing(pdf);
  let primaryReady = false;
  let extendedReady = false;

  try {
    pdf.addFileToVFS('Vazirmatn-Regular.ttf', bundle.regularBase64);
    pdf.addFont('Vazirmatn-Regular.ttf', UNICODE_PDF_FONT_FAMILY, 'normal');

    if (bundle.boldBase64 && bundle.boldBase64 !== bundle.regularBase64) {
      pdf.addFileToVFS('Vazirmatn-Bold.ttf', bundle.boldBase64);
      pdf.addFont('Vazirmatn-Bold.ttf', UNICODE_PDF_FONT_FAMILY_BOLD, 'normal');
    } else {
      pdf.addFont('Vazirmatn-Regular.ttf', UNICODE_PDF_FONT_FAMILY_BOLD, 'normal');
    }
    primaryReady = true;
  } catch {
    primaryReady = false;
  }

  if (includeExtended && bundle.extendedRegularBase64) {
    try {
      pdf.addFileToVFS('DejaVuSans.ttf', bundle.extendedRegularBase64);
      pdf.addFont('DejaVuSans.ttf', EXTENDED_UNICODE_PDF_FONT_FAMILY, 'normal');

      if (
        bundle.extendedBoldBase64 &&
        bundle.extendedBoldBase64 !== bundle.extendedRegularBase64
      ) {
        pdf.addFileToVFS('DejaVuSans-Bold.ttf', bundle.extendedBoldBase64);
        pdf.addFont('DejaVuSans-Bold.ttf', EXTENDED_UNICODE_PDF_FONT_FAMILY_BOLD, 'normal');
      } else {
        pdf.addFont('DejaVuSans.ttf', EXTENDED_UNICODE_PDF_FONT_FAMILY_BOLD, 'normal');
      }
      extendedReady = true;
    } catch {
      extendedReady = false;
    }
  }

  return { primaryReady, extendedReady };
}

/**
 * Normalizes `font.metadata.toUnicode` on all embedded Unicode TTF fonts in `pdf`
 * so Arabic/Persian Presentation Forms-A/B glyphs (`U+FB50-U+FEFF`) map back to their
 * canonical Unicode characters (`U+0600-U+06FF`) inside the PDF's `/ToUnicode` CMap.
 *
 * Must be called right before `pdf.output(...)`.
 */
export function normalizePdfUnicodeFontCMaps(pdf: jsPDF): void {
  const families = [
    UNICODE_PDF_FONT_FAMILY,
    UNICODE_PDF_FONT_FAMILY_BOLD,
    EXTENDED_UNICODE_PDF_FONT_FAMILY,
    EXTENDED_UNICODE_PDF_FONT_FAMILY_BOLD,
  ];

  for (const family of families) {
    try {
      const font = (
        pdf as unknown as {
          getFont?: (
            family?: string,
            style?: string
          ) => { metadata?: { toUnicode?: Record<string, number> } } | undefined;
        }
      ).getFont?.(family, 'normal');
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
      // Font not registered on this document; skip cleanly
    }
  }
}
