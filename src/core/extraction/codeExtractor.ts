import type { CodeBlockNode, InlineCodeNode } from '../model/documentModel';

export class CodeExtractor {
  public isMermaidCodeBlock(preEl: Element): boolean {
    if (preEl.hasAttribute('data-mermaid-source')) return true;
    const lang = this.detectLanguage(preEl);
    return lang === 'mermaid';
  }

  public extractBlock(preEl: Element): CodeBlockNode {
    const language = this.detectLanguage(preEl);
    const filename = preEl.getAttribute('data-filename') ?? undefined;

    // Prefer the <code> element inside <pre> so ChatGPT's language header bar & copy buttons are excluded
    const codeEl = preEl.querySelector('code');
    let rawCode = '';
    if (codeEl) {
      rawCode = codeEl.textContent ?? '';
    } else {
      const clone = preEl.cloneNode(true) as Element;
      clone.querySelectorAll('button, [data-chatgpt-chrome], .code-header').forEach((n) => n.remove());
      rawCode = clone.textContent ?? '';
    }

    // Preserve indentation strictly; only strip a single trailing newline if present
    const code = rawCode.replace(/\r\n/g, '\n').replace(/\n$/, '');

    return {
      type: 'codeBlock',
      language,
      code,
      filename,
    };
  }

  public extractInline(codeEl: Element): InlineCodeNode {
    return {
      type: 'inlineCode',
      value: codeEl.textContent ?? '',
    };
  }

  public detectLanguage(preEl: Element): string | null {
    const attrLang = preEl.getAttribute('data-language');
    if (attrLang?.trim()) return attrLang.trim().toLowerCase();

    const codeEl = preEl.querySelector('code');
    if (codeEl) {
      const classMatch = codeEl.className.match(/(?:language-|lang-)([a-zA-Z0-9+#._-]+)/i);
      if (classMatch?.[1]) {
        return classMatch[1].toLowerCase();
      }
    }

    // ChatGPT renders a header bar inside <pre> or its parent wrapper with a span showing the language name
    const headerSpan =
      preEl.querySelector('[data-code-lang]') ??
      preEl.previousElementSibling?.querySelector('[data-code-lang]');
    if (headerSpan?.textContent?.trim()) {
      return headerSpan.textContent.trim().toLowerCase();
    }

    return null;
  }
}
