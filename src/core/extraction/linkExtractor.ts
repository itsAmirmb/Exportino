import type { DiagnosticsCollector } from '../model/diagnostics';
import type { FootnoteRefNode, InlineNode, LinkNode, ReferenceEntry } from '../model/documentModel';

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
    const isCitation =
      anchor.hasAttribute('data-citation') ||
      anchor.classList.contains('citation-link') ||
      anchor.closest('sup') !== null;

    if (!rawHref || rawHref.startsWith('javascript:')) {
      diagnostics.warn(
        'LINK_UNRESOLVED',
        `Encountered link without a valid target URL ("${anchor.textContent?.trim() || 'untitled'}").`,
        { messageId, elementType: 'link' }
      );
      return {
        type: 'link',
        url: '',
        title,
        children: extractChildren(anchor),
      };
    }

    if (isCitation) {
      const existing = this.urlToRef.get(rawHref);
      if (existing) {
        return {
          type: 'footnoteRef',
          id: existing.id,
          label: existing.label,
        };
      }

      this.refCounter += 1;
      const id = String(this.refCounter);
      const label = anchor.getAttribute('data-citation-label') || anchor.textContent?.trim() || rawHref;
      const entry: ReferenceEntry = {
        id,
        label,
        url: rawHref,
        title: title ?? label,
      };
      this.urlToRef.set(rawHref, entry);
      referencesOut.push(entry);

      return {
        type: 'footnoteRef',
        id,
        label,
      };
    }

    const children = extractChildren(anchor);
    return {
      type: 'link',
      url: rawHref,
      title,
      children: children.length > 0 ? children : [{ type: 'text', value: rawHref }],
    };
  }
}
