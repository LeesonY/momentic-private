// Real Chromium tests for P25 #6:
// - When a page closes or Chromium dies (browser.close() / SIGKILL),
//   session.getSnapshot() throws BROWSER_UNAVAILABLE and captureBrowserSnapshot()
//   rethrows instead of swallowing into an `inaccessible-main` fake snapshot.
// - On a live page, an inaccessible cross-origin child <iframe> still produces
//   `inaccessible-frame-*` while main-frame controls stay intact.
// - After a real crash, BrowserManager.createSession() recovers and fresh
//   getSnapshot() succeeds.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readdir, readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { test } from 'node:test';
import {
  BrowserManager,
  STABLE_REASON_CODES,
  captureBrowserSnapshot,
} from '../dist/index.js';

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

async function readProcessTable() {
  if (process.platform === 'linux') {
    const entries = await readdir('/proc');
    const rows = [];
    for (const entry of entries) {
      if (!/^\d+$/.test(entry)) continue;
      const pid = Number(entry);
      try {
        const stat = await readFile(`/proc/${pid}/stat`, 'utf8');
        const closeParen = stat.lastIndexOf(')');
        if (closeParen < 0) continue;
        const comm = stat.slice(stat.indexOf('(') + 1, closeParen);
        const fields = stat
          .slice(closeParen + 2)
          .trim()
          .split(/\s+/);
        const ppid = Number(fields[1]);
        const cmdlineRaw = await readFile(`/proc/${pid}/cmdline`, 'utf8').catch(
          () => '',
        );
        const argv0 = cmdlineRaw.split('\0').filter(Boolean)[0] ?? '';
        rows.push({ pid, ppid, label: `${comm} ${argv0}` });
      } catch {
        // Short-lived process exited between readdir and readFile.
      }
    }
    return rows;
  }
  const output = execFileSync('ps', ['-eo', 'pid=,ppid=,comm='], {
    encoding: 'utf8',
  });
  const rows = [];
  for (const line of output.split('\n')) {
    const match = line.trim().match(/^(\d+)\s+(\d+)\s+(.+)$/);
    if (!match) continue;
    rows.push({
      pid: Number(match[1]),
      ppid: Number(match[2]),
      label: match[3],
    });
  }
  return rows;
}

async function findDescendantChromiumRootPids() {
  const rows = await readProcessTable();
  const childrenByPpid = new Map();
  for (const row of rows) {
    const list = childrenByPpid.get(row.ppid) ?? [];
    list.push(row);
    childrenByPpid.set(row.ppid, list);
  }
  const descendants = [];
  const queue = [process.pid];
  const seen = new Set([process.pid]);
  while (queue.length > 0) {
    const current = queue.shift();
    for (const child of childrenByPpid.get(current) ?? []) {
      if (seen.has(child.pid)) continue;
      seen.add(child.pid);
      descendants.push(child);
      queue.push(child.pid);
    }
  }
  const chromeRows = descendants.filter((row) => /chrom/i.test(row.label));
  const chromePids = new Set(chromeRows.map((row) => row.pid));
  return chromeRows
    .filter((row) => !chromePids.has(row.ppid))
    .map((row) => row.pid);
}

async function waitForDisconnected(browser, timeoutMs = 5000) {
  if (!browser.isConnected()) return;
  await Promise.race([
    once(browser, 'disconnected'),
    new Promise((resolve) => setTimeout(resolve, timeoutMs)),
  ]);
  assert.equal(browser.isConnected(), false, 'expected browser to disconnect');
}

function createTestSession(manager, allowedOrigins) {
  return manager.createSession({
    projectId: randomUUID(),
    runId: randomUUID(),
    taskId: randomUUID(),
    allowedOrigins,
    mode: 'read_only',
  });
}

test('Chromium P25 #6: live cross-origin child iframe stays inaccessible-frame-* while closed page and dead browser throw BROWSER_UNAVAILABLE instead of inaccessible-main', async (t) => {
  const foreignHost = await listen((_req, res) => {
    res
      .writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
      .end('<!doctype html><html><body><button>Foreign</button></body></html>');
  });
  t.after(() => foreignHost.close());

  const mainHost = await listen((req, res) => {
    const url = req.url?.split('?')[0];
    if (url === '/login') {
      res
        .writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
        .end(
          `<!doctype html><html lang="zh-CN"><body>` +
            `<button type="button" data-testid="sign-in-btn">登录系统</button>` +
            `<iframe name="xframe" src="${foreignHost.origin}/" width="200" height="80"></iframe>` +
            `</body></html>`,
        );
      return;
    }
    res.writeHead(404).end();
  });
  t.after(() => mainHost.close());

  const manager = new BrowserManager();
  t.after(() => manager.close());

  // 1. Live page with cross-origin child iframe: main frame succeeds and child
  //    iframe keeps its inaccessible-frame-* node.
  const liveSession = await createTestSession(manager, [mainHost.origin]);
  t.after(() => liveSession.close().catch(() => {}));
  await liveSession
    .getPage()
    .goto(`${mainHost.origin}/login`, { waitUntil: 'load' });
  const liveSnap = await liveSession.getSnapshot({ forceFresh: true });
  assert.equal(
    liveSnap.nodes.some((n) => n.nodeId === 'testid_sign-in-btn'),
    true,
    'live main frame button captured',
  );
  assert.equal(
    liveSnap.nodes.some((n) => n.nodeId === 'inaccessible-main'),
    false,
  );
  assert.equal(
    liveSnap.nodes.some((n) => n.nodeId.startsWith('inaccessible-frame-')),
    true,
    'cross-origin child iframe fallback preserved on live page',
  );

  // 2. Closing the sole page causes getSnapshot() -> BROWSER_UNAVAILABLE and
  //    captureBrowserSnapshot() to reject (never returning inaccessible-main).
  const closedPage = liveSession.getPage();
  await closedPage.close();
  await assert.rejects(
    () => liveSession.getSnapshot({ forceFresh: true }),
    (err) => err?.code === STABLE_REASON_CODES.BROWSER_UNAVAILABLE,
  );
  await assert.rejects(
    () => liveSession.getSnapshot(),
    (err) => err?.code === STABLE_REASON_CODES.BROWSER_UNAVAILABLE,
  );
  await assert.rejects(() =>
    captureBrowserSnapshot(closedPage, { pageId: randomUUID() }),
  );
  await liveSession.close().catch(() => {});

  // 3. browser.close() disconnects Chromium -> getSnapshot() throws BROWSER_UNAVAILABLE
  //    and captureBrowserSnapshot() rejects.
  const closeSession = await createTestSession(manager, [mainHost.origin]);
  await closeSession
    .getPage()
    .goto(`${mainHost.origin}/login`, { waitUntil: 'load' });
  await closeSession.getSnapshot({ forceFresh: true });
  const closeBrowser = closeSession.getContext().browser();
  const closePage = closeSession.getPage();
  await closeBrowser.close();
  await waitForDisconnected(closeBrowser);

  await assert.rejects(
    () => closeSession.getSnapshot({ forceFresh: true }),
    (err) => err?.code === STABLE_REASON_CODES.BROWSER_UNAVAILABLE,
  );
  await assert.rejects(
    () => closeSession.getSnapshot(),
    (err) => err?.code === STABLE_REASON_CODES.BROWSER_UNAVAILABLE,
  );
  await assert.rejects(() =>
    captureBrowserSnapshot(closePage, { pageId: randomUUID() }),
  );

  // 4. Real SIGKILL crashes Chromium -> getSnapshot() throws BROWSER_UNAVAILABLE,
  //    captureBrowserSnapshot() rejects, and a subsequent createSession() heals.
  const killSession = await createTestSession(manager, [mainHost.origin]);
  await killSession
    .getPage()
    .goto(`${mainHost.origin}/login`, { waitUntil: 'load' });
  await killSession.getSnapshot({ forceFresh: true });
  const killBrowser = killSession.getContext().browser();
  const killPage = killSession.getPage();
  const rootPids = await findDescendantChromiumRootPids();
  assert.ok(rootPids.length > 0, 'expected Chromium root PID to SIGKILL');
  for (const pid of rootPids) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // Ignore already exited PID.
    }
  }
  await waitForDisconnected(killBrowser);

  await assert.rejects(
    () => killSession.getSnapshot({ forceFresh: true }),
    (err) => err?.code === STABLE_REASON_CODES.BROWSER_UNAVAILABLE,
  );
  await assert.rejects(() =>
    captureBrowserSnapshot(killPage, { pageId: randomUUID() }),
  );

  const recoveredSession = await createTestSession(manager, [mainHost.origin]);
  t.after(() => recoveredSession.close().catch(() => {}));
  await recoveredSession
    .getPage()
    .goto(`${mainHost.origin}/login`, { waitUntil: 'load' });
  const recoveredSnap = await recoveredSession.getSnapshot({
    forceFresh: true,
  });
  assert.equal(
    recoveredSnap.nodes.some((n) => n.nodeId === 'testid_sign-in-btn'),
    true,
    'fresh session after SIGKILL captures real main frame cleanly',
  );
});
