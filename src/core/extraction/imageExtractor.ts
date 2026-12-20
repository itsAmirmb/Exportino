import type { DiagnosticsCollector } from '../model/diagnostics';
import type { ImageBlockNode, ImageOrigin, MessageRole } from '../model/documentModel';
import type { AssetManager } from '../packaging/assetManager';
import { normalizeSvgForLightTheme, parseSvgDimensions } from '../utils/svgNormalizer';

export class ImageExtractor {
  public async extract(
    imgEl: HTMLImageElement,
    role: MessageRole,
    assetManager: AssetManager,
    diagnostics: DiagnosticsCollector,
    messageId: string,
    caption?: string
  ): Promise<ImageBlockNode> {
    const candidateUrls = this.collectCandidateUrls(imgEl);
    const primarySrc = candidateUrls[0] ?? '';
    const alt = imgEl.getAttribute('alt')?.trim() || caption || 'Image';
    const origin = this.inferOrigin(imgEl, role, primarySrc);
    const simulatedBroken = imgEl.hasAttribute('data-simulate-broken');
    const { displayWidth, displayHeight } = this.captureDisplayDimensions(imgEl);

    if (!primarySrc || simulatedBroken) {
      const reason = simulatedBroken
        ? 'Original image source could not be retrieved (expired signed URL or unreachable host).'
        : 'Image element did not provide a valid source URL.';
      diagnostics.warn('IMAGE_UNAVAILABLE', `Image "${alt}" could not be extracted: ${reason}`, {
        messageId,
        elementType: 'image',
        detail: primarySrc || undefined,
      });
      return {
        type: 'image',
        assetId: null,
        alt,
        caption,
        origin,
        originalUrl: primarySrc || undefined,
        status: 'unavailable',
        warningMessage: reason,
      };
    }

    let lastErr: unknown = null;

    const isSvgHint =
      (imgEl.getAttribute('data-d-component') ?? '').toLowerCase() === 'svg' ||
      primarySrc.toLowerCase().startsWith('data:image/svg+xml');

    for (const candidateUrl of candidateUrls) {
      try {
        const { bytes: rawBytes, mimeType } = await assetManager.fetchBinary(candidateUrl);
        if (rawBytes.byteLength === 0) {
          throw new Error('Fetched image payload was empty (0 bytes)');
        }
        if (this.looksLikeHtmlPayload(rawBytes, mimeType)) {
          throw new Error('Remote host returned HTML page instead of image bytes');
        }

        const isSvgPayload = this.looksLikeSvgPayload(rawBytes, mimeType, candidateUrl);
        let bytes = rawBytes;
        let svgDims: { width: number; height: number } | null = null;
        if (isSvgPayload) {
          const decodedSvg = new TextDecoder('utf-8', { fatal: false }).decode(rawBytes);
          const normalizedSvg = normalizeSvgForLightTheme(decodedSvg);
          svgDims = parseSvgDimensions(normalizedSvg);
          bytes = new TextEncoder().encode(normalizedSvg);
        }

        const prefix =
          origin === 'uploaded' ? 'upload' : origin === 'generated' ? 'generated' : 'image';

        const stored = await assetManager.registerBytes({
          category: 'images',
          bytes,
          declaredMime: isSvgPayload ? 'image/svg+xml' : mimeType,
          hintUrl: candidateUrl,
          preferredPrefix: prefix,
          forceExt: isSvgPayload ? 'svg' : undefined,
          description: alt,
        });

        return {
          type: 'image',
          assetId: stored.id,
          relativePath: stored.relativePath,
          alt,
          caption,
          origin,
          originalUrl: candidateUrl.startsWith('data:') ? undefined : candidateUrl,
          width: svgDims?.width || imgEl.naturalWidth || imgEl.width || undefined,
          height: svgDims?.height || imgEl.naturalHeight || imgEl.height || undefined,
          displayWidth,
          displayHeight,
          isSvg: isSvgPayload || isSvgHint || undefined,
          status: 'preserved',
        };
      } catch (err) {
        lastErr = err;
      }
    }

    // Fallback attempt: if image is already decoded cleanly in DOM and canvas-readable, save lossless PNG snapshot
    const canvasBytes = await this.tryCanvasSnapshot(imgEl);
    if (canvasBytes) {
      const stored = await assetManager.registerBytes({
        category: 'images',
        bytes: canvasBytes,
        declaredMime: 'image/png',
        preferredPrefix: 'image-snapshot',
        description: alt,
      });
      diagnostics.warn(
        'IMAGE_CORS_FALLBACK',
        `Original bytes for "${alt}" were blocked; saved lossless PNG snapshot fallback.`,
        { messageId, elementType: 'image', detail: primarySrc }
      );
      return {
        type: 'image',
        assetId: stored.id,
        relativePath: stored.relativePath,
        alt,
        caption,
        origin,
        originalUrl: primarySrc.startsWith('data:') ? undefined : primarySrc,
        width: imgEl.naturalWidth || undefined,
        height: imgEl.naturalHeight || undefined,
        displayWidth,
        displayHeight,
        status: 'preserved',
        warningMessage: 'Saved rendered PNG fallback because original image bytes were inaccessible.',
      };
    }

    const detail = lastErr instanceof Error ? lastErr.message : String(lastErr ?? 'Unknown error');
    diagnostics.warn(
      'IMAGE_UNAVAILABLE',
      `Image "${alt}" could not be retrieved (${detail}). Placeholder inserted in document.`,
      { messageId, elementType: 'image', detail: primarySrc }
    );
    return {
      type: 'image',
      assetId: null,
      alt,
      caption,
      origin,
      originalUrl: primarySrc.startsWith('data:') ? undefined : primarySrc,
      status: 'unavailable',
      warningMessage: `Original image unavailable (${detail}).`,
    };
  }

  private collectCandidateUrls(imgEl: HTMLImageElement): string[] {
    const rawCandidates: string[] = [];

    if (imgEl.currentSrc?.trim()) {
      rawCandidates.push(imgEl.currentSrc.trim());
    }

    const attrSrc = imgEl.getAttribute('src')?.trim();
    if (attrSrc) rawCandidates.push(attrSrc);

    const dataSrc =
      imgEl.getAttribute('data-src')?.trim() || imgEl.getAttribute('data-original')?.trim();
    if (dataSrc) rawCandidates.push(dataSrc);

    const srcsetUrls = this.parseSrcsetBestFirst(imgEl.getAttribute('srcset'));
    rawCandidates.push(...srcsetUrls);

    const picture = imgEl.closest('picture');
    if (picture) {
      const sources = Array.from(picture.querySelectorAll('source[srcset]'));
      for (const source of sources) {
        rawCandidates.push(...this.parseSrcsetBestFirst(source.getAttribute('srcset')));
      }
    }

    const baseUri =
      imgEl.ownerDocument?.baseURI ||
      (typeof window !== 'undefined' ? window.location.href : 'https://chatgpt.com/');

    const resolved: string[] = [];
    const seen = new Set<string>();

    for (const raw of rawCandidates) {
      if (!raw || raw === '#' || raw.startsWith('javascript:')) continue;
      let normalized = raw;
      if (!raw.startsWith('data:') && !raw.startsWith('blob:')) {
        try {
          normalized = new URL(raw, baseUri).href;
        } catch {
          // Keep raw if URL resolution fails
        }
      }
      if (!seen.has(normalized)) {
        seen.add(normalized);
        resolved.push(normalized);
      }
    }

    return resolved;
  }

  private parseSrcsetBestFirst(srcset: string | null): string[] {
    if (!srcset) return [];
    const entries = srcset
      .split(',')
      .map((part) => part.trim())
      .filter(Boolean)
      .map((part) => {
        const tokens = part.split(/\s+/);
        const url = tokens[0];
        const descriptor = tokens[1] ?? '';
        const num = parseFloat(descriptor);
        const weight = Number.isNaN(num) ? 1 : num;
        return { url, weight };
      })
      .filter((e) => Boolean(e.url));

    entries.sort((a, b) => b.weight - a.weight);
    return entries.map((e) => e.url);
  }

  private looksLikeHtmlPayload(bytes: Uint8Array, mimeType?: string): boolean {
    const mime = mimeType?.split(';')[0]?.trim().toLowerCase() ?? '';
    if (mime === 'image/svg+xml' || mime.startsWith('image/')) return false;
    const head = new TextDecoder('utf-8', { fatal: false })
      .decode(bytes.slice(0, 256))
      .trimStart()
      .toLowerCase();
    return mime === 'text/html' || head.startsWith('<!doctype html') || head.startsWith('<html');
  }

  private looksLikeSvgPayload(bytes: Uint8Array, mimeType?: string, url?: string): boolean {
    const mime = mimeType?.split(';')[0]?.trim().toLowerCase() ?? '';
    if (mime === 'image/svg+xml') return true;
    if (url?.toLowerCase().startsWith('data:image/svg+xml')) return true;
    const head = new TextDecoder('utf-8', { fatal: false })
      .decode(bytes.slice(0, 256))
      .trimStart()
      .toLowerCase();
    return head.startsWith('<svg') || (head.startsWith('<?xml') && head.includes('<svg'));
  }

  private inferOrigin(imgEl: HTMLImageElement, role: MessageRole, src: string): ImageOrigin {
    const explicit = imgEl.getAttribute('data-image-origin');
    if (
      explicit === 'uploaded' ||
      explicit === 'generated' ||
      explicit === 'embedded' ||
      explicit === 'response'
    ) {
      return explicit;
    }
    if (role === 'user') return 'uploaded';
    if (
      src.includes('dalle') ||
      src.includes('oaiusercontent') ||
      src.includes('estuary/content') ||
      imgEl.closest('[data-dalle], [data-generated-image]')
    ) {
      return 'generated';
    }
    if (src.startsWith('data:')) return 'embedded';
    return 'response';
  }

  private async tryCanvasSnapshot(imgEl: HTMLImageElement): Promise<Uint8Array | null> {
    if (!imgEl.complete || imgEl.naturalWidth === 0 || imgEl.naturalHeight === 0) {
      return null;
    }
    try {
      const canvas = document.createElement('canvas');
      canvas.width = imgEl.naturalWidth;
      canvas.height = imgEl.naturalHeight;
      const ctx = canvas.getContext('2d');
      if (!ctx) return null;
      ctx.drawImage(imgEl, 0, 0);
      const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'));
      if (!blob) return null;
      return new Uint8Array(await blob.arrayBuffer());
    } catch {
      return null;
    }
  }

  private captureDisplayDimensions(imgEl: HTMLImageElement): {
    displayWidth?: number;
    displayHeight?: number;
  } {
    const stampedW = parseInt(imgEl.getAttribute('data-exportino-display-w') ?? '', 10);
    const stampedH = parseInt(imgEl.getAttribute('data-exportino-display-h') ?? '', 10);
    if (stampedW >= 8 && stampedH >= 8) {
      return { displayWidth: stampedW, displayHeight: stampedH };
    }

    try {
      const rect = imgEl.getBoundingClientRect();
      if (rect.width >= 8 && rect.height >= 8) {
        return {
          displayWidth: Math.round(rect.width),
          displayHeight: Math.round(rect.height),
        };
      }
    } catch {
      // Ignore layout query errors in non-browser environments
    }

    const attrW = parseInt(imgEl.getAttribute('width') ?? '', 10);
    const attrH = parseInt(imgEl.getAttribute('height') ?? '', 10);
    const styleW = parseFloat(imgEl.style?.width ?? '');
    const styleH = parseFloat(imgEl.style?.height ?? '');
    const w =
      !Number.isNaN(styleW) && styleW >= 8 && imgEl.style.width.endsWith('px')
        ? Math.round(styleW)
        : !Number.isNaN(attrW) && attrW >= 8
          ? attrW
          : undefined;
    const h =
      !Number.isNaN(styleH) && styleH >= 8 && imgEl.style.height.endsWith('px')
        ? Math.round(styleH)
        : !Number.isNaN(attrH) && attrH >= 8
          ? attrH
          : undefined;

    return { displayWidth: w, displayHeight: h };
  }
}
