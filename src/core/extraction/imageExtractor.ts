import type { DiagnosticsCollector } from '../model/diagnostics';
import type { ImageBlockNode, ImageOrigin, MessageRole } from '../model/documentModel';
import type { AssetManager } from '../packaging/assetManager';

export class ImageExtractor {
  public async extract(
    imgEl: HTMLImageElement,
    role: MessageRole,
    assetManager: AssetManager,
    diagnostics: DiagnosticsCollector,
    messageId: string,
    caption?: string
  ): Promise<ImageBlockNode> {
    const src = imgEl.getAttribute('src')?.trim() || imgEl.currentSrc || '';
    const alt = imgEl.getAttribute('alt')?.trim() || caption || 'Image';
    const origin = this.inferOrigin(imgEl, role, src);
    const simulatedBroken = imgEl.hasAttribute('data-simulate-broken');

    if (!src || simulatedBroken) {
      const reason = simulatedBroken
        ? 'Original image source could not be retrieved (expired signed URL or unreachable host).'
        : 'Image element did not provide a valid source URL.';
      diagnostics.warn('IMAGE_UNAVAILABLE', `Image "${alt}" could not be extracted: ${reason}`, {
        messageId,
        elementType: 'image',
        detail: src || undefined,
      });
      return {
        type: 'image',
        assetId: null,
        alt,
        caption,
        origin,
        originalUrl: src || undefined,
        status: 'unavailable',
        warningMessage: reason,
      };
    }

    try {
      const { bytes, mimeType } = await assetManager.fetchBinary(src);
      if (bytes.byteLength === 0) {
        throw new Error('Fetched image payload was empty (0 bytes)');
      }

      const prefix =
        origin === 'uploaded' ? 'upload' : origin === 'generated' ? 'generated' : 'image';

      const stored = await assetManager.registerBytes({
        category: 'images',
        bytes,
        declaredMime: mimeType,
        hintUrl: src,
        preferredPrefix: prefix,
        description: alt,
      });

      return {
        type: 'image',
        assetId: stored.id,
        relativePath: stored.relativePath,
        alt,
        caption,
        origin,
        originalUrl: src.startsWith('data:') ? undefined : src,
        width: imgEl.naturalWidth || imgEl.width || undefined,
        height: imgEl.naturalHeight || imgEl.height || undefined,
        status: 'preserved',
      };
    } catch (err) {
      // Fallback attempt: if image is already decoded cleanly in DOM and same-origin/CORS-allowed, try canvas snapshot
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
          { messageId, elementType: 'image', detail: src }
        );
        return {
          type: 'image',
          assetId: stored.id,
          relativePath: stored.relativePath,
          alt,
          caption,
          origin,
          originalUrl: src.startsWith('data:') ? undefined : src,
          width: imgEl.naturalWidth || undefined,
          height: imgEl.naturalHeight || undefined,
          status: 'preserved',
          warningMessage: 'Saved rendered PNG fallback because original image bytes were inaccessible.',
        };
      }

      const detail = err instanceof Error ? err.message : String(err);
      diagnostics.warn(
        'IMAGE_UNAVAILABLE',
        `Image "${alt}" could not be retrieved (${detail}). Placeholder inserted in document.`,
        { messageId, elementType: 'image', detail: src }
      );
      return {
        type: 'image',
        assetId: null,
        alt,
        caption,
        origin,
        originalUrl: src.startsWith('data:') ? undefined : src,
        status: 'unavailable',
        warningMessage: `Original image unavailable (${detail}).`,
      };
    }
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
    if (src.includes('dalle') || imgEl.closest('[data-dalle], [data-generated-image]')) {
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
}
