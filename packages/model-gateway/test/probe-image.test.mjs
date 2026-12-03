import assert from 'node:assert/strict';
import { test } from 'node:test';
import { inflateSync } from 'node:zlib';
import {
  createProbeImage,
  PROBE_IMAGE_GAP,
  PROBE_IMAGE_PADDING,
} from '../dist/probe-image.js';
import { PROBE_GLYPHS } from '../dist/probe-glyphs.js';

/** Decode the probe's own PNG: 8-bit grayscale, filter 0 on every row. */
function decode(dataUrl) {
  assert.match(dataUrl, /^data:image\/png;base64,[A-Za-z0-9+/]+=*$/);
  const png = Buffer.from(dataUrl.split(',')[1], 'base64');
  assert.deepEqual([...png.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
  let offset = 8;
  let width = 0;
  let height = 0;
  const idat = [];
  while (offset < png.length) {
    const size = png.readUInt32BE(offset);
    const type = png.toString('ascii', offset + 4, offset + 8);
    const data = png.subarray(offset + 8, offset + 8 + size);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      assert.equal(data[8], 8);
      assert.equal(data[9], 0);
    }
    if (type === 'IDAT') idat.push(data);
    offset += 12 + size;
  }
  const raw = inflateSync(Buffer.concat(idat));
  const stride = 1 + width;
  assert.equal(raw.length, stride * height);
  const gray = (x, y) => {
    assert.equal(raw[y * stride], 0);
    return raw[y * stride + 1 + x];
  };
  return { width, height, gray };
}

const cells = (() => {
  const all = inflateSync(Buffer.from(PROBE_GLYPHS.data, 'base64'));
  const size = PROBE_GLYPHS.width * PROBE_GLYPHS.height;
  assert.equal(all.length, size * 10);
  return Array.from({ length: 10 }, (_, d) =>
    all.subarray(d * size, (d + 1) * size),
  );
})();

test('glyphs are ten distinct anti-aliased digits of a real font', () => {
  assert.match(PROBE_GLYPHS.font, /Liberation Sans/);
  for (const cell of cells) {
    const ink = cell.filter((v) => v < 128).length;
    assert.ok(ink > 20, 'every digit has visible ink');
    assert.ok(
      cell.some((v) => v > 0 && v < 255),
      'edges are anti-aliased, not a blocky pixel font',
    );
  }
  for (let a = 0; a < 10; a++)
    for (let b = a + 1; b < 10; b++)
      assert.notDeepEqual(cells[a], cells[b], `digits ${a} and ${b} differ`);
});

test('the image draws exactly the random code, one glyph cell per digit', () => {
  const seen = new Set();
  for (let run = 0; run < 20; run++) {
    const { code, dataUrl } = createProbeImage();
    assert.match(code, /^\d{8}$/);
    seen.add(code);
    const image = decode(dataUrl);
    const { width: cw, height: ch } = PROBE_GLYPHS;
    const pad = PROBE_IMAGE_PADDING;
    assert.equal(image.width, pad * 2 + 8 * cw + 7 * PROBE_IMAGE_GAP);
    assert.equal(image.height, pad * 2 + ch);
    for (let i = 0; i < 8; i++) {
      const left = pad + i * (cw + PROBE_IMAGE_GAP);
      const cell = cells[Number(code[i])];
      for (let y = 0; y < ch; y++)
        for (let x = 0; x < cw; x++)
          assert.equal(image.gray(left + x, pad + y), cell[y * cw + x]);
    }
    for (let x = 0; x < image.width; x++) {
      assert.equal(image.gray(x, 0), 255, 'top padding is blank');
      assert.equal(image.gray(x, image.height - 1), 255);
    }
  }
  assert.ok(seen.size > 1, 'codes are random');
});
