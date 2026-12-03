import { randomInt } from 'node:crypto';
import { deflateSync, inflateSync } from 'node:zlib';
import { PROBE_GLYPHS } from './probe-glyphs.js';

let glyphCells: Buffer[] | undefined;

/** One grayscale cell per digit, decoded once. */
function digitGlyphs(): Buffer[] {
  if (!glyphCells) {
    const all = inflateSync(Buffer.from(PROBE_GLYPHS.data, 'base64'));
    const size = PROBE_GLYPHS.width * PROBE_GLYPHS.height;
    glyphCells = Array.from({ length: 10 }, (_, digit) =>
      all.subarray(digit * size, (digit + 1) * size),
    );
  }
  return glyphCells;
}

function chunk(type: string, data: Buffer): Buffer {
  const payload = Buffer.concat([Buffer.from(type), data]);
  let crc = 0xffffffff;
  for (const byte of payload) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++)
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  const size = Buffer.alloc(4);
  size.writeUInt32BE(data.length);
  const checksum = Buffer.alloc(4);
  checksum.writeUInt32BE((crc ^ 0xffffffff) >>> 0);
  return Buffer.concat([size, payload, checksum]);
}

/** Paper around the digits, and the gap between neighbouring digit cells. */
export const PROBE_IMAGE_PADDING = 16;
export const PROBE_IMAGE_GAP = 2;

/**
 * Random answer exists only in PNG pixels, never the request text or filename.
 * The digits are anti-aliased glyphs of a real UI font, like a screenshot.
 * Vision models read images in patches and misread blocky pixel-font digits
 * that they read correctly in real screenshots (gpt-6.2-astra through an
 * OpenAI-compatible proxy: 4-7 of 8 pixel-font digits, 8 of 8 rendered ones).
 */
export function createProbeImage(): { code: string; dataUrl: string } {
  const code = Array.from({ length: 8 }, () => randomInt(10)).join('');
  const { width: cellWidth, height: cellHeight } = PROBE_GLYPHS;
  const pad = PROBE_IMAGE_PADDING;
  const width =
    pad * 2 + code.length * cellWidth + (code.length - 1) * PROBE_IMAGE_GAP;
  const height = pad * 2 + cellHeight;
  // 8-bit grayscale keeps the data URL (and the probe's input estimate) small.
  const stride = 1 + width;
  const pixels = Buffer.alloc(stride * height, 255);
  for (let y = 0; y < height; y++) pixels[y * stride] = 0;
  const glyphs = digitGlyphs();
  for (let i = 0; i < code.length; i++) {
    const glyph = glyphs[Number(code[i])]!;
    const left = pad + i * (cellWidth + PROBE_IMAGE_GAP);
    for (let gy = 0; gy < cellHeight; gy++) {
      for (let gx = 0; gx < cellWidth; gx++) {
        const value = glyph[gy * cellWidth + gx]!;
        if (value === 255) continue;
        pixels[(pad + gy) * stride + 1 + left + gx] = value;
      }
    }
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 0; // Grayscale, no interlacing.
  const png = Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(pixels)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
  return { code, dataUrl: `data:image/png;base64,${png.toString('base64')}` };
}
