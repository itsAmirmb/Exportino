import type { DiagnosticsCollector } from '../model/diagnostics';
import type { DiagramBlockNode, DiagramKind } from '../model/documentModel';
import type { AssetManager } from '../packaging/assetManager';
import { normalizeSvgForLightTheme } from '../utils/svgNormalizer';

export class DiagramExtractor {
  public isDiagramContainer(el: Element): boolean {
    if (el.hasAttribute('data-mermaid-container') || el.hasAttribute('data-diagram')) {
      return true;
    }
    if (el.tagName.toLowerCase() === 'svg') {
      return this.isStandaloneDiagramSvg(el);
    }
    return false;
  }

  public isStandaloneDiagramSvg(svgEl: Element): boolean {
    if (svgEl.hasAttribute('data-diagram')) return true;
    if (svgEl.closest('button, nav, [data-chatgpt-chrome]')) return false;
    // Distinguish genuine diagrams from tiny UI icons (typically <= 32px)
    const rect = typeof svgEl.getBoundingClientRect === 'function' ? svgEl.getBoundingClientRect() : null;
    const widthAttr = parseFloat(svgEl.getAttribute('width') ?? '0');
    const heightAttr = parseFloat(svgEl.getAttribute('height') ?? '0');
    const viewBox = svgEl.getAttribute('viewBox');
    let vbWidth = 0;
    let vbHeight = 0;
    if (viewBox) {
      const parts = viewBox.trim().split(/[\s,]+/).map(Number);
      if (parts.length === 4) {
        vbWidth = parts[2];
        vbHeight = parts[3];
      }
    }
    const effectiveW = Math.max(rect?.width ?? 0, widthAttr, vbWidth);
    const effectiveH = Math.max(rect?.height ?? 0, heightAttr, vbHeight);
    if (effectiveW >= 80 || effectiveH >= 80) return true;
    if (svgEl.querySelector('marker, text') && svgEl.querySelectorAll('path, rect, circle, line, polygon, polyline').length >= 2) {
      return true;
    }
    return svgEl.querySelectorAll('path, rect, circle, line, polygon, polyline, text').length >= 4;
  }

  public async extractMermaidFromPre(
    preEl: Element,
    assetManager: AssetManager,
    caption?: string
  ): Promise<DiagramBlockNode> {
    const codeEl = preEl.querySelector('code');
    const source = (
      preEl.getAttribute('data-mermaid-source') ??
      codeEl?.textContent ??
      preEl.textContent ??
      ''
    )
      .replace(/\r\n/g, '\n')
      .trim();

    const kind = this.inferMermaidKind(source);
    const bytes = new TextEncoder().encode(`${source}\n`);
    const stored = await assetManager.registerBytes({
      category: 'diagrams',
      bytes,
      declaredMime: 'text/x-mermaid',
      preferredPrefix: 'mermaid',
      forceExt: 'mmd',
      description: caption || `Mermaid ${kind} diagram`,
    });

    return {
      type: 'diagram',
      diagramType: kind,
      source,
      assetId: stored.id,
      relativePath: stored.relativePath,
      caption,
      status: 'preserved',
    };
  }

  public async extractContainer(
    el: Element,
    assetManager: AssetManager,
    diagnostics: DiagnosticsCollector,
    messageId: string,
    caption?: string
  ): Promise<DiagramBlockNode> {
    const explicitCaption = caption || el.getAttribute('data-diagram-title') || undefined;
    const mermaidSource = el.getAttribute('data-mermaid-source')?.trim();
    const svgEl = el.tagName.toLowerCase() === 'svg' ? el : el.querySelector('svg');

    // Case 1: Container has both Mermaid source AND rendered SVG -> preserve source + SVG static fallback
    if (mermaidSource) {
      const kind = this.inferMermaidKind(mermaidSource);
      const sourceMeta = await assetManager.registerBytes({
        category: 'diagrams',
        bytes: new TextEncoder().encode(`${mermaidSource}\n`),
        declaredMime: 'text/x-mermaid',
        preferredPrefix: 'mermaid',
        forceExt: 'mmd',
        description: explicitCaption || 'Mermaid diagram source',
      });

      let fallbackAssetId: string | null = null;
      let fallbackRelativePath: string | undefined;
      if (svgEl) {
        const svgBytes = this.serializeSvg(svgEl);
        const svgMeta = await assetManager.registerBytes({
          category: 'diagrams',
          bytes: svgBytes,
          declaredMime: 'image/svg+xml',
          preferredPrefix: 'diagram-render',
          forceExt: 'svg',
          description: explicitCaption || 'Rendered Mermaid SVG fallback',
        });
        fallbackAssetId = svgMeta.id;
        fallbackRelativePath = svgMeta.relativePath;
      }

      return {
        type: 'diagram',
        diagramType: kind,
        source: mermaidSource,
        assetId: sourceMeta.id,
        relativePath: sourceMeta.relativePath,
        fallbackAssetId,
        fallbackRelativePath,
        caption: explicitCaption,
        status: 'preserved',
      };
    }

    // Case 2: Standalone SVG diagram (flowchart / sequence / architecture / vector schematic)
    if (svgEl) {
      const svgBytes = this.serializeSvg(svgEl);
      const kindAttr = (el.getAttribute('data-diagram-kind') || svgEl.getAttribute('data-diagram-kind') || 'svg') as DiagramKind;
      const validKind: DiagramKind = ['mermaid', 'svg', 'flowchart', 'sequence', 'architecture'].includes(kindAttr)
        ? kindAttr
        : 'svg';

      const stored = await assetManager.registerBytes({
        category: 'diagrams',
        bytes: svgBytes,
        declaredMime: 'image/svg+xml',
        preferredPrefix: validKind === 'svg' ? 'diagram' : validKind,
        forceExt: 'svg',
        description: explicitCaption || 'Vector SVG diagram',
      });

      return {
        type: 'diagram',
        diagramType: validKind,
        assetId: stored.id,
        relativePath: stored.relativePath,
        caption: explicitCaption,
        status: 'preserved',
      };
    }

    // Case 3: Unsupported diagram element with fallback image
    const imgFallback = el.querySelector('img');
    if (imgFallback?.src) {
      try {
        const { bytes, mimeType } = await assetManager.fetchBinary(imgFallback.src);
        const stored = await assetManager.registerBytes({
          category: 'diagrams',
          bytes,
          declaredMime: mimeType,
          hintUrl: imgFallback.src,
          preferredPrefix: 'diagram-fallback',
          description: explicitCaption || 'Static diagram fallback',
        });
        diagnostics.warn(
          'DIAGRAM_STATIC_FALLBACK',
          `Original diagram source unavailable for "${explicitCaption || 'diagram'}"; preserved static image fallback.`,
          { messageId, elementType: 'diagram' }
        );
        return {
          type: 'diagram',
          diagramType: 'unknown',
          assetId: stored.id,
          relativePath: stored.relativePath,
          caption: explicitCaption,
          status: 'fallback_only',
          warningMessage: 'Original diagram source unavailable; preserved static image.',
        };
      } catch {
        // Fall through to unavailable
      }
    }

    diagnostics.warn(
      'DIAGRAM_UNAVAILABLE',
      `Diagram "${explicitCaption || 'unnamed'}" had no accessible source or vector output.`,
      { messageId, elementType: 'diagram' }
    );
    return {
      type: 'diagram',
      diagramType: 'unknown',
      assetId: null,
      caption: explicitCaption,
      status: 'unavailable',
      warningMessage: 'Diagram could not be extracted.',
    };
  }

  private inferMermaidKind(source: string): DiagramKind {
    const firstLine = source.trim().split('\n')[0]?.toLowerCase() ?? '';
    if (firstLine.startsWith('sequencediagram')) return 'sequence';
    if (firstLine.startsWith('flowchart') || firstLine.startsWith('graph')) return 'flowchart';
    if (firstLine.startsWith('architecture') || firstLine.startsWith('c4')) return 'architecture';
    return 'mermaid';
  }

  private serializeSvg(svgEl: Element): Uint8Array {
    const clone = svgEl.cloneNode(true) as SVGElement;
    if (!clone.getAttribute('xmlns')) {
      clone.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
    }

    // Ensure explicit viewBox, width, and height so standalone viewers never clip or collapse the graphic
    const rect = typeof svgEl.getBoundingClientRect === 'function' ? svgEl.getBoundingClientRect() : null;
    const hasViewBox = Boolean(clone.getAttribute('viewBox'));
    const widthAttr = parseFloat(clone.getAttribute('width') ?? '0');
    const heightAttr = parseFloat(clone.getAttribute('height') ?? '0');

    if (!hasViewBox && rect && rect.width > 0 && rect.height > 0) {
      clone.setAttribute('viewBox', `0 0 ${Math.ceil(rect.width)} ${Math.ceil(rect.height)}`);
    }
    if (!widthAttr && rect && rect.width > 0) {
      clone.setAttribute('width', String(Math.ceil(rect.width)));
    }
    if (!heightAttr && rect && rect.height > 0) {
      clone.setAttribute('height', String(Math.ceil(rect.height)));
    }

    // Inline computed styles so CSS classes, currentColor, and variables survive standalone export
    this.inlineSvgComputedStyles(svgEl, clone);

    const serializer = new XMLSerializer();
    const rawXml = serializer.serializeToString(clone);
    const normalized = normalizeSvgForLightTheme(rawXml);
    const xml = `<?xml version="1.0" encoding="UTF-8"?>\n${normalized}`;
    return new TextEncoder().encode(xml);
  }

  private inlineSvgComputedStyles(origRoot: Element, cloneRoot: Element): void {
    const win = origRoot.ownerDocument?.defaultView;
    if (!win || typeof win.getComputedStyle !== 'function') return;

    const svgHasOpaqueDarkBg = this.hasDarkSurfaceBackground(origRoot);
    const pageIsDark = !svgHasOpaqueDarkBg && this.isAncestorDarkTheme(origRoot);

    const origNodes = [origRoot, ...Array.from(origRoot.querySelectorAll('*'))];
    const cloneNodes = [cloneRoot, ...Array.from(cloneRoot.querySelectorAll('*'))];
    const count = Math.min(origNodes.length, cloneNodes.length);

    for (let i = 0; i < count; i++) {
      const orig = origNodes[i];
      const target = cloneNodes[i];
      const tag = orig.tagName.toLowerCase();
      if (tag === 'defs' || tag === 'style' || tag === 'title' || tag === 'desc') continue;

      let cs: CSSStyleDeclaration;
      try {
        cs = win.getComputedStyle(orig);
      } catch {
        continue;
      }

      // Resolve currentColor / CSS variables on fill & stroke
      const rawFill = target.getAttribute('fill');
      const rawStroke = target.getAttribute('stroke');

      if (!rawFill || rawFill === 'currentColor' || rawFill.includes('var(')) {
        const resolvedFill = cs.fill;
        if (resolvedFill && resolvedFill !== 'none' && !resolvedFill.startsWith('url(')) {
          const adapted = pageIsDark && isNearWhiteRgb(resolvedFill) ? '#1e293b' : resolvedFill;
          target.setAttribute('fill', adapted);
        } else if (rawFill === 'currentColor') {
          const col = cs.color;
          if (col) {
            target.setAttribute('fill', pageIsDark && isNearWhiteRgb(col) ? '#1e293b' : col);
          }
        }
      }

      if (rawStroke === 'currentColor' || (rawStroke && rawStroke.includes('var(')) || (!rawStroke && cs.stroke && cs.stroke !== 'none')) {
        const resolvedStroke = cs.stroke;
        if (resolvedStroke && resolvedStroke !== 'none') {
          const adapted = pageIsDark && isNearWhiteRgb(resolvedStroke) ? '#334155' : resolvedStroke;
          target.setAttribute('stroke', adapted);
        }
      }

      if (!target.getAttribute('stroke-width') && cs.stroke && cs.stroke !== 'none' && cs.strokeWidth) {
        const sw = parseFloat(cs.strokeWidth);
        if (!Number.isNaN(sw) && sw > 0) {
          target.setAttribute('stroke-width', cs.strokeWidth);
        }
      }

      if (tag === 'text' || tag === 'tspan') {
        if (!target.getAttribute('font-family') && cs.fontFamily) {
          target.setAttribute('font-family', cs.fontFamily);
        }
        if (!target.getAttribute('font-size') && cs.fontSize) {
          target.setAttribute('font-size', cs.fontSize);
        }
        if (!target.getAttribute('font-weight') && cs.fontWeight) {
          target.setAttribute('font-weight', cs.fontWeight);
        }
      }
    }
  }

  private hasDarkSurfaceBackground(svgEl: Element): boolean {
    const firstRect = svgEl.querySelector(':scope > rect');
    if (!firstRect) return false;
    const fill = firstRect.getAttribute('fill');
    if (!fill) return false;
    return isNearBlackColor(fill);
  }

  private isAncestorDarkTheme(el: Element): boolean {
    const win = el.ownerDocument?.defaultView;
    if (!win || typeof win.getComputedStyle !== 'function') return false;
    let cur: Element | null = el.parentElement;
    while (cur) {
      try {
        const bg = win.getComputedStyle(cur).backgroundColor;
        const lum = parseRgbLuminance(bg);
        if (lum !== null) {
          return lum < 0.25;
        }
      } catch {
        // ignore
      }
      cur = cur.parentElement;
    }
    return false;
  }
}

function parseRgbLuminance(color: string | null | undefined): number | null {
  if (!color) return null;
  const m = color.match(/rgba?\(\s*(\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\s*\)/i);
  if (!m) return null;
  const alpha = m[4] !== undefined ? parseFloat(m[4]) : 1;
  if (alpha < 0.15) return null;
  const r = parseInt(m[1], 10) / 255;
  const g = parseInt(m[2], 10) / 255;
  const b = parseInt(m[3], 10) / 255;
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function isNearWhiteRgb(color: string): boolean {
  const lum = parseRgbLuminance(color);
  return lum !== null && lum > 0.82;
}

function isNearBlackColor(color: string): boolean {
  const c = color.trim().toLowerCase();
  if (c === '#000' || c === '#000000' || c === 'black' || c.startsWith('#0f') || c.startsWith('#11') || c.startsWith('#1e')) {
    return true;
  }
  const lum = parseRgbLuminance(c);
  return lum !== null && lum < 0.22;
}
