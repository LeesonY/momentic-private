import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { inflateSync } from 'node:zlib';
import {
  BrowserManager,
  createTrustedBrowserAuthPrimitives,
} from '../dist/index.js';

const FONT_HANG_TOKEN = `tok-p36-font-${randomUUID().slice(0, 12)}`;

function paethPredictor(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function decodePng(buffer) {
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  assert.equal(
    Buffer.compare(buffer.subarray(0, 8), signature),
    0,
    'expected valid PNG signature',
  );
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  const idatChunks = [];
  let offset = 8;
  while (offset + 8 <= buffer.length) {
    const length = buffer.readUInt32BE(offset);
    const type = buffer.toString('ascii', offset + 4, offset + 8);
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (type === 'IHDR') {
      width = buffer.readUInt32BE(dataStart);
      height = buffer.readUInt32BE(dataStart + 4);
      bitDepth = buffer[dataStart + 8];
      colorType = buffer[dataStart + 9];
    } else if (type === 'IDAT') {
      idatChunks.push(buffer.subarray(dataStart, dataEnd));
    } else if (type === 'IEND') {
      break;
    }
    offset = dataEnd + 4;
  }
  assert.equal(bitDepth, 8, 'expected 8-bit PNG');
  assert.ok(
    colorType === 2 || colorType === 6,
    `expected RGB or RGBA PNG, got colorType=${colorType}`,
  );
  const bpp = colorType === 6 ? 4 : 3;
  const stride = width * bpp;
  const inflated = inflateSync(Buffer.concat(idatChunks));
  const pixels = Buffer.alloc(height * stride);
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * (stride + 1);
    const filterType = inflated[rowStart];
    const outRowStart = y * stride;
    for (let x = 0; x < stride; x += 1) {
      const rawByte = inflated[rowStart + 1 + x];
      const a = x >= bpp ? pixels[outRowStart + x - bpp] : 0;
      const b = y > 0 ? pixels[outRowStart - stride + x] : 0;
      const c = x >= bpp && y > 0 ? pixels[outRowStart - stride + x - bpp] : 0;
      let recon = rawByte;
      if (filterType === 1) recon = (rawByte + a) & 0xff;
      else if (filterType === 2) recon = (rawByte + b) & 0xff;
      else if (filterType === 3) recon = (rawByte + ((a + b) >> 1)) & 0xff;
      else if (filterType === 4) {
        recon = (rawByte + paethPredictor(a, b, c)) & 0xff;
      }
      pixels[outRowStart + x] = recon;
    }
  }
  return { width, height, bpp, pixels };
}

function cropRgb(png, rect) {
  const x0 = Math.max(0, Math.floor(rect.x));
  const y0 = Math.max(0, Math.floor(rect.y));
  const x1 = Math.min(png.width, Math.ceil(rect.x + rect.width));
  const y1 = Math.min(png.height, Math.ceil(rect.y + rect.height));
  assert.ok(x1 > x0 && y1 > y0, `invalid crop rect: ${JSON.stringify(rect)}`);
  const out = Buffer.alloc((x1 - x0) * (y1 - y0) * 3);
  let cursor = 0;
  for (let y = y0; y < y1; y += 1) {
    for (let x = x0; x < x1; x += 1) {
      const idx = (y * png.width + x) * png.bpp;
      out[cursor] = png.pixels[idx];
      out[cursor + 1] = png.pixels[idx + 1];
      out[cursor + 2] = png.pixels[idx + 2];
      cursor += 3;
    }
  }
  return out;
}

async function startHangingFontServer() {
  const hangingResponses = new Set();
  let resolveFontRequested;
  const fontRequested = new Promise((resolve) => {
    resolveFontRequested = resolve;
  });
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (url.pathname === '/hang.woff2') {
      // Never resolve this webfont request so document.fonts.ready stays pending.
      res.writeHead(200, {
        'Content-Type': 'font/woff2',
        'Cache-Control': 'no-store',
      });
      res.flushHeaders();
      hangingResponses.add(res);
      resolveFontRequested();
      res.on('close', () => hangingResponses.delete(res));
      return;
    }

    const mode = url.searchParams.get('mode') ?? 'secret';
    const hangFont = url.searchParams.get('hangFont') !== '0';
    const renderedValue =
      mode === 'bullets' ? '•'.repeat(FONT_HANG_TOKEN.length) : FONT_HANG_TOKEN;

    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.end(`<!doctype html>
      <html>
      <head>
        <meta charset="utf-8" />
        <title>P36 Hanging Webfont + CSS Animation Fixture</title>
        <style>
          ${
            hangFont
              ? `@font-face {
            font-family: 'HungEnterpriseFont';
            src: url('/hang.woff2') format('woff2');
            font-display: block;
          }`
              : ''
          }
          @keyframes infinite-spin {
            0% { transform: rotate(0deg); opacity: 0.9; }
            50% { transform: rotate(180deg); opacity: 0.4; }
            100% { transform: rotate(360deg); opacity: 0.9; }
          }
          html, body {
            margin: 0;
            padding: 0;
            background: #ffffff;
            color: #111111;
            font: 16px/24px monospace;
          }
          #font-trigger {
            ${hangFont ? "font-family: 'HungEnterpriseFont', monospace;" : ''}
            height: 28px;
          }
          #spinner {
            width: 36px;
            height: 36px;
            margin: 8px;
            background: #2563eb;
            animation: infinite-spin 400ms linear infinite;
          }
          #secret-box {
            width: 520px;
            height: 32px;
            line-height: 32px;
            margin: 8px;
            padding: 0 4px;
            background: #ffffff;
            color: #111111;
            font: 16px/32px monospace;
            overflow: hidden;
            white-space: nowrap;
          }
        </style>
      </head>
      <body>
        <div id="font-trigger">Pending font heading</div>
        <div id="spinner"></div>
        <div id="secret-box">${renderedValue}</div>
        <script>
          ${
            hangFont
              ? 'window.__fontReady = false; document.fonts.ready.then(() => { window.__fontReady = true; });'
              : 'window.__fontReady = true;'
          }
        </script>
      </body>
      </html>`);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');
  return {
    origin: `http://127.0.0.1:${addr.port}`,
    fontRequested,
    close: async () => {
      for (const res of hangingResponses) {
        try {
          res.destroy();
        } catch {
          // Ignore teardown socket errors.
        }
      }
      hangingResponses.clear();
      server.close();
      server.closeAllConnections?.();
      await once(server, 'close');
    },
  };
}

test('P36 4a Chromium: hanging webfont + CSS animation falls back to CDP viewport screenshot with masked auth secret', async (t) => {
  const server = await startHangingFontServer();
  const artifactsDir = mkdtempSync(path.join(tmpdir(), 'p36-font-cdp-'));
  const manager = new BrowserManager();
  t.after(async () => {
    await manager.close();
    await server.close();
    rmSync(artifactsDir, { recursive: true, force: true });
  });

  const createSession = async (withSecret) => {
    const session = await manager.createSession({
      projectId: randomUUID(),
      runId: randomUUID(),
      taskId: randomUUID(),
      allowedOrigins: [server.origin],
      artifactsDir,
    });
    if (withSecret) {
      const auth = createTrustedBrowserAuthPrimitives(session, [server.origin]);
      await auth.prepareState({
        origins: [
          {
            origin: server.origin,
            localStorage: [],
            sessionStorage: [{ name: 'TOKEN_KEY', value: FONT_HANG_TOKEN }],
          },
        ],
      });
      await auth.close();
    }
    return session;
  };

  const session = await createSession(true);
  const page = session.getPage();
  await page.goto(`${server.origin}/?mode=secret&hangFont=1`, {
    waitUntil: 'domcontentloaded',
  });
  await page.waitForSelector('#secret-box');
  await server.fontRequested;

  // Confirm document.fonts.ready is actually blocked by /hang.woff2.
  const fontReadyBefore = await page.evaluate(
    () => globalThis.window.__fontReady,
  );
  assert.equal(fontReadyBefore, false);

  const snapshot = await session.getSnapshot({ forceFresh: true });
  const startedAt = Date.now();
  const captureResult = await session.executeTool({
    name: 'capture',
    args: {
      pageId: snapshot.pageId,
      reason: 'P36 hanging webfont CDP fallback',
    },
  });
  const elapsedMs = Date.now() - startedAt;

  assert.equal(
    captureResult.status,
    'succeeded',
    `expected capture to succeed via CDP fallback, got: ${JSON.stringify(captureResult)}`,
  );
  assert.ok(
    elapsedMs < 10_000,
    `expected CDP fallback capture to finish under 10000ms, took ${elapsedMs}ms`,
  );
  assert.equal(captureResult.data.status, 'degraded');
  assert.equal(captureResult.data.redaction, 'applied');
  assert.match(
    captureResult.data.error ?? '',
    /FULL_PAGE_SCREENSHOT_DOWNGRADED/,
  );
  assert.match(captureResult.data.error ?? '', /CDP fallback/);
  assert.ok(captureResult.data.bytes > 0);
  t.diagnostic(
    `hanging-font CDP fallback capture succeeded in ${elapsedMs}ms (bytes=${captureResult.data.bytes}, error=${captureResult.data.error})`,
  );

  // Confirm DOM plaintext was cleanly restored after masked capture.
  const restoredText = await page.evaluate(
    () => globalThis.document.getElementById('secret-box')?.textContent,
  );
  assert.equal(restoredText, FONT_HANG_TOKEN);

  const secretRect = await page.evaluate(() => {
    const dpr = globalThis.window.devicePixelRatio || 1;
    const rect = globalThis.document
      .getElementById('secret-box')
      .getBoundingClientRect();
    return {
      x: Math.round(rect.left * dpr),
      y: Math.round(rect.top * dpr),
      width: Math.round(rect.width * dpr),
      height: Math.round(rect.height * dpr),
    };
  });

  const cdpPng = decodePng(
    readFileSync(fileURLToPath(captureResult.data.contentUrl)),
  );
  assert.ok(cdpPng.width > 0 && cdpPng.height > 0);

  // Reference 1: deterministic bullet-masked page (no hanging font).
  const bulletSession = await createSession(false);
  await bulletSession
    .getPage()
    .goto(`${server.origin}/?mode=bullets&hangFont=0`);
  const bulletArtifact = await bulletSession.captureScreenshot({
    fullPage: false,
  });
  const bulletPng = decodePng(
    readFileSync(fileURLToPath(bulletArtifact.contentUrl)),
  );

  // Reference 2: unmasked plaintext page (no hanging font).
  const rawSession = await createSession(false);
  await rawSession.getPage().goto(`${server.origin}/?mode=secret&hangFont=0`);
  const rawArtifact = await rawSession.captureScreenshot({ fullPage: false });
  const rawPng = decodePng(readFileSync(fileURLToPath(rawArtifact.contentUrl)));

  const cdpCrop = cropRgb(cdpPng, secretRect);
  const bulletCrop = cropRgb(bulletPng, secretRect);
  const rawCrop = cropRgb(rawPng, secretRect);

  assert.equal(
    Buffer.compare(cdpCrop, bulletCrop),
    0,
    'CDP fallback screenshot must render masked bullets matching bullet reference',
  );
  assert.notEqual(
    Buffer.compare(cdpCrop, rawCrop),
    0,
    'CDP fallback screenshot must not leak plaintext secret pixels',
  );
});
