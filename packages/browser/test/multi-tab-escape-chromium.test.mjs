// Real Chromium: P20 review cases for tab-switch escapes. Every page here is
// served by local HTTP servers; only hostA is inside allowedOrigins.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { test } from 'node:test';
import { BrowserManager } from '../dist/index.js';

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
    port: address.port,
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

function target(snapshot, node) {
  return {
    snapshotId: snapshot.snapshotId,
    pageId: snapshot.pageId,
    nodeId: node.nodeId,
    frameId: node.frameId ?? 'main',
  };
}

function button(snapshot, name) {
  const node = snapshot.nodes.find(
    (n) => n.role === 'button' && n.name === name,
  );
  assert.ok(node, `expected button ${name}`);
  return node;
}

async function waitForPage(context, predicate, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const page = context.pages().find((p) => predicate(p.url()));
    if (page) return page;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error('page did not appear');
}

function session(manager, allowedOrigins, extra = {}) {
  return manager.createSession({
    projectId: randomUUID(),
    runId: randomUUID(),
    taskId: randomUUID(),
    allowedOrigins,
    mode: 'non_submitting',
    ...extra,
  });
}

test('closing an allowed popup whose opener is a cross-origin tab falls back to the allowed main tab, never the cross-origin one', async () => {
  let hostA;
  const hostB = await listen((req, res) => {
    html(
      res,
      `<head><title>CROSS_B_TITLE</title></head><body><h1>CROSS_B_SECRET_DOM</h1>
      <script>window.addEventListener('load', () => { window.open('${hostA.origin}/child-c', '_blank'); });</script></body>`,
    );
  });
  hostA = await listen((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (url.pathname === '/child-c') {
      html(
        res,
        '<head><title>Child C</title></head><body><h1>CHILD_C_MARKER</h1><button type="button" onclick="window.close()">Close C</button></body>',
      );
      return;
    }
    html(
      res,
      `<head><title>Main A</title></head><body><h1>MAIN_A_MARKER</h1>
      <button type="button" onclick="window.open('${hostB.origin}/opener-b', '_blank')">Open B</button></body>`,
    );
  });
  const manager = new BrowserManager();
  try {
    const browser = await session(manager, [hostA.origin]);
    try {
      const nav = await browser.executeTool({
        name: 'navigate',
        args: { url: `${hostA.origin}/main` },
      });
      assert.equal(nav.status, 'succeeded');
      const mainId = nav.data.pageId;
      const opened = await browser.executeTool({
        name: 'click',
        args: { target: target(nav.data, button(nav.data, 'Open B')) },
      });
      assert.equal(opened.status, 'succeeded');
      const context = browser.getContext();
      const pageB = await waitForPage(context, (u) =>
        u.startsWith(hostB.origin),
      );
      const pageC = await waitForPage(context, (u) => u.endsWith('/child-c'));
      await pageC.waitForLoadState('domcontentloaded');
      const crossId = browser.getPageId(pageB);
      const childId = browser.getPageId(pageC);
      assert.ok(crossId && childId);

      const listed = await browser.getSnapshot({ forceFresh: true });
      const crossSummary = listed.openPages?.find((p) => p.pageId === crossId);
      assert.equal(crossSummary?.switchable, false);
      assert.equal(crossSummary?.displayUrl, hostB.origin);
      assert.equal(
        listed.openPages?.find((p) => p.pageId === childId)?.switchable,
        true,
      );

      const onChild = await browser.executeTool({
        name: 'switch_page',
        args: { pageId: childId },
      });
      assert.equal(onChild.status, 'succeeded');
      assert.equal(browser.activePageId, childId);
      const closed = await browser.executeTool({
        name: 'click',
        args: { target: target(onChild.data, button(onChild.data, 'Close C')) },
      });
      assert.notEqual(browser.activePageId, crossId);
      assert.equal(browser.activePageId, mainId);
      assert.equal(closed.data.pageId, mainId);
      const after = await browser.executeTool({ name: 'observe', args: {} });
      for (const data of [closed.data, after.data]) {
        const text = JSON.stringify(data);
        assert.equal(text.includes('CROSS_B_SECRET_DOM'), false);
        assert.equal(text.includes('CROSS_B_TITLE'), false);
      }
      assert.ok(after.data.nodes.some((n) => n.text.includes('MAIN_A_MARKER')));
    } finally {
      await browser.close();
    }
  } finally {
    await manager.close();
    await hostA.close();
    await hostB.close();
  }
});

test('about:blank popups: not switchable while blank, switchable once they land inside allowedOrigins, denied and origin-only once they land outside', async () => {
  const hostB = await listen((req, res) => {
    html(
      res,
      '<head><title>LATER_CROSS_TITLE</title></head><body><h1>LATER_CROSS_MARKER</h1></body>',
    );
  });
  const hostA = await listen((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (url.pathname === '/later-allowed') {
      html(
        res,
        '<head><title>Later Allowed</title></head><body><h1>LATER_ALLOWED_MARKER</h1></body>',
      );
      return;
    }
    html(
      res,
      `<head><title>Blank Host</title></head><body>
      <button type="button" onclick="const w = window.open('', '_blank'); setTimeout(() => { w.location.href = '/later-allowed'; }, 2500);">Blank Then Allowed</button>
      <button type="button" onclick="const w = window.open('', '_blank'); setTimeout(() => { w.location.href = '${hostB.origin}/later-cross?token=LATER_SECRET_TOKEN'; }, 300);">Blank Then Cross</button>
      </body>`,
    );
  });
  const manager = new BrowserManager();
  try {
    const browser = await session(manager, [hostA.origin]);
    try {
      const nav = await browser.executeTool({
        name: 'navigate',
        args: { url: `${hostA.origin}/blank-host` },
      });
      const mainId = nav.data.pageId;
      const opened = await browser.executeTool({
        name: 'click',
        args: {
          target: target(nav.data, button(nav.data, 'Blank Then Allowed')),
        },
      });
      const blank = opened.data.openPages?.find((p) => p.openedByAction);
      assert.ok(blank);
      assert.equal(blank.displayUrl, 'about:blank');
      assert.equal(blank.switchable, false);
      const early = await browser.executeTool({
        name: 'switch_page',
        args: { pageId: blank.pageId },
      });
      assert.equal(early.status, 'denied');
      assert.equal(early.reasonCode, 'TARGET_NOT_ALLOWED');
      assert.equal(browser.activePageId, mainId);
      const blankPage = browser.getPageById(blank.pageId);
      await blankPage.waitForURL(`${hostA.origin}/later-allowed`, {
        timeout: 8000,
      });
      const landed = await browser.executeTool({
        name: 'switch_page',
        args: { pageId: blank.pageId },
      });
      assert.equal(landed.status, 'succeeded');
      assert.ok(
        landed.data.nodes.some((n) => n.text.includes('LATER_ALLOWED_MARKER')),
      );
      const back = await browser.executeTool({
        name: 'switch_page',
        args: { pageId: mainId },
      });
      assert.equal(back.status, 'succeeded');

      const crossOpened = await browser.executeTool({
        name: 'click',
        args: {
          target: target(back.data, button(back.data, 'Blank Then Cross')),
        },
      });
      const crossEntry = crossOpened.data.openPages?.find(
        (p) => p.openedByAction,
      );
      assert.ok(crossEntry);
      const crossPage = browser.getPageById(crossEntry.pageId);
      await crossPage.waitForURL(`${hostB.origin}/later-cross*`, {
        timeout: 8000,
      });
      const denied = await browser.executeTool({
        name: 'switch_page',
        args: { pageId: crossEntry.pageId },
      });
      assert.equal(denied.status, 'denied');
      assert.equal(denied.reasonCode, 'TARGET_NOT_ALLOWED');
      assert.equal(browser.activePageId, mainId);
      const listed = await browser.getSnapshot({ forceFresh: true });
      const summary = listed.openPages?.find(
        (p) => p.pageId === crossEntry.pageId,
      );
      assert.equal(summary?.displayUrl, hostB.origin);
      assert.equal(summary?.title, '');
      assert.equal(summary?.switchable, false);
      for (const data of [crossOpened.data, denied.data, listed]) {
        const text = JSON.stringify(data);
        assert.equal(text.includes('LATER_SECRET_TOKEN'), false);
        assert.equal(text.includes('LATER_CROSS_MARKER'), false);
        assert.equal(text.includes('LATER_CROSS_TITLE'), false);
      }
    } finally {
      await browser.close();
    }
  } finally {
    await manager.close();
    await hostA.close();
    await hostB.close();
  }
});

test('openPages never carries sensitive query values, remembered sign-in values or URL passwords', async () => {
  let port = 0;
  const hostA = await listen((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (url.pathname === '/secret-popup') {
      html(
        res,
        '<head><title>Welcome Zq9RememberedUser</title></head><body><h1>Secret popup</h1></body>',
      );
      return;
    }
    if (url.pathname === '/userinfo') {
      html(res, '<head><title>Userinfo</title></head><body>ok</body>');
      return;
    }
    html(
      res,
      `<head><title>Secrets Host</title></head><body>
      <button type="button" onclick="window.open('/secret-popup?token=SECRET_TOKEN_P20&amp;page=1', '_blank')">Open Secret Popup</button>
      <button type="button" onclick="window.open('http://p20user:SECRETPW_P20@127.0.0.1:${port}/userinfo', '_blank')">Open Userinfo Popup</button>
      </body>`,
    );
  });
  port = hostA.port;
  const manager = new BrowserManager();
  try {
    const browser = await session(manager, [hostA.origin]);
    try {
      browser.rememberAuthenticationValue('Zq9RememberedUser');
      const nav = await browser.executeTool({
        name: 'navigate',
        args: { url: `${hostA.origin}/secrets` },
      });
      const first = await browser.executeTool({
        name: 'click',
        args: {
          target: target(nav.data, button(nav.data, 'Open Secret Popup')),
        },
      });
      assert.equal(first.status, 'succeeded');
      const second = await browser.executeTool({
        name: 'click',
        args: {
          target: target(first.data, button(first.data, 'Open Userinfo Popup')),
        },
      });
      assert.equal(second.status, 'succeeded');
      await new Promise((resolve) => setTimeout(resolve, 500));
      const listed = await browser.getSnapshot({ forceFresh: true });
      assert.equal(listed.openPages?.length, 3);
      const secretEntry = listed.openPages.find((p) =>
        p.displayUrl.includes('/secret-popup'),
      );
      assert.ok(secretEntry, JSON.stringify(listed.openPages));
      assert.equal(secretEntry.switchable, true);
      const switched = await browser.executeTool({
        name: 'switch_page',
        args: { pageId: secretEntry.pageId },
      });
      assert.equal(switched.status, 'succeeded');
      for (const data of [first.data, second.data, listed, switched.data]) {
        const text = JSON.stringify(data);
        assert.equal(text.includes('SECRET_TOKEN_P20'), false, 'query token');
        assert.equal(text.includes('Zq9RememberedUser'), false, 'auth value');
        assert.equal(text.includes('SECRETPW_P20'), false, 'url password');
      }
    } finally {
      await browser.close();
    }
  } finally {
    await manager.close();
    await hostA.close();
  }
});

test('writes on a switched popup still pass the non_submitting guard and the approved write scope', async () => {
  const hostA = await listen((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (
      url.pathname.startsWith('/outside/') ||
      url.pathname.startsWith('/scope/popup')
    ) {
      html(
        res,
        '<head><title>Write Popup</title></head><body><form onsubmit="event.preventDefault(); document.getElementById(\'out\').textContent=\'SUBMITTED\'"><button type="submit">提交</button></form><p id="out">idle</p></body>',
      );
      return;
    }
    html(
      res,
      `<head><title>Write Host</title></head><body>
      <button type="button" onclick="window.open('/outside/popup', '_blank')">Open Outside Popup</button>
      <button type="button" onclick="window.open('/scope/popup', '_blank')">Open Scoped Popup</button>
      </body>`,
    );
  });
  const manager = new BrowserManager();
  try {
    for (const variant of [
      { mode: 'non_submitting', open: 'Open Scoped Popup', denied: true },
      { mode: 'approved_workflows', open: 'Open Outside Popup', denied: true },
      { mode: 'approved_workflows', open: 'Open Scoped Popup', denied: false },
    ]) {
      const browser = await session(manager, [hostA.origin], {
        mode: variant.mode,
        writeScope: [`${hostA.origin}/scope`],
      });
      try {
        const nav = await browser.executeTool({
          name: 'navigate',
          args: { url: `${hostA.origin}/scope/host` },
        });
        const opened = await browser.executeTool({
          name: 'click',
          args: { target: target(nav.data, button(nav.data, variant.open)) },
        });
        const popup = opened.data.openPages?.find((p) => p.openedByAction);
        assert.ok(popup);
        const switched = await browser.executeTool({
          name: 'switch_page',
          args: { pageId: popup.pageId },
        });
        assert.equal(switched.status, 'succeeded');
        const submit = await browser.executeTool({
          name: 'click',
          args: {
            target: target(switched.data, button(switched.data, '提交')),
          },
        });
        const label = `${variant.mode} ${variant.open}`;
        if (variant.denied) {
          assert.equal(submit.status, 'denied', label);
          assert.equal(submit.reasonCode, 'POLICY_DENIED', label);
          const page = browser.getPageById(popup.pageId);
          assert.equal(await page.textContent('#out'), 'idle', label);
        } else {
          assert.equal(submit.status, 'succeeded', label);
          assert.ok(
            submit.data.nodes.some((n) => n.text.includes('SUBMITTED')),
            label,
          );
        }
      } finally {
        await browser.close();
      }
    }
  } finally {
    await manager.close();
    await hostA.close();
  }
});

test(
  'a busy background tab does not hold observations of the active tab',
  { timeout: 60000 },
  async (t) => {
    const hostA = await listen((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (url.pathname === '/busy') {
        html(
          res,
          '<head><title>Busy Tab</title></head><body><h1>busy</h1><script>setTimeout(() => { const end = Date.now() + 40000; while (Date.now() < end) {} }, 700);</script></body>',
        );
        return;
      }
      html(
        res,
        '<head><title>Busy Host</title></head><body><a href="/busy" target="_blank" rel="noopener">Open Busy</a><p>BUSY_HOST_MARKER</p></body>',
      );
    });
    const manager = new BrowserManager();
    try {
      const browser = await session(manager, [hostA.origin]);
      try {
        const nav = await browser.executeTool({
          name: 'navigate',
          args: { url: `${hostA.origin}/host` },
        });
        const link = nav.data.nodes.find((n) => n.role === 'link');
        assert.ok(link);
        const opened = await browser.executeTool({
          name: 'click',
          args: { target: target(nav.data, link) },
        });
        assert.equal(opened.status, 'succeeded');
        assert.equal(opened.data.openPages?.length, 2);
        await new Promise((resolve) => setTimeout(resolve, 1500));
        const mainAlive = await Promise.race([
          browser
            .getPage()
            .evaluate(() => 1)
            .then(() => true),
          new Promise((resolve) => setTimeout(() => resolve(false), 3000)),
        ]);
        if (!mainAlive) {
          t.skip('the busy tab shares the active tab renderer here');
          return;
        }
        const started = Date.now();
        const observed = await Promise.race([
          browser.executeTool({ name: 'observe', args: {} }),
          new Promise((resolve) => setTimeout(() => resolve(null), 20000)),
        ]);
        const elapsed = Date.now() - started;
        assert.ok(observed, 'observe of the active tab hung on the busy tab');
        assert.equal(observed.status, 'succeeded');
        assert.ok(elapsed < 8000, `observe took ${elapsed}ms`);
        assert.ok(
          observed.data.nodes.some((n) => n.text.includes('BUSY_HOST_MARKER')),
        );
      } finally {
        await browser.close();
      }
    } finally {
      await manager.close();
      await hostA.close();
    }
  },
);
