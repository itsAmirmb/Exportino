import type { DiagnosticsCollector } from '../model/diagnostics';
import type { ChartBlockNode, TableBlockNode } from '../model/documentModel';
import type { AssetManager } from '../packaging/assetManager';
import { TableExtractor } from './tableExtractor';

export class ChartExtractor {
  private tableExtractor = new TableExtractor();

  public isChartElement(el: Element): boolean {
    return el.tagName.toLowerCase() === 'canvas' || el.hasAttribute('data-chart');
  }

  public async extract(
    el: Element,
    assetManager: AssetManager,
    diagnostics: DiagnosticsCollector,
    messageId: string,
    caption?: string
  ): Promise<ChartBlockNode> {
    const title = caption || el.getAttribute('data-chart-title') || el.getAttribute('aria-label') || undefined;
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

    // Fallback: interactive chart rendered with SVG inside [data-chart]
    const svgEl = el.querySelector('svg');
    if (svgEl) {
      const clone = svgEl.cloneNode(true) as SVGElement;
      if (!clone.getAttribute('xmlns')) {
        clone.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
      }
      const xml = `<?xml version="1.0" encoding="UTF-8"?>\n${new XMLSerializer().serializeToString(clone)}`;
      const stored = await assetManager.registerBytes({
        category: 'charts',
        bytes: new TextEncoder().encode(xml),
        declaredMime: 'image/svg+xml',
        preferredPrefix: 'chart',
        forceExt: 'svg',
        description: title || 'SVG chart visualization',
      });
      return {
        type: 'chart',
        title,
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
      assetId: null,
      dataTable,
      specJson,
      status: dataTable ? 'fallback_only' : 'unavailable',
      warningMessage: 'Chart visual unavailable; retained data fallback where accessible.',
    };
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
