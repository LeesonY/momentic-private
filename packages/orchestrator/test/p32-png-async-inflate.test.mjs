import assert from 'node:assert/strict';
import { createHook } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { crc32, deflateSync } from 'node:zlib';
import { StorageError } from '@localqa/storage';
import { ArtifactStore } from '../dist/index.js';

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'latin1');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])) >>> 0, 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function makeIhdr(
  width,
  height,
  { bitDepth = 8, colorType = 6, interlace = 0 } = {},
) {
  const buf = Buffer.alloc(13);
  buf.writeUInt32BE(width, 0);
  buf.writeUInt32BE(height, 4);
  buf[8] = bitDepth;
  buf[9] = colorType;
  buf[10] = 0; // compression
  buf[11] = 0; // filter
  buf[12] = interlace;
  return buf;
}

function makePng(
  width,
  height,
  {
    bitDepth = 8,
    colorType = 6,
    interlace = 0,
    rawScanlines,
    idatPayload,
    splitIdat,
    trailing = Buffer.alloc(0),
    corruptCrc = false,
  } = {},
) {
  const samples =
    colorType === 0 || colorType === 3
      ? 1
      : colorType === 2
        ? 3
        : colorType === 4
          ? 2
          : 4;
  let scanlines = rawScanlines;
  if (!scanlines) {
    const rowBytes = Math.ceil((width * samples * bitDepth) / 8);
    scanlines = Buffer.alloc((rowBytes + 1) * height);
    for (let y = 0; y < height; y += 1) {
      const rowStart = y * (rowBytes + 1);
      scanlines[rowStart] = y % 5; // legal PNG filter bytes 0..4
      scanlines[rowStart + 1] = y & 0xff;
    }
  }
  const compressed = idatPayload ?? deflateSync(scanlines);
  const idats = splitIdat
    ? [
        pngChunk('IDAT', compressed.subarray(0, splitIdat)),
        pngChunk('IDAT', compressed.subarray(splitIdat)),
      ]
    : [pngChunk('IDAT', compressed)];
  if (corruptCrc) {
    const target = idats[0];
    target[target.length - 1] ^= 0xff;
  }
  return Buffer.concat([
    PNG_SIG,
    pngChunk(
      'IHDR',
      makeIhdr(width, height, { bitDepth, colorType, interlace }),
    ),
    ...idats,
    pngChunk('IEND', Buffer.alloc(0)),
    trailing,
  ]);
}

function makeMinimalJpeg() {
  return Buffer.from([
    0xff,
    0xd8, // SOI
    0xff,
    0xc0,
    0x00,
    0x0b,
    0x08,
    0x00,
    0x01,
    0x00,
    0x01,
    0x01,
    0x01,
    0x11,
    0x00, // SOF0 1x1 1-component
    0xff,
    0xda,
    0x00,
    0x08,
    0x01,
    0x01,
    0x00,
    0x00,
    0x3f,
    0x00, // SOS
    0x7f, // entropy byte
    0xff,
    0xd9, // EOI
  ]);
}

async function writeFixtureArtifact(root, bytes) {
  const projectId = randomUUID();
  const runId = randomUUID();
  const artifactId = randomUUID();
  const dir = join(root, projectId, runId);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await writeFile(join(dir, artifactId), bytes);
  return {
    projectId,
    runId,
    artifactId,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    byteLength: bytes.byteLength,
  };
}

test('readApprovedImage inflates large PNGs asynchronously on libuv threadpool without blocking the event loop', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'p32-png-async-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new ArtifactStore(root);

  // 2048 x 2048 RGBA = ~16 MiB decoded scanlines (within 32 MiB PNG_DECODED_LIMIT)
  // Fill with pseudo-random stripes so compressed IDAT is > 2 MiB (exercises chunked crc32 too).
  const width = 2048;
  const height = 2048;
  const rowBytes = width * 4;
  const raw = Buffer.alloc((rowBytes + 1) * height);
  let state = 0x12345678;
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * (rowBytes + 1);
    raw[rowStart] = 0;
    for (let x = 0; x < rowBytes; x += 4) {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      // Keep the lower 3 bytes zero on half the rows so compression ratio stays fast
      raw.writeUInt32LE(
        y % 4 === 0 ? state : state & 0x0000ffff,
        rowStart + 1 + x,
      );
    }
  }
  const largePng = makePng(width, height, { rawScanlines: raw });
  assert.ok(
    largePng.byteLength > 2 * 1024 * 1024 &&
      largePng.byteLength < 25 * 1024 * 1024,
    `expected multi-MiB PNG, got ${largePng.byteLength} bytes`,
  );

  const claim = await writeFixtureArtifact(root, largePng);

  let zlibResources = 0;
  const hook = createHook({
    init(_asyncId, type) {
      if (type === 'ZLIB') zlibResources += 1;
    },
  }).enable();

  let immediateTicks = 0;
  let running = true;
  const pump = () => {
    if (!running) return;
    immediateTicks += 1;
    setImmediate(pump);
  };
  setImmediate(pump);

  let result;
  try {
    result = await store.readApprovedImage(claim);
  } finally {
    running = false;
    hook.disable();
  }

  assert.equal(result.mediaType, 'image/png');
  assert.deepEqual(result.bytes, largePng);
  assert.ok(
    zlibResources >= 1,
    `expected async libuv ZLIB resource (got ${zlibResources})`,
  );
  assert.ok(
    immediateTicks >= 1,
    `expected event loop ticks during async PNG decode (got ${immediateTicks})`,
  );
});

test('readApprovedImage preserves 100% of PNG/JPEG validation and error semantics', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'p32-png-errors-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new ArtifactStore(root);

  // 1. Valid multi-IDAT PNG
  const validPng = makePng(16, 16, { splitIdat: 10 });
  const validClaim = await writeFixtureArtifact(root, validPng);
  const okPng = await store.readApprovedImage(validClaim);
  assert.equal(okPng.mediaType, 'image/png');
  assert.deepEqual(okPng.bytes, validPng);

  // 2. Valid Adam7 interlaced 3x3 RGBA PNG
  // Passes for 3x3:
  //   pass 0 (0,0,8,8): 1x1 -> (4+1)*1 = 5
  //   pass 1 (4,0,8,8): empty
  //   pass 2 (0,4,4,8): empty
  //   pass 3 (2,0,4,4): 1x1 -> 5
  //   pass 4 (0,2,2,4): 2x1 -> (8+1)*1 = 9
  //   pass 5 (1,0,2,2): 1x2 -> (4+1)*2 = 10
  //   pass 6 (0,1,1,2): 3x1 -> (12+1)*1 = 13
  //   total = 42 bytes
  const adam7Png = makePng(3, 3, {
    interlace: 1,
    rawScanlines: Buffer.alloc(42, 0),
  });
  const adam7Claim = await writeFixtureArtifact(root, adam7Png);
  assert.equal(
    (await store.readApprovedImage(adam7Claim)).mediaType,
    'image/png',
  );

  // 3. Valid structural JPEG
  const jpeg = makeMinimalJpeg();
  const jpegClaim = await writeFixtureArtifact(root, jpeg);
  const okJpeg = await store.readApprovedImage(jpegClaim);
  assert.equal(okJpeg.mediaType, 'image/jpeg');
  assert.deepEqual(okJpeg.bytes, jpeg);

  // 4. Rejects PNG claiming > 32 MiB decoded scanlines (4096x4096 RGBA = 64 MiB)
  const overLimitClaim = await writeFixtureArtifact(
    root,
    makePng(4096, 4096, { rawScanlines: Buffer.alloc(64, 0) }),
  );
  await assert.rejects(
    () => store.readApprovedImage(overLimitClaim),
    (err) => err instanceof StorageError && err.code === 'VALIDATION_ERROR',
  );

  // 5. Rejects bad CRC32
  const badCrcClaim = await writeFixtureArtifact(
    root,
    makePng(8, 8, { corruptCrc: true }),
  );
  await assert.rejects(
    () => store.readApprovedImage(badCrcClaim),
    (err) => err instanceof StorageError && err.code === 'VALIDATION_ERROR',
  );

  // 6. Rejects illegal colorType 99
  const badColorClaim = await writeFixtureArtifact(
    root,
    makePng(8, 8, { colorType: 99, rawScanlines: Buffer.alloc(8 * (8 + 1)) }),
  );
  await assert.rejects(
    () => store.readApprovedImage(badColorClaim),
    (err) => err instanceof StorageError && err.code === 'VALIDATION_ERROR',
  );

  // 7. Rejects non-zlib IDAT
  const badZlibClaim = await writeFixtureArtifact(
    root,
    makePng(4, 4, { idatPayload: Buffer.from('not-a-zlib-stream') }),
  );
  await assert.rejects(
    () => store.readApprovedImage(badZlibClaim),
    (err) => err instanceof StorageError && err.code === 'VALIDATION_ERROR',
  );

  // 8. Rejects illegal scanline filter byte (> 4)
  const badFilterRaw = Buffer.alloc(4 * (4 * 4 + 1), 0);
  badFilterRaw[0] = 5;
  const badFilterClaim = await writeFixtureArtifact(
    root,
    makePng(4, 4, { rawScanlines: badFilterRaw }),
  );
  await assert.rejects(
    () => store.readApprovedImage(badFilterClaim),
    (err) => err instanceof StorageError && err.code === 'VALIDATION_ERROR',
  );

  // 9. Rejects wrong decoded scanline length (truncated and oversized)
  const truncatedClaim = await writeFixtureArtifact(
    root,
    makePng(4, 4, { rawScanlines: Buffer.alloc(10, 0) }),
  );
  await assert.rejects(
    () => store.readApprovedImage(truncatedClaim),
    (err) => err instanceof StorageError && err.code === 'VALIDATION_ERROR',
  );
  const inflatedOverExpected = await writeFixtureArtifact(
    root,
    makePng(4, 4, { rawScanlines: Buffer.alloc(4 * (4 * 4 + 1) + 16, 0) }),
  );
  await assert.rejects(
    () => store.readApprovedImage(inflatedOverExpected),
    (err) => err instanceof StorageError && err.code === 'VALIDATION_ERROR',
  );

  // 10. Rejects trailing bytes after IEND
  const trailingClaim = await writeFixtureArtifact(
    root,
    makePng(4, 4, { trailing: Buffer.from([0x00]) }),
  );
  await assert.rejects(
    () => store.readApprovedImage(trailingClaim),
    (err) => err instanceof StorageError && err.code === 'VALIDATION_ERROR',
  );

  // 11. Rejects SHA-256 mismatch, missing file, > 25 MiB claim, and symlink
  await assert.rejects(
    () =>
      store.readApprovedImage({
        ...validClaim,
        sha256: '0'.repeat(64),
      }),
    (err) => err instanceof StorageError && err.code === 'VALIDATION_ERROR',
  );
  await assert.rejects(
    () =>
      store.readApprovedImage({
        ...validClaim,
        artifactId: randomUUID(),
      }),
    (err) => err instanceof StorageError && err.code === 'NOT_FOUND',
  );
  await assert.rejects(
    () =>
      store.readApprovedImage({
        ...validClaim,
        byteLength: 25 * 1024 * 1024 + 1,
      }),
    (err) => err instanceof StorageError && err.code === 'ARTIFACT_TOO_LARGE',
  );

  const linkProject = randomUUID();
  const linkRun = randomUUID();
  const linkArtifact = randomUUID();
  const outsideFile = join(root, 'outside.png');
  await writeFile(outsideFile, validPng);
  await mkdir(join(root, linkProject, linkRun), {
    recursive: true,
    mode: 0o700,
  });
  await symlink(outsideFile, join(root, linkProject, linkRun, linkArtifact));
  await assert.rejects(
    () =>
      store.readApprovedImage({
        projectId: linkProject,
        runId: linkRun,
        artifactId: linkArtifact,
        sha256: validClaim.sha256,
        byteLength: validClaim.byteLength,
      }),
    (err) => err instanceof StorageError && err.code === 'VALIDATION_ERROR',
  );
});
