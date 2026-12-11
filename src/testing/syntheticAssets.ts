import { uint8ArrayToBase64 } from '../extension/protocol';

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function adler32(bytes: Uint8Array): number {
  let a = 1;
  let b = 0;
  for (let i = 0; i < bytes.length; i++) {
    a = (a + bytes[i]) % 65521;
    b = (b + a) % 65521;
  }
  return ((b << 16) | a) >>> 0;
}

function makePngChunk(type: string, data: Uint8Array): Uint8Array {
  const chunk = new Uint8Array(12 + data.length);
  const view = new DataView(chunk.buffer);
  view.setUint32(0, data.length, false);
  for (let i = 0; i < 4; i++) {
    chunk[4 + i] = type.charCodeAt(i);
  }
  chunk.set(data, 8);
  const crc = crc32(chunk.subarray(4, 8 + data.length));
  view.setUint32(8 + data.length, crc, false);
  return chunk;
}

/**
 * Generates a real, spec-compliant, deterministic RGB PNG binary in pure TypeScript.
 * Guarantees byte-identical SHA-256 verification across every browser without external network calls.
 */
export function createDeterministicPng(
  width: number,
  height: number,
  pixelFn: (x: number, y: number, w: number, h: number) => [number, number, number]
): { bytes: Uint8Array; dataUri: string } {
  const stride = width * 3 + 1;
  const raw = new Uint8Array(stride * height);

  for (let y = 0; y < height; y++) {
    const rowOffset = y * stride;
    raw[rowOffset] = 0; // Filter type 0 (None)
    for (let x = 0; x < width; x++) {
      const [r, g, b] = pixelFn(x, y, width, height);
      const idx = rowOffset + 1 + x * 3;
      raw[idx] = r & 0xff;
      raw[idx + 1] = g & 0xff;
      raw[idx + 2] = b & 0xff;
    }
  }

  // Wrap raw scanlines in valid uncompressed zlib stream (stored blocks, max 65535 bytes each)
  const blocks: Uint8Array[] = [];
  let offset = 0;
  while (offset < raw.length) {
    const chunkLen = Math.min(65535, raw.length - offset);
    const isFinal = offset + chunkLen >= raw.length ? 1 : 0;
    const header = new Uint8Array(5);
    header[0] = isFinal;
    header[1] = chunkLen & 0xff;
    header[2] = (chunkLen >>> 8) & 0xff;
    const nlen = (~chunkLen) & 0xffff;
    header[3] = nlen & 0xff;
    header[4] = (nlen >>> 8) & 0xff;
    blocks.push(header, raw.subarray(offset, offset + chunkLen));
    offset += chunkLen;
  }

  const zlibBodyLen = blocks.reduce((sum, b) => sum + b.length, 0);
  const zlib = new Uint8Array(2 + zlibBodyLen + 4);
  zlib[0] = 0x78; // CMF
  zlib[1] = 0x01; // FLG
  let pos = 2;
  for (const b of blocks) {
    zlib.set(b, pos);
    pos += b.length;
  }
  const adler = adler32(raw);
  new DataView(zlib.buffer).setUint32(zlib.length - 4, adler, false);

  const ihdr = new Uint8Array(13);
  const ihdrView = new DataView(ihdr.buffer);
  ihdrView.setUint32(0, width, false);
  ihdrView.setUint32(4, height, false);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB color type
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const signature = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdrChunk = makePngChunk('IHDR', ihdr);
  const idatChunk = makePngChunk('IDAT', zlib);
  const iendChunk = makePngChunk('IEND', new Uint8Array(0));

  const bytes = new Uint8Array(
    signature.length + ihdrChunk.length + idatChunk.length + iendChunk.length
  );
  let writePos = 0;
  for (const part of [signature, ihdrChunk, idatChunk, iendChunk]) {
    bytes.set(part, writePos);
    writePos += part.length;
  }

  const dataUri = `data:image/png;base64,${uint8ArrayToBase64(bytes)}`;
  return { bytes, dataUri };
}

/** Deterministic technical waveform/heatmap PNG representing a user-uploaded image */
export const UPLOADED_ARCHITECTURE_PNG = createDeterministicPng(220, 120, (x, y, w, h) => {
  // Subtle slate architectural grid with teal nodes
  const border = x < 2 || y < 2 || x >= w - 2 || y >= h - 2;
  if (border) return [203, 213, 225];
  const grid = x % 20 === 0 || y % 20 === 0;
  const box1 = x >= 22 && x <= 78 && y >= 34 && y <= 84;
  const box2 = x >= 136 && x <= 198 && y >= 34 && y <= 84;
  const connector = y >= 57 && y <= 61 && x >= 79 && x <= 135;
  if (box1) return [15, 118, 110];
  if (box2) return [30, 41, 59];
  if (connector) return [13, 148, 136];
  if (grid) return [226, 232, 240];
  return [248, 250, 252];
});

/** Deterministic gradient landscape PNG representing a ChatGPT-generated image */
export const GENERATED_ILLUSTRATION_PNG = createDeterministicPng(220, 120, (x, y, w, h) => {
  const t = y / h;
  // Layered twilight mountain horizon
  const ridge = Math.sin(x * 0.045) * 14 + Math.cos(x * 0.09) * 7 + 68;
  const ridge2 = Math.sin(x * 0.03 + 1.4) * 12 + 86;
  if (y > ridge2) return [15, 23, 42];
  if (y > ridge) return [17, 94, 89];
  // Sun disc
  const dx = x - 160;
  const dy = y - 34;
  if (dx * dx + dy * dy < 169) return [254, 243, 199];
  // Smooth sky gradient
  const r = Math.round(224 - t * 90);
  const g = Math.round(242 - t * 65);
  const b = Math.round(241 - t * 30);
  return [r, g, b];
});

/** Draws a crisp bar chart onto any mounted <canvas data-chart-demo="..."> inside the DOM sandbox */
export function paintDemoCanvases(root: ParentNode): void {
  const canvases = Array.from(root.querySelectorAll<HTMLCanvasElement>('canvas[data-chart-demo]'));
  for (const canvas of canvases) {
    const ctx = canvas.getContext('2d');
    if (!ctx) continue;
    const w = canvas.width;
    const h = canvas.height;
    ctx.clearRect(0, 0, w, h);

    // Background
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, w, h);

    // Subtle border
    ctx.strokeStyle = '#e2e8f0';
    ctx.lineWidth = 1;
    ctx.strokeRect(0.5, 0.5, w - 1, h - 1);

    // Title
    ctx.fillStyle = '#0f172a';
    ctx.font = '600 13px "Plus Jakarta Sans", sans-serif';
    ctx.fillText('P95 Inference Latency by Batch Size (ms)', 20, 26);

    const bars = [
      { label: 'B=1', value: 18 },
      { label: 'B=4', value: 27 },
      { label: 'B=8', value: 41 },
      { label: 'B=16', value: 64 },
      { label: 'B=32', value: 109 },
    ];
    const maxVal = 120;
    const chartLeft = 46;
    const chartBottom = h - 32;
    const chartHeight = h - 76;
    const barWidth = 44;
    const gap = 24;

    // Gridlines
    ctx.strokeStyle = '#f1f5f9';
    ctx.fillStyle = '#64748b';
    ctx.font = '11px "JetBrains Mono", monospace';
    for (let tick = 0; tick <= 120; tick += 30) {
      const y = chartBottom - (tick / maxVal) * chartHeight;
      ctx.beginPath();
      ctx.moveTo(chartLeft, y);
      ctx.lineTo(w - 20, y);
      ctx.stroke();
      ctx.fillText(String(tick), 14, y + 4);
    }

    // Bars
    bars.forEach((bar, i) => {
      const x = chartLeft + 16 + i * (barWidth + gap);
      const bh = (bar.value / maxVal) * chartHeight;
      const y = chartBottom - bh;

      ctx.fillStyle = i === 4 ? '#0f766e' : '#334155';
      ctx.fillRect(x, y, barWidth, bh);

      ctx.fillStyle = '#0f172a';
      ctx.font = '500 11px "JetBrains Mono", monospace';
      ctx.fillText(`${bar.value}`, x + 12, y - 6);

      ctx.fillStyle = '#475569';
      ctx.fillText(bar.label, x + 9, chartBottom + 16);
    });
  }
}
