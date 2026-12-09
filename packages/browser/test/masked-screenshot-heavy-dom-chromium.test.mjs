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
  maskScreenshotFrame,
  restoreScreenshotFrame,
} from '../dist/index.js';

const HEAVY_TOKEN = `tok-114-heavy-${randomUUID().slice(0, 12)}`;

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

function countNonWhitePixels(rgbBuffer) {
  let count = 0;
  for (let i = 0; i < rgbBuffer.length; i += 3) {
    if (
      rgbBuffer[i] < 245 ||
      rgbBuffer[i + 1] < 245 ||
      rgbBuffer[i + 2] < 245
    ) {
      count += 1;
    }
  }
  return count;
}

async function startHeavySpaServers() {
  const thirdParty = createServer((req, res) => {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.end(
      '<!doctype html><style>html,body{margin:0;width:100%;height:100%;background:#e11d48;color:#fff;font:16px monospace}</style>' +
        '<div>3p-widget</div>' +
        '<script>' +
        'window.__seen = [];' +
        'const origSplit = String.prototype.split;' +
        'String.prototype.split = function(sep, ...rest) {' +
        '  try { window.__seen.push(String(sep)); } catch {}' +
        '  return origSplit.call(this, sep, ...rest);' +
        '};' +
        'const origIndexOf = String.prototype.indexOf;' +
        'String.prototype.indexOf = function(search, ...rest) {' +
        '  try { window.__seen.push(String(search)); } catch {}' +
        '  return origIndexOf.call(this, search, ...rest);' +
        '};' +
        '</script>',
    );
  });
  thirdParty.listen(0, '127.0.0.1');
  await once(thirdParty, 'listening');
  const thirdAddress = thirdParty.address();
  assert.ok(thirdAddress && typeof thirdAddress !== 'string');
  const thirdOrigin = `http://127.0.0.1:${thirdAddress.port}`;

  const app = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (url.pathname === '/overflow') {
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.end(
        '<!doctype html><html><head><style>' +
          'html,body{margin:0;padding:0;background:#fff;color:#111;font:16px/24px monospace}' +
          '.box{width:480px;height:32px;overflow:hidden}' +
          '</style></head><body>' +
          `<div id="head-box" class="box">${HEAVY_TOKEN}</div>` +
          '<div id="mid-pad"><span>1</span><span>2</span><span>3</span><span>4</span><span>5</span><span>6</span><span>7</span><span>8</span><span>9</span><span>10</span></div>' +
          `<div id="tail-box" class="box">${HEAVY_TOKEN}</div>` +
          '</body></html>',
      );
      return;
    }

    const mode = url.searchParams.get('mode') ?? 'secret';
    const mutate = url.searchParams.get('mutate') !== '0';
    const renderedValue =
      mode === 'bullets' ? '•'.repeat(HEAVY_TOKEN.length) : HEAVY_TOKEN;
    const showIframe = url.searchParams.get('iframe') !== '0';

    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.end(`<!doctype html>
      <html>
      <head>
        <meta charset="utf-8" />
        <title>Heavy 114-like Enterprise SPA</title>
        <style>
          * { box-sizing: border-box; }
          html, body {
            margin: 0;
            padding: 0;
            background: #ffffff;
            color: #111111;
            font: 16px/24px monospace;
          }
          #header-panel {
            position: relative;
            width: 1200px;
            height: 220px;
            padding: 8px;
            overflow: hidden;
            background: #ffffff;
          }
          .secret-box {
            width: 520px;
            height: 28px;
            line-height: 28px;
            margin-bottom: 6px;
            padding: 0 4px;
            background: #ffffff;
            color: #111111;
            overflow: hidden;
            white-space: nowrap;
          }
          #secret-input {
            display: block;
            width: 520px;
            height: 28px;
            margin-bottom: 6px;
            padding: 0 4px;
            font: 16px/24px monospace;
            border: 1px solid #333333;
            background: #ffffff;
            color: #111111;
            outline: none;
          }
          #third-party {
            position: absolute;
            top: 8px;
            left: 560px;
            width: 180px;
            height: 80px;
            border: 0;
            background: #ffffff;
          }
          #live-ticker {
            position: absolute;
            top: 100px;
            left: 560px;
            width: 500px;
            height: 28px;
          }
          #live-feed {
            position: absolute;
            top: 136px;
            left: 560px;
            width: 500px;
            height: 70px;
            overflow: hidden;
          }
          #workspace {
            display: flex;
            width: 1200px;
          }
          #sidebar {
            width: 220px;
            font-size: 12px;
            line-height: 18px;
          }
          #grid-wrap {
            flex: 1;
            font-size: 12px;
            line-height: 20px;
          }
          table { border-collapse: collapse; width: 100%; }
          td { padding: 1px 4px; border: 1px solid #e5e7eb; }
          .pulse { background: #f8fafc; }
        </style>
      </head>
      <body>
        <section id="header-panel">
          <div id="secret-banner" class="secret-box">${renderedValue}</div>
          <input id="secret-input" value="" placeholder="" />
          <div id="secret-dynamic" class="secret-box">${renderedValue}</div>
          <div id="secret-char-dynamic" class="secret-box"></div>
          <div id="secret-titled" class="secret-box" title="">titled-row</div>
          ${showIframe ? `<iframe id="third-party" src="${thirdOrigin}/widget"></iframe>` : ''}
          <div id="live-ticker">tick=0</div>
          <div id="live-feed"></div>
        </section>
        <div id="workspace">
          <aside id="sidebar"></aside>
          <main id="grid-wrap">
            <table><tbody id="grid-body"></tbody></table>
          </main>
        </div>
        <script>
          const VALUE = ${JSON.stringify(renderedValue)};
          const MUTATE = ${JSON.stringify(mutate)};
          const inputEl = document.getElementById('secret-input');
          inputEl.value = VALUE;
          inputEl.setAttribute('placeholder', VALUE);
          document.getElementById('secret-titled').setAttribute('title', VALUE);
          const charDynamicEl = document.getElementById('secret-char-dynamic');
          const charDynamicText = document.createTextNode(VALUE);
          charDynamicEl.appendChild(charDynamicText);
          const dynamicEl = document.getElementById('secret-dynamic');

          // Build 3,500+ DOM nodes: 120 sidebar entries + 300-row x 10-col table.
          const sidebar = document.getElementById('sidebar');
          const sideFrag = document.createDocumentFragment();
          for (let i = 0; i < 120; i += 1) {
            const item = document.createElement('div');
            item.className = 'nav-item';
            const badge = document.createElement('span');
            badge.textContent = String(i);
            const label = document.createElement('span');
            label.textContent = ' Menu Item ' + i;
            item.appendChild(badge);
            item.appendChild(label);
            sideFrag.appendChild(item);
          }
          sidebar.appendChild(sideFrag);

          const tbody = document.getElementById('grid-body');
          const rows = [];
          const frag = document.createDocumentFragment();
          for (let r = 0; r < 300; r += 1) {
            const tr = document.createElement('tr');
            for (let c = 0; c < 10; c += 1) {
              const td = document.createElement('td');
              const span = document.createElement('span');
              span.textContent = 'R' + r + 'C' + c;
              td.appendChild(span);
              tr.appendChild(td);
            }
            rows.push(tr);
            frag.appendChild(tr);
          }
          tbody.appendChild(frag);

          window.__domNodeCount = document.querySelectorAll('*').length;
          window.__mutationTicks = 0;
          window.__rafTicks = 0;

          if (MUTATE) {
            const ticker = document.getElementById('live-ticker');
            const feed = document.getElementById('live-feed');
            const mutateStep = () => {
              window.__mutationTicks += 1;
              const tick = window.__mutationTicks;
              ticker.textContent = 'tick=' + tick + ' ts=' + Date.now();

              // Continuously rewrite visible sensitive regions during capture.
              dynamicEl.textContent = VALUE;
              charDynamicText.data = VALUE;
              inputEl.value = VALUE;

              // Mutate heavy table rows, classes, styles, and feed DOM nodes.
              const row = rows[tick % rows.length];
              row.classList.toggle('pulse');
              row.setAttribute('data-tick', String(tick));
              row.firstChild.firstChild.textContent = 'LIVE-' + tick;

              const note = document.createElement('div');
              note.textContent = 'event #' + tick;
              feed.appendChild(note);
              while (feed.childNodes.length > 3) {
                feed.removeChild(feed.firstChild);
              }
            };
            setInterval(mutateStep, 10);
            const rafLoop = () => {
              window.__rafTicks += 1;
              const row = rows[window.__rafTicks % rows.length];
              row.lastChild.firstChild.textContent = 'F' + window.__rafTicks;
              requestAnimationFrame(rafLoop);
            };
            requestAnimationFrame(rafLoop);
          }
        </script>
      </body>
      </html>`);
  });
  app.listen(0, '127.0.0.1');
  await once(app, 'listening');
  const appAddress = app.address();
  assert.ok(appAddress && typeof appAddress !== 'string');

  return {
    origin: `http://127.0.0.1:${appAddress.port}`,
    thirdOrigin,
    close: async () => {
      app.close();
      thirdParty.close();
      await Promise.all([once(app, 'close'), once(thirdParty, 'close')]);
    },
  };
}

test('P30 P1-2: masked screenshot succeeds fast on 3,500+ node high-frequency mutating SPA with pixel-verified privacy and N1 isolation', async (t) => {
  const servers = await startHeavySpaServers();
  const artifactsDir = mkdtempSync(path.join(tmpdir(), 'p30-heavy-mask-'));
  const manager = new BrowserManager();
  t.after(async () => {
    await manager.close();
    await servers.close();
    rmSync(artifactsDir, { recursive: true, force: true });
  });

  const createSession = async (withToken) => {
    const session = await manager.createSession({
      projectId: randomUUID(),
      runId: randomUUID(),
      taskId: randomUUID(),
      allowedOrigins: [servers.origin],
      artifactsDir,
    });
    if (withToken) {
      const auth = createTrustedBrowserAuthPrimitives(session, [
        servers.origin,
      ]);
      await auth.prepareState({
        origins: [
          {
            origin: servers.origin,
            localStorage: [],
            sessionStorage: [{ name: 'TOKEN_KEY', value: HEAVY_TOKEN }],
          },
        ],
      });
      await auth.close();
    }
    return session;
  };

  const getRegionRects = async (page) =>
    page.evaluate(() => {
      const dpr = globalThis.window.devicePixelRatio || 1;
      const measure = (id) => {
        const el = globalThis.document.getElementById(id);
        if (!el) return null;
        const rect = el.getBoundingClientRect();
        return {
          x: Math.round((rect.left + globalThis.window.scrollX) * dpr),
          y: Math.round((rect.top + globalThis.window.scrollY) * dpr),
          width: Math.round(rect.width * dpr),
          height: Math.round(rect.height * dpr),
        };
      };
      return {
        banner: measure('secret-banner'),
        input: measure('secret-input'),
        dynamic: measure('secret-dynamic'),
        charDynamic: measure('secret-char-dynamic'),
        thirdParty: measure('third-party'),
      };
    });

  // 1. Capture masked screenshot under heavy DOM + continuous 10ms & rAF mutations.
  const maskedSession = await createSession(true);
  const navMasked = await maskedSession.executeTool({
    name: 'navigate',
    args: { url: `${servers.origin}/?mode=secret&mutate=1&iframe=1` },
  });
  assert.equal(navMasked.status, 'succeeded');

  const maskedPage = maskedSession.getPage();
  // Wait for third-party iframe and high-frequency mutation timers to be active.
  await maskedPage.waitForFunction(
    () =>
      globalThis.window.__domNodeCount >= 3500 &&
      globalThis.window.__mutationTicks >= 5,
  );
  const domNodeCount = await maskedPage.evaluate(
    () => globalThis.window.__domNodeCount,
  );
  assert.ok(
    domNodeCount >= 3500,
    `expected >= 3500 DOM nodes, got ${domNodeCount}`,
  );
  const thirdFrame = maskedPage
    .frames()
    .find((frame) => frame.url().startsWith(servers.thirdOrigin));
  assert.ok(thirdFrame, 'expected cross-origin third-party iframe');
  await thirdFrame.waitForLoadState('load');

  const snapshot = await maskedSession.getSnapshot({ forceFresh: true });
  const ticksBefore = await maskedPage.evaluate(
    () => globalThis.window.__mutationTicks,
  );
  const captureStart = Date.now();
  const captureResult = await maskedSession.executeTool({
    name: 'capture',
    args: {
      pageId: snapshot.pageId,
      reason: 'P30 heavy DOM masked screenshot',
    },
  });
  const captureDurationMs = Date.now() - captureStart;
  const ticksAfter = await maskedPage.evaluate(
    () => globalThis.window.__mutationTicks,
  );

  assert.equal(
    captureResult.status,
    'succeeded',
    `expected capture to succeed, got: ${JSON.stringify(captureResult)}`,
  );
  assert.ok(
    captureDurationMs < 8000,
    `masked capture on ${domNodeCount} mutating nodes took ${captureDurationMs}ms (>= 8000ms)`,
  );
  assert.ok(
    ticksAfter > ticksBefore,
    `expected continuous mutations during capture (before=${ticksBefore}, after=${ticksAfter})`,
  );
  t.diagnostic(
    `heavy-dom masked capture succeeded in ${captureDurationMs}ms (domNodes=${domNodeCount}, mutationTicks=${ticksBefore}->${ticksAfter}, status=${captureResult.data.status})`,
  );

  // Verify DOM values and third-party iframe visibility are cleanly restored.
  const restoredState = await maskedPage.evaluate(() => ({
    banner: globalThis.document.getElementById('secret-banner')?.textContent,
    input: globalThis.document.getElementById('secret-input')?.value,
    placeholder: globalThis.document
      .getElementById('secret-input')
      ?.getAttribute('placeholder'),
    dynamic: globalThis.document.getElementById('secret-dynamic')?.textContent,
    charDynamic: globalThis.document.getElementById('secret-char-dynamic')
      ?.textContent,
    titled: globalThis.document
      .getElementById('secret-titled')
      ?.getAttribute('title'),
    thirdPartyVisibility: globalThis.getComputedStyle(
      globalThis.document.getElementById('third-party'),
    ).visibility,
  }));
  assert.equal(restoredState.banner, HEAVY_TOKEN);
  assert.equal(restoredState.input, HEAVY_TOKEN);
  assert.equal(restoredState.placeholder, HEAVY_TOKEN);
  assert.equal(restoredState.dynamic, HEAVY_TOKEN);
  assert.equal(restoredState.charDynamic, HEAVY_TOKEN);
  assert.equal(restoredState.titled, HEAVY_TOKEN);
  assert.equal(restoredState.thirdPartyVisibility, 'visible');

  // N1 check: third-party cross-origin iframe never received plaintext secret.
  const thirdPartySeen = await thirdFrame.evaluate(
    () => globalThis.window.__seen,
  );
  assert.equal(
    thirdPartySeen.includes(HEAVY_TOKEN),
    false,
    'third-party iframe must never receive plaintext sensitive values',
  );

  // 2. Capture deterministic bullet reference & plaintext reference screenshots.
  const rects = await getRegionRects(maskedPage);
  const maskedPng = decodePng(
    readFileSync(fileURLToPath(captureResult.data.contentUrl)),
  );

  const bulletSession = await createSession(false);
  await bulletSession.executeTool({
    name: 'navigate',
    args: { url: `${servers.origin}/?mode=bullets&mutate=0&iframe=0` },
  });
  const bulletSnap = await bulletSession.getSnapshot({ forceFresh: true });
  const bulletCapture = await bulletSession.executeTool({
    name: 'capture',
    args: { pageId: bulletSnap.pageId, reason: 'bullet pixel reference' },
  });
  assert.equal(bulletCapture.status, 'succeeded');
  const bulletPng = decodePng(
    readFileSync(fileURLToPath(bulletCapture.data.contentUrl)),
  );

  const rawSession = await createSession(false);
  await rawSession.executeTool({
    name: 'navigate',
    args: { url: `${servers.origin}/?mode=secret&mutate=0&iframe=1` },
  });
  const rawThirdFrame = rawSession
    .getPage()
    .frames()
    .find((frame) => frame.url().startsWith(servers.thirdOrigin));
  assert.ok(rawThirdFrame, 'expected cross-origin iframe in raw reference');
  await rawThirdFrame.waitForLoadState('load');
  const rawSnap = await rawSession.getSnapshot({ forceFresh: true });
  const rawCapture = await rawSession.executeTool({
    name: 'capture',
    args: { pageId: rawSnap.pageId, reason: 'raw pixel reference' },
  });
  assert.equal(rawCapture.status, 'succeeded');
  const rawPng = decodePng(
    readFileSync(fileURLToPath(rawCapture.data.contentUrl)),
  );

  // 3. Pixel-level verification across all 4 secret regions.
  for (const key of ['banner', 'input', 'dynamic', 'charDynamic']) {
    const rect = rects[key];
    assert.ok(rect, `missing bounding rect for ${key}`);
    const maskedCrop = cropRgb(maskedPng, rect);
    const bulletCrop = cropRgb(bulletPng, rect);
    const rawCrop = cropRgb(rawPng, rect);

    assert.equal(
      Buffer.compare(maskedCrop, bulletCrop),
      0,
      `region '${key}' pixels must exactly match bullet-masked reference`,
    );
    assert.notEqual(
      Buffer.compare(maskedCrop, rawCrop),
      0,
      `region '${key}' pixels must not match unmasked plaintext reference`,
    );
  }

  // Pixel-level proof that third-party iframe was hidden during masked capture
  // (blank white background vs red widget in unmasked screenshot).
  const maskedIframeCrop = cropRgb(maskedPng, rects.thirdParty);
  const rawIframeCrop = cropRgb(rawPng, rects.thirdParty);
  assert.equal(
    countNonWhitePixels(maskedIframeCrop),
    0,
    'third-party iframe must be hidden (blank background) in masked screenshot',
  );
  assert.ok(
    countNonWhitePixels(rawIframeCrop) > 1000,
    'unmasked reference must render visible third-party iframe pixels',
  );
});

test('P30 P1-2: real Chromium fail-closed node budget hides unvisited tail secret pixels and restores cleanly', async (t) => {
  const servers = await startHeavySpaServers();
  const manager = new BrowserManager();
  t.after(async () => {
    await manager.close();
    await servers.close();
  });

  const session = await manager.createSession({
    projectId: randomUUID(),
    runId: randomUUID(),
    taskId: randomUUID(),
    allowedOrigins: [servers.origin],
  });
  const page = session.getPage();
  await page.goto(`${servers.origin}/overflow`);

  const rects = await page.evaluate(() => {
    const dpr = globalThis.window.devicePixelRatio || 1;
    const measure = (id) => {
      const rect = globalThis.document
        .getElementById(id)
        .getBoundingClientRect();
      return {
        x: Math.round(rect.left * dpr),
        y: Math.round(rect.top * dpr),
        width: Math.round(rect.width * dpr),
        height: Math.round(rect.height * dpr),
      };
    };
    return { head: measure('head-box'), tail: measure('tail-box') };
  });

  const restoreKey = `__overflow_mask_${randomUUID()}`;
  await page.evaluate(maskScreenshotFrame, {
    values: [HEAVY_TOKEN],
    key: restoreKey,
    ttlMs: 15_000,
    maxNodes: 10,
  });
  const maskedBuf = await page.screenshot({ fullPage: true });
  await page.evaluate(restoreScreenshotFrame, restoreKey);
  const restoredBuf = await page.screenshot({ fullPage: true });

  const maskedPng = decodePng(maskedBuf);
  const restoredPng = decodePng(restoredBuf);
  const maskedHeadPixels = cropRgb(maskedPng, rects.head);
  const restoredHeadPixels = cropRgb(restoredPng, rects.head);
  const maskedTailPixels = cropRgb(maskedPng, rects.tail);
  const restoredTailPixels = cropRgb(restoredPng, rects.tail);

  assert.ok(
    countNonWhitePixels(maskedHeadPixels) > 20,
    'within-budget head container stays visible with masked bullet pixels',
  );
  assert.notEqual(
    Buffer.compare(maskedHeadPixels, restoredHeadPixels),
    0,
    'within-budget head container pixels change from masked bullets to plaintext after restore',
  );
  assert.equal(
    countNonWhitePixels(maskedTailPixels),
    0,
    'overflowing tail container must render zero visible text pixels (fail-closed)',
  );
  assert.ok(
    countNonWhitePixels(restoredTailPixels) > 50,
    'restored tail container must render visible text pixels after unmasking',
  );

  const restoredDom = await page.evaluate(() => {
    const tail = globalThis.document.getElementById('tail-box');
    const style = globalThis.getComputedStyle(tail);
    return {
      headText: globalThis.document.getElementById('head-box')?.textContent,
      tailText: tail?.textContent,
      visibility: style.visibility,
      opacity: style.opacity,
    };
  });
  assert.equal(restoredDom.headText, HEAVY_TOKEN);
  assert.equal(restoredDom.tailText, HEAVY_TOKEN);
  assert.equal(restoredDom.visibility, 'visible');
  assert.equal(restoredDom.opacity, '1');
});
