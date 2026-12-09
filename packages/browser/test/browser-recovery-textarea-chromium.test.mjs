// Real Chromium: P22 BrowserManager crash self-healing (SIGKILL and browser.close),
// observe/capture returning BROWSER_UNAVAILABLE on browser disconnect or all-pages-closed
// while preserving TARGET_NOT_FOUND for closed secondary tabs, and native <textarea>
// resolution without data-testid (label, placeholder, name, and bare).
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readdir, readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { chromium } from 'playwright';
import { BrowserManager, STABLE_REASON_CODES } from '../dist/index.js';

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

function createTestSession(manager, allowedOrigins, extra = {}) {
  return manager.createSession({
    projectId: randomUUID(),
    runId: randomUUID(),
    taskId: randomUUID(),
    allowedOrigins,
    mode: 'approved_workflows',
    writeScope: allowedOrigins,
    ...extra,
  });
}

function target(snapshot, node) {
  return {
    snapshotId: snapshot.snapshotId,
    pageId: snapshot.pageId,
    nodeId: node.nodeId,
    frameId: node.frameId ?? 'main',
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
  const rowByPid = new Map();
  for (const row of rows) {
    rowByPid.set(row.pid, row);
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
  const rootPids = chromeRows
    .filter((row) => !chromePids.has(row.ppid))
    .map((row) => row.pid);
  return { rootPids, allPids: chromeRows.map((row) => row.pid) };
}

async function waitForDisconnected(browser, timeoutMs = 10000) {
  if (!browser.isConnected()) return;
  await Promise.race([
    once(browser, 'disconnected'),
    new Promise((_, reject) =>
      setTimeout(
        () => reject(new Error('Timed out waiting for browser disconnect')),
        timeoutMs,
      ),
    ),
  ]);
}

async function performFormLogin(session, origin) {
  const nav = await session.executeTool({
    name: 'navigate',
    args: { url: `${origin}/login` },
  });
  assert.equal(nav.status, 'succeeded', 'navigate to /login should succeed');
  const snap1 = nav.data;
  const userNode = snap1.nodes.find(
    (n) => n.role === 'text' && n.name === '账号',
  );
  assert.ok(userNode, 'expected username input');
  const typeUser = await session.executeTool({
    name: 'type_text',
    args: { target: target(snap1, userNode), text: 'alice' },
  });
  assert.equal(typeUser.status, 'succeeded');

  const snap2 = typeUser.data;
  const passNode = snap2.nodes.find((n) => n.role === 'password');
  assert.ok(passNode, 'expected password input');
  const typePass = await session.executeTool({
    name: 'type_text',
    args: { target: target(snap2, passNode), text: 'p22-secret-pass' },
  });
  assert.equal(typePass.status, 'succeeded');

  const snap3 = typePass.data;
  const submitBtn = snap3.nodes.find(
    (n) =>
      (n.role === 'button' || n.role === 'submit') && n.name.includes('登录'),
  );
  assert.ok(submitBtn, 'expected login submit button');
  const submitted = await session.executeTool({
    name: 'click',
    args: { target: target(snap3, submitBtn) },
  });
  assert.equal(submitted.status, 'succeeded');
  assert.ok(
    submitted.data.displayUrl.endsWith('/dashboard'),
    `expected redirect to /dashboard, got ${submitted.data.displayUrl}`,
  );
  assert.equal(submitted.data.title, 'Dashboard');
  assert.equal(submitted.data.responseStatus, 200);
}

function createLocalAppHandler() {
  return (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (url.pathname === '/login' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><head><title>Login</title></head><body>
        <main>
          <h1>Sign In</h1>
          <form method="POST" action="/login">
            <label for="u">账号</label>
            <input id="u" name="username" type="text" autocomplete="username">
            <label for="p">密码</label>
            <input id="p" name="password" type="password" autocomplete="current-password">
            <button type="submit">登录</button>
          </form>
        </main>
      </body></html>`);
      return;
    }
    if (url.pathname === '/login' && req.method === 'POST') {
      let body = '';
      req.on('data', (chunk) => {
        body += chunk;
      });
      req.on('end', () => {
        const params = new URLSearchParams(body);
        if (
          params.get('username') === 'alice' &&
          params.get('password') === 'p22-secret-pass'
        ) {
          res.writeHead(302, {
            'Set-Cookie': 'sid=p22-auth-ok; Path=/; HttpOnly',
            Location: '/dashboard',
          });
          res.end();
          return;
        }
        res.writeHead(401, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end('<!doctype html><html><body>Invalid credentials</body></html>');
      });
      return;
    }
    if (url.pathname === '/dashboard') {
      const cookie = req.headers.cookie || '';
      if (!cookie.includes('sid=p22-auth-ok')) {
        res.writeHead(401, { 'Content-Type': 'text/plain' });
        res.end('unauthorized');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><head><title>Dashboard</title></head><body>
        <main><h1>Welcome alice</h1><p id="status">authenticated</p></main>
      </body></html>`);
      return;
    }
    if (url.pathname === '/tabs') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><head><title>Tabs Host</title></head><body>
        <main>
          <h1>Tabs Host</h1>
          <a href="/tab-child" target="_blank">Open Child</a>
        </main>
      </body></html>`);
      return;
    }
    if (url.pathname === '/tab-child') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><head><title>Tab Child</title></head><body>
        <main><h1>Child Tab</h1></main>
      </body></html>`);
      return;
    }
    if (url.pathname === '/textareas') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><head><title>Native Textareas</title></head><body>
        <main>
          <h1>Agent Config</h1>
          <form>
            <div>
              <label for="ta-label">详细说明</label>
              <textarea id="ta-label"></textarea>
            </div>
            <div>
              <textarea placeholder="用于安全运营智能体场景的配置说明"></textarea>
            </div>
            <div>
              <textarea name="agent_config_notes"></textarea>
            </div>
            <div id="bare-wrap-1">
              <textarea></textarea>
            </div>
            <div id="bare-wrap-2">
              <textarea></textarea>
            </div>
            <div>
              <textarea placeholder="只读说明" readonly>不可编辑</textarea>
            </div>
          </form>
        </main>
      </body></html>`);
      return;
    }
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('not found');
  };
}

test('BrowserManager self-heals after both browser.close() and real SIGKILL, allowing the next task to complete form login', async () => {
  const host = await listen(createLocalAppHandler());
  const manager = new BrowserManager();
  try {
    // 1. Initial healthy session works and reports connected health.
    const s1 = await createTestSession(manager, [host.origin]);
    assert.equal(manager.isBrowserConnected(), true);
    assert.equal(manager.getBrowserHealth().status, 'connected');
    await performFormLogin(s1, host.origin);

    // 2. Simulate crash via browser.close() while session is open.
    const browser1 = s1.getContext().browser();
    assert.ok(browser1, 'expected Playwright Browser instance');
    await browser1.close();
    await waitForDisconnected(browser1);
    assert.equal(manager.isBrowserConnected(), false);
    assert.ok(manager.getBrowserHealth().lastDisconnectedAt);

    // Next task automatically relaunches Chromium and completes form login.
    const s2 = await createTestSession(manager, [host.origin]);
    const browser2 = s2.getContext().browser();
    assert.ok(browser2 && browser2 !== browser1);
    assert.equal(manager.isBrowserConnected(), true);
    assert.equal(manager.getBrowserHealth().status, 'connected');
    assert.equal(manager.getBrowserHealth().lastDisconnectedAt, null);
    await performFormLogin(s2, host.origin);

    // 3. Simulate real Chromium crash via SIGKILL on the child browser process.
    const { rootPids } = await findDescendantChromiumRootPids();
    assert.ok(
      rootPids.length > 0,
      'expected at least one descendant Chromium process to SIGKILL',
    );
    for (const pid of rootPids) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // Ignore if already exited.
      }
    }
    await waitForDisconnected(browser2);
    assert.equal(manager.isBrowserConnected(), false);
    assert.ok(manager.getBrowserHealth().lastDisconnectedAt);

    // Concurrent tasks after SIGKILL all recover cleanly on a single fresh Chromium and complete login.
    const [s3, s4] = await Promise.all([
      createTestSession(manager, [host.origin]),
      createTestSession(manager, [host.origin]),
    ]);
    const browser3 = s3.getContext().browser();
    assert.ok(browser3 && browser3 !== browser2);
    assert.equal(
      s4.getContext().browser(),
      browser3,
      'concurrent recovery shares one relaunched Chromium process',
    );
    assert.equal(manager.isBrowserConnected(), true);
    await performFormLogin(s3, host.origin);
    await performFormLogin(s4, host.origin);
    await s3.close();
    await s4.close();
  } finally {
    await manager.close();
    await host.close();
  }
});

test('observe and capture return BROWSER_UNAVAILABLE after browser.close(), SIGKILL, or closing all pages, while closed secondary tab stays TARGET_NOT_FOUND', async () => {
  const host = await listen(createLocalAppHandler());
  const manager = new BrowserManager();
  try {
    // Part A: Closing secondary tab while active tab is live keeps TARGET_NOT_FOUND;
    // then closing the last remaining page switches observe and capture to BROWSER_UNAVAILABLE.
    const sTabs = await createTestSession(manager, [host.origin]);
    const nav = await sTabs.executeTool({
      name: 'navigate',
      args: { url: `${host.origin}/tabs` },
    });
    assert.equal(nav.status, 'succeeded');
    const mainTabId = nav.data.pageId;
    const openLink = nav.data.nodes.find((n) => n.role === 'link');
    assert.ok(openLink, 'expected Open Child link');
    const afterOpen = await sTabs.executeTool({
      name: 'click',
      args: { target: target(nav.data, openLink) },
    });
    assert.equal(afterOpen.status, 'succeeded');
    assert.equal(afterOpen.data.openPages?.length, 2);
    const childTabId = afterOpen.data.openPages.find(
      (p) => p.pageId !== mainTabId,
    ).pageId;

    // Close only the child tab: active tab is still live -> TARGET_NOT_FOUND.
    const childPage = sTabs
      .getContext()
      .pages()
      .find((p) => p.url().includes('/tab-child'));
    assert.ok(childPage, 'expected child Playwright page');
    await childPage.close();

    const obsClosedChild = await sTabs.executeTool({
      name: 'observe',
      args: { pageId: childTabId },
    });
    assert.equal(obsClosedChild.status, 'failed');
    assert.equal(
      obsClosedChild.reasonCode,
      STABLE_REASON_CODES.TARGET_NOT_FOUND,
    );

    const capClosedChild = await sTabs.executeTool({
      name: 'capture',
      args: { pageId: childTabId, reason: 'closed child tab' },
    });
    assert.equal(capClosedChild.status, 'failed');
    assert.equal(
      capClosedChild.reasonCode,
      STABLE_REASON_CODES.TARGET_NOT_FOUND,
    );

    // Now close the last remaining page in the session (all pages closed).
    await sTabs.getPage().close();

    const obsNoPages = await sTabs.executeTool({ name: 'observe', args: {} });
    assert.equal(obsNoPages.status, 'failed');
    assert.equal(
      obsNoPages.reasonCode,
      STABLE_REASON_CODES.BROWSER_UNAVAILABLE,
    );

    const obsNoPagesWithId = await sTabs.executeTool({
      name: 'observe',
      args: { pageId: mainTabId },
    });
    assert.equal(obsNoPagesWithId.status, 'failed');
    assert.equal(
      obsNoPagesWithId.reasonCode,
      STABLE_REASON_CODES.BROWSER_UNAVAILABLE,
    );

    const capNoPages = await sTabs.executeTool({
      name: 'capture',
      args: { pageId: mainTabId, reason: 'all pages closed' },
    });
    assert.equal(capNoPages.status, 'failed');
    assert.equal(
      capNoPages.reasonCode,
      STABLE_REASON_CODES.BROWSER_UNAVAILABLE,
    );
    await sTabs.close();

    // Part B: browser.close() disconnects browser -> observe & capture return BROWSER_UNAVAILABLE.
    const sClose = await createTestSession(manager, [host.origin]);
    const navClose = await sClose.executeTool({
      name: 'navigate',
      args: { url: `${host.origin}/tabs` },
    });
    assert.equal(navClose.status, 'succeeded');
    const closePageId = navClose.data.pageId;
    const browserToClose = sClose.getContext().browser();
    await browserToClose.close();
    await waitForDisconnected(browserToClose);

    const obsAfterClose = await sClose.executeTool({
      name: 'observe',
      args: {},
    });
    assert.equal(obsAfterClose.status, 'failed');
    assert.equal(
      obsAfterClose.reasonCode,
      STABLE_REASON_CODES.BROWSER_UNAVAILABLE,
    );

    const capAfterClose = await sClose.executeTool({
      name: 'capture',
      args: { pageId: closePageId, reason: 'after browser.close' },
    });
    assert.equal(capAfterClose.status, 'failed');
    assert.equal(
      capAfterClose.reasonCode,
      STABLE_REASON_CODES.BROWSER_UNAVAILABLE,
    );

    // Part C: real SIGKILL kills Chromium -> observe & capture return BROWSER_UNAVAILABLE.
    const sKill = await createTestSession(manager, [host.origin]);
    const navKill = await sKill.executeTool({
      name: 'navigate',
      args: { url: `${host.origin}/tabs` },
    });
    assert.equal(navKill.status, 'succeeded');
    const killPageId = navKill.data.pageId;
    const browserToKill = sKill.getContext().browser();
    const { rootPids } = await findDescendantChromiumRootPids();
    assert.ok(rootPids.length > 0, 'expected Chromium PID to SIGKILL');
    for (const pid of rootPids) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // Ignore if already gone.
      }
    }
    await waitForDisconnected(browserToKill);

    const obsAfterKill = await sKill.executeTool({ name: 'observe', args: {} });
    assert.equal(obsAfterKill.status, 'failed');
    assert.equal(
      obsAfterKill.reasonCode,
      STABLE_REASON_CODES.BROWSER_UNAVAILABLE,
    );

    const capAfterKill = await sKill.executeTool({
      name: 'capture',
      args: { pageId: killPageId, reason: 'after SIGKILL' },
    });
    assert.equal(capAfterKill.status, 'failed');
    assert.equal(
      capAfterKill.reasonCode,
      STABLE_REASON_CODES.BROWSER_UNAVAILABLE,
    );
  } finally {
    await manager.close();
    await host.close();
  }
});

test('native <textarea> elements without data-testid resolve and accept type_text by label, placeholder, name, and bare tag', async () => {
  const host = await listen(createLocalAppHandler());
  const manager = new BrowserManager();
  try {
    const session = await createTestSession(manager, [host.origin]);
    try {
      const nav = await session.executeTool({
        name: 'navigate',
        args: { url: `${host.origin}/textareas` },
      });
      assert.equal(nav.status, 'succeeded');

      let snap = nav.data;
      const textareas = snap.nodes.filter((n) => n.role === 'textarea');
      assert.equal(textareas.length, 6, 'expected 6 native textarea nodes');

      // 1. By <label>
      const byLabel = snap.nodes.find(
        (n) => n.role === 'textarea' && n.name === '详细说明',
      );
      assert.ok(byLabel, 'expected label-named textarea in snapshot');
      const r1 = await session.executeTool({
        name: 'type_text',
        args: { target: target(snap, byLabel), text: 'label-value-1' },
      });
      assert.equal(r1.status, 'succeeded', 'type_text on labeled textarea');
      snap = r1.data;
      assert.equal(
        snap.nodes.find((n) => n.nodeId === byLabel.nodeId)?.value,
        'label-value-1',
      );

      // 2. By placeholder (exact P21 #6 114 scenario)
      const byPlaceholder = snap.nodes.find(
        (n) =>
          n.role === 'textarea' &&
          n.name === '用于安全运营智能体场景的配置说明',
      );
      assert.ok(
        byPlaceholder,
        'expected placeholder-named textarea in snapshot',
      );
      const r2 = await session.executeTool({
        name: 'type_text',
        args: {
          target: target(snap, byPlaceholder),
          text: 'placeholder-value-2',
        },
      });
      assert.equal(
        r2.status,
        'succeeded',
        'type_text on placeholder-only textarea',
      );
      snap = r2.data;
      assert.equal(
        snap.nodes.find((n) => n.nodeId === byPlaceholder.nodeId)?.value,
        'placeholder-value-2',
      );

      // 3. By name attribute
      const byName = snap.nodes.find(
        (n) => n.role === 'textarea' && n.name === 'agent_config_notes',
      );
      assert.ok(byName, 'expected name-attribute textarea in snapshot');
      const r3 = await session.executeTool({
        name: 'type_text',
        args: { target: target(snap, byName), text: 'name-value-3' },
      });
      assert.equal(r3.status, 'succeeded', 'type_text on name-only textarea');
      snap = r3.data;
      assert.equal(
        snap.nodes.find((n) => n.nodeId === byName.nodeId)?.value,
        'name-value-3',
      );

      // 4. Bare <textarea> #1 and #2 (no label/placeholder/name/id/aria-label/data-testid)
      const bareNodes = snap.nodes.filter(
        (n) => n.role === 'textarea' && /^textarea_\d+$/.test(n.name),
      );
      assert.equal(bareNodes.length, 2, 'expected 2 bare textarea nodes');

      const r4 = await session.executeTool({
        name: 'type_text',
        args: { target: target(snap, bareNodes[0]), text: 'bare-first-4' },
      });
      assert.equal(r4.status, 'succeeded', 'type_text on first bare textarea');
      snap = r4.data;

      const bareSecond = snap.nodes.find(
        (n) => n.nodeId === bareNodes[1].nodeId,
      );
      assert.ok(bareSecond, 'expected second bare textarea in fresh snapshot');
      const r5 = await session.executeTool({
        name: 'type_text',
        args: { target: target(snap, bareSecond), text: 'bare-second-5' },
      });
      assert.equal(r5.status, 'succeeded', 'type_text on second bare textarea');
      snap = r5.data;

      // 5. Read-only textarea still rejects cleanly with TARGET_DISABLED.
      const readOnlyTa = snap.nodes.find(
        (n) => n.role === 'textarea' && n.name === '只读说明',
      );
      assert.ok(readOnlyTa, 'expected readonly textarea');
      const rReadOnly = await session.executeTool({
        name: 'type_text',
        args: { target: target(snap, readOnlyTa), text: 'should-fail' },
      });
      assert.equal(rReadOnly.status, 'failed');
      assert.equal(rReadOnly.reasonCode, STABLE_REASON_CODES.TARGET_DISABLED);

      // 6. Verify actual DOM values in the real Chromium page match every typed value.
      const domValues = await session
        .getPage()
        .locator('textarea')
        .evaluateAll((els) => els.map((el) => el.value));
      assert.deepEqual(domValues, [
        'label-value-1',
        'placeholder-value-2',
        'name-value-3',
        'bare-first-4',
        'bare-second-5',
        '不可编辑',
      ]);
    } finally {
      await session.close();
    }
  } finally {
    await manager.close();
    await host.close();
  }
});

test('review: SIGKILL with several open sessions fails them cleanly, many concurrent new sessions share one relaunch, and a crash-looping launcher stays bounded', async () => {
  const host = await listen(createLocalAppHandler());
  // A closed port inside the approved origins: the target refuses the
  // connection while Chromium itself is fine.
  const gone = await listen((_req, res) => res.end('gone'));
  const refusedOrigin = gone.origin;
  await gone.close();
  let launches = 0;
  let failLaunch = false;
  const manager = new BrowserManager({
    launchBrowser: async () => {
      launches++;
      if (failLaunch) throw new Error('Chromium failed to start');
      return chromium.launch({ headless: true, chromiumSandbox: true });
    },
  });
  const origins = [host.origin, refusedOrigin];
  const sessions = [];
  try {
    const old = await Promise.all(
      Array.from({ length: 5 }, () => createTestSession(manager, origins)),
    );
    sessions.push(...old);
    assert.equal(launches, 1, 'five concurrent sessions share one Chromium');
    const snapshots = [];
    for (const session of old) {
      const nav = await session.executeTool({
        name: 'navigate',
        args: { url: `${host.origin}/login` },
      });
      assert.equal(nav.status, 'succeeded');
      snapshots.push(nav.data);
    }

    // The executor's catch-all code for a refused navigation is
    // BROWSER_UNAVAILABLE although the browser and its page are alive: the
    // worker must read liveness from the session, not from the code alone.
    const refused = await old[0].executeTool({
      name: 'navigate',
      args: { url: `${refusedOrigin}/` },
    });
    assert.equal(refused.status, 'failed');
    assert.equal(refused.reasonCode, STABLE_REASON_CODES.BROWSER_UNAVAILABLE);
    assert.equal(old[0].getContext().browser().isConnected(), true);
    assert.ok(
      old[0]
        .getContext()
        .pages()
        .some((page) => !page.isClosed()),
    );
    assert.equal(manager.isBrowserConnected(), true);

    const browser1 = old[1].getContext().browser();
    const { rootPids } = await findDescendantChromiumRootPids();
    assert.equal(rootPids.length, 1, 'one shared Chromium process tree');
    process.kill(rootPids[0], 'SIGKILL');

    // At once: eight new tasks hit the dead browser while four in-flight
    // sessions keep acting on it.
    const started = Date.now();
    const [fresh, observed] = await Promise.all([
      Promise.all(
        Array.from({ length: 8 }, () =>
          createTestSession(manager, [host.origin]),
        ),
      ),
      Promise.all(
        old
          .slice(1)
          .map((session) => session.executeTool({ name: 'observe', args: {} })),
      ),
    ]);
    sessions.push(...fresh);
    assert.ok(Date.now() - started < 30000, 'no hang on the dead browser');
    assert.equal(launches, 2, 'exactly one relaunch for eight callers');
    const browser2 = fresh[0].getContext().browser();
    assert.ok(browser2 && browser2 !== browser1);
    assert.ok(fresh.every((s) => s.getContext().browser() === browser2));
    for (const result of observed) {
      assert.equal(result.status, 'failed');
      assert.equal(result.reasonCode, STABLE_REASON_CODES.BROWSER_UNAVAILABLE);
    }
    await waitForDisconnected(browser1);
    const node = snapshots[2].nodes.find((n) => n.role === 'password');
    assert.ok(node);
    const typed = await old[2].executeTool({
      name: 'type_text',
      args: { target: target(snapshots[2], node), text: 'x' },
    });
    // Target-based tools on the dead browser still answer TARGET_NOT_FOUND
    // (P22 only reclassified observe/capture); the worker's recovery
    // observation then gets BROWSER_UNAVAILABLE and its liveness check ends
    // the task.
    assert.equal(typed.status, 'failed');
    assert.ok(
      [
        STABLE_REASON_CODES.TARGET_NOT_FOUND,
        STABLE_REASON_CODES.BROWSER_UNAVAILABLE,
      ].includes(typed.reasonCode),
      typed.reasonCode,
    );
    const recovery = await old[2].executeTool({ name: 'observe', args: {} });
    assert.equal(recovery.reasonCode, STABLE_REASON_CODES.BROWSER_UNAVAILABLE);
    assert.equal(old[2].getContext().browser().isConnected(), false);
    await Promise.all(old.map((session) => session.close()));

    for (const session of fresh.slice(0, 3)) {
      const nav = await session.executeTool({
        name: 'navigate',
        args: { url: `${host.origin}/login` },
      });
      assert.equal(nav.status, 'succeeded');
      const seen = await session.executeTool({ name: 'observe', args: {} });
      assert.equal(seen.status, 'succeeded');
    }
    await performFormLogin(fresh[3], host.origin);

    // Chromium now crashes again and cannot start: every wave of callers
    // costs one launch attempt and fails; nothing relaunches on its own.
    const again = await findDescendantChromiumRootPids();
    for (const pid of again.rootPids) process.kill(pid, 'SIGKILL');
    await waitForDisconnected(browser2);
    failLaunch = true;
    for (let wave = 1; wave <= 2; wave++) {
      const settled = await Promise.allSettled(
        Array.from({ length: 8 }, () =>
          createTestSession(manager, [host.origin]),
        ),
      );
      assert.ok(settled.every((s) => s.status === 'rejected'));
      assert.equal(launches, 2 + wave, 'one shared attempt per wave');
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.equal(launches, 4, 'no background restart loop');
    const health = manager.getBrowserHealth();
    assert.equal(health.connected, false);
    assert.ok(health.lastDisconnectedAt);

    failLaunch = false;
    const healed = await createTestSession(manager, [host.origin]);
    sessions.push(healed);
    assert.equal(launches, 5);
    await performFormLogin(healed, host.origin);
  } finally {
    await Promise.allSettled(sessions.map((session) => session.close()));
    await manager.close();
    await host.close();
  }
});
