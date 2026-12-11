import type { DiagnosticsCollector } from '../model/diagnostics';
import type { DiagramBlockNode, DiagramKind } from '../model/documentModel';
import type { AssetManager } from '../packaging/assetManager';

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
    const effectiveW = Math.max(widthAttr, vbWidth);
    const effectiveH = Math.max(heightAttr, vbHeight);
    if (effectiveW >= 80 || effectiveH >= 80) return true;
    return svgEl.querySelectorAll('path, rect, circle, line, polygon, text').length >= 4;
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
    const serializer = new XMLSerializer();
    const xml = `<?xml version="1.0" encoding="UTF-8"?>\n${serializer.serializeToString(clone)}`;
    return new TextEncoder().encode(xml);
  }
}
