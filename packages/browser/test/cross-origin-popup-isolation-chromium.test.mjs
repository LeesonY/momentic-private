// Real Chromium: P28 F4 — cross-origin popup network requests, console/pageerror
// messages, and replay assets must be strictly isolated from the allowed main page's
// snapshots, diagnostics (inspect_network), and recordings.
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { BrowserManager } from '../dist/index.js';

const PNG_1X1_A = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
);
const PNG_1X1_B = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);
const CSS_MAIN = Buffer.from('body { color: #111111; }');
const CSS_CROSS = Buffer.from(
  'body { color: #990000; /* CROSS_CSS_SECRET */ }',
);
const PNG_POPUP_ALLOWED = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);
const PNG_CDN_MAIN = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg==',
  'base64',
);

const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');

async function listen(handler) {
  const sockets = new Set();
  const server = createServer(handler);
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return {
    origin: `http://127.0.0.1:${address.port}`,
    close: async () => {
      server.closeAllConnections?.();
      for (const socket of sockets) socket.destroy();
      sockets.clear();
      server.close();
      await once(server, 'close');
    },
  };
}

function html(res, body, status = 200) {
  res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(`<!doctype html><html>${body}</html>`);
}

function targetFor(snapshot, node) {
  return {
    snapshotId: snapshot.snapshotId,
    pageId: snapshot.pageId,
    nodeId: node.nodeId,
    frameId: node.frameId ?? 'main',
  };
}

function buttonNamed(snapshot, name) {
  const node = snapshot.nodes.find(
    (entry) => entry.role === 'button' && entry.name === name,
  );
  assert.ok(node, `expected button '${name}'`);
  return node;
}

function waitForAll(expectedKeys) {
  const remaining = new Set(expectedKeys);
  const waiters = [];
  return {
    hit(key) {
      remaining.delete(key);
      if (remaining.size === 0) {
        while (waiters.length > 0) waiters.shift()();
      }
    },
    wait(timeoutMs = 10_000) {
      if (remaining.size === 0) return Promise.resolve();
      return new Promise((resolve, reject) => {
        const done = () => {
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(() => {
          const idx = waiters.indexOf(done);
          if (idx !== -1) waiters.splice(idx, 1);
          reject(
            new Error(
              `timed out waiting for server hits: ${[...remaining].join(', ')}`,
            ),
          );
        }, timeoutMs);
        waiters.push(done);
      });
    },
  };
}

function createRecordedSession(manager, allowedOrigins) {
  return manager.createSession({
    projectId: randomUUID(),
    runId: randomUUID(),
    taskId: randomUUID(),
    allowedOrigins,
    mode: 'non_submitting',
    enableRecording: true,
  });
}

async function waitForPage(context, predicate, timeoutMs = 8_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const match = context.pages().find((page) => {
      try {
        return !page.isClosed() && predicate(page);
      } catch {
        return false;
      }
    });
    if (match) return match;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error('timed out waiting for popup page');
}

async function waitUntil(predicate, label, timeoutMs = 8_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`timed out waiting for ${label}`);
}

test('cross-origin popup network, console, pageerror and replay assets stay completely isolated from main page snapshots, diagnostics and recordings', async () => {
  const crossHits = waitForAll([
    '/popup-entry',
    '/assets/CROSS_POPUP_SECRET_IMG.png',
    '/assets/CROSS_POPUP_SECRET_STYLE.css',
    '/api/CROSS_NET_SECRET_PATH',
    '/api/CROSS_XHR_SECRET_PATH',
    '/api/CROSS_FAIL_SECRET_PATH',
    '/api/CROSS_POPUP_DONE',
  ]);
  const mainHits = waitForAll([
    '/assets/main-logo.png',
    '/assets/main-style.css',
    '/api/MAIN_ALLOWED_API',
  ]);

  const hostB = await listen((req, res) => {
    const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    crossHits.hit(pathname);
    if (pathname === '/assets/CROSS_POPUP_SECRET_IMG.png') {
      res.writeHead(200, { 'Content-Type': 'image/png' });
      res.end(PNG_1X1_B);
      return;
    }
    if (pathname === '/assets/CROSS_POPUP_SECRET_STYLE.css') {
      res.writeHead(200, { 'Content-Type': 'text/css; charset=utf-8' });
      res.end(CSS_CROSS);
      return;
    }
    if (pathname === '/api/CROSS_FAIL_SECRET_PATH') {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end('{"error":"CROSS_FAIL_BODY"}');
      return;
    }
    if (pathname.startsWith('/api/')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"secret":"CROSS_API_OK"}');
      return;
    }
    html(
      res,
      `<head>
        <title>CROSS_POPUP_SECRET_TITLE</title>
        <link rel="stylesheet" href="/assets/CROSS_POPUP_SECRET_STYLE.css" />
      </head>
      <body>
        <h1>CROSS_POPUP_SECRET_DOM</h1>
        <img src="/assets/CROSS_POPUP_SECRET_IMG.png" alt="cross-img" />
        <script>
          console.log('CROSS_POPUP_CONSOLE_LOG_SECRET');
          console.error('CROSS_POPUP_CONSOLE_ERR_SECRET');
          setTimeout(() => { throw new Error('CROSS_POPUP_PAGEERROR_SECRET'); }, 0);
          const xhr = new XMLHttpRequest();
          xhr.open('GET', '/api/CROSS_XHR_SECRET_PATH?from=xhr');
          xhr.send();
          Promise.allSettled([
            fetch('/api/CROSS_NET_SECRET_PATH?from=fetch'),
            fetch('/api/CROSS_FAIL_SECRET_PATH'),
          ]).then(() => {
            setTimeout(() => {
              fetch('/api/CROSS_POPUP_DONE').catch(() => {});
            }, 80);
          });
        </script>
      </body>`,
    );
  });

  const hostA = await listen((req, res) => {
    const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    mainHits.hit(pathname);
    if (pathname === '/assets/main-logo.png') {
      res.writeHead(200, { 'Content-Type': 'image/png' });
      res.end(PNG_1X1_A);
      return;
    }
    if (pathname === '/assets/main-style.css') {
      res.writeHead(200, { 'Content-Type': 'text/css; charset=utf-8' });
      res.end(CSS_MAIN);
      return;
    }
    if (pathname === '/api/MAIN_ALLOWED_API') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"ok":true}');
      return;
    }
    html(
      res,
      `<head>
        <title>Main Allowed Page</title>
        <link rel="stylesheet" href="/assets/main-style.css" />
      </head>
      <body>
        <h1>Main Allowed Home</h1>
        <img src="/assets/main-logo.png" alt="main-logo" />
        <button type="button" onclick="window.open('${hostB.origin}/popup-entry?token=CROSS_QUERY_SECRET', '_blank')">
          Open Cross Popup
        </button>
        <script>
          console.log('MAIN_ALLOWED_CONSOLE_MARKER');
          fetch('/api/MAIN_ALLOWED_API').catch(() => {});
        </script>
      </body>`,
    );
  });

  const manager = new BrowserManager();
  let session;
  try {
    session = await createRecordedSession(manager, [hostA.origin]);
    const nav = await session.executeTool({
      name: 'navigate',
      args: { url: `${hostA.origin}/home` },
    });
    assert.equal(nav.status, 'succeeded');
    await mainHits.wait();

    const beforeClick = await session.getSnapshot({ forceFresh: true });
    const click = await session.executeTool({
      name: 'click',
      args: {
        target: targetFor(
          beforeClick,
          buttonNamed(beforeClick, 'Open Cross Popup'),
        ),
      },
    });
    assert.equal(click.status, 'succeeded');

    // Wait until every initial cross-origin asset, fetch, XHR and page load ran,
    // then attach test-side observers after session.tabs/recorder has attached
    // and trigger console/pageerror/fetch deterministically so we prove F4
    // actively filtered delivered Playwright events (not attach timing).
    await crossHits.wait();
    const crossPopup = await waitForPage(session.getContext(), (page) =>
      page.url().startsWith(hostB.origin),
    );
    await crossPopup.waitForLoadState('domcontentloaded').catch(() => {});
    const deliveredCrossConsole = [];
    const deliveredCrossErrors = [];
    crossPopup.on('console', (msg) => deliveredCrossConsole.push(msg.text()));
    crossPopup.on('pageerror', (err) => deliveredCrossErrors.push(err.message));
    await crossPopup.evaluate(async () => {
      console.log('CROSS_POPUP_CONSOLE_LOG_SECRET');
      console.error('CROSS_POPUP_CONSOLE_ERR_SECRET');
      setTimeout(() => {
        throw new Error('CROSS_POPUP_PAGEERROR_SECRET');
      }, 0);
      await fetch('/api/CROSS_NET_SECRET_PATH?from=post-attach').catch(
        () => {},
      );
    });
    await waitUntil(
      () =>
        deliveredCrossConsole.some((t) =>
          t.includes('CROSS_POPUP_CONSOLE_LOG_SECRET'),
        ) &&
        deliveredCrossConsole.some((t) =>
          t.includes('CROSS_POPUP_CONSOLE_ERR_SECRET'),
        ) &&
        deliveredCrossErrors.some((m) =>
          m.includes('CROSS_POPUP_PAGEERROR_SECRET'),
        ),
      'cross-origin popup console and pageerror delivery',
    );
    assert.ok(
      deliveredCrossConsole.some((t) =>
        t.includes('CROSS_POPUP_CONSOLE_LOG_SECRET'),
      ),
      'test observer must confirm Playwright delivered cross-origin console.log',
    );
    assert.ok(
      deliveredCrossConsole.some((t) =>
        t.includes('CROSS_POPUP_CONSOLE_ERR_SECRET'),
      ),
      'test observer must confirm Playwright delivered cross-origin console.error',
    );
    assert.ok(
      deliveredCrossErrors.some((m) =>
        m.includes('CROSS_POPUP_PAGEERROR_SECRET'),
      ),
      'test observer must confirm Playwright delivered cross-origin pageerror',
    );
    await session.getPage().waitForTimeout(100);

    // Multiple observations + inspect_network + fresh snapshot.
    const obs1 = await session.executeTool({ name: 'observe', args: {} });
    assert.equal(obs1.status, 'succeeded');
    const obs2 = await session.executeTool({ name: 'observe', args: {} });
    assert.equal(obs2.status, 'succeeded');
    const crossPopupSummary = (obs2.data.openPages ?? []).find(
      (entry) => !entry.active && entry.displayUrl === hostB.origin,
    );
    assert.ok(
      crossPopupSummary,
      'cross-origin popup must be open and summarized by origin only',
    );
    assert.equal(crossPopupSummary.switchable, false);
    assert.equal(crossPopupSummary.title, '');
    const freshSnap = await session.getSnapshot({ forceFresh: true });

    const inspectNet = await session.executeTool({
      name: 'inspect_network',
      args: { pageId: freshSnap.pageId, limit: 100 },
    });
    assert.equal(inspectNet.status, 'succeeded');

    await session.flushRecording();
    const recording = await session.getRecording();
    assert.ok(recording);

    const diagnosticsBundle = JSON.stringify({
      obs1Net: obs1.data.networkSummary,
      obs1Con: obs1.data.consoleSummary,
      obs2Net: obs2.data.networkSummary,
      obs2Con: obs2.data.consoleSummary,
      freshNet: freshSnap.networkSummary,
      freshCon: freshSnap.consoleSummary,
      inspectNet: inspectNet.data,
      recNet: recording.networkEntries,
      recCon: recording.consoleEntries,
      assetUrls: recording.assets?.urls ?? [],
    });

    for (const forbidden of [
      hostB.origin,
      'popup-entry',
      'CROSS_QUERY_SECRET',
      'CROSS_NET_SECRET_PATH',
      'CROSS_XHR_SECRET_PATH',
      'CROSS_FAIL_SECRET_PATH',
      'CROSS_POPUP_DONE',
      'CROSS_POPUP_SECRET_IMG',
      'CROSS_POPUP_SECRET_STYLE',
      'CROSS_POPUP_CONSOLE_LOG_SECRET',
      'CROSS_POPUP_CONSOLE_ERR_SECRET',
      'CROSS_POPUP_PAGEERROR_SECRET',
    ]) {
      assert.equal(
        diagnosticsBundle.includes(forbidden),
        false,
        `cross-origin popup leaked '${forbidden}' into diagnostics/snapshots/recording`,
      );
    }

    const rrwebSerialized = JSON.stringify(recording.events);
    assert.equal(rrwebSerialized.includes('CROSS_POPUP_SECRET_DOM'), false);
    assert.equal(rrwebSerialized.includes('CROSS_POPUP_SECRET_TITLE'), false);

    // Cross-origin popup image/CSS bytes must never enter replay assets.
    const assetShas = new Set(
      (recording.assets?.files ?? []).map((f) => f.sha256),
    );
    assert.equal(assetShas.has(sha(PNG_1X1_B)), false);
    assert.equal(assetShas.has(sha(CSS_CROSS)), false);

    // Allowed main page telemetry & replay assets must remain intact.
    assert.ok(
      obs2.data.networkSummary.some((e) =>
        e.url.includes('/api/MAIN_ALLOWED_API'),
      ),
      'allowed main page fetch stays in networkSummary',
    );
    assert.ok(
      obs2.data.consoleSummary.some((line) =>
        line.includes('MAIN_ALLOWED_CONSOLE_MARKER'),
      ),
      'allowed main page console stays in consoleSummary',
    );
    assert.ok(
      inspectNet.data.some((e) => e.url.includes('/api/MAIN_ALLOWED_API')),
      'allowed main page fetch stays in inspect_network',
    );
    assert.ok(
      recording.networkEntries.some((e) =>
        e.url.includes('/api/MAIN_ALLOWED_API'),
      ),
      'allowed main page fetch stays in recording.networkEntries',
    );
    assert.ok(
      recording.consoleEntries.some((e) =>
        e.text.includes('MAIN_ALLOWED_CONSOLE_MARKER'),
      ),
      'allowed main page console stays in recording.consoleEntries',
    );
    const assetUrls = (recording.assets?.urls ?? []).map((item) => item.url);
    assert.ok(
      assetUrls.some((url) => url.endsWith('/assets/main-logo.png')),
      'allowed main page image stays in replay assets',
    );
    assert.ok(
      assetUrls.some((url) => url.endsWith('/assets/main-style.css')),
      'allowed main page stylesheet stays in replay assets',
    );
    assert.equal(assetShas.has(sha(PNG_1X1_A)), true);
    assert.equal(assetShas.has(sha(CSS_MAIN)), true);
  } finally {
    await session?.close().catch(() => {});
    await manager.close().catch(() => {});
    await hostA.close();
    await hostB.close();
  }
});

test('allowed same-origin popup telemetry is kept while a 302-to-cross-origin popup is completely isolated', async () => {
  const allowedPopupHits = waitForAll([
    '/allowed-popup',
    '/assets/allowed-popup.png',
    '/api/ALLOWED_POPUP_API',
  ]);
  const cross302Hits = waitForAll([
    '/redirected-secret',
    '/assets/CROSS_302_IMG.png',
    '/api/CROSS_302_NET_SECRET',
    '/api/CROSS_302_DONE',
  ]);

  const hostB = await listen((req, res) => {
    const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    cross302Hits.hit(pathname);
    if (pathname === '/assets/CROSS_302_IMG.png') {
      res.writeHead(200, { 'Content-Type': 'image/png' });
      res.end(PNG_1X1_B);
      return;
    }
    if (pathname.startsWith('/api/')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"ok":true}');
      return;
    }
    html(
      res,
      `<head><title>CROSS_302_TITLE</title></head>
      <body>
        <img src="/assets/CROSS_302_IMG.png" />
        <script>
          console.log('CROSS_302_CONSOLE_SECRET');
          setTimeout(() => { throw new Error('CROSS_302_PAGEERROR_SECRET'); }, 0);
          fetch('/api/CROSS_302_NET_SECRET').finally(() => {
            setTimeout(() => fetch('/api/CROSS_302_DONE').catch(() => {}), 80);
          });
        </script>
      </body>`,
    );
  });

  const hostA = await listen((req, res) => {
    const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    allowedPopupHits.hit(pathname);
    if (pathname === '/redirect-to-b') {
      res.writeHead(302, { Location: `${hostB.origin}/redirected-secret` });
      res.end();
      return;
    }
    if (pathname === '/assets/allowed-popup.png') {
      res.writeHead(200, { 'Content-Type': 'image/png' });
      res.end(PNG_POPUP_ALLOWED);
      return;
    }
    if (pathname === '/api/ALLOWED_POPUP_API') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"ok":true}');
      return;
    }
    if (pathname === '/allowed-popup') {
      html(
        res,
        `<head><title>Allowed Popup</title></head>
        <body>
          <h1>Allowed Popup</h1>
          <img src="/assets/allowed-popup.png" />
          <script>
            console.log('ALLOWED_POPUP_CONSOLE_MARKER');
            fetch('/api/ALLOWED_POPUP_API').catch(() => {});
          </script>
        </body>`,
      );
      return;
    }
    html(
      res,
      `<head><title>Main Page</title></head>
      <body>
        <button type="button" onclick="window.open('/allowed-popup', '_blank')">Open Allowed Popup</button>
        <button type="button" onclick="window.open('/redirect-to-b', '_blank')">Open Redirect Popup</button>
      </body>`,
    );
  });

  const manager = new BrowserManager();
  let session;
  try {
    session = await createRecordedSession(manager, [hostA.origin]);
    const nav = await session.executeTool({
      name: 'navigate',
      args: { url: `${hostA.origin}/` },
    });
    assert.equal(nav.status, 'succeeded');

    let snap = await session.getSnapshot({ forceFresh: true });
    const openAllowed = await session.executeTool({
      name: 'click',
      args: {
        target: targetFor(snap, buttonNamed(snap, 'Open Allowed Popup')),
      },
    });
    assert.equal(openAllowed.status, 'succeeded');
    const allowedPopup = await waitForPage(session.getContext(), (page) =>
      page.url().startsWith(`${hostA.origin}/allowed-popup`),
    );
    await allowedPopup.waitForLoadState('domcontentloaded').catch(() => {});
    // Emit console & fetch after popup registration so recorder.attachToPage is
    // guaranteed installed (Playwright 1.63 can run inline popup scripts earlier).
    const deliveredAllowedConsole = [];
    allowedPopup.on('console', (msg) =>
      deliveredAllowedConsole.push(msg.text()),
    );
    await allowedPopup.evaluate(async () => {
      console.log('ALLOWED_POPUP_CONSOLE_MARKER');
      await fetch('/api/ALLOWED_POPUP_API?from=post-attach').catch(() => {});
    });
    await waitUntil(
      () =>
        deliveredAllowedConsole.some((t) =>
          t.includes('ALLOWED_POPUP_CONSOLE_MARKER'),
        ),
      'allowed popup console delivery',
    );
    await allowedPopupHits.wait();

    snap = await session.getSnapshot({ forceFresh: true });
    const openRedirect = await session.executeTool({
      name: 'click',
      args: {
        target: targetFor(snap, buttonNamed(snap, 'Open Redirect Popup')),
      },
    });
    assert.equal(openRedirect.status, 'succeeded');
    await cross302Hits.wait();
    const cross302Popup = await waitForPage(session.getContext(), (page) =>
      page.url().startsWith(`${hostB.origin}/redirected-secret`),
    );
    await cross302Popup.waitForLoadState('domcontentloaded').catch(() => {});
    const delivered302Console = [];
    const delivered302Errors = [];
    cross302Popup.on('console', (msg) => delivered302Console.push(msg.text()));
    cross302Popup.on('pageerror', (err) =>
      delivered302Errors.push(err.message),
    );
    await cross302Popup.evaluate(async () => {
      console.log('CROSS_302_CONSOLE_SECRET');
      setTimeout(() => {
        throw new Error('CROSS_302_PAGEERROR_SECRET');
      }, 0);
      await fetch('/api/CROSS_302_NET_SECRET?from=post-attach').catch(() => {});
    });
    await waitUntil(
      () =>
        delivered302Console.some((t) =>
          t.includes('CROSS_302_CONSOLE_SECRET'),
        ) &&
        delivered302Errors.some((m) =>
          m.includes('CROSS_302_PAGEERROR_SECRET'),
        ),
      '302 cross-origin popup console and pageerror delivery',
    );
    assert.ok(
      delivered302Console.some((t) => t.includes('CROSS_302_CONSOLE_SECRET')),
      'test observer must confirm Playwright delivered 302 cross-origin console',
    );
    assert.ok(
      delivered302Errors.some((m) => m.includes('CROSS_302_PAGEERROR_SECRET')),
      'test observer must confirm Playwright delivered 302 cross-origin pageerror',
    );
    await session.getPage().waitForTimeout(100);

    const obs = await session.executeTool({ name: 'observe', args: {} });
    assert.equal(obs.status, 'succeeded');
    const inspectNet = await session.executeTool({
      name: 'inspect_network',
      args: { pageId: obs.data.pageId, limit: 100 },
    });
    assert.equal(inspectNet.status, 'succeeded');

    await session.flushRecording();
    const recording = await session.getRecording();
    assert.ok(recording);

    const bundle = JSON.stringify({
      obsNet: obs.data.networkSummary,
      obsCon: obs.data.consoleSummary,
      inspectNet: inspectNet.data,
      recNet: recording.networkEntries,
      recCon: recording.consoleEntries,
      assetUrls: recording.assets?.urls ?? [],
    });

    for (const forbidden of [
      hostB.origin,
      'redirected-secret',
      'CROSS_302_IMG',
      'CROSS_302_NET_SECRET',
      'CROSS_302_DONE',
      'CROSS_302_CONSOLE_SECRET',
      'CROSS_302_PAGEERROR_SECRET',
    ]) {
      assert.equal(
        bundle.includes(forbidden),
        false,
        `302 cross-origin popup leaked '${forbidden}'`,
      );
    }

    assert.ok(
      obs.data.networkSummary.some((e) =>
        e.url.includes('/api/ALLOWED_POPUP_API'),
      ),
      'allowed same-origin popup fetch stays recorded',
    );
    assert.ok(
      obs.data.consoleSummary.some((l) =>
        l.includes('ALLOWED_POPUP_CONSOLE_MARKER'),
      ),
      'allowed same-origin popup console stays recorded',
    );
    assert.ok(
      (recording.assets?.urls ?? []).some((item) =>
        item.url.endsWith('/assets/allowed-popup.png'),
      ),
      'allowed same-origin popup asset stays recorded',
    );
    const assetShas = new Set(
      (recording.assets?.files ?? []).map((f) => f.sha256),
    );
    assert.equal(assetShas.has(sha(PNG_POPUP_ALLOWED)), true);
    assert.equal(assetShas.has(sha(PNG_1X1_B)), false);
  } finally {
    await session?.close().catch(() => {});
    await manager.close().catch(() => {});
    await hostA.close();
    await hostB.close();
  }
});

test('replay assets preserve third-party CDN images loaded by allowed main page while excluding cross-origin iframe assets', async () => {
  const hits = waitForAll([
    '/cdn-allowed-from-main.png',
    '/embed',
    '/iframe-secret.png',
  ]);

  const hostB = await listen((req, res) => {
    const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    hits.hit(pathname);
    if (pathname === '/cdn-allowed-from-main.png') {
      res.writeHead(200, { 'Content-Type': 'image/png' });
      res.end(PNG_CDN_MAIN);
      return;
    }
    if (pathname === '/iframe-secret.png') {
      res.writeHead(200, { 'Content-Type': 'image/png' });
      res.end(PNG_1X1_B);
      return;
    }
    html(
      res,
      `<head><title>Cross Iframe</title></head>
      <body><img src="/iframe-secret.png" alt="iframe-secret" /></body>`,
    );
  });

  const hostA = await listen((_req, res) => {
    html(
      res,
      `<head><title>Main With CDN and Cross Iframe</title></head>
      <body>
        <img src="${hostB.origin}/cdn-allowed-from-main.png" alt="cdn-logo" />
        <iframe src="${hostB.origin}/embed"></iframe>
      </body>`,
    );
  });

  const manager = new BrowserManager();
  let session;
  try {
    session = await createRecordedSession(manager, [hostA.origin]);
    const nav = await session.executeTool({
      name: 'navigate',
      args: { url: `${hostA.origin}/` },
    });
    assert.equal(nav.status, 'succeeded');
    await hits.wait();
    await session.getPage().waitForTimeout(150);

    await session.flushRecording();
    const recording = await session.getRecording();
    assert.ok(recording);

    const urls = (recording.assets?.urls ?? []).map((item) => item.url);
    assert.ok(
      urls.includes(`${hostB.origin}/cdn-allowed-from-main.png`),
      'third-party CDN image loaded directly by allowed main page must be preserved',
    );
    assert.equal(
      urls.some((url) => url.includes('iframe-secret.png')),
      false,
      'cross-origin iframe asset must be excluded from replay assets',
    );
    const shas = new Set((recording.assets?.files ?? []).map((f) => f.sha256));
    assert.equal(shas.has(sha(PNG_CDN_MAIN)), true);
    assert.equal(shas.has(sha(PNG_1X1_B)), false);
  } finally {
    await session?.close().catch(() => {});
    await manager.close().catch(() => {});
    await hostA.close();
    await hostB.close();
  }
});
