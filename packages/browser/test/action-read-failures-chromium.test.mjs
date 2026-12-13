// Real Chromium: failed read evidence is scoped to requests initiated during
// the targeted page's action; idle polling and other tabs do not leak through.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { test } from 'node:test';
import { BrowserManager } from '../dist/index.js';

async function listen() {
  const server = createServer((req, res) => {
    if (req.url?.startsWith('/api/poll')) {
      setTimeout(() => {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end('{"error":"expired"}');
      }, 350);
      return;
    }
    if (req.url?.startsWith('/api/')) {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end('{"error":"expired"}');
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><button id="query">查询</button>
      <script>
        let pollTimer;
        setTimeout(() => { pollTimer = setInterval(() => fetch('/api/poll?_ts=' + Date.now()).catch(() => {}), 250); }, 100);
        document.querySelector('#query').addEventListener('click', () => {
          clearInterval(pollTimer);
          fetch('/api/list?access_token=READ_FAILURE_SECRET').catch(() => {});
        });
      </script>`);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return {
    server,
    origin: `http://127.0.0.1:${address.port}`,
  };
}

function target(snapshot, node) {
  return {
    snapshotId: snapshot.snapshotId,
    pageId: snapshot.pageId,
    nodeId: node.nodeId,
    frameId: node.frameId ?? 'main',
  };
}

async function createSession(manager, origin) {
  return manager.createSession({
    projectId: randomUUID(),
    runId: randomUUID(),
    taskId: randomUUID(),
    allowedOrigins: [origin],
    mode: 'non_submitting',
  });
}

test('action reads include failed requests but not repeated idle polls or URL secrets', async () => {
  const { server, origin } = await listen();
  const manager = new BrowserManager();
  let session;
  try {
    session = await createSession(manager, origin);
    const nav = await session.executeTool({
      name: 'navigate',
      args: { url: `${origin}/list` },
    });
    assert.equal(nav.status, 'succeeded');
    const activePageId = session.activePageId;
    const activePage = session.getPageById(activePageId);
    assert.ok(activePage);
    // Several polls on a steady cadence before the action, even on a busy host.
    await new Promise((resolve) => setTimeout(resolve, 1300));
    assert.ok(
      session.recorder
        .getRawNetworkForPages([activePage])
        .some(
          (entry) =>
            entry.idlePolling === true &&
            new URL(entry.url).pathname === '/api/poll',
        ),
      'repeated polling requests were marked by their actual request instances',
    );
    const since = Date.now();
    const button = nav.data.nodes.find(
      (node) => node.role === 'button' && node.name === '查询',
    );
    assert.ok(button);
    const clicked = await session.executeTool({
      name: 'click',
      args: { target: target(nav.data, button) },
    });
    assert.equal(clicked.status, 'succeeded');
    const failures = session.getActionReadFailures(since, Date.now(), [
      activePageId,
    ]);
    assert.ok(
      failures.items.some(
        (failure) =>
          failure.method === 'GET' &&
          failure.path === '/api/list' &&
          failure.status === 401,
      ),
      JSON.stringify(failures),
    );
    assert.ok(
      failures.items.every((failure) => !failure.path.includes('/api/poll')),
      JSON.stringify(failures),
    );
    assert.doesNotMatch(
      JSON.stringify(failures),
      /READ_FAILURE_SECRET|access_token=/u,
    );
  } finally {
    await session?.close();
    await manager.close();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('action read failures exclude unrelated background tabs', async () => {
  const { server, origin } = await listen();
  const manager = new BrowserManager();
  let session;
  try {
    session = await createSession(manager, origin);
    const nav = await session.executeTool({
      name: 'navigate',
      args: { url: `${origin}/list` },
    });
    assert.equal(nav.status, 'succeeded');
    const activePageId = session.activePageId;
    const activePage = session.getPageById(activePageId);
    assert.ok(activePage);
    const otherPage = await activePage.context().newPage();
    await otherPage.goto(`${origin}/background`);
    const since = Date.now();
    await otherPage.evaluate(() => fetch('/api/background').catch(() => {}));
    await activePage.evaluate(() => fetch('/api/active').catch(() => {}));
    await new Promise((resolve) => setTimeout(resolve, 80));
    const failures = session.getActionReadFailures(since, Date.now(), [
      activePageId,
    ]);
    assert.ok(failures.items.some((item) => item.path === '/api/active'));
    assert.ok(failures.items.every((item) => item.path !== '/api/background'));
  } finally {
    await session?.close();
    await manager.close();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});
