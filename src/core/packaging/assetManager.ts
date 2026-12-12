import type { AssetCategory, AssetMetadata } from '../model/documentModel';

export interface StoredAsset {
  metadata: AssetMetadata;
  bytes: Uint8Array;
}

export type BinaryFetcher = (url: string) => Promise<{
  bytes: Uint8Array;
  mimeType?: string;
}>;

/**
 * Computes SHA-256 hex digest using Web Crypto API with a deterministic fallback.
 */
export async function computeSha256Hex(bytes: Uint8Array): Promise<string> {
  if (typeof crypto !== 'undefined' && crypto.subtle) {
    const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
    const hashBuffer = await crypto.subtle.digest('SHA-256', buffer);
    return Array.from(new Uint8Array(hashBuffer))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
  }
  // Pure JS SHA-256 fallback for environments without crypto.subtle
  return sha256Fallback(bytes);
}

function sha256Fallback(message: Uint8Array): string {
  const K = new Uint32Array([
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
  ]);
  const H = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
    0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ]);
  const bitLen = message.length * 8;
  const paddedLen = Math.ceil((message.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLen);
  padded.set(message);
  padded[message.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(paddedLen - 4, bitLen >>> 0, false);

  const W = new Uint32Array(64);
  const rotr = (n: number, x: number) => (x >>> n) | (x << (32 - n));

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i++) {
      W[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(7, W[i - 15]) ^ rotr(18, W[i - 15]) ^ (W[i - 15] >>> 3);
      const s1 = rotr(17, W[i - 2]) ^ rotr(19, W[i - 2]) ^ (W[i - 2] >>> 10);
      W[i] = (W[i - 16] + s0 + W[i - 7] + s1) >>> 0;
    }
    let [a, b, c, d, e, f, g, h] = H;
    for (let i = 0; i < 64; i++) {
      const S1 = rotr(6, e) ^ rotr(11, e) ^ rotr(25, e);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + K[i] + W[i]) >>> 0;
      const S0 = rotr(2, a) ^ rotr(13, a) ^ rotr(22, a);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;
      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }
    H[0] = (H[0] + a) >>> 0;
    H[1] = (H[1] + b) >>> 0;
    H[2] = (H[2] + c) >>> 0;
    H[3] = (H[3] + d) >>> 0;
    H[4] = (H[4] + e) >>> 0;
    H[5] = (H[5] + f) >>> 0;
    H[6] = (H[6] + g) >>> 0;
    H[7] = (H[7] + h) >>> 0;
  }
  return Array.from(H)
    .map((v) => v.toString(16).padStart(8, '0'))
    .join('');
}

export function detectMimeAndExtension(
  bytes: Uint8Array,
  declaredMime?: string,
  hintUrl?: string
): { mimeType: string; ext: string } {
  // Inspect magic bytes first to preserve true original file format
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    return { mimeType: 'image/png', ext: 'png' };
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return { mimeType: 'image/jpeg', ext: 'jpg' };
  }
  if (bytes.length >= 6 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46) {
    return { mimeType: 'image/gif', ext: 'gif' };
  }
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
    bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50
  ) {
    return { mimeType: 'image/webp', ext: 'webp' };
  }

  // Check text-based formats (SVG / Mermaid)
  const headText = new TextDecoder('utf-8', { fatal: false }).decode(bytes.slice(0, 256)).trimStart();
  if (headText.startsWith('<svg') || (headText.startsWith('<?xml') && headText.includes('<svg'))) {
    return { mimeType: 'image/svg+xml', ext: 'svg' };
  }

  const normalizedMime = declaredMime?.split(';')[0]?.trim().toLowerCase();
  const mimeMap: Record<string, string> = {
    'image/png': 'png',
    'image/jpeg': 'jpg',
    'image/jpg': 'jpg',
    'image/webp': 'webp',
    'image/gif': 'gif',
    'image/svg+xml': 'svg',
    'image/avif': 'avif',
    'text/plain': 'mmd',
    'text/x-mermaid': 'mmd',
  };
  if (normalizedMime && mimeMap[normalizedMime]) {
    return { mimeType: normalizedMime, ext: mimeMap[normalizedMime] };
  }

  if (hintUrl) {
    const cleanUrl = hintUrl.split('?')[0].split('#')[0];
    const extMatch = cleanUrl.match(/\.([a-zA-Z0-9]{2,5})$/);
    if (extMatch) {
      const ext = extMatch[1].toLowerCase();
      if (ext === 'jpeg') return { mimeType: 'image/jpeg', ext: 'jpg' };
      if (['png', 'jpg', 'webp', 'gif', 'svg', 'avif', 'mmd'].includes(ext)) {
        const mime = ext === 'svg' ? 'image/svg+xml' : ext === 'mmd' ? 'text/x-mermaid' : `image/${ext === 'jpg' ? 'jpeg' : ext}`;
        return { mimeType: mime, ext };
      }
    }
  }

  return { mimeType: normalizedMime || 'application/octet-stream', ext: 'bin' };
}

export function decodeDataUri(dataUri: string): { bytes: Uint8Array; mimeType: string } | null {
  const match = dataUri.match(/^data:([^;,]*)(;base64)?,(.*)$/s);
  if (!match) return null;
  const mimeType = match[1] || 'application/octet-stream';
  const isBase64 = Boolean(match[2]);
  const payload = match[3];

  if (isBase64) {
    const binary = atob(payload.replace(/\s+/g, ''));
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return { bytes, mimeType };
  }
  const decoded = decodeURIComponent(payload);
  return { bytes: new TextEncoder().encode(decoded), mimeType };
}

export class AssetManager {
  private assets = new Map<string, StoredAsset>();
  private hashIndex = new Map<string, string>();
  private counters: Record<AssetCategory, number> = {
    images: 0,
    diagrams: 0,
    charts: 0,
  };
  private fetcher: BinaryFetcher;

  constructor(customFetcher?: BinaryFetcher) {
    this.fetcher = customFetcher ?? AssetManager.defaultFetcher;
  }

  private static async defaultFetcher(url: string): Promise<{ bytes: Uint8Array; mimeType?: string }> {
    if (url.startsWith('data:')) {
      const decoded = decodeDataUri(url);
      if (!decoded) {
        throw new Error('Malformed data URI');
      }
      return decoded;
    }
    const response = await fetch(url, { credentials: 'omit' });
    if (!response.ok) {
      throw new Error(`HTTP ${response.status} while fetching asset`);
    }
    const buffer = await response.arrayBuffer();
    const mimeType = response.headers.get('content-type') ?? undefined;
    return { bytes: new Uint8Array(buffer), mimeType };
  }

  public async fetchBinary(url: string): Promise<{ bytes: Uint8Array; mimeType?: string }> {
    return this.fetcher(url);
  }

  public async registerBytes(options: {
    category: AssetCategory;
    bytes: Uint8Array;
    declaredMime?: string;
    hintUrl?: string;
    preferredPrefix?: string;
    forceExt?: string;
    description?: string;
  }): Promise<AssetMetadata> {
    const sha256 = await computeSha256Hex(options.bytes);
    const dedupKey = `${options.category}:${sha256}`;
    const existingId = this.hashIndex.get(dedupKey);
    if (existingId) {
      const existing = this.assets.get(existingId);
      if (existing) {
        return existing.metadata;
      }
    }

    const detected = detectMimeAndExtension(options.bytes, options.declaredMime, options.hintUrl);
    const ext = options.forceExt ?? detected.ext;
    const mimeType = options.forceExt === 'mmd' ? 'text/x-mermaid' : detected.mimeType;

    this.counters[options.category] += 1;
    const seq = String(this.counters[options.category]).padStart(3, '0');
    const prefix =
      options.preferredPrefix ??
      (options.category === 'images' ? 'image' : options.category === 'diagrams' ? 'diagram' : 'chart');
    const filename = `${prefix}-${seq}.${ext}`;
    const relativePath = `assets/${options.category}/${filename}`;
    const id = `${options.category}-${seq}`;

    const metadata: AssetMetadata = {
      id,
      category: options.category,
      filename,
      relativePath,
      mimeType,
      byteLength: options.bytes.byteLength,
      sha256,
      originUrl: options.hintUrl && !options.hintUrl.startsWith('data:') ? options.hintUrl : undefined,
      description: options.description,
    };

    this.assets.set(id, { metadata, bytes: options.bytes });
    this.hashIndex.set(dedupKey, id);
    return metadata;
  }

  public restoreStoredAsset(stored: StoredAsset): void {
    this.assets.set(stored.metadata.id, stored);
  }

  public getAsset(id: string): StoredAsset | undefined {
    return this.assets.get(id);
  }

  public getAllAssets(): StoredAsset[] {
    return Array.from(this.assets.values());
  }

  public getAllMetadata(): AssetMetadata[] {
    return Array.from(this.assets.values()).map((a) => a.metadata);
  }

  public createObjectUrlMap(): Record<string, string> {
    const urls: Record<string, string> = {};
    for (const stored of this.assets.values()) {
      const copy = new Uint8Array(stored.bytes);
      const blob = new Blob([copy], { type: stored.metadata.mimeType });
      urls[stored.metadata.relativePath] = URL.createObjectURL(blob);
    }
    return urls;
  }
}
