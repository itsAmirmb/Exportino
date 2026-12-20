/**
 * Normalizes embedded SVG markup (e.g. ChatGPT `data-d-component="svg"` data URIs,
 * standalone SVG diagrams, and chart SVGs) for crisp light-background HTML and PDF export:
 *
 * 1. Fixes dark-mode baked foreground colors (e.g. `style="color:rgb(237, 237, 237)"`
 *    with `fill="currentColor"` / `stroke="currentColor"`) so labels and axis lines remain
 *    high-contrast on white print pages — while preserving intentional vivid accent colors
 *    and leaving SVGs that carry their own opaque dark background untouched.
 * 2. Replaces unresolved CSS custom properties (`var(--color-text-...)`, `var(--color-border...)`)
 *    with print-safe neutral hex values.
 * 3. Ensures explicit numeric pixel `width`, `height`, and `xmlns` derived from `viewBox`
 *    when `width="100%"` or missing so rasterization and layout never collapse or clip.
 */

const LIGHT_INK_HEX = '#1e293b';
const LIGHT_STROKE_HEX = '#334155';
const LIGHT_MUTED_HEX = '#64748b';
const LIGHT_BORDER_HEX = '#cbd5e1';
const LIGHT_SURFACE_HEX = '#f1f5f9';

export interface SvgDimensions {
  width: number;
  height: number;
}

interface ParsedRgb {
  r: number;
  g: number;
  b: number;
  a: number;
}

const NAMED_LIGHT_COLORS = new Set([
  'white',
  'snow',
  'ivory',
  'ghostwhite',
  'whitesmoke',
  'seashell',
  'floralwhite',
  'aliceblue',
  'azure',
  'honeydew',
  'mintcream',
  'lavender',
  'linen',
  'oldlace',
  'cornsilk',
  'gainsboro',
  'lightgray',
  'lightgrey',
  'silver',
]);

const NAMED_DARK_COLORS = new Set([
  'black',
  'midnightblue',
  'navy',
  'darkblue',
  'darkslategray',
  'darkslategrey',
]);

function parseColorValue(raw: string): ParsedRgb | null {
  const s = raw.trim().toLowerCase();
  if (!s || s === 'none' || s === 'transparent' || s === 'currentcolor' || s.startsWith('url(')) {
    return null;
  }

  if (NAMED_LIGHT_COLORS.has(s)) {
    return s === 'silver'
      ? { r: 192, g: 192, b: 192, a: 1 }
      : { r: 245, g: 245, b: 245, a: 1 };
  }
  if (NAMED_DARK_COLORS.has(s)) {
    return { r: 15, g: 23, b: 42, a: 1 };
  }

  const rgbMatch = s.match(
    /^rgba?\(\s*([\d.]+)\s*[,\s]\s*([\d.]+)\s*[,\s]\s*([\d.]+)(?:\s*[,/]\s*([\d.]+))?\s*\)$/
  );
  if (rgbMatch) {
    return {
      r: Math.max(0, Math.min(255, Math.round(parseFloat(rgbMatch[1])))),
      g: Math.max(0, Math.min(255, Math.round(parseFloat(rgbMatch[2])))),
      b: Math.max(0, Math.min(255, Math.round(parseFloat(rgbMatch[3])))),
      a: rgbMatch[4] !== undefined ? parseFloat(rgbMatch[4]) : 1,
    };
  }

  const hexMatch = s.match(/^#([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/);
  if (hexMatch) {
    const h = hexMatch[1];
    if (h.length === 3 || h.length === 4) {
      return {
        r: parseInt(h[0] + h[0], 16),
        g: parseInt(h[1] + h[1], 16),
        b: parseInt(h[2] + h[2], 16),
        a: h.length === 4 ? parseInt(h[3] + h[3], 16) / 255 : 1,
      };
    }
    return {
      r: parseInt(h.slice(0, 2), 16),
      g: parseInt(h.slice(2, 4), 16),
      b: parseInt(h.slice(4, 6), 16),
      a: h.length === 8 ? parseInt(h.slice(6, 8), 16) / 255 : 1,
    };
  }

  return null;
}

function relativeLuminance(rgb: ParsedRgb): number {
  return (0.2126 * rgb.r + 0.7152 * rgb.g + 0.0722 * rgb.b) / 255;
}

function chromaSpread(rgb: ParsedRgb): number {
  return Math.max(rgb.r, rgb.g, rgb.b) - Math.min(rgb.r, rgb.g, rgb.b);
}

/**
 * Returns true if a color is a near-white / very light neutral foreground color
 * (e.g. `rgb(237, 237, 237)`, `#e5e7eb`, `#ffffff`) that would be illegible on white paper.
 * Intentionally excludes saturated accents and translucent overlays.
 */
export function isIllegibleLightNeutralColor(raw: string): boolean {
  const rgb = parseColorValue(raw);
  if (!rgb || rgb.a < 0.25) return false;
  const lum = relativeLuminance(rgb);
  const spread = chromaSpread(rgb);
  return lum >= 0.72 && spread <= 36;
}

function isOpaqueDarkColor(raw: string): boolean {
  const rgb = parseColorValue(raw);
  if (!rgb || rgb.a < 0.65) return false;
  return relativeLuminance(rgb) < 0.28;
}

function resolveCssVarToken(raw: string, prop: 'color' | 'fill' | 'stroke'): string | null {
  const lower = raw.toLowerCase();
  if (!lower.includes('var(')) return null;
  if (lower.includes('--color-text-secondary') || lower.includes('--color-text-muted') || lower.includes('--color-text-tertiary')) {
    return LIGHT_MUTED_HEX;
  }
  if (lower.includes('--color-text-danger') || lower.includes('--color-danger')) return '#dc2626';
  if (lower.includes('--color-text-success') || lower.includes('--color-success')) return '#16a34a';
  if (lower.includes('--color-text-warning') || lower.includes('--color-warning')) return '#d97706';
  if (lower.includes('--color-text-info') || lower.includes('--color-info')) return '#2563eb';
  if (lower.includes('--color-border')) return LIGHT_BORDER_HEX;
  if (lower.includes('--color-surface') || lower.includes('--color-bg')) return LIGHT_SURFACE_HEX;
  if (lower.includes('--color-text') || lower.includes('--color-ink') || lower.includes('--foreground')) {
    return prop === 'stroke' ? LIGHT_STROKE_HEX : LIGHT_INK_HEX;
  }
  return prop === 'stroke' ? LIGHT_STROKE_HEX : LIGHT_INK_HEX;
}

function adaptColorForLightTheme(
  raw: string,
  prop: 'color' | 'fill' | 'stroke'
): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const lower = trimmed.toLowerCase();
  if (lower === 'none' || lower === 'transparent' || lower.startsWith('url(')) return null;

  const varResolved = resolveCssVarToken(trimmed, prop);
  if (varResolved) return varResolved;

  if (lower === 'currentcolor') return null;

  if (isIllegibleLightNeutralColor(trimmed)) {
    return prop === 'stroke' ? LIGHT_STROKE_HEX : LIGHT_INK_HEX;
  }

  return null;
}

/**
 * Extracts explicit numeric SVG dimensions from `viewBox` or `width`/`height` attributes.
 * Prefers `viewBox` when `width`/`height` are percentage-based (`100%`) or missing.
 */
export function parseSvgDimensions(svgText: string): SvgDimensions | null {
  const rootMatch = svgText.match(/<svg\b[^>]*>/i);
  if (!rootMatch) return null;
  const rootTag = rootMatch[0];

  const getAttr = (name: string): string | null => {
    const m = rootTag.match(new RegExp(`\\b${name}\\s*=\\s*["']([^"']+)["']`, 'i'));
    return m ? m[1].trim() : null;
  };

  const vbRaw = getAttr('viewBox');
  let vbW = 0;
  let vbH = 0;
  if (vbRaw) {
    const parts = vbRaw.split(/[\s,]+/).map(Number);
    if (parts.length === 4 && parts.every((n) => Number.isFinite(n)) && parts[2] > 0 && parts[3] > 0) {
      vbW = parts[2];
      vbH = parts[3];
    }
  }

  const parsePx = (val: string | null): number => {
    if (!val || val.includes('%')) return 0;
    const m = val.match(/^([\d.]+)\s*(?:px)?$/i);
    if (!m) return 0;
    const num = parseFloat(m[1]);
    return Number.isFinite(num) && num > 0 ? num : 0;
  };

  const attrW = parsePx(getAttr('width'));
  const attrH = parsePx(getAttr('height'));

  if (vbW > 0 && vbH > 0) {
    return { width: vbW, height: vbH };
  }
  if (attrW > 0 && attrH > 0) {
    return { width: attrW, height: attrH };
  }
  return null;
}

/**
 * Checks whether an SVG declares an explicit opaque dark background rect covering its canvas.
 */
function hasOpaqueDarkCanvasBackground(svgText: string): boolean {
  const dims = parseSvgDimensions(svgText);
  const rootStyleMatch = svgText.match(/<svg\b[^>]*style\s*=\s*["']([^"']*)["']/i);
  if (rootStyleMatch) {
    const bgMatch = rootStyleMatch[1].match(/(?:^|;)\s*background(?:-color)?\s*:\s*([^;]+)/i);
    if (bgMatch && isOpaqueDarkColor(bgMatch[1])) return true;
  }

  // Check first rect child inside root <svg>
  const firstRectMatch = svgText.match(/<svg\b[^>]*>(?:\s|<title[^>]*>[\s\S]*?<\/title>|<desc[^>]*>[\s\S]*?<\/desc>|<defs[^>]*>[\s\S]*?<\/defs>)*(<rect\b[^>]*>)/i);
  if (!firstRectMatch) return false;
  const rectTag = firstRectMatch[1];
  const fillMatch = rectTag.match(/\bfill\s*=\s*["']([^"']+)["']/i);
  const styleFillMatch = rectTag.match(/\bstyle\s*=\s*["'][^"']*fill\s*:\s*([^;"']+)/i);
  const fillVal = fillMatch?.[1] ?? styleFillMatch?.[1];
  if (!fillVal || !isOpaqueDarkColor(fillVal)) return false;

  const wMatch = rectTag.match(/\bwidth\s*=\s*["']([^"']+)["']/i);
  const hMatch = rectTag.match(/\bheight\s*=\s*["']([^"']+)["']/i);
  const wStr = wMatch?.[1]?.trim() ?? '';
  const hStr = hMatch?.[1]?.trim() ?? '';
  if (wStr === '100%' && hStr === '100%') return true;
  if (dims) {
    const rw = parseFloat(wStr);
    const rh = parseFloat(hStr);
    if (!Number.isNaN(rw) && !Number.isNaN(rh) && rw >= dims.width * 0.85 && rh >= dims.height * 0.85) {
      return true;
    }
  }
  return false;
}

/**
 * Rewrites `color`, `fill`, and `stroke` declarations inside an inline CSS `style="..."` value.
 */
function normalizeStyleDeclarations(styleVal: string): { updated: string; hadColor: boolean } {
  let hadColor = false;
  const parts = styleVal.split(';');
  const out: string[] = [];

  for (const part of parts) {
    const colonIdx = part.indexOf(':');
    if (colonIdx === -1) {
      if (part.trim()) out.push(part.trim());
      continue;
    }
    const prop = part.slice(0, colonIdx).trim().toLowerCase();
    const val = part.slice(colonIdx + 1).trim();
    if (prop === 'color' || prop === 'fill' || prop === 'stroke') {
      if (prop === 'color') hadColor = true;
      const adapted = adaptColorForLightTheme(val, prop);
      out.push(`${prop}:${adapted ?? val}`);
    } else if (part.trim()) {
      out.push(`${part.slice(0, colonIdx).trim()}:${val}`);
    }
  }

  return { updated: out.join(';'), hadColor };
}

/**
 * Normalizes SVG XML string for light-mode HTML/PDF output.
 * Safe in both browser and Node environments (pure XML/attribute rewrite, preserves UTF-8 & entities).
 */
export function normalizeSvgForLightTheme(svgText: string): string {
  const trimmed = svgText.trim();
  if (!trimmed || !/<svg\b/i.test(trimmed)) return svgText;

  const preserveDarkBg = hasOpaqueDarkCanvasBackground(trimmed);
  const dims = parseSvgDimensions(trimmed);

  // 1. Normalize root <svg ...> tag (xmlns, explicit numeric width/height, root light ink color)
  let result = trimmed.replace(/<svg\b([^>]*)>/i, (_full, rawAttrs: string) => {
    let attrs = rawAttrs;

    if (!/\bxmlns\s*=/i.test(attrs)) {
      attrs += ' xmlns="http://www.w3.org/2000/svg"';
    }

    if (dims) {
      const wStr = String(Math.round(dims.width * 100) / 100);
      const hStr = String(Math.round(dims.height * 100) / 100);
      const widthMatch = attrs.match(/\bwidth\s*=\s*["']([^"']*)["']/i);
      const heightMatch = attrs.match(/\bheight\s*=\s*["']([^"']*)["']/i);

      if (!widthMatch) {
        attrs += ` width="${wStr}"`;
      } else if (widthMatch[1].includes('%') || widthMatch[1].trim() === 'auto') {
        attrs = attrs.replace(/\bwidth\s*=\s*["'][^"']*["']/i, `width="${wStr}"`);
      }

      if (!heightMatch) {
        attrs += ` height="${hStr}"`;
      } else if (heightMatch[1].includes('%') || heightMatch[1].trim() === 'auto') {
        attrs = attrs.replace(/\bheight\s*=\s*["'][^"']*["']/i, `height="${hStr}"`);
      }
    }

    if (!preserveDarkBg) {
      const styleMatch = attrs.match(/\bstyle\s*=\s*("([^"]*)"|'([^']*)')/i);
      if (styleMatch) {
        const quote = styleMatch[1][0];
        const rawStyle = styleMatch[2] ?? styleMatch[3] ?? '';
        const { updated, hadColor } = normalizeStyleDeclarations(rawStyle);
        const finalStyle = hadColor
          ? updated
          : updated
            ? `${updated};color:${LIGHT_INK_HEX}`
            : `color:${LIGHT_INK_HEX}`;
        attrs = attrs.replace(/\bstyle\s*=\s*("([^"]*)"|'([^']*)')/i, `style=${quote}${finalStyle}${quote}`);
      } else {
        attrs += ` style="color:${LIGHT_INK_HEX}"`;
      }

      const colorAttrMatch = attrs.match(/\bcolor\s*=\s*["']([^"']*)["']/i);
      if (colorAttrMatch) {
        const adapted = adaptColorForLightTheme(colorAttrMatch[1], 'color');
        if (adapted) {
          attrs = attrs.replace(/\bcolor\s*=\s*["'][^"']*["']/i, `color="${adapted}"`);
        }
      }
    }

    return `<svg${attrs}>`;
  });

  if (preserveDarkBg) {
    return result;
  }

  // 2. Normalize fill / stroke / color / style attributes on inner elements
  result = result.replace(/<([a-zA-Z][\w:-]*)(\s[^>]*?)(\s*\/?)>/g, (full, tag: string, rawAttrs: string, selfClose: string) => {
    const lowerTag = tag.toLowerCase();
    if (lowerTag === 'svg') return full;

    let attrs = rawAttrs;

    // Normalize fill="..."
    attrs = attrs.replace(/(\bfill\s*=\s*)(["'])([^"']*)(\2)/gi, (m, prefix, q, val, q2) => {
      const adapted = adaptColorForLightTheme(val, 'fill');
      return adapted ? `${prefix}${q}${adapted}${q2}` : m;
    });

    // Normalize stroke="..."
    attrs = attrs.replace(/(\bstroke\s*=\s*)(["'])([^"']*)(\2)/gi, (m, prefix, q, val, q2) => {
      const adapted = adaptColorForLightTheme(val, 'stroke');
      return adapted ? `${prefix}${q}${adapted}${q2}` : m;
    });

    // Normalize color="..."
    attrs = attrs.replace(/(\bcolor\s*=\s*)(["'])([^"']*)(\2)/gi, (m, prefix, q, val, q2) => {
      const adapted = adaptColorForLightTheme(val, 'color');
      return adapted ? `${prefix}${q}${adapted}${q2}` : m;
    });

    // Normalize style="..."
    attrs = attrs.replace(/(\bstyle\s*=\s*)(["'])([^"']*)(\2)/gi, (_m, prefix, q, val, q2) => {
      const { updated } = normalizeStyleDeclarations(val);
      return `${prefix}${q}${updated}${q2}`;
    });

    return `<${tag}${attrs}${selfClose}>`;
  });

  return result;
}
