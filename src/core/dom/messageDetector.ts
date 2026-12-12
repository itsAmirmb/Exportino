import type { ContentFeatureCounts, DetectedMessageSummary } from '../model/documentModel';
import { ChatGptDomAdapter, type AdaptedMessageNode } from './domAdapter';

export class MessageDetector {
  constructor(private adapter: ChatGptDomAdapter = new ChatGptDomAdapter()) {}

  public detectMessages(root: ParentNode): DetectedMessageSummary[] {
    const adapted = this.adapter.getMessageNodes(root);
    return this.summarizeAdaptedNodes(adapted);
  }

  public summarizeAdaptedNodes(adapted: AdaptedMessageNode[]): DetectedMessageSummary[] {
    return adapted.map((node) => {
      const content = node.contentRoot;
      const features = this.countFeatures(content);
      const cleanText = this.extractCleanPreviewText(content);
      const words = cleanText ? cleanText.split(/\s+/).filter(Boolean).length : 0;

      const hasBrokenImage = Array.from(content.querySelectorAll('img')).some(
        (img) => img.hasAttribute('data-simulate-broken') || (img.complete && img.naturalWidth === 0 && !img.src.startsWith('data:'))
      );
      const hasDegradedMath = Array.from(content.querySelectorAll('.katex')).some(
        (el) => !el.querySelector('annotation[encoding="application/x-tex"]') && !el.getAttribute('data-latex')
      );

      return {
        id: node.id,
        index: node.index,
        role: node.role,
        previewText: cleanText.length > 140 ? `${cleanText.slice(0, 137).trimEnd()}...` : cleanText || '(Visual / media message)',
        wordCount: words,
        features,
        hasPotentialIssues: hasBrokenImage || hasDegradedMath,
      };
    });
  }

  private countFeatures(container: HTMLElement): ContentFeatureCounts {
    const headings = container.querySelectorAll('h1, h2, h3, h4, h5, h6').length;
    const math = container.querySelectorAll('.katex, .katex-display, [data-latex], [data-math]').length;
    const tables = container.querySelectorAll('table').length;

    const allPre = Array.from(container.querySelectorAll('pre'));
    let mermaidCount = 0;
    let codeBlocks = 0;
    for (const pre of allPre) {
      const codeEl = pre.querySelector('code');
      const isMermaid =
        pre.hasAttribute('data-mermaid-source') ||
        Boolean(codeEl?.className.match(/language-mermaid/i));
      if (isMermaid) {
        mermaidCount += 1;
      } else {
        codeBlocks += 1;
      }
    }

    const svgDiagrams = container.querySelectorAll('svg[data-diagram], figure svg, .diagram-container svg').length;
    const mermaidContainers = container.querySelectorAll('[data-mermaid-container]').length;
    const flowDiagrams = container.querySelectorAll('[data-flow-diagram], [data-diagram-flow], [data-pipeline]').length;
    const diagrams = mermaidCount + svgDiagrams + mermaidContainers + flowDiagrams;

    const images = container.querySelectorAll('img').length;
    const charts = container.querySelectorAll('canvas, [data-chart]').length;
    const links = container.querySelectorAll('a[href]').length;

    return {
      headings,
      math,
      tables,
      codeBlocks,
      images,
      diagrams,
      charts,
      links,
    };
  }

  private extractCleanPreviewText(container: HTMLElement): string {
    const clone = container.cloneNode(true) as HTMLElement;
    clone
      .querySelectorAll(
        'button, [data-chatgpt-chrome], [data-markdown-copy="exclude"], .turn-action-controls, [hidden], .sr-only, annotation, style, script, [role="toolbar"], [role="separator"]'
      )
      .forEach((n) => n.remove());
    clone.querySelectorAll('h4, h5, h6').forEach((h) => {
      if (h.hasAttribute('data-conversation-role')) {
        h.remove();
        return;
      }
      const txt = (h.textContent ?? '').trim().toLowerCase();
      if (
        txt.startsWith('you said:') ||
        txt.startsWith('chatgpt said:') ||
        txt.startsWith('assistant said:')
      ) {
        h.remove();
      }
    });
    return (clone.textContent ?? '').replace(/\s+/g, ' ').trim();
  }
}
