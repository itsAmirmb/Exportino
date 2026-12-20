import type { DiagnosticsCollector } from '../model/diagnostics';
import type { ChartBlockNode, TableBlockNode } from '../model/documentModel';
import type { AssetManager } from '../packaging/assetManager';
import { TableExtractor } from './tableExtractor';
import { normalizeSvgForLightTheme } from '../utils/svgNormalizer';

export class ChartExtractor {
  private tableExtractor = new TableExtractor();

  public isChartElement(el: Element): boolean {
    const tag = el.tagName.toLowerCase();
    if (tag === 'canvas' || el.hasAttribute('data-chart')) return true;

    const widgetType = (el.getAttribute('data-widget-type') ?? '').toLowerCase();
    const dComp = (el.getAttribute('data-d-component') ?? '').toLowerCase();
    if (widgetType.includes('chart') || dComp.includes('chart')) return true;

    const cls = el.className?.toString?.() ?? '';
    if (/\b(recharts-wrapper|recharts-responsive-container)\b/.test(cls)) {
      return true;
    }

    // Detect a compact chart card wrapping a Recharts surface (captures title + subtitle + chart together)
    if (['div', 'section', 'figure', 'article'].includes(tag)) {
      const recharts = el.querySelector('.recharts-wrapper, svg.recharts-surface');
      if (recharts && !el.querySelector('pre, img')) {
        // Ensure this is the chart card itself, not a whole message/section wrapper
        const textWithoutChart = this.extractHeaderTextWithoutChart(el, recharts);
        if (textWithoutChart.length <= 420 && el.children.length <= 5) {
          return true;
        }
      }
    }

    return false;
  }

  public async extract(
    el: Element,
    assetManager: AssetManager,
    diagnostics: DiagnosticsCollector,
    messageId: string,
    caption?: string
  ): Promise<ChartBlockNode> {
    const { title: cardTitle, description } = this.extractChartHeaderMetadata(el);
    const title =
      caption ||
      el.getAttribute('data-chart-title') ||
      cardTitle ||
      el.getAttribute('aria-label') ||
      undefined;
    const specJson = el.getAttribute('data-chart-spec') || undefined;

    // Extract optional accessible data table paired with interactive chart
    const embeddedTable = el.querySelector('table');
    let dataTable: TableBlockNode | undefined;
    if (embeddedTable) {
      dataTable = this.tableExtractor.extract(
        embeddedTable,
        (cell) => [{ type: 'text', value: (cell.textContent ?? '').trim() }],
        diagnostics,
        messageId
      );
    }

    const canvas = el.tagName.toLowerCase() === 'canvas'
      ? (el as HTMLCanvasElement)
      : el.querySelector<HTMLCanvasElement>('canvas');

    if (canvas) {
      if (canvas.hasAttribute('data-simulate-tainted')) {
        diagnostics.warn(
          'CHART_CANVAS_TAINTED',
          `Canvas chart "${title || 'Untitled chart'}" could not be rasterized due to cross-origin canvas tainting.`,
          { messageId, elementType: 'chart' }
        );
        return {
          type: 'chart',
          title,
          description,
          assetId: null,
          dataTable,
          specJson,
          status: dataTable ? 'fallback_only' : 'unavailable',
          warningMessage: 'Canvas bitmap was cross-origin tainted; preserved structured data fallback if present.',
        };
      }

      try {
        const bytes = await this.canvasToPngBytes(canvas);
        if (bytes && bytes.byteLength > 0) {
          const stored = await assetManager.registerBytes({
            category: 'charts',
            bytes,
            declaredMime: 'image/png',
            preferredPrefix: 'chart',
            forceExt: 'png',
            description: title || 'Canvas chart visualization',
          });
          return {
            type: 'chart',
            title,
            description,
            assetId: stored.id,
            relativePath: stored.relativePath,
            dataTable,
            specJson,
            status: 'preserved',
          };
        }
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        diagnostics.warn(
          'CHART_CANVAS_TAINTED',
          `Canvas chart "${title || 'Untitled chart'}" export failed (${reason}).`,
          { messageId, elementType: 'chart' }
        );
      }
    }

    // Fallback / Primary for Recharts & SVG charts: serialize main chart SVG with computed styles & dark-mode adaptation
    const svgEl =
      el.querySelector('svg.recharts-surface') ??
      this.pickLargestChartSvg(el);
    if (svgEl) {
      const svgBytes = this.serializeChartSvg(svgEl);
      const stored = await assetManager.registerBytes({
        category: 'charts',
        bytes: svgBytes,
        declaredMime: 'image/svg+xml',
        preferredPrefix: 'chart',
        forceExt: 'svg',
        description: title || 'SVG chart visualization',
      });
      return {
        type: 'chart',
        title,
        description,
        assetId: stored.id,
        relativePath: stored.relativePath,
        dataTable,
        specJson,
        status: 'preserved',
      };
    }

    diagnostics.warn(
      'CHART_STATIC_FALLBACK',
      `Chart "${title || 'Untitled chart'}" had no capturable canvas or SVG surface.`,
      { messageId, elementType: 'chart' }
    );
    return {
      type: 'chart',
      title,
      description,
      assetId: null,
      dataTable,
      specJson,
      status: dataTable ? 'fallback_only' : 'unavailable',
      warningMessage: 'Chart visual unavailable; retained data fallback where accessible.',
    };
  }

  private extractHeaderTextWithoutChart(container: Element, chartNode: Element): string {
    const parts: string[] = [];
    for (const child of Array.from(container.children)) {
      if (child === chartNode || child.contains(chartNode)) continue;
      const txt = (child.textContent ?? '').replace(/\s+/g, ' ').trim();
      if (txt) parts.push(txt);
    }
    return parts.join(' ');
  }

  private extractChartHeaderMetadata(el: Element): { title?: string; description?: string } {
    const chartSurface = el.querySelector('.recharts-wrapper, .recharts-responsive-container, svg.recharts-surface, canvas');
    const lines: string[] = [];
    for (const child of Array.from(el.children)) {
      if (chartSurface && (child === chartSurface || child.contains(chartSurface))) continue;
      if (child.tagName.toLowerCase() === 'table') continue;
      // Collect leaf header lines (title / subtitle) cleanly
      const subEls = Array.from(child.querySelectorAll('h1, h2, h3, h4, h5, h6, [data-d-component="title"], p, [data-d-component="text"]'));
      if (subEls.length > 0) {
        for (const sub of subEls) {
          const t = (sub.textContent ?? '').replace(/\s+/g, ' ').trim();
          if (t && !lines.includes(t)) lines.push(t);
        }
      } else {
        const t = (child.textContent ?? '').replace(/\s+/g, ' ').trim();
        if (t && !lines.includes(t)) lines.push(t);
      }
    }
    const title = lines[0] && lines[0].length <= 160 ? lines[0] : undefined;
    const description = lines[1] && lines[1].length <= 280 ? lines[1] : undefined;
    return { title, description };
  }

  private pickLargestChartSvg(el: Element): Element | null {
    const svgs = Array.from(el.querySelectorAll('svg')).filter(
      (s) => !s.closest('.recharts-legend-wrapper, button')
    );
    if (svgs.length === 0) return el.querySelector('svg');
    let best = svgs[0];
    let bestArea = 0;
    for (const svg of svgs) {
      const rect = typeof svg.getBoundingClientRect === 'function' ? svg.getBoundingClientRect() : null;
      const w = Math.max(rect?.width ?? 0, parseFloat(svg.getAttribute('width') ?? '0'));
      const h = Math.max(rect?.height ?? 0, parseFloat(svg.getAttribute('height') ?? '0'));
      const area = w * h;
      if (area > bestArea) {
        bestArea = area;
        best = svg;
      }
    }
    return best;
  }

  private serializeChartSvg(svgEl: Element): Uint8Array {
    const clone = svgEl.cloneNode(true) as SVGElement;
    if (!clone.getAttribute('xmlns')) {
      clone.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
    }
    const rect = typeof svgEl.getBoundingClientRect === 'function' ? svgEl.getBoundingClientRect() : null;
    const widthAttr = parseFloat(clone.getAttribute('width') ?? '0');
    const heightAttr = parseFloat(clone.getAttribute('height') ?? '0');
    if (!clone.getAttribute('viewBox') && rect && rect.width > 0 && rect.height > 0) {
      clone.setAttribute('viewBox', `0 0 ${Math.ceil(rect.width)} ${Math.ceil(rect.height)}`);
    }
    if (!widthAttr && rect && rect.width > 0) {
      clone.setAttribute('width', String(Math.ceil(rect.width)));
    }
    if (!heightAttr && rect && rect.height > 0) {
      clone.setAttribute('height', String(Math.ceil(rect.height)));
    }

    const win = svgEl.ownerDocument?.defaultView;
    if (win && typeof win.getComputedStyle === 'function') {
      const origNodes = [svgEl, ...Array.from(svgEl.querySelectorAll('*'))];
      const cloneNodes = [clone, ...Array.from(clone.querySelectorAll('*'))];
      const count = Math.min(origNodes.length, cloneNodes.length);
      for (let i = 0; i < count; i++) {
        const orig = origNodes[i];
        const target = cloneNodes[i];
        const tag = orig.tagName.toLowerCase();
        if (tag === 'defs' || tag === 'style' || tag === 'title' || tag === 'desc') continue;
        try {
          const cs = win.getComputedStyle(orig);
          const rawFill = target.getAttribute('fill');
          if ((!rawFill || rawFill === 'currentColor' || rawFill.includes('var(')) && cs.fill && cs.fill !== 'none' && !cs.fill.startsWith('url(')) {
            target.setAttribute('fill', cs.fill);
          }
          const rawStroke = target.getAttribute('stroke');
          if ((rawStroke === 'currentColor' || (rawStroke && rawStroke.includes('var('))) && cs.stroke && cs.stroke !== 'none') {
            target.setAttribute('stroke', cs.stroke);
          }
          if (tag === 'text' || tag === 'tspan') {
            if (!target.getAttribute('font-family') && cs.fontFamily) target.setAttribute('font-family', cs.fontFamily);
            if (!target.getAttribute('font-size') && cs.fontSize) target.setAttribute('font-size', cs.fontSize);
          }
        } catch {
          // ignore
        }
      }
    }

    const serializer = new XMLSerializer();
    const rawXml = serializer.serializeToString(clone);
    const normalized = normalizeSvgForLightTheme(rawXml);
    const xml = `<?xml version="1.0" encoding="UTF-8"?>\n${normalized}`;
    return new TextEncoder().encode(xml);
  }

  private async canvasToPngBytes(canvas: HTMLCanvasElement): Promise<Uint8Array | null> {
    if (typeof canvas.toBlob === 'function') {
      const blob = await new Promise<Blob | null>((resolve) => {
        try {
          canvas.toBlob((b) => resolve(b), 'image/png');
        } catch {
          resolve(null);
        }
      });
      if (blob) {
        return new Uint8Array(await blob.arrayBuffer());
      }
    }
    const dataUrl = canvas.toDataURL('image/png');
    const base64 = dataUrl.split(',')[1];
    if (!base64) return null;
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  }
}
