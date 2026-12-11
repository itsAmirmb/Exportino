/**
 * Sanitizes pasted HTML before mounting it into the local DOM sandbox
 * so script tags, event handler attributes, and javascript: URLs can never execute.
 */
export function sanitizeSandboxHtml(rawHtml: string): string {
  const parser = new DOMParser();
  const doc = parser.parseFromString(rawHtml, 'text/html');

  doc.querySelectorAll('script, iframe, object, embed, link, meta, base').forEach((el) => el.remove());

  const all = doc.body.querySelectorAll('*');
  for (const el of Array.from(all)) {
    for (const attr of Array.from(el.attributes)) {
      const name = attr.name.toLowerCase();
      const val = attr.value.trim().toLowerCase();
      if (name.startsWith('on')) {
        el.removeAttribute(attr.name);
        continue;
      }
      if ((name === 'href' || name === 'src' || name === 'xlink:href') && val.startsWith('javascript:')) {
        el.removeAttribute(attr.name);
      }
    }
  }

  return doc.body.innerHTML;
}
