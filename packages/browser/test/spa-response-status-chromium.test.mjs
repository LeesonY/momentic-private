/* global document */
// Real Chromium: main-document responseStatus tracks the real document lifecycle.
// History-API SPA transitions (history.pushState / history.replaceState / popstate / #hash)
// inherit the current main-document status, while real full-page navigations update it and
// navigation failures, cross-origin jumps without response, about:blank/chrome-error://,
// and tab switches clear or isolate it.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { test } from 'node:test';
import {
  BrowserManager,
  getTrackedMainDocumentStatus,
  isTrackedMainDocumentStatusInvalidated,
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

async function createTestSession(manager, allowedOrigins, extra = {}) {
  return manager.createSession({
    projectId: randomUUID(),
    runId: randomUUID(),
    taskId: randomUUID(),
    allowedOrigins,
    mode: 'non_submitting',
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

test('SPA history.pushState, history.replaceState, popstate, hash nav, and bootstrap replaceState preserve main-document responseStatus while ignoring subresource/iframe errors', async () => {
  const host = await listen((req, res) => {
    const url = req.url ?? '/';
    if (url === '/api/missing') {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end('{"error":"not_found"}');
      return;
    }
    if (url === '/api/boom') {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end('{"error":"boom"}');
      return;
    }
    if (url === '/iframe-404') {
      res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><html><body><p>子帧404</p></body></html>');
      return;
    }
    if (url === '/bootstrap-spa') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><body>
        <main><h1 id="view">启动中</h1></main>
        <script>
          setTimeout(() => {
            history.replaceState({ init: true }, '', '/operateCenter/dashboard?view=home');
            document.getElementById('view').textContent = '控制台首页';
          }, 30);
        </script>
      </body></html>`);
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><html><body style="min-height: 1600px">
      <main>
        <h1 id="heading">登录页</h1>
        <p id="noise-status">idle</p>
        <button type="button" id="push-btn" onclick="history.pushState({ view: 'tasks' }, '', '/warRoom/application/task?page=1&sort=desc'); document.getElementById('heading').textContent = '任务列表';">进入任务列表</button>
        <button type="button" id="replace-btn" onclick="history.replaceState({ view: 'detail' }, '', '/warRoom/application/task/detail/42?tab=audit&token=secret-123'); document.getElementById('heading').textContent = '任务详情';">替换详情路由</button>
        <button type="button" id="noise-btn" onclick="Promise.all([fetch('/api/missing'), fetch('/api/boom')]).then(() => { const f = document.createElement('iframe'); f.src = '/iframe-404'; f.onload = () => { document.getElementById('noise-status').textContent = 'noise-done'; }; document.body.appendChild(f); });">触发接口与子帧错误</button>
        <button type="button" id="back-btn" onclick="history.back();">返回上页</button>
      </main>
      <script>
        window.addEventListener('popstate', () => {
          document.getElementById('heading').textContent = '已回退:' + location.pathname;
        });
      </script>
    </body></html>`);
  });

  const manager = new BrowserManager();
  try {
    const browser = await createTestSession(manager, [host.origin]);
    try {
      const nav = await browser.executeTool({
        name: 'navigate',
        args: { url: `${host.origin}/login` },
      });
      assert.equal(nav.status, 'succeeded');
      assert.equal(nav.data.responseStatus, 200);

      // 1. history.pushState to multi-level path + query retains 200.
      const pushBtn = nav.data.nodes.find(
        (n) => n.role === 'button' && n.name === '进入任务列表',
      );
      assert.ok(pushBtn);
      const pushed = await browser.executeTool({
        name: 'click',
        args: { target: target(nav.data, pushBtn) },
      });
      assert.equal(pushed.status, 'succeeded');
      assert.equal(
        pushed.data.displayUrl,
        `${host.origin}/warRoom/application/task?page=1&sort=desc`,
      );
      assert.equal(pushed.data.responseStatus, 200);

      // Observe, scroll, and forceFresh on pushed route all retain 200.
      const observedPush = await browser.executeTool({
        name: 'observe',
        args: { pageId: pushed.data.pageId },
      });
      assert.equal(observedPush.status, 'succeeded');
      assert.equal(observedPush.data.responseStatus, 200);

      const scrolled = await browser.executeTool({
        name: 'scroll',
        args: {
          pageId: observedPush.data.pageId,
          direction: 'down',
          pixels: 240,
        },
      });
      assert.equal(scrolled.status, 'succeeded');
      assert.equal(scrolled.data.responseStatus, 200);

      const freshPush = await browser.getSnapshot({ forceFresh: true });
      assert.equal(freshPush.responseStatus, 200);

      // 2. history.replaceState with deeper path + redacted query retains 200.
      const replaceBtn = freshPush.nodes.find(
        (n) => n.role === 'button' && n.name === '替换详情路由',
      );
      assert.ok(replaceBtn);
      const replaced = await browser.executeTool({
        name: 'click',
        args: { target: target(freshPush, replaceBtn) },
      });
      assert.equal(replaced.status, 'succeeded');
      assert.ok(
        replaced.data.displayUrl.startsWith(
          `${host.origin}/warRoom/application/task/detail/42?tab=audit`,
        ),
      );
      assert.equal(replaced.data.responseStatus, 200);

      // 3. Subresource 404/500 fetches & iframe 404 do not clobber main-document 200.
      const noiseBtn = replaced.data.nodes.find(
        (n) => n.role === 'button' && n.name === '触发接口与子帧错误',
      );
      assert.ok(noiseBtn);
      const afterNoise = await browser.executeTool({
        name: 'click',
        args: { target: target(replaced.data, noiseBtn) },
      });
      assert.equal(afterNoise.status, 'succeeded');
      await browser
        .getPage()
        .waitForFunction(
          () =>
            document.getElementById('noise-status')?.textContent ===
            'noise-done',
        );
      const observedAfterNoise = await browser.executeTool({
        name: 'observe',
        args: { pageId: replaced.data.pageId },
      });
      assert.equal(observedAfterNoise.status, 'succeeded');
      assert.equal(observedAfterNoise.data.responseStatus, 200);
      assert.equal(
        (await browser.getSnapshot({ forceFresh: true })).responseStatus,
        200,
      );

      // 4. Same-document hash navigate on the replaceState-d route retains 200.
      const hashNav = await browser.executeTool({
        name: 'navigate',
        args: {
          url: `${host.origin}/warRoom/application/task/detail/42?tab=audit&token=secret-123#section-2`,
        },
      });
      assert.equal(hashNav.status, 'succeeded');
      assert.equal(hashNav.data.responseStatus, 200);

      // 5. Same-document history.back() (popstate) retains 200.
      const backBtn = hashNav.data.nodes.find(
        (n) => n.role === 'button' && n.name === '返回上页',
      );
      assert.ok(backBtn);
      const afterBack = await browser.executeTool({
        name: 'click',
        args: { target: target(hashNav.data, backBtn) },
      });
      assert.equal(afterBack.status, 'succeeded');
      assert.equal(afterBack.data.responseStatus, 200);

      // 6. Bootstrap script running history.replaceState during navigate settle preserves 200.
      const bootstrap = await browser.executeTool({
        name: 'navigate',
        args: { url: `${host.origin}/bootstrap-spa` },
      });
      assert.equal(bootstrap.status, 'succeeded');
      assert.equal(
        bootstrap.data.displayUrl,
        `${host.origin}/operateCenter/dashboard?view=home`,
      );
      assert.equal(bootstrap.data.responseStatus, 200);
    } finally {
      await browser.close();
    }
  } finally {
    await manager.close();
    await host.close();
  }
});

test('real full-page navigations (201, 404, 302->500, same-URL reload, and JS redirect) update responseStatus after SPA pushState', async () => {
  let flakyHits = 0;
  const host = await listen((req, res) => {
    const url = req.url ?? '/';
    if (url === '/created') {
      res.writeHead(201, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(
        '<!doctype html><html><body><main><p>已创建201</p><a href="/missing">跳404</a></main></body></html>',
      );
      return;
    }
    if (url === '/missing') {
      res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(
        '<!doctype html><html><body><main><p>未找到404</p><a href="/redir-500">跳500</a></main></body></html>',
      );
      return;
    }
    if (url === '/redir-500') {
      res.writeHead(302, { Location: '/server-error' });
      res.end();
      return;
    }
    if (url === '/server-error') {
      res.writeHead(500, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(
        '<!doctype html><html><body><main><p>服务端异常500</p></main></body></html>',
      );
      return;
    }
    if (url === '/flaky') {
      flakyHits += 1;
      if (flakyHits === 1) {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(
          '<!doctype html><html><body><main><button type="button" onclick="location.reload()">刷新页面</button></main></body></html>',
        );
      } else {
        res.writeHead(500, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(
          '<!doctype html><html><body><main><p>刷新后500</p></main></body></html>',
        );
      }
      return;
    }
    if (url === '/js-redirect') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(
        '<!doctype html><html><body><main><p>跳转中</p></main><script>setTimeout(() => { location.href = "/missing"; }, 40);</script></body></html>',
      );
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><html><body>
      <main>
        <button type="button" onclick="history.pushState({}, '', '/spa/nested/step?k=1')">切SPA路由</button>
        <a href="/created">跳201</a>
      </main>
    </body></html>`);
  });

  const manager = new BrowserManager();
  try {
    const browser = await createTestSession(manager, [host.origin]);
    try {
      const nav = await browser.executeTool({
        name: 'navigate',
        args: { url: `${host.origin}/spa` },
      });
      assert.equal(nav.status, 'succeeded');
      assert.equal(nav.data.responseStatus, 200);

      const spaBtn = nav.data.nodes.find(
        (n) => n.role === 'button' && n.name === '切SPA路由',
      );
      assert.ok(spaBtn);
      const afterSpa = await browser.executeTool({
        name: 'click',
        args: { target: target(nav.data, spaBtn) },
      });
      assert.equal(afterSpa.status, 'succeeded');
      assert.equal(
        afterSpa.data.displayUrl,
        `${host.origin}/spa/nested/step?k=1`,
      );
      assert.equal(afterSpa.data.responseStatus, 200);

      // Full-page link click -> 201
      const link201 = afterSpa.data.nodes.find(
        (n) => n.role === 'link' && n.name === '跳201',
      );
      assert.ok(link201);
      const page201 = await browser.executeTool({
        name: 'click',
        args: { target: target(afterSpa.data, link201) },
      });
      assert.equal(
        page201.status,
        'succeeded',
        `click 跳201 failed: ${page201.reasonCode}`,
      );
      assert.equal(page201.data.responseStatus, 201);
      const fresh201 = await browser.getSnapshot({ forceFresh: true });
      assert.equal(fresh201.responseStatus, 201);

      // Full-page link click -> 404 (use fresh201 after forceFresh so snapshotId matches)
      const link404 = fresh201.nodes.find(
        (n) => n.role === 'link' && n.name === '跳404',
      );
      assert.ok(link404);
      const page404 = await browser.executeTool({
        name: 'click',
        args: { target: target(fresh201, link404) },
      });
      assert.equal(
        page404.status,
        'succeeded',
        `click 跳404 failed: ${page404.reasonCode}`,
      );
      assert.equal(page404.data.responseStatus, 404);
      const fresh404 = await browser.getSnapshot({ forceFresh: true });
      assert.equal(fresh404.responseStatus, 404);

      // Full-page link click -> 302 redirect -> 500 (use fresh404 after forceFresh)
      const link500 = fresh404.nodes.find(
        (n) => n.role === 'link' && n.name === '跳500',
      );
      assert.ok(link500);
      const page500 = await browser.executeTool({
        name: 'click',
        args: { target: target(fresh404, link500) },
      });
      assert.equal(
        page500.status,
        'succeeded',
        `click 跳500 failed: ${page500.reasonCode}`,
      );
      assert.equal(page500.data.displayUrl, `${host.origin}/server-error`);
      assert.equal(page500.data.responseStatus, 500);
      assert.equal(
        (await browser.getSnapshot({ forceFresh: true })).responseStatus,
        500,
      );

      // Same-URL reload changing status 200 -> 500
      const flaky1 = await browser.executeTool({
        name: 'navigate',
        args: { url: `${host.origin}/flaky` },
      });
      assert.equal(
        flaky1.status,
        'succeeded',
        `navigate /flaky failed: ${flaky1.reasonCode}`,
      );
      assert.equal(flaky1.data.responseStatus, 200);
      const reloadBtn = flaky1.data.nodes.find(
        (n) => n.role === 'button' && n.name === '刷新页面',
      );
      assert.ok(reloadBtn);
      const flaky2 = await browser.executeTool({
        name: 'click',
        args: { target: target(flaky1.data, reloadBtn) },
      });
      assert.equal(
        flaky2.status,
        'succeeded',
        `reload click failed: ${flaky2.reasonCode}`,
      );
      assert.equal(flaky2.data.responseStatus, 500);
      assert.equal(
        (await browser.getSnapshot({ forceFresh: true })).responseStatus,
        500,
      );

      // Client-side JS full-page redirect during navigate settle updates 200 -> 404
      const jsRedir = await browser.executeTool({
        name: 'navigate',
        args: { url: `${host.origin}/js-redirect` },
      });
      assert.equal(
        jsRedir.status,
        'succeeded',
        `navigate /js-redirect failed: ${jsRedir.reasonCode}`,
      );
      assert.equal(jsRedir.data.displayUrl, `${host.origin}/missing`);
      assert.equal(jsRedir.data.responseStatus, 404);
    } finally {
      await browser.close();
    }
  } finally {
    await manager.close();
    await host.close();
  }
});

test('navigation failure (socket reset, goto timeout before commit, connection refused), cross-origin, about:blank, and multi-tab switching clear or isolate responseStatus', async () => {
  const hostB = await listen((req, res) => {
    res.writeHead(201, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><html><body>
      <main>
        <p>跨源页B</p>
        <button type="button" onclick="history.pushState({}, '', '/cross/sub?from=b')">跨源SPA</button>
      </main>
    </body></html>`);
  });

  // Acquire an ephemeral localhost port and close immediately for guaranteed ERR_CONNECTION_REFUSED.
  const deadHost = await listen((_req, res) => res.end());
  const deadOrigin = deadHost.origin;
  await deadHost.close();

  let hangReleased = false;
  const hangSockets = new Set();
  const releaseHangSockets = () => {
    hangReleased = true;
    for (const socket of hangSockets) socket.destroy();
    hangSockets.clear();
  };

  const hostA = await listen((req, res) => {
    const url = req.url ?? '/';
    if (url === '/reset-socket') {
      req.socket.destroy();
      return;
    }
    if (url === '/hang') {
      if (hangReleased) {
        req.socket.destroy();
        return;
      }
      // Hold open until navigationTimeoutMs fires, then test destroys socket cleanly.
      hangSockets.add(req.socket);
      req.socket.on('close', () => hangSockets.delete(req.socket));
      return;
    }
    if (url === '/popup-404') {
      res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><body>
        <main>
          <p>弹窗404</p>
          <button type="button" onclick="history.pushState({}, '', '/popup-404/sub')">弹窗SPA</button>
        </main>
      </body></html>`);
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><html><body>
      <main>
        <button type="button" onclick="history.pushState({}, '', '/app/sub?x=1')">切子路由</button>
        <a href="/reset-socket">断连页面</a>
        <a href="${hostB.origin}/cross">跨源201</a>
        <button type="button" onclick="window.open('/popup-404', '_blank')">开404新页</button>
        <button type="button" onclick="window.open('about:blank', '_blank')">开空白新页</button>
      </main>
    </body></html>`);
  });

  const manager = new BrowserManager();
  try {
    const browser = await createTestSession(
      manager,
      [hostA.origin, hostB.origin, deadOrigin],
      { navigationTimeoutMs: 900 },
    );
    try {
      // 1. Socket reset via link click clears responseStatus to null.
      const nav1 = await browser.executeTool({
        name: 'navigate',
        args: { url: `${hostA.origin}/app` },
      });
      assert.equal(nav1.status, 'succeeded');
      assert.equal(nav1.data.responseStatus, 200);

      const subBtn = nav1.data.nodes.find(
        (n) => n.role === 'button' && n.name === '切子路由',
      );
      assert.ok(subBtn);
      const afterSub = await browser.executeTool({
        name: 'click',
        args: { target: target(nav1.data, subBtn) },
      });
      assert.equal(afterSub.status, 'succeeded');
      assert.equal(afterSub.data.responseStatus, 200);

      const resetLink = afterSub.data.nodes.find(
        (n) => n.role === 'link' && n.name === '断连页面',
      );
      assert.ok(resetLink);
      await browser.executeTool({
        name: 'click',
        args: { target: target(afterSub.data, resetLink) },
      });
      // Wait briefly for Chromium error-page / requestfailed delivery.
      await new Promise((r) => setTimeout(r, 200));
      const snapAfterReset = await browser.getSnapshot({ forceFresh: true });
      assert.equal(snapAfterReset.responseStatus, null);

      // 2. goto timeout BEFORE commit (URL remains on hostA/app) clears status and never resurrects stale 200.
      const nav2 = await browser.executeTool({
        name: 'navigate',
        args: { url: `${hostA.origin}/app` },
      });
      assert.equal(nav2.status, 'succeeded');
      assert.equal(nav2.data.responseStatus, 200);

      const hangNav = await browser.executeTool({
        name: 'navigate',
        args: { url: `${hostA.origin}/hang` },
      });
      assert.equal(hangNav.status, 'failed');
      assert.equal(browser.getPage().url(), `${hostA.origin}/app`);
      assert.equal(getTrackedMainDocumentStatus(browser.getPage()), null);
      assert.equal(
        isTrackedMainDocumentStatusInvalidated(browser.getPage()),
        true,
      );
      // Release the hanging server socket so Chromium unblocks its navigation pipeline immediately.
      releaseHangSockets();
      await new Promise((r) => setTimeout(r, 100));
      assert.equal(
        (await browser.getSnapshot({ forceFresh: true })).responseStatus,
        null,
      );
      const obsAfterHang = await browser.executeTool({
        name: 'observe',
        args: { pageId: nav2.data.pageId },
      });
      assert.equal(
        obsAfterHang.status,
        'succeeded',
        `observe after hang failed: ${obsAfterHang.reasonCode}`,
      );
      assert.equal(obsAfterHang.data.responseStatus, null);

      // 3. goto ERR_CONNECTION_REFUSED clears status to null.
      const nav3 = await browser.executeTool({
        name: 'navigate',
        args: { url: `${hostA.origin}/app` },
      });
      assert.equal(nav3.status, 'succeeded');
      assert.equal(nav3.data.responseStatus, 200);

      const deadNav = await browser.executeTool({
        name: 'navigate',
        args: { url: `${deadOrigin}/dead` },
      });
      assert.equal(deadNav.status, 'failed');
      assert.equal(
        (await browser.getSnapshot({ forceFresh: true })).responseStatus,
        null,
      );

      // 4. Cross-origin jump updates status to hostB's 201 and keeps 201 across hostB SPA pushState.
      const nav4 = await browser.executeTool({
        name: 'navigate',
        args: { url: `${hostA.origin}/app` },
      });
      assert.equal(nav4.status, 'succeeded');
      assert.equal(nav4.data.responseStatus, 200);
      const crossLink = nav4.data.nodes.find(
        (n) => n.role === 'link' && n.name === '跨源201',
      );
      assert.ok(crossLink);
      const crossSnap = await browser.executeTool({
        name: 'click',
        args: { target: target(nav4.data, crossLink) },
      });
      assert.equal(crossSnap.status, 'succeeded');
      assert.equal(crossSnap.data.displayUrl, `${hostB.origin}/cross`);
      assert.equal(crossSnap.data.responseStatus, 201);

      const crossSpaBtn = crossSnap.data.nodes.find(
        (n) => n.role === 'button' && n.name === '跨源SPA',
      );
      assert.ok(crossSpaBtn);
      const crossSpaSnap = await browser.executeTool({
        name: 'click',
        args: { target: target(crossSnap.data, crossSpaBtn) },
      });
      assert.equal(crossSpaSnap.status, 'succeeded');
      assert.equal(
        crossSpaSnap.data.displayUrl,
        `${hostB.origin}/cross/sub?from=b`,
      );
      assert.equal(crossSpaSnap.data.responseStatus, 201);

      // 5. Navigating to about:blank clears status to null.
      await browser.getPage().goto('about:blank');
      assert.equal(
        (await browser.getSnapshot({ forceFresh: true })).responseStatus,
        null,
      );

      // 6. Multi-tab isolation: popup 404 & blank popup never cross-contaminate tab 1 (200).
      const navTab1 = await browser.executeTool({
        name: 'navigate',
        args: { url: `${hostA.origin}/app` },
      });
      assert.equal(navTab1.status, 'succeeded');
      assert.equal(navTab1.data.responseStatus, 200);
      const tab1Id = navTab1.data.pageId;

      const popup404Promise = browser.getPage().context().waitForEvent('page');
      const open404Btn = navTab1.data.nodes.find(
        (n) => n.role === 'button' && n.name === '开404新页',
      );
      assert.ok(open404Btn);
      const afterOpen404 = await browser.executeTool({
        name: 'click',
        args: { target: target(navTab1.data, open404Btn) },
      });
      assert.equal(afterOpen404.status, 'succeeded');
      const popup404 = await popup404Promise;
      await popup404.waitForLoadState('domcontentloaded');
      const popup404Id = browser.getPageId(popup404);
      assert.ok(popup404Id && popup404Id !== tab1Id);

      // A newly opened popup whose initial response arrived before context.on('page')
      // must never borrow tab 1's 200 (it reports null or its own 404).
      const obsPopupInitial = await browser.executeTool({
        name: 'observe',
        args: { pageId: popup404Id },
      });
      assert.equal(
        obsPopupInitial.status,
        'succeeded',
        `observe initial popup404 failed: ${obsPopupInitial.reasonCode}`,
      );
      assert.notEqual(obsPopupInitial.data.responseStatus, 200);

      // Navigate inside the registered popup so its attached tracker records 404,
      // then verify pushState inside popup404 keeps 404 while tab 1 keeps 200.
      await popup404.goto(`${hostA.origin}/popup-404`, {
        waitUntil: 'domcontentloaded',
      });
      const obsPopup404 = await browser.executeTool({
        name: 'observe',
        args: { pageId: popup404Id },
      });
      assert.equal(
        obsPopup404.status,
        'succeeded',
        `observe popup404 failed: ${obsPopup404.reasonCode}`,
      );
      assert.equal(obsPopup404.data.responseStatus, 404);

      const popupSpaBtn = obsPopup404.data.nodes.find(
        (n) => n.role === 'button' && n.name === '弹窗SPA',
      );
      assert.ok(popupSpaBtn);
      const afterPopupSpa = await browser.executeTool({
        name: 'click',
        args: { target: target(obsPopup404.data, popupSpaBtn) },
      });
      assert.equal(
        afterPopupSpa.status,
        'succeeded',
        `popup SPA click failed: ${afterPopupSpa.reasonCode}`,
      );
      assert.equal(
        afterPopupSpa.data.displayUrl,
        `${hostA.origin}/popup-404/sub`,
      );
      assert.equal(afterPopupSpa.data.responseStatus, 404);

      const obsTab1 = await browser.executeTool({
        name: 'observe',
        args: { pageId: tab1Id },
      });
      assert.equal(
        obsTab1.status,
        'succeeded',
        `observe tab1 failed: ${obsTab1.reasonCode}`,
      );
      assert.equal(obsTab1.data.responseStatus, 200);

      // Open blank popup: must report null and not borrow tab1's 200.
      const popupBlankPromise = browser
        .getPage()
        .context()
        .waitForEvent('page');
      const openBlankBtn = obsTab1.data.nodes.find(
        (n) => n.role === 'button' && n.name === '开空白新页',
      );
      assert.ok(openBlankBtn);
      const afterOpenBlank = await browser.executeTool({
        name: 'click',
        args: { target: target(obsTab1.data, openBlankBtn) },
      });
      assert.equal(afterOpenBlank.status, 'succeeded');
      const popupBlank = await popupBlankPromise;
      const popupBlankId = browser.getPageId(popupBlank);
      assert.ok(popupBlankId && popupBlankId !== tab1Id);

      const obsPopupBlank = await browser.executeTool({
        name: 'observe',
        args: { pageId: popupBlankId },
      });
      assert.equal(obsPopupBlank.status, 'succeeded');
      assert.equal(obsPopupBlank.data.responseStatus, null);

      // Tab 1 still retains 200.
      const obsTab1Final = await browser.executeTool({
        name: 'observe',
        args: { pageId: tab1Id },
      });
      assert.equal(obsTab1Final.status, 'succeeded');
      assert.equal(obsTab1Final.data.responseStatus, 200);
    } finally {
      await browser.close();
    }
  } finally {
    releaseHangSockets();
    await manager.close();
    await hostA.close();
    await hostB.close();
  }
});

test('history.back/forward to a different document update responseStatus, a download or 204 link keeps it, and a 404 document keeps its status across pushState', async () => {
  const host = await listen((req, res) => {
    const url = req.url ?? '/';
    if (url === '/b') {
      res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(
        '<!doctype html><html><body><main><p>B404</p><button type="button" onclick="history.back()">后退</button></main></body></html>',
      );
      return;
    }
    if (url === '/file') {
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Disposition': 'attachment; filename="report.bin"',
      });
      res.end('xyz');
      return;
    }
    if (url === '/nocontent') {
      res.writeHead(204);
      res.end();
      return;
    }
    if (url.startsWith('/spa404')) {
      res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(
        '<!doctype html><html><body><main><button type="button" onclick="history.pushState({}, \'\', \'/spa404/inner\')">切路由</button></main></body></html>',
      );
      return;
    }
    // A cacheable first document: going back may be served from the HTTP cache.
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'max-age=600',
    });
    res.end(
      '<!doctype html><html><body><main><a href="/b">去B</a><button type="button" onclick="history.forward()">前进</button><a href="/file">下载</a><a href="/nocontent">无内容</a></main></body></html>',
    );
  });

  const manager = new BrowserManager();
  try {
    const browser = await createTestSession(manager, [host.origin]);
    try {
      const click = async (snapshot, role, name) => {
        const node = snapshot.nodes.find(
          (n) => n.role === role && n.name === name,
        );
        assert.ok(node, name);
        const result = await browser.executeTool({
          name: 'click',
          args: { target: target(snapshot, node) },
        });
        assert.equal(
          result.status,
          'succeeded',
          `${name}: ${result.reasonCode}`,
        );
        await browser.getPage().waitForLoadState('load');
        return browser.getSnapshot({ forceFresh: true });
      };
      const a = await browser.executeTool({
        name: 'navigate',
        args: { url: `${host.origin}/a` },
      });
      assert.equal(a.data.responseStatus, 200);
      const b = await click(a.data, 'link', '去B');
      assert.equal(b.displayUrl, `${host.origin}/b`);
      assert.equal(b.responseStatus, 404);
      const back = await click(b, 'button', '后退');
      assert.equal(back.displayUrl, `${host.origin}/a`);
      assert.equal(back.responseStatus, 200);
      const forward = await click(back, 'button', '前进');
      assert.equal(forward.displayUrl, `${host.origin}/b`);
      assert.equal(forward.responseStatus, 404);

      // A navigation that commits no document keeps the shown document's
      // status: a download link and a link answered with 204.
      const a2 = await browser.executeTool({
        name: 'navigate',
        args: { url: `${host.origin}/a` },
      });
      assert.equal(a2.data.responseStatus, 200);
      const afterDownload = await click(a2.data, 'link', '下载');
      assert.equal(afterDownload.displayUrl, `${host.origin}/a`);
      assert.equal(afterDownload.responseStatus, 200);
      const afterNoContent = await click(afterDownload, 'link', '无内容');
      assert.equal(afterNoContent.displayUrl, `${host.origin}/a`);
      assert.equal(afterNoContent.responseStatus, 200);

      const spa = await browser.executeTool({
        name: 'navigate',
        args: { url: `${host.origin}/spa404` },
      });
      assert.equal(spa.data.responseStatus, 404);
      const inner = await click(spa.data, 'button', '切路由');
      assert.equal(inner.displayUrl, `${host.origin}/spa404/inner`);
      assert.equal(inner.responseStatus, 404);
    } finally {
      await browser.close();
    }
  } finally {
    await manager.close();
    await host.close();
  }
});
