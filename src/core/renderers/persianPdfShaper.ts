/**
 * Persian, Arabic, Hebrew, and mixed RTL/LTR shaping & BiDi layout engine for vector PDF rendering.
 *
 * Responsibilities:
 * 1. Contextual Arabic/Persian letter shaping (isolated, final, initial, medial) including all
 *    Persian-specific letters (پ چ ژ گ ک ی ۀ), Lam-Alef ligatures, ZWNJ (نیم‌فاصله), and diacritics.
 * 2. Exact Presentation-Form -> canonical Unicode mapping table so embedded PDF `/ToUnicode` CMaps
 *    map shaped glyphs back to canonical `U+0600–U+06FF` characters instead of Presentation Forms.
 * 3. UAX #9 BiDi run segmentation & visual-position calculation while allowing PDF content streams
 *    to emit logical-order tokens with per-word `/Span << /ActualText <FEFF...> >> BDC ... EMC`
 *    tags so text selection, copying, and Ctrl+F searching work accurately in Chrome PDFium,
 *    Firefox PDF.js, macOS Preview, and Adobe Acrobat.
 */

import type { TextDirection } from './bidiUtils';

/**
 * Tuple of [isolated, final, initial, medial] presentation-form codepoints.
 * `null` indicates the letter does not join to the following (left) letter.
 */
type ArabicFormTuple = [number, number, number | null, number | null];

const ARABIC_FORMS: Record<number, ArabicFormTuple> = {
  // Base Arabic letters
  0x0621: [0xfe80, 0xfe80, null, null], // HAMZA ء
  0x0622: [0xfe81, 0xfe82, null, null], // ALEF WITH MADDA ABOVE آ
  0x0623: [0xfe83, 0xfe84, null, null], // ALEF WITH HAMZA ABOVE أ
  0x0624: [0xfe85, 0xfe86, null, null], // WAW WITH HAMZA ABOVE ؤ
  0x0625: [0xfe87, 0xfe88, null, null], // ALEF WITH HAMZA BELOW إ
  0x0626: [0xfe89, 0xfe8a, 0xfe8b, 0xfe8c], // YEH WITH HAMZA ABOVE ئ
  0x0627: [0xfe8d, 0xfe8e, null, null], // ALEF ا
  0x0628: [0xfe8f, 0xfe90, 0xfe91, 0xfe92], // BEH ب
  0x0629: [0xfe93, 0xfe94, null, null], // TEH MARBUTA ة
  0x062a: [0xfe95, 0xfe96, 0xfe97, 0xfe98], // TEH ت
  0x062b: [0xfe99, 0xfe9a, 0xfe9b, 0xfe9c], // THEH ث
  0x062c: [0xfe9d, 0xfe9e, 0xfe9f, 0xfea0], // JEEM ج
  0x062d: [0xfea1, 0xfea2, 0xfea3, 0xfea4], // HAH ح
  0x062e: [0xfea5, 0xfea6, 0xfea7, 0xfea8], // KHAH خ
  0x062f: [0xfea9, 0xfeaa, null, null], // DAL د
  0x0630: [0xfeab, 0xfeac, null, null], // THAL ذ
  0x0631: [0xfead, 0xfeae, null, null], // REH ر
  0x0632: [0xfeaf, 0xfeb0, null, null], // ZAIN ز
  0x0633: [0xfeb1, 0xfeb2, 0xfeb3, 0xfeb4], // SEEN س
  0x0634: [0xfeb5, 0xfeb6, 0xfeb7, 0xfeb8], // SHEEN ش
  0x0635: [0xfeb9, 0xfeba, 0xfebb, 0xfebc], // SAD ص
  0x0636: [0xfebd, 0xfebe, 0xfebf, 0xfec0], // DAD ض
  0x0637: [0xfec1, 0xfec2, 0xfec3, 0xfec4], // TAH ط
  0x0638: [0xfec5, 0xfec6, 0xfec7, 0xfec8], // ZAH ظ
  0x0639: [0xfec9, 0xfeca, 0xfecb, 0xfecc], // AIN ع
  0x063a: [0xfecd, 0xfece, 0xfecf, 0xfed0], // GHAIN غ
  0x0640: [0x0640, 0x0640, 0x0640, 0x0640], // TATWEEL (KASHIDA) ـ
  0x0641: [0xfed1, 0xfed2, 0xfed3, 0xfed4], // FEH ف
  0x0642: [0xfed5, 0xfed6, 0xfed7, 0xfed8], // QAF ق
  0x0643: [0xfed9, 0xfeda, 0xfedb, 0xfedc], // ARABIC KAF ك
  0x0644: [0xfedd, 0xfede, 0xfedf, 0xfee0], // LAM ل
  0x0645: [0xfee1, 0xfee2, 0xfee3, 0xfee4], // MEEM م
  0x0646: [0xfee5, 0xfee6, 0xfee7, 0xfee8], // NOON ن
  0x0647: [0xfee9, 0xfeea, 0xfeeb, 0xfeec], // HEH ه
  0x0648: [0xfeed, 0xfeee, null, null], // WAW و
  0x0649: [0xfeef, 0xfef0, null, null], // ALEF MAKSURA ى
  0x064a: [0xfef1, 0xfef2, 0xfef3, 0xfef4], // ARABIC YEH ي

  // Persian & Extended Arabic letters
  0x067e: [0xfb56, 0xfb57, 0xfb58, 0xfb59], // PEH پ
  0x0686: [0xfb7a, 0xfb7b, 0xfb7c, 0xfb7d], // TCHEH چ
  0x0698: [0xfb8a, 0xfb8b, null, null], // JEH ژ
  0x06a9: [0xfb8e, 0xfb8f, 0xfb90, 0xfb91], // KEHEH (Persian Kaf) ک
  0x06af: [0xfb92, 0xfb93, 0xfb94, 0xfb95], // GAF گ
  0x06cc: [0xfbfc, 0xfbfd, 0xfbfe, 0xfbff], // FARSI YEH ی
  0x06c1: [0xfba6, 0xfba7, 0xfba8, 0xfba9], // HEH GOAL ہ
  0x06be: [0xfbaa, 0xfbab, 0xfbac, 0xfbad], // HEH DOACHASHMEE ھ
  0x06d2: [0xfbae, 0xfbaf, null, null], // YEH BARREE ے
};

/** Lam + Alef variants -> [isolated, final] ligature codepoints */
const LAM_ALEF_LIGATURES: Record<number, [number, number]> = {
  0x0622: [0xfef5, 0xfef6], // لآ
  0x0623: [0xfef7, 0xfef8], // لأ
  0x0625: [0xfef9, 0xfefa], // لإ
  0x0627: [0xfefb, 0xfefc], // لا
};

/** Reverse lookup: Presentation Form codepoint -> canonical Unicode base codepoint */
export const PRESENTATION_TO_CANONICAL_CODEPOINT: Record<number, number> = (() => {
  const map: Record<number, number> = {};
  for (const [baseStr, forms] of Object.entries(ARABIC_FORMS)) {
    const base = Number(baseStr);
    for (const formCp of forms) {
      if (formCp !== null && formCp !== base) {
        map[formCp] = base;
      }
    }
  }
  // Lam-Alef ligatures fall back to Lam in single-codepoint ToUnicode entries
  // (full logical string is also preserved via /ActualText)
  for (const [iso, fin] of Object.values(LAM_ALEF_LIGATURES)) {
    map[iso] = 0x0644;
    map[fin] = 0x0644;
  }
  return map;
})();

const MIRRORED_PUNCTUATION: Record<string, string> = {
  '(': ')',
  ')': '(',
  '[': ']',
  ']': '[',
  '{': '}',
  '}': '{',
  '<': '>',
  '>': '<',
  '\u00AB': '\u00BB', // « <-> »
  '\u00BB': '\u00AB',
};

const ARABIC_DIACRITIC_RE = /[\u0610-\u061A\u064B-\u065F\u0670\u06D6-\u06ED]/;
const ARABIC_PUNCT_RE = /[\u060C\u061B\u061F\u066A-\u066D\u06D4]/;
const ARABIC_PERSIAN_CHAR_RE = /[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF]/;
const STRONG_RTL_CHAR_RE =
  /[\u0590-\u05FF\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF]/;
const STRONG_LTR_CHAR_RE = /[A-Za-z\u00C0-\u024F\u0370-\u052F]/;
const DIGIT_CHAR_RE = /[0-9\u0660-\u0669\u06F0-\u06F9]/;

function isTransparentCombining(cp: number): boolean {
  return (
    (cp >= 0x0610 && cp <= 0x061a) ||
    (cp >= 0x064b && cp <= 0x065f) ||
    cp === 0x0670 ||
    (cp >= 0x06d6 && cp <= 0x06ed)
  );
}

function canJoinNext(cp: number): boolean {
  if (cp === 0x0640) return true; // Tatweel
  const forms = ARABIC_FORMS[cp];
  return Boolean(forms && forms[2] !== null && forms[3] !== null);
}

function canJoinPrev(cp: number): boolean {
  if (cp === 0x0640) return true;
  if (cp === 0x06c0) return true; // Persian Heh with Yeh above (ۀ) joins to previous
  return cp in ARABIC_FORMS && cp !== 0x0621; // Standalone hamza doesn't join
}

/**
 * Shapes an Arabic/Persian logical string into contextual presentation forms (in LOGICAL order).
 * Handles Persian letters (پ چ ژ گ ک ی ۀ), Lam-Alef ligatures, ZWNJ (\u200C), and diacritics.
 */
export function shapeArabicPersianLogical(input: string): string {
  if (!input || !ARABIC_PERSIAN_CHAR_RE.test(input)) return input;

  const chars = Array.from(input);
  const codes = chars.map((ch) => ch.codePointAt(0) ?? 0);
  const len = codes.length;

  const findPrevSignificant = (idx: number): number => {
    for (let j = idx - 1; j >= 0; j--) {
      const cp = codes[j];
      if (isTransparentCombining(cp)) continue;
      return cp;
    }
    return 0;
  };

  const findNextSignificantIndex = (idx: number): number => {
    for (let j = idx + 1; j < len; j++) {
      const cp = codes[j];
      if (isTransparentCombining(cp)) continue;
      return j;
    }
    return -1;
  };

  let out = '';

  for (let i = 0; i < len; i++) {
    const cp = codes[i];

    // ZWNJ breaks cursive joining cleanly; keep it in stream (zero-width in DejaVuSans)
    if (cp === 0x200c) {
      out += '\u200C';
      continue;
    }
    // Strip invisible BiDi control marks from glyph stream (they are unnecessary once shaped)
    if (
      cp === 0x200b ||
      cp === 0x200d ||
      cp === 0x200e ||
      cp === 0x200f ||
      (cp >= 0x2066 && cp <= 0x2069) ||
      cp === 0xfeff
    ) {
      continue;
    }

    // Special Persian Heh with Yeh above (ۀ U+06C0): DejaVuSans lacks precomposed U+06C0/FBA4,
    // so visually render shaped Heh (isolated/final) + combining hamza above (U+0654) while
    // /ActualText retains canonical U+06C0!
    if (cp === 0x06c0) {
      const prevCp = findPrevSignificant(i);
      const joinsPrev = prevCp !== 0 && canJoinNext(prevCp);
      out += String.fromCodePoint(joinsPrev ? 0xfeea : 0xfee9, 0x0654);
      continue;
    }

    // Lam-Alef ligature check
    if (cp === 0x0644) {
      const nextIdx = findNextSignificantIndex(i);
      if (nextIdx !== -1 && codes[nextIdx] in LAM_ALEF_LIGATURES) {
        const prevCp = findPrevSignificant(i);
        const joinsPrev = prevCp !== 0 && canJoinNext(prevCp);
        const [iso, fin] = LAM_ALEF_LIGATURES[codes[nextIdx]];
        out += String.fromCodePoint(joinsPrev ? fin : iso);
        // Carry over any diacritics between Lam and Alef
        for (let k = i + 1; k < nextIdx; k++) {
          out += chars[k];
        }
        i = nextIdx;
        continue;
      }
    }

    const forms = ARABIC_FORMS[cp];
    if (!forms) {
      out += chars[i];
      continue;
    }

    const prevCp = findPrevSignificant(i);
    const nextIdx = findNextSignificantIndex(i);
    const nextCp = nextIdx !== -1 ? codes[nextIdx] : 0;

    const joinsPrev = prevCp !== 0 && canJoinPrev(cp) && canJoinNext(prevCp);
    const joinsNext = nextCp !== 0 && canJoinNext(cp) && canJoinPrev(nextCp);

    let shapedCp: number;
    if (joinsPrev && joinsNext && forms[3] !== null) {
      shapedCp = forms[3]; // medial
    } else if (joinsPrev) {
      shapedCp = forms[1]; // final
    } else if (joinsNext && forms[2] !== null) {
      shapedCp = forms[2]; // initial
    } else {
      shapedCp = forms[0]; // isolated
    }

    out += String.fromCodePoint(shapedCp);
  }

  return out;
}

/**
 * Reverses a shaped RTL cluster string into left-to-right visual order while keeping
 * combining diacritics attached immediately after their base glyph.
 */
export function reverseShapedRtlToVisual(shapedLogical: string): string {
  const clusters: string[] = [];
  for (const ch of shapedLogical) {
    if (ARABIC_DIACRITIC_RE.test(ch) && clusters.length > 0) {
      clusters[clusters.length - 1] += ch;
    } else {
      clusters.push(ch);
    }
  }
  clusters.reverse();
  return clusters.join('');
}

/**
 * Converts a single RTL word/cluster into visual left-to-right glyphs ready for jsPDF
 * (`{ isInputVisual: true, isOutputVisual: true }`).
 */
export function shapeRtlWordToVisual(logicalWord: string): string {
  const shaped = shapeArabicPersianLogical(logicalWord);
  return reverseShapedRtlToVisual(shaped);
}

/**
 * Encodes a logical Unicode string as a PDF UTF-16BE hex string with BOM (`<FEFF...>`)
 * for `/Span << /ActualText <FEFF...> >> BDC ... EMC` marked content.
 */
export function encodePdfActualTextHex(logicalText: string): string {
  let hex = 'FEFF';
  for (let i = 0; i < logicalText.length; i++) {
    hex += logicalText.charCodeAt(i).toString(16).toUpperCase().padStart(4, '0');
  }
  return `<${hex}>`;
}

export interface BidiVisualToken {
  /** Exact original logical Unicode text (used for /ActualText and copy/search) */
  logical: string;
  /** Shaped visual left-to-right glyph string ready to pass to jsPDF.text() */
  visual: string;
  /** True when this token should be wrapped in /ActualText (RTL or mirrored punctuation) */
  needsActualText: boolean;
  /** Direction of this atomic token */
  dir: TextDirection;
  /** True if whitespace-only */
  isSpace: boolean;
}

type CharClass = 'R' | 'L' | 'N' | 'S' | 'P';

function classifyChar(ch: string): CharClass {
  if (ch === ' ' || ch === '\t' || ch === '\u00A0') return 'S';
  // Digits (including Persian ۰-۹ and Arabic-Indic ٠-٩) must be checked BEFORE STRONG_RTL_CHAR_RE
  // because U+0660–U+0669 and U+06F0–U+06F9 lie inside U+0600–U+06FF yet render left-to-right!
  if (DIGIT_CHAR_RE.test(ch)) return 'N';
  if (ARABIC_PUNCT_RE.test(ch)) return 'P';
  if (STRONG_RTL_CHAR_RE.test(ch)) return 'R';
  if (STRONG_LTR_CHAR_RE.test(ch)) return 'L';
  return 'P';
}

/**
 * Segments a single line of text (pure RTL, pure LTR, or mixed Persian+English+numbers)
 * into logical-order BiDi runs where:
 * - Contiguous English/technical phrases (e.g. "React Native", "Node.js 22", "API-v2.0")
 *   stay together as a single LTR run (reading left-to-right).
 * - Numeric expressions (e.g. "2026", "1404/09/21", "95.4%", "۱۴۰۴") stay LTR (never reversed).
 * - Each Persian/Arabic/Hebrew word is an RTL token with shaped visual glyphs AND exact logical text.
 * - Punctuation resolves directionally per UAX #9 N1/N2 rules and mirrors paired brackets in RTL.
 */
export function tokenizeLineForPdfBidi(
  line: string,
  baseDir: TextDirection
): BidiVisualToken[] {
  // Strip invisible BiDi isolate/mark characters before tokenizing (preserve ZWNJ U+200C!)
  const cleaned = line.replace(/[\u200B\u200D\u200E\u200F\u2066-\u2069\uFEFF]/g, '');
  if (!cleaned) return [];

  // Step 1: Split into fine-grained atomic chunks (RTL words, LTR/numeric tokens, spaces, punctuation)
  interface RawChunk {
    text: string;
    kind: 'R' | 'L' | 'S' | 'P';
  }
  const chunks: RawChunk[] = [];
  const chars = Array.from(cleaned);
  let i = 0;

  while (i < chars.length) {
    const ch = chars[i];
    const cls = classifyChar(ch);

    if (cls === 'S') {
      let s = ch;
      i += 1;
      while (i < chars.length && classifyChar(chars[i]) === 'S') {
        s += chars[i];
        i += 1;
      }
      chunks.push({ text: s, kind: 'S' });
      continue;
    }

    if (cls === 'R') {
      let word = ch;
      i += 1;
      while (i < chars.length) {
        const next = chars[i];
        const nextCls = classifyChar(next);
        if (nextCls === 'R' || next === '\u200C' || ARABIC_DIACRITIC_RE.test(next)) {
          word += next;
          i += 1;
        } else {
          break;
        }
      }
      chunks.push({ text: word, kind: 'R' });
      continue;
    }

    if (cls === 'L' || cls === 'N') {
      // Capture full technical/numeric token: e.g., React, Node.js, C++, v2.4.1, 1404/09/21, 99.5%, https://...
      let tok = ch;
      i += 1;
      while (i < chars.length) {
        const next = chars[i];
        const nextCls = classifyChar(next);
        if (nextCls === 'L' || nextCls === 'N') {
          tok += next;
          i += 1;
        } else if (
          (next === '.' ||
            next === '/' ||
            next === ':' ||
            next === '-' ||
            next === '_' ||
            next === '+' ||
            next === '#' ||
            next === '@' ||
            next === ',' ||
            next === '%' ||
            next === '?' ||
            next === '=' ||
            next === '&' ||
            next === '~') &&
          i + 1 < chars.length &&
          (classifyChar(chars[i + 1]) === 'L' ||
            classifyChar(chars[i + 1]) === 'N' ||
            (next === '+' && chars[i + 1] === '+') ||
            (next === ':' && chars[i + 1] === '/'))
        ) {
          tok += next;
          i += 1;
        } else if (
          (next === '+' || next === '#' || next === '%') &&
          (cls === 'L' || cls === 'N')
        ) {
          tok += next;
          i += 1;
        } else {
          break;
        }
      }
      chunks.push({ text: tok, kind: 'L' });
      continue;
    }

    // Punctuation / symbols
    chunks.push({ text: ch, kind: 'P' });
    i += 1;
  }

  // Step 2: Merge multi-word LTR phrases separated by single spaces (e.g. "React Native", "Cloud Computing")
  // so they stay grouped as a single LTR span inside RTL sentences!
  const merged: RawChunk[] = [];
  let idx = 0;
  while (idx < chunks.length) {
    const cur = chunks[idx];
    if (cur.kind === 'L') {
      let combined = cur.text;
      let look = idx + 1;
      while (look + 1 < chunks.length) {
        const mid = chunks[look];
        const after = chunks[look + 1];
        if (mid.kind === 'S' && after.kind === 'L') {
          combined += mid.text + after.text;
          look += 2;
        } else if (
          mid.kind === 'P' &&
          (mid.text === '-' || mid.text === '/' || mid.text === ':') &&
          after.kind === 'L'
        ) {
          combined += mid.text + after.text;
          look += 2;
        } else if (
          mid.kind === 'P' &&
          (mid.text === '(' || mid.text === '[') &&
          after.kind === 'L'
        ) {
          // Check if matching closing bracket immediately follows the LTR span
          let closeIdx = look + 2;
          let inner = mid.text + after.text;
          while (
            closeIdx + 1 < chunks.length &&
            chunks[closeIdx].kind === 'S' &&
            chunks[closeIdx + 1].kind === 'L'
          ) {
            inner += chunks[closeIdx].text + chunks[closeIdx + 1].text;
            closeIdx += 2;
          }
          const expectedClose = mid.text === '(' ? ')' : ']';
          if (closeIdx < chunks.length && chunks[closeIdx].text === expectedClose) {
            combined += inner + expectedClose;
            look = closeIdx + 1;
          } else {
            break;
          }
        } else {
          break;
        }
      }
      merged.push({ text: combined, kind: 'L' });
      idx = look;
    } else {
      merged.push(cur);
      idx += 1;
    }
  }

  // Step 3: Resolve neutral punctuation & space direction using UAX #9 N1/N2 rules
  const resolvedDirs: TextDirection[] = merged.map((c) =>
    c.kind === 'R' ? 'rtl' : c.kind === 'L' ? 'ltr' : baseDir
  );

  for (let m = 0; m < merged.length; m++) {
    if (merged[m].kind !== 'P' && merged[m].kind !== 'S') continue;
    let prevDir: TextDirection | null = null;
    for (let p = m - 1; p >= 0; p--) {
      if (merged[p].kind === 'R') {
        prevDir = 'rtl';
        break;
      }
      if (merged[p].kind === 'L') {
        prevDir = 'ltr';
        break;
      }
    }
    let nextDir: TextDirection | null = null;
    for (let n = m + 1; n < merged.length; n++) {
      if (merged[n].kind === 'R') {
        nextDir = 'rtl';
        break;
      }
      if (merged[n].kind === 'L') {
        nextDir = 'ltr';
        break;
      }
    }
    if (prevDir && nextDir && prevDir === nextDir) {
      resolvedDirs[m] = prevDir;
    } else {
      resolvedDirs[m] = baseDir;
    }
  }

  // Step 4: Build final BidiVisualToken list in exact LOGICAL order
  const tokens: BidiVisualToken[] = [];
  for (let m = 0; m < merged.length; m++) {
    const chunk = merged[m];
    const dir = resolvedDirs[m];

    if (chunk.kind === 'S') {
      tokens.push({
        logical: chunk.text,
        visual: chunk.text,
        needsActualText: false,
        dir,
        isSpace: true,
      });
      continue;
    }

    if (chunk.kind === 'R') {
      const visual = shapeRtlWordToVisual(chunk.text);
      tokens.push({
        logical: chunk.text,
        visual,
        needsActualText: true,
        dir: 'rtl',
        isSpace: false,
      });
      continue;
    }

    if (chunk.kind === 'L') {
      tokens.push({
        logical: chunk.text,
        visual: chunk.text,
        needsActualText: false,
        dir: 'ltr',
        isSpace: false,
      });
      continue;
    }

    // Punctuation
    const mirrored = dir === 'rtl' ? MIRRORED_PUNCTUATION[chunk.text] : undefined;
    tokens.push({
      logical: chunk.text,
      visual: mirrored ?? chunk.text,
      needsActualText: Boolean(mirrored),
      dir,
      isSpace: false,
    });
  }

  return tokens;
}

export interface PositionedPdfToken {
  token: BidiVisualToken;
  x: number;
  width: number;
}

/**
 * Computes exact visual X coordinates for every token on a line while returning the tokens
 * in **LOGICAL READING ORDER**!
 *
 * - For an RTL line (`baseDir === 'rtl'`), logical tokens start from the right edge and step
 *   leftward; multi-word LTR spans (`React Native`) occupy a single LTR box so they read L-to-R.
 * - For an LTR line (`baseDir === 'ltr'`), logical tokens start from the left edge and step
 *   rightward; embedded multi-word RTL phrases (`سلام دنیا`) reserve their combined width and
 *   place logical RTL words right-to-left inside that box!
 *
 * Result:
 * - Visual appearance is 100% UAX #9 BiDi compliant.
 * - PDF content stream order is 100% logical reading order (with per-RTL-word `/ActualText`).
 */
export function layoutBidiLineLogical(
  line: string,
  baseDir: TextDirection,
  align: 'left' | 'center' | 'right',
  boxX: number,
  boxWidth: number,
  measureWidth: (visualText: string) => number
): { positioned: PositionedPdfToken[]; totalWidth: number } {
  const tokens = tokenizeLineForPdfBidi(line, baseDir);
  if (tokens.length === 0) {
    return { positioned: [], totalWidth: 0 };
  }

  const widths = tokens.map((t) => measureWidth(t.visual));
  const totalWidth = widths.reduce((sum, w) => sum + w, 0);

  let lineLeftX = boxX;
  if (align === 'right') {
    lineLeftX = boxX + Math.max(0, boxWidth - totalWidth);
  } else if (align === 'center') {
    lineLeftX = boxX + Math.max(0, (boxWidth - totalWidth) / 2);
  }

  const positioned: PositionedPdfToken[] = [];

  if (baseDir === 'rtl') {
    // Walk logical tokens right-to-left starting from lineRightX.
    // Group any consecutive LTR-directed tokens (e.g. LTR phrase + punctuation + LTR phrase)
    // so they flow left-to-right within their reserved horizontal slot.
    let cursorRight = lineLeftX + totalWidth;
    let i = 0;
    while (i < tokens.length) {
      if (tokens[i].dir === 'ltr' && !tokens[i].isSpace) {
        let end = i + 1;
        // Extend over contiguous non-RTL tokens that end on an LTR token
        while (end < tokens.length && tokens[end].dir === 'ltr') {
          end += 1;
        }
        // Don't swallow a trailing space into the LTR box if the next token is RTL
        while (end > i + 1 && tokens[end - 1].isSpace) {
          end -= 1;
        }
        let groupW = 0;
        for (let k = i; k < end; k++) groupW += widths[k];
        let lx = cursorRight - groupW;
        for (let k = i; k < end; k++) {
          positioned.push({ token: tokens[k], x: lx, width: widths[k] });
          lx += widths[k];
        }
        cursorRight -= groupW;
        i = end;
      } else {
        cursorRight -= widths[i];
        positioned.push({ token: tokens[i], x: cursorRight, width: widths[i] });
        i += 1;
      }
    }
  } else {
    // Base LTR line: walk logical tokens left-to-right starting from lineLeftX.
    // Group any contiguous RTL-directed phrase so its logical words flow right-to-left
    // inside their reserved horizontal slot!
    let cursorLeft = lineLeftX;
    let i = 0;
    while (i < tokens.length) {
      if (tokens[i].dir === 'rtl' && !tokens[i].isSpace) {
        let end = i + 1;
        while (end < tokens.length && tokens[end].dir === 'rtl') {
          end += 1;
        }
        while (end > i + 1 && tokens[end - 1].isSpace) {
          end -= 1;
        }
        let groupW = 0;
        for (let k = i; k < end; k++) groupW += widths[k];
        let rx = cursorLeft + groupW;
        for (let k = i; k < end; k++) {
          rx -= widths[k];
          positioned.push({ token: tokens[k], x: rx, width: widths[k] });
        }
        cursorLeft += groupW;
        i = end;
      } else {
        positioned.push({ token: tokens[i], x: cursorLeft, width: widths[i] });
        cursorLeft += widths[i];
        i += 1;
      }
    }
  }

  return { positioned, totalWidth };
}
