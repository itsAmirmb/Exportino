import JSZip from 'jszip';
import type { RenderedOutput } from '../renderers/rendererInterface';
import type { AssetManager } from './assetManager';

export interface BuiltZipEntry {
  path: string;
  byteLength: number;
  mimeType: string;
  sha256?: string;
}

export interface BuiltPackage {
  filename: string;
  blob: Blob;
  entries: BuiltZipEntry[];
  totalBytes: number;
}

/**
 * Package Builder creates the minimal, clean ZIP package:
 * chatgpt-export.zip
 * ├── document.md
 * └── assets/
 *     ├── images/
 *     ├── diagrams/
 *     └── charts/
 *
 * Intentionally omits unnecessary metadata files per specification.
 */
export class PackageBuilder {
  public async buildZip(
    rendered: RenderedOutput,
    assetManager: AssetManager,
    zipFilename = 'chatgpt-export.zip'
  ): Promise<BuiltPackage> {
    const zip = new JSZip();
    const entries: BuiltZipEntry[] = [];

    const docBytes = new TextEncoder().encode(rendered.content);
    zip.file(rendered.primaryFilename, docBytes);
    entries.push({
      path: rendered.primaryFilename,
      byteLength: docBytes.byteLength,
      mimeType: rendered.mimeType,
    });

    const assets = assetManager.getAllAssets();
    for (const stored of assets) {
      // Preserve exact binary bytes without re-encoding
      zip.file(stored.metadata.relativePath, stored.bytes, { binary: true });
      entries.push({
        path: stored.metadata.relativePath,
        byteLength: stored.bytes.byteLength,
        mimeType: stored.metadata.mimeType,
        sha256: stored.metadata.sha256,
      });
    }

    const blob = await zip.generateAsync({
      type: 'blob',
      compression: 'DEFLATE',
      compressionOptions: { level: 6 },
    });

    return {
      filename: zipFilename,
      blob,
      entries,
      totalBytes: blob.size,
    };
  }
}
