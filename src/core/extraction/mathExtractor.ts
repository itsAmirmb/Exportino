import type { DiagnosticsCollector } from '../model/diagnostics';
import type { InlineMathNode, MathBlockNode } from '../model/documentModel';

export class MathExtractor {
  public isMathElement(el: Element): boolean {
    return (
      el.classList.contains('katex-display') ||
      el.classList.contains('katex') ||
      el.hasAttribute('data-latex') ||
      el.hasAttribute('data-math') ||
      el.tagName.toLowerCase() === 'math'
    );
  }

  public isBlockMath(el: Element): boolean {
    if (el.classList.contains('katex-display')) return true;
    if (el.getAttribute('data-math-display') === 'block') return true;
    if (el.tagName.toLowerCase() === 'math' && el.getAttribute('display') === 'block') return true;
    if (el.parentElement?.classList.contains('katex-display')) return true;
    return false;
  }

  public extractBlock(
    el: Element,
    diagnostics: DiagnosticsCollector,
    messageId: string
  ): MathBlockNode {
    const result = this.extractLatexSource(el, diagnostics, messageId, true);
    return {
      type: 'mathBlock',
      latex: result.latex,
      fallbackText: result.fallbackText,
      degraded: result.degraded,
    };
  }

  public extractInline(
    el: Element,
    diagnostics: DiagnosticsCollector,
    messageId: string
  ): InlineMathNode {
    const result = this.extractLatexSource(el, diagnostics, messageId, false);
    return {
      type: 'inlineMath',
      latex: result.latex,
      fallbackText: result.fallbackText,
      degraded: result.degraded,
    };
  }

  private extractLatexSource(
    el: Element,
    diagnostics: DiagnosticsCollector,
    messageId: string,
    isBlock: boolean
  ): { latex: string; fallbackText?: string; degraded: boolean } {
    // 1. Direct data-latex / data-math attributes
    const directAttr = el.getAttribute('data-latex') ?? el.getAttribute('data-math');
    if (directAttr && directAttr.trim()) {
      return { latex: this.normalizeLatex(directAttr), degraded: false };
    }

    // 2. KaTeX / MathML annotation[encoding="application/x-tex"]
    const annotation = el.querySelector('annotation[encoding="application/x-tex"], annotation');
    if (annotation?.textContent?.trim()) {
      return { latex: this.normalizeLatex(annotation.textContent), degraded: false };
    }

    // 3. MathJax script tag
    const mjScript = el.querySelector('script[type^="math/tex"]');
    if (mjScript?.textContent?.trim()) {
      return { latex: this.normalizeLatex(mjScript.textContent), degraded: false };
    }

    // 4. Graceful degradation: use rendered visible text fallback and record warning
    const htmlPart = el.querySelector('.katex-html') ?? el;
    const fallbackText = (htmlPart.textContent ?? '').replace(/\s+/g, ' ').trim();

    if (!fallbackText) {
      diagnostics.warn(
        'MATH_EMPTY_SOURCE',
        'Mathematical expression had no accessible LaTeX source or rendered text.',
        { messageId, elementType: isBlock ? 'mathBlock' : 'inlineMath' }
      );
      return { latex: '', fallbackText: '[unreadable equation]', degraded: true };
    }

    diagnostics.warn(
      'MATH_FALLBACK_USED',
      `LaTeX annotation unavailable; preserved rendered mathematical text "${fallbackText.slice(0, 60)}".`,
      { messageId, elementType: isBlock ? 'mathBlock' : 'inlineMath', detail: fallbackText }
    );
    return { latex: fallbackText, fallbackText, degraded: true };
  }

  private normalizeLatex(raw: string): string {
    let trimmed = raw.trim();
    // Strip redundant outer delimiters if embedded inside an annotation
    if (trimmed.startsWith('$$') && trimmed.endsWith('$$') && trimmed.length > 4) {
      trimmed = trimmed.slice(2, -2).trim();
    } else if (trimmed.startsWith('\\[') && trimmed.endsWith('\\]') && trimmed.length > 4) {
      trimmed = trimmed.slice(2, -2).trim();
    } else if (trimmed.startsWith('\\(') && trimmed.endsWith('\\)') && trimmed.length > 4) {
      trimmed = trimmed.slice(2, -2).trim();
    }
    return trimmed;
  }
}
