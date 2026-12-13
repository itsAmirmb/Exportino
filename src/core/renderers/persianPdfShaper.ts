/**
 * Spec-compliant Persian, Arabic, Hebrew, and mixed RTL/LTR shaping & Unicode UAX #9 BiDi
 * layout engine for selectable vector PDF rendering.
 *
 * Architecture:
 * 1. Full Unicode UAX #9 BiDi Algorithm + Paired Bracket Algorithm (N0) via `bidi-js`:
 *    Accurately orders complex mixed RTL/LTR sentences, academic citations like
 *    `۳. Vosoughi, Roy و Aral (2018)`, nested parentheses, Persian/English numbers,
 *    and inline code/badge islands without misplaced brackets or scrambled words.
 * 2. Contextual Arabic/Persian letter shaping (isolated, final, initial, medial) covering all
 *    Persian letters (پ چ ژ گ ک ی ۀ), Lam-Alef ligatures, ZWNJ (نیم‌فاصله), and diacritics.
 * 3. Canonical `/ToUnicode` mapping table + per-RTL-word `/Span << /ActualText <FEFF...> >> BDC`
 *    emission in **logical reading order** at UAX #9 visual coordinates so text selection,
 *    copying, and Ctrl+F searching work accurately in Chrome, Firefox, Preview, and Acrobat.
 */

import bidiFactory from 'bidi-js';
import type { TextDirection } from './bidiUtils';

const bidi = bidiFactory();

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

  // Persian & extended Arabic letters (Presentation Forms-A)
  0x067e: [0xfb56, 0xfb57, 0xfb58, 0xfb59], // PEH پ
  0x0686: [0xfb7a, 0xfb7b, 0xfb7c, 0xfb7d], // TCHEH چ
  0x0698: [0xfb8a, 0xfb8b, null, null], // JEH ژ
  0x06a9: [0xfb8e, 0xfb8f, 0xfb90, 0xfb91], // KEHEH (Persian Kaf) ک
  0x06af: [0xfb92, 0xfb93, 0xfb94, 0xfb95], // GAF گ
  0x06cc: [0xfbfc, 0xfbfd, 0xfbfe, 0xfbff], // FARSI YEH ی
  0x06c1: [0xfee9, 0xfeea, 0xfeeb, 0xfeec], // HEH GOAL ہ -> standard Heh forms (supported in Vazirmatn & DejaVuSans)
  0x06c0: [0x06c0, 0xfba5, null, null], // HEH WITH YEH ABOVE ۀ (native in Vazirmatn!)
};

/** Lam (0x0644) + Alef variants -> [isolated, final] ligature codepoints */
const LAM_ALEF_LIGATURES: Record<number, [number, number]> = {
  0x0622: [0xfef5, 0xfef6], // لآ
  0x0623: [0xfef7, 0xfef8], // لأ
  0x0625: [0xfef9, 0xfefa], // لإ
  0x0627: [0xfefb, 0xfefc], // لا
};

/**
 * Reverse lookup mapping every Arabic/Persian Presentation Form codepoint back to its
 * canonical Unicode codepoint (`U+0600-U+06FF`). Used to normalize PDF `/ToUnicode` CMaps.
 */
export const PRESENTATION_TO_CANONICAL_CODEPOINT: Record<number, number> = (() => {
  const map: Record<number, number> = {};
  for (const [canonicalStr, forms] of Object.entries(ARABIC_FORMS)) {
    const canonical = Number(canonicalStr);
    for (const formCp of forms) {
      if (formCp !== null && formCp !== canonical && !(formCp in map)) {
        map[formCp] = canonical;
      }
    }
  }
  return map;
})();

const ARABIC_DIACRITIC_RE = /[\u0610-\u061A\u064B-\u065F\u0670\u06D6-\u06ED]/;
const ARABIC_PERSIAN_CHAR_RE = /[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF]/;
const INVISIBLE_BIDI_CTRL_RE = /[\u200B\u200D\u200E\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g;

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
 * Handles all Persian letters (پ چ ژ گ ک ی ۀ), Lam-Alef ligatures, ZWNJ (\u200C), and diacritics.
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

    // ZWNJ breaks cursive joining cleanly; keep in stream (zero-width in Vazirmatn & DejaVuSans)
    if (cp === 0x200c) {
      out += '\u200C';
      continue;
    }

    if (cp === 0x0640 || isTransparentCombining(cp)) {
      out += chars[i];
      continue;
    }

    // Lam + Alef ligature check (also handles optional combining mark between Lam and Alef)
    if (cp === 0x0644) {
      const nextIdx = findNextSignificantIndex(i);
      if (nextIdx !== -1 && codes[nextIdx] in LAM_ALEF_LIGATURES) {
        const prevCp = findPrevSignificant(i);
        const joinsPrev = prevCp !== 0 && canJoinNext(prevCp);
        const [iso, fin] = LAM_ALEF_LIGATURES[codes[nextIdx]];
        out += String.fromCodePoint(joinsPrev ? fin : iso);
        // Preserve any combining diacritics between Lam and Alef
        for (let d = i + 1; d < nextIdx; d++) {
          out += chars[d];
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

    const joinsPrev = prevCp !== 0 && canJoinNext(prevCp) && canJoinPrev(cp);
    const joinsNext = nextCp !== 0 && canJoinNext(cp) && canJoinPrev(nextCp);

    let shapedCp: number;
    if (joinsPrev && joinsNext && forms[3] !== null) {
      shapedCp = forms[3]; // medial
    } else if (joinsPrev && forms[1] !== null) {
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
  /** UAX #9 BiDi embedding level (even = LTR, odd = RTL) */
  level: number;
  /** True if whitespace-only */
  isSpace: boolean;
}

/**
 * Standard Unicode UAX #9 Rule L2: given an array of logical runs with embedding `level`s,
 * returns an array of indices `[i0, i1, ...]` specifying the exact visual left-to-right order.
 */
function reorderRunIndicesL2(levels: number[]): number[] {
  const n = levels.length;
  const order = Array.from({ length: n }, (_, i) => i);
  if (n <= 1) return order;

  let maxLevel = 0;
  let minOddLevel = Infinity;
  for (let i = 0; i < n; i++) {
    const lv = levels[i];
    if (lv > maxLevel) maxLevel = lv;
    if ((lv & 1) === 1 && lv < minOddLevel) minOddLevel = lv;
  }
  if (minOddLevel > maxLevel) return order;

  for (let lv = maxLevel; lv >= minOddLevel; lv--) {
    let i = 0;
    while (i < n) {
      if (levels[order[i]] >= lv) {
        let j = i;
        while (j + 1 < n && levels[order[j + 1]] >= lv) {
          j += 1;
        }
        let l = i;
        let r = j;
        while (l < r) {
          const tmp = order[l];
          order[l] = order[r];
          order[r] = tmp;
          l += 1;
          r -= 1;
        }
        i = j + 1;
      } else {
        i += 1;
      }
    }
  }

  return order;
}

function isSpaceChar(ch: string): boolean {
  return ch === ' ' || ch === '\t' || ch === '\u00A0';
}

function isInvisibleBidiControl(ch: string): boolean {
  const cp = ch.charCodeAt(0);
  return (
    cp === 0x200b ||
    cp === 0x200d ||
    cp === 0x200e ||
    cp === 0x200f ||
    (cp >= 0x202a && cp <= 0x202e) ||
    (cp >= 0x2066 && cp <= 0x2069) ||
    cp === 0xfeff
  );
}

function isWordBoundaryPunct(ch: string): boolean {
  const cp = ch.charCodeAt(0);
  if (cp === 0x200c) return false; // ZWNJ stays inside Persian words!
  if (ARABIC_DIACRITIC_RE.test(ch)) return false;
  // Standard ASCII & Persian/Arabic punctuation
  return (
    (cp >= 0x21 && cp <= 0x2f) ||
    (cp >= 0x3a && cp <= 0x40) ||
    (cp >= 0x5b && cp <= 0x60) ||
    (cp >= 0x7b && cp <= 0x7e) ||
    cp === 0x060c ||
    cp === 0x061b ||
    cp === 0x061f ||
    cp === 0x00ab ||
    cp === 0x00bb ||
    cp === 0x2013 ||
    cp === 0x2014 ||
    cp === 0x2026
  );
}

/**
 * Segments a single line of text into logical-order UAX #9 BiDi runs using `bidi-js`.
 *
 * - Runs full Unicode UAX #9 embedding levels + Paired Bracket Algorithm (N0) + mirroring.
 * - Splits odd-level RTL runs into word/space/punctuation tokens so each Persian/Arabic word
 *   gets its own crisp `/Span << /ActualText <FEFF...> >>` span while keeping LTR runs
 *   (like `Vosoughi, Roy`, `Aral (2018)`, `React Native`, `34.3`, `۲۰۲۶`) completely intact.
 */
export function tokenizeLineForPdfBidi(
  line: string,
  baseDir: TextDirection
): BidiVisualToken[] {
  if (!line) return [];

  // Keep explicit BiDi control chars (RLM/LRM/LRI/RLI/PDI) during UAX #9 analysis, strip only ZWSP/BOM
  const analysisStr = line.replace(/[\u200B\uFEFF]/g, '');
  if (!analysisStr) return [];

  const embed = bidi.getEmbeddingLevels(analysisStr, baseDir);
  const mirrors = bidi.getMirroredCharactersMap(analysisStr, embed.levels);
  const levels = embed.levels;
  const len = analysisStr.length;

  const tokens: BidiVisualToken[] = [];
  let i = 0;

  while (i < len) {
    const ch = analysisStr[i];
    if (isInvisibleBidiControl(ch)) {
      i += 1;
      continue;
    }

    const lv = levels[i];
    const isRtl = (lv & 1) === 1;

    // 1. Whitespace run at uniform level
    if (isSpaceChar(ch)) {
      let raw = '';
      while (
        i < len &&
        levels[i] === lv &&
        (isSpaceChar(analysisStr[i]) || isInvisibleBidiControl(analysisStr[i]))
      ) {
        if (!isInvisibleBidiControl(analysisStr[i])) raw += analysisStr[i];
        i += 1;
      }
      if (raw) {
        tokens.push({
          logical: raw,
          visual: raw,
          needsActualText: false,
          dir: isRtl ? 'rtl' : 'ltr',
          level: lv,
          isSpace: true,
        });
      }
      continue;
    }

    // 2. Even-level (LTR) run: keep entire contiguous LTR segment (including spaces/brackets/numbers)
    //    intact at uniform level `lv` (e.g., "Vosoughi, Roy", "Aral (2018)", "React Native", "۲۰۲۶")!
    if (!isRtl) {
      let raw = '';
      let drawn = '';
      let hasMirrored = false;
      while (i < len && levels[i] === lv) {
        const c = analysisStr[i];
        if (!isInvisibleBidiControl(c)) {
          // Stop before a trailing space ONLY if the next non-control char has a different level
          if (isSpaceChar(c)) {
            let look = i + 1;
            while (look < len && isInvisibleBidiControl(analysisStr[look])) look += 1;
            if (look >= len || levels[look] !== lv) {
              break;
            }
          }
          const m = mirrors.get(i);
          if (m) hasMirrored = true;
          raw += c;
          drawn += m ?? c;
        }
        i += 1;
      }
      if (raw) {
        tokens.push({
          logical: raw,
          visual: drawn,
          needsActualText: hasMirrored,
          dir: 'ltr',
          level: lv,
          isSpace: false,
        });
      }
      continue;
    }

    // 3. Odd-level (RTL) punctuation token (keeps mirrored brackets & sentence punctuation crisp)
    if (isWordBoundaryPunct(ch)) {
      const m = mirrors.get(i);
      const visual = m ?? ch;
      tokens.push({
        logical: ch,
        visual,
        needsActualText: Boolean(m),
        dir: 'rtl',
        level: lv,
        isSpace: false,
      });
      i += 1;
      continue;
    }

    // 4. Odd-level (RTL) word token: capture full Persian/Arabic/Hebrew word (with ZWNJ & diacritics)
    let rawWord = '';
    while (i < len && levels[i] === lv) {
      const c = analysisStr[i];
      if (isInvisibleBidiControl(c)) {
        i += 1;
        continue;
      }
      if (isSpaceChar(c) || isWordBoundaryPunct(c)) {
        break;
      }
      rawWord += c;
      i += 1;
    }

    if (rawWord) {
      const visual = shapeRtlWordToVisual(rawWord);
      tokens.push({
        logical: rawWord,
        visual,
        needsActualText: true,
        dir: 'rtl',
        level: lv,
        isSpace: false,
      });
    }
  }

  return tokens;
}

export interface PositionedPdfToken {
  token: BidiVisualToken;
  x: number;
  width: number;
}

/**
 * Computes exact visual X coordinates for every token on a line using full UAX #9 Rule L2,
 * while returning the tokens in **LOGICAL READING ORDER** for PDF stream emission.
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

  // Exact UAX #9 Rule L2 visual ordering across tokens
  const visualOrder = reorderRunIndicesL2(tokens.map((t) => t.level));
  const xPositions = new Array<number>(tokens.length).fill(lineLeftX);

  let cursorX = lineLeftX;
  for (const logicalIdx of visualOrder) {
    xPositions[logicalIdx] = cursorX;
    cursorX += widths[logicalIdx];
  }

  // Return in ORIGINAL LOGICAL ORDER so PDF stream selection/copy matches exact logical reading order!
  const positioned: PositionedPdfToken[] = tokens.map((token, idx) => ({
    token,
    x: xPositions[idx],
    width: widths[idx],
  }));

  return { positioned, totalWidth };
}

export interface RichLineBidiInputUnit<TMeta = unknown> {
  /** Logical text of this unit */
  logical: string;
  /** True for atomic pills (inline code or status badges) that must stay isolated as one box */
  isAtomic: boolean;
  /** Direction of atomic pill ('ltr' for inline code, detected dir for badge) */
  atomicDir?: TextDirection;
  /** Caller-owned style metadata (bold, italic, code, href, badgeTone, etc.) */
  meta: TMeta;
}

export interface PositionedRichBidiSlice<TMeta = unknown> {
  logical: string;
  visual: string;
  needsActualText: boolean;
  isSpace: boolean;
  isAtomic: boolean;
  dir: TextDirection;
  x: number;
  width: number;
  meta: TMeta;
}

/**
 * Full UAX #9 BiDi + Paired Bracket Algorithm layout for **rich styled lines** containing
 * mixed bold, links, inline code pills, and status badges!
 *
 * Runs `bidi-js` across the ENTIRE line simultaneously (wrapping atomic code/badge pills in
 * Unicode LRI/RLI...PDI isolates) so parentheses and punctuation adjacent to styled spans
 * like `**Aral** (2018)` or `(` + `<code>React</code>` + `)` NEVER misplace or invert!
 *
 * Returns positioned slices in **LOGICAL READING ORDER** at exact UAX #9 visual X coordinates.
 */
export function layoutBidiRichLine<TMeta>(
  units: Array<RichLineBidiInputUnit<TMeta>>,
  baseDir: TextDirection,
  align: 'left' | 'center' | 'right',
  boxX: number,
  boxWidth: number,
  measureSlice: (visualText: string, isAtomic: boolean, meta: TMeta) => number,
  atomicGapPt = 2.2
): { positioned: Array<PositionedRichBidiSlice<TMeta>>; totalWidth: number } {
  if (units.length === 0) {
    return { positioned: [], totalWidth: 0 };
  }

  // Build unified analysis string + character-to-unit mapping
  // Atomic pills are represented by a single isolated placeholder inside LRI/RLI...PDI
  // (using 'A' for LTR pill or 'ا' for RTL pill) so UAX #9 resolves surrounding brackets/spaces accurately!
  let analysisStr = '';
  const unitRanges: Array<{
    unitIdx: number;
    start: number;
    end: number;
    isAtomic: boolean;
  }> = [];

  for (let uIdx = 0; uIdx < units.length; uIdx++) {
    const unit = units[uIdx];
    const start = analysisStr.length;
    if (unit.isAtomic) {
      const isoOpen = unit.atomicDir === 'rtl' ? '\u2067' : '\u2066';
      const strongChar = unit.atomicDir === 'rtl' ? '\u0627' : 'A';
      analysisStr += `${isoOpen}${strongChar}\u2069`;
      unitRanges.push({ unitIdx: uIdx, start, end: analysisStr.length, isAtomic: true });
    } else {
      const cleaned = unit.logical.replace(/[\u200B\uFEFF]/g, '');
      analysisStr += cleaned;
      unitRanges.push({ unitIdx: uIdx, start, end: analysisStr.length, isAtomic: false });
    }
  }

  if (!analysisStr) {
    return { positioned: [], totalWidth: 0 };
  }

  const embed = bidi.getEmbeddingLevels(analysisStr, baseDir);
  const mirrors = bidi.getMirroredCharactersMap(analysisStr, embed.levels);
  const levels = embed.levels;

  interface LogicalSlice {
    logical: string;
    visual: string;
    needsActualText: boolean;
    isSpace: boolean;
    isAtomic: boolean;
    dir: TextDirection;
    level: number;
    width: number;
    meta: TMeta;
  }

  const slices: LogicalSlice[] = [];

  for (const range of unitRanges) {
    const unit = units[range.unitIdx];
    if (range.isAtomic) {
      // Embedding level of the isolated pill's strong char (index range.start + 1)
      const lv = levels[range.start + 1] ?? (baseDir === 'rtl' ? 1 : 0);
      const pillDir = unit.atomicDir ?? 'ltr';
      const cleanLogical = unit.logical.replace(INVISIBLE_BIDI_CTRL_RE, '');
      const hasArabicPersian = ARABIC_PERSIAN_CHAR_RE.test(cleanLogical);
      const visual =
        pillDir === 'rtl' || hasArabicPersian
          ? buildVisualStringForAtomicPill(cleanLogical, pillDir)
          : cleanLogical;
      const baseW = measureSlice(visual, true, unit.meta);
      slices.push({
        logical: cleanLogical,
        visual,
        needsActualText: hasArabicPersian,
        isSpace: false,
        isAtomic: true,
        dir: pillDir,
        level: lv,
        width: baseW,
        meta: unit.meta,
      });
      continue;
    }

    // Slice non-atomic unit by uniform BiDi level (splitting odd RTL runs on word/punct boundaries)
    let i = range.start;
    while (i < range.end) {
      const ch = analysisStr[i];
      if (isInvisibleBidiControl(ch)) {
        i += 1;
        continue;
      }

      const lv = levels[i];
      const isRtl = (lv & 1) === 1;

      if (isSpaceChar(ch)) {
        let raw = '';
        while (
          i < range.end &&
          levels[i] === lv &&
          (isSpaceChar(analysisStr[i]) || isInvisibleBidiControl(analysisStr[i]))
        ) {
          if (!isInvisibleBidiControl(analysisStr[i])) raw += analysisStr[i];
          i += 1;
        }
        if (raw) {
          slices.push({
            logical: raw,
            visual: raw,
            needsActualText: false,
            isSpace: true,
            isAtomic: false,
            dir: isRtl ? 'rtl' : 'ltr',
            level: lv,
            width: measureSlice(raw, false, unit.meta),
            meta: unit.meta,
          });
        }
        continue;
      }

      if (!isRtl) {
        let raw = '';
        let drawn = '';
        let hasMirrored = false;
        while (i < range.end && levels[i] === lv) {
          const c = analysisStr[i];
          if (!isInvisibleBidiControl(c)) {
            if (isSpaceChar(c)) {
              let look = i + 1;
              while (look < range.end && isInvisibleBidiControl(analysisStr[look])) look += 1;
              if (look >= range.end || levels[look] !== lv) break;
            }
            const m = mirrors.get(i);
            if (m) hasMirrored = true;
            raw += c;
            drawn += m ?? c;
          }
          i += 1;
        }
        if (raw) {
          slices.push({
            logical: raw,
            visual: drawn,
            needsActualText: hasMirrored,
            isSpace: false,
            isAtomic: false,
            dir: 'ltr',
            level: lv,
            width: measureSlice(drawn, false, unit.meta),
            meta: unit.meta,
          });
        }
        continue;
      }

      if (isWordBoundaryPunct(ch)) {
        const m = mirrors.get(i);
        const visual = m ?? ch;
        slices.push({
          logical: ch,
          visual,
          needsActualText: Boolean(m),
          isSpace: false,
          isAtomic: false,
          dir: 'rtl',
          level: lv,
          width: measureSlice(visual, false, unit.meta),
          meta: unit.meta,
        });
        i += 1;
        continue;
      }

      let rawWord = '';
      while (i < range.end && levels[i] === lv) {
        const c = analysisStr[i];
        if (isInvisibleBidiControl(c)) {
          i += 1;
          continue;
        }
        if (isSpaceChar(c) || isWordBoundaryPunct(c)) break;
        rawWord += c;
        i += 1;
      }
      if (rawWord) {
        const visual = shapeRtlWordToVisual(rawWord);
        slices.push({
          logical: rawWord,
          visual,
          needsActualText: true,
          isSpace: false,
          isAtomic: false,
          dir: 'rtl',
          level: lv,
          width: measureSlice(visual, false, unit.meta),
          meta: unit.meta,
        });
      }
    }
  }

  if (slices.length === 0) {
    return { positioned: [], totalWidth: 0 };
  }

  const slotWidths = slices.map((s) => s.width + (s.isAtomic ? atomicGapPt : 0));
  const totalWidth = slotWidths.reduce((sum, w) => sum + w, 0);

  let lineLeftX = boxX;
  if (align === 'right') {
    lineLeftX = boxX + Math.max(0, boxWidth - totalWidth);
  } else if (align === 'center') {
    lineLeftX = boxX + Math.max(0, (boxWidth - totalWidth) / 2);
  }

  const visualOrder = reorderRunIndicesL2(slices.map((s) => s.level));
  const xPositions = new Array<number>(slices.length).fill(lineLeftX);

  let cursorX = lineLeftX;
  for (const logicalIdx of visualOrder) {
    const s = slices[logicalIdx];
    xPositions[logicalIdx] = cursorX + (s.isAtomic ? atomicGapPt / 2 : 0);
    cursorX += slotWidths[logicalIdx];
  }

  const positioned: Array<PositionedRichBidiSlice<TMeta>> = slices.map((s, idx) => ({
    logical: s.logical,
    visual: s.visual,
    needsActualText: s.needsActualText,
    isSpace: s.isSpace,
    isAtomic: s.isAtomic,
    dir: s.dir,
    x: xPositions[idx],
    width: s.width,
    meta: s.meta,
  }));

  return { positioned, totalWidth };
}

function buildVisualStringForAtomicPill(text: string, dir: TextDirection): string {
  const toks = tokenizeLineForPdfBidi(text, dir);
  const order = reorderRunIndicesL2(toks.map((t) => t.level));
  return order.map((idx) => toks[idx].visual).join('');
}
