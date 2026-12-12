/**
 * Shared Unicode BiDi / RTL detection and directional isolation utilities
 * used consistently across Markdown, HTML, Preview, and PDF renderers.
 */

export type TextDirection = 'rtl' | 'ltr';

/** Strong right-to-left scripts: Hebrew, Arabic, Persian, Extended Arabic, Presentation Forms */
export const RTL_CHAR_RE =
  /[\u0590-\u05FF\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF]/;

const RTL_CHAR_GLOBAL_RE =
  /[\u0590-\u05FF\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF]/g;

const LTR_CHAR_GLOBAL_RE = /[A-Za-z\u00C0-\u024F]/g;

/** Any non-Latin script that built-in PDF Helvetica WinAnsi fonts cannot render natively */
export const NON_LATIN_SCRIPT_RE = /[\u0370-\u1FFF\u2C00-\uD7FF\uF900-\uFEFF]/;

/** Unicode BiDi control characters (UAX #9) */
export const RLM = '\u200F'; // Right-to-Left Mark
export const LRM = '\u200E'; // Left-to-Right Mark
export const LRI = '\u2066'; // Left-to-Right Isolate
export const RLI = '\u2067'; // Right-to-Left Isolate
export const PDI = '\u2069'; // Pop Directional Isolate

const STRIP_URL_RE = /(?:https?:\/\/|mailto:)[^\s)\]>]+/gi;

/**
 * Matches contiguous Latin technical/word runs (e.g. `React`, `React Native`, `Node.js`, `C++`,
 * `HTTP/2`, `API-v2.0`) while leaving trailing sentence punctuation outside the match so
 * RTL sentence-ending punctuation stays in natural RTL visual position.
 */
const LTR_RUN_IN_RTL_RE =
  /[A-Za-z](?:[A-Za-z0-9_+#]|(?:\.|\/|:|@|-)[A-Za-z0-9_+#])*(?: [A-Za-z0-9](?:[A-Za-z0-9_+#]|(?:\.|\/|:|@|-)[A-Za-z0-9_+#])*)*/g;

export function hasRtlCharacters(text: string): boolean {
  return RTL_CHAR_RE.test(text);
}

export function hasNonLatinCharacters(text: string): boolean {
  return NON_LATIN_SCRIPT_RE.test(text);
}

/**
 * Determines whether a block/sentence should be laid out as RTL or LTR.
 * Properly detects Persian/Arabic/Hebrew sentences that start with an English word
 * (e.g. "React یک کتابخانه JavaScript است." or "Docker برای کانتینر استفاده می‌شود.")
 * while keeping English sentences that merely quote one Persian/Arabic word as LTR.
 */
export function detectTextDirection(text: string): TextDirection {
  if (!text || !RTL_CHAR_RE.test(text)) return 'ltr';

  // Ignore raw URLs so a long English URL in a Persian sentence never flips paragraph direction
  const cleaned = text.replace(STRIP_URL_RE, ' ');
  const rtlMatches = cleaned.match(RTL_CHAR_GLOBAL_RE);
  const rtlCount = rtlMatches ? rtlMatches.length : 0;
  if (rtlCount === 0) return 'ltr';

  const ltrMatches = cleaned.match(LTR_CHAR_GLOBAL_RE);
  const ltrCount = ltrMatches ? ltrMatches.length : 0;
  if (ltrCount === 0) return 'rtl';

  if (rtlCount >= ltrCount) return 'rtl';

  const tokens = cleaned.split(/\s+/).filter(Boolean);
  let rtlWords = 0;
  let ltrWords = 0;
  for (const tok of tokens) {
    if (RTL_CHAR_RE.test(tok)) {
      rtlWords += 1;
    } else if (/[A-Za-z\u00C0-\u024F]/.test(tok)) {
      ltrWords += 1;
    }
  }

  const charRatio = rtlCount / (rtlCount + ltrCount);
  const wordRatio = rtlWords / Math.max(1, rtlWords + ltrWords);

  if (rtlCount >= 3 && (charRatio >= 0.28 || wordRatio >= 0.38)) {
    return 'rtl';
  }
  if (rtlWords >= 1 && ltrWords <= 3 && wordRatio >= 0.33) {
    return 'rtl';
  }
  return 'ltr';
}

/**
 * Computes the overall predominant writing direction of a document from a list of text samples.
 */
export function detectDocumentDirection(samples: string[]): TextDirection {
  let rtlSamples = 0;
  let ltrSamples = 0;
  for (const s of samples) {
    if (!s || !s.trim()) continue;
    if (detectTextDirection(s) === 'rtl') {
      rtlSamples += 1;
    } else if (/[A-Za-z\u00C0-\u024F]/.test(s)) {
      ltrSamples += 1;
    }
  }
  return rtlSamples > 0 && rtlSamples >= ltrSamples ? 'rtl' : 'ltr';
}

/**
 * Isolates embedded LTR technical spans inside plain RTL text using Unicode LRI...PDI isolates.
 * Call ONLY on plain text nodes — never on Markdown syntax, inline code backticks, fenced code,
 * math expressions, or URLs.
 */
export function isolateLtrRunsInRtl(plainText: string): string {
  if (!plainText || !/[A-Za-z]/.test(plainText)) return plainText;
  if (plainText.includes(LRI)) return plainText;
  return plainText.replace(LTR_RUN_IN_RTL_RE, (match) => `${LRI}${match}${PDI}`);
}

/**
 * Applies a leading Right-to-Left Mark (RLM) to RTL Markdown block content (placed AFTER
 * any Markdown structural marker such as `## `, `- `, `1. `, `> `, or `| `) so viewers
 * using Unicode first-strong auto-direction align the entire block RTL even when the
 * sentence begins with an English word, bold span, link, or inline code.
 * Leaves pure LTR content completely untouched.
 */
export function applyMarkdownRtl(content: string, direction: TextDirection): string {
  if (direction !== 'rtl' || !content.trim()) return content;
  if (content.startsWith(RLM)) return content;
  return `${RLM}${content}`;
}

/**
 * Prepares a single visual line of text for `<canvas>` rendering in PDF generation.
 * Wraps RTL lines with RLI + RLM + isolated LTR spans + PDI so mixed Persian/English
 * lines (especially those starting with an English word or number) render with natural
 * RTL word ordering and punctuation.
 */
export function prepareCanvasBidiLine(line: string, direction: TextDirection): string {
  if (direction !== 'rtl' || !line.trim()) return line;
  const isolated = isolateLtrRunsInRtl(line);
  return `${RLI}${RLM}${isolated}${PDI}`;
}
