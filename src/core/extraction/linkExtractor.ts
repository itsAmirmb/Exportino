import type { DiagnosticsCollector } from '../model/diagnostics';
import type { FootnoteRefNode, InlineNode, LinkNode, ReferenceEntry } from '../model/documentModel';

function hasVisibleInlineContent(nodes: InlineNode[]): boolean {
  for (const node of nodes) {
    switch (node.type) {
      case 'text':
      case 'inlineCode':
        if (node.value.trim().length > 0) return true;
        break;
      case 'inlineMath':
        if (node.latex.trim().length > 0) return true;
        break;
      case 'badge':
        if (node.text.trim().length > 0) return true;
        break;
      case 'footnoteRef':
        if (node.label.trim().length > 0 || node.id.trim().length > 0) return true;
        break;
      case 'strong':
      case 'emphasis':
      case 'underline':
      case 'strikethrough':
      case 'link':
        if (hasVisibleInlineContent(node.children)) return true;
        break;
      case 'lineBreak':
        break;
    }
  }
  return false;
}

function resolveAnchorUrl(rawHref: string, anchor: HTMLAnchorElement): string {
  if (!rawHref) return '';
  if (
    rawHref.startsWith('#') ||
    /^https?:\/\//i.test(rawHref) ||
    /^mailto:/i.test(rawHref) ||
    /^tel:/i.test(rawHref)
  ) {
    return rawHref;
  }
  const baseUri =
    anchor.ownerDocument?.baseURI ||
    (typeof window !== 'undefined' ? window.location.href : 'https://chatgpt.com/');
  try {
    return new URL(rawHref, baseUri).href;
  } catch {
    return rawHref;
  }
}

export class LinkExtractor {
  private refCounter = 0;
  private urlToRef = new Map<string, ReferenceEntry>();

  public extractLink(
    anchor: HTMLAnchorElement,
    extractChildren: (el: Element) => InlineNode[],
    diagnostics: DiagnosticsCollector,
    messageId: string,
    referencesOut: ReferenceEntry[]
  ): LinkNode | FootnoteRefNode {
    const rawHref = anchor.getAttribute('href')?.trim() ?? '';
    const title = anchor.getAttribute('title')?.trim() || undefined;
    const ariaLabel = anchor.getAttribute('aria-label')?.trim() || undefined;
    const isCitation =
      anchor.hasAttribute('data-citation') ||
      anchor.classList.contains('citation-link') ||
      anchor.closest('sup') !== null;

    if (!rawHref || rawHref.startsWith('javascript:')) {
      diagnostics.warn(
        'LINK_UNRESOLVED',
        `Encountered link without a valid target URL ("${anchor.textContent?.trim() || ariaLabel || 'untitled'}").`,
        { messageId, elementType: 'link' }
      );
      const children = extractChildren(anchor);
      const fallback = ariaLabel || title || '';
      return {
        type: 'link',
        url: '',
        title,
        children: hasVisibleInlineContent(children)
          ? children
          : fallback
            ? [{ type: 'text', value: fallback }]
            : [],
      };
    }

    const resolvedHref = resolveAnchorUrl(rawHref, anchor);

    if (isCitation) {
      const existing = this.urlToRef.get(resolvedHref);
      if (existing) {
        return {
          type: 'footnoteRef',
          id: existing.id,
          label: existing.label,
        };
      }

      this.refCounter += 1;
      const id = String(this.refCounter);
      const label =
        anchor.getAttribute('data-citation-label')?.trim() ||
        anchor.textContent?.trim() ||
        ariaLabel ||
        title ||
        resolvedHref;
      const entry: ReferenceEntry = {
        id,
        label,
        url: resolvedHref,
        title: title ?? label,
      };
      this.urlToRef.set(resolvedHref, entry);
      referencesOut.push(entry);

      return {
        type: 'footnoteRef',
        id,
        label,
      };
    }

    const children = extractChildren(anchor);
    if (hasVisibleInlineContent(children)) {
      return {
        type: 'link',
        url: resolvedHref,
        title,
        children,
      };
    }

    const fallbackLabel =
      ariaLabel ||
      title ||
      anchor.querySelector('img')?.getAttribute('alt')?.trim() ||
      resolvedHref;

    return {
      type: 'link',
      url: resolvedHref,
      title,
      children: [{ type: 'text', value: fallbackLabel }],
    };
  }
}
