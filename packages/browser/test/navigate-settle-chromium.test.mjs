// Real Chromium: a navigation returns an observation of the page as it is after
// the first paint finished rendering, not of the half-drawn shell that
// domcontentloaded hands back. The 66 run observed the 114 login page 1.7 s after
// it started, the app then mounted and fetched its config, and the first click
// hit a replaced button (stale-snapshot conflict).
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { test } from 'node:test';
import { BrowserManager } from '../dist/index.js';

async function listen(handler) {
  const server = createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return {
    origin: `http://127.0.0.1:${address.port}`,
    close: async () => {
      server.close();
      await once(server, 'close');
    },
  };
}

async function session(manager, origin) {
  return manager.createSession({
    projectId: randomUUID(),
    runId: randomUUID(),
    taskId: randomUUID(),
    allowedOrigins: [origin],
    mode: 'non_submitting',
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

test('the navigation observation is taken after the app rendered its real form', async () => {
  // A single-page app: the shell has a placeholder button, the config request
  // takes 700 ms, and the real form (a *new* button element) replaces it.
  const host = await listen((req, res) => {
    if (req.url === '/config.json') {
      setTimeout(() => {
        res.setHeader('Content-Type', 'application/json');
        res.end(
          JSON.stringify({ product: '柔性灰度APT攻击粘随与压制软件123' }),
        );
      }, 700);
      return;
    }
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.end(`<!doctype html><html><body><main id="app">
      <button type="button" id="go">登录中…</button>
    </main>
    <script>
      fetch('/config.json')
        .then((response) => response.json())
        .then((config) => {
          document.title = config.product + '·登录';
          document.getElementById('app').innerHTML =
            '<form><input placeholder="请输入账号">' +
            '<button type="button" id="go">登录</button></form>';
        });
    </script></body></html>`);
  });
  const manager = new BrowserManager();
  try {
    const browser = await session(manager, host.origin);
    const started = Date.now();
    const navigation = await browser.executeTool({
      name: 'navigate',
      args: { url: `${host.origin}/login` },
    });
    const elapsedMs = Date.now() - started;
    assert.equal(navigation.status, 'succeeded');
    const snapshot = navigation.data;
    assert.equal(snapshot.settled, undefined, 'the page had finished');
    assert.equal(snapshot.title, '柔性灰度APT攻击粘随与压制软件123·登录');
    const button = snapshot.nodes.find(
      (node) => node.role === 'button' && node.visible,
    );
    assert.equal(button.name, '登录', 'the rendered button, not the shell one');
    assert.ok(
      snapshot.nodes.some((node) => node.placeholder === '请输入账号'),
      'the rendered form is part of the observation',
    );
    assert.ok(
      elapsedMs >= 700,
      `the observation waited for the config request (${elapsedMs} ms)`,
    );

    // The click on the observed button works: the observation is not stale.
    const clicked = await browser.executeTool({
      name: 'click',
      args: { target: target(snapshot, button) },
    });
    assert.equal(clicked.status, 'succeeded', clicked.reasonCode ?? '');
    await browser.close();
  } finally {
    await manager.close();
    await host.close();
  }
});

test('same-address navigate really reloads three times without weakening inert-click protection', async () => {
  let loads = 0;
  const host = await listen((req, res) => {
    if (req.url === '/login') loads++;
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.end(
      '<!doctype html><html><body><button type="button">登录</button></body></html>',
    );
  });
  const manager = new BrowserManager();
  try {
    const browser = await session(manager, host.origin);
    let snapshot;
    for (let i = 0; i < 4; i++) {
      const navigation = await browser.executeTool({
        name: 'navigate',
        args: { url: `${host.origin}/login` },
      });
      assert.equal(navigation.status, 'succeeded', navigation.reasonCode ?? '');
      snapshot = navigation.data;
    }
    assert.equal(
      loads,
      4,
      'initial load plus three fresh HTTP document requests',
    );
    for (let i = 0; i < 3; i++) {
      const button = snapshot.nodes.find((node) => node.role === 'button');
      const result = await browser.executeTool({
        name: 'click',
        args: { target: target(snapshot, button) },
      });
      assert.equal(result.status, i < 2 ? 'succeeded' : 'failed');
      if (i < 2) snapshot = result.data;
      else assert.equal(result.reasonCode, 'REPEATED_ACTION_LIMIT');
    }
    await browser.close();
  } finally {
    await manager.close();
    await host.close();
  }
});

test('a static page only pays the quiet window', async () => {
  const host = await listen((_req, res) => {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.end(
      '<!doctype html><html><body><main><button type="button">登录</button></main></body></html>',
    );
  });
  const manager = new BrowserManager();
  try {
    const browser = await session(manager, host.origin);
    const started = Date.now();
    const navigation = await browser.executeTool({
      name: 'navigate',
      args: { url: host.origin },
    });
    const elapsedMs = Date.now() - started;
    assert.equal(navigation.status, 'succeeded');
    assert.equal(navigation.data.settled, undefined);
    assert.ok(
      elapsedMs >= 250,
      `the quiet window is waited out (${elapsedMs} ms)`,
    );
    assert.ok(
      elapsedMs < 1400,
      `a page that stops moving is not held to the cap (${elapsedMs} ms)`,
    );
    await browser.close();
  } finally {
    await manager.close();
    await host.close();
  }
});

test('a page that keeps mutating stops at the navigation cap and says so', async () => {
  const host = await listen((_req, res) => {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.end(`<!doctype html><html><body><main>
      <button type="button">登录</button>
      <ul id="list"></ul>
    </main>
    <script>
      // A live list: the page never stops restructuring itself.
      const list = document.getElementById('list');
      setInterval(() => {
        const item = document.createElement('li');
        item.textContent = '心跳 ' + Date.now();
        list.append(item);
        if (list.children.length > 5) list.firstElementChild.remove();
      }, 100);
    </script></body></html>`);
  });
  const manager = new BrowserManager();
  try {
    const browser = await session(manager, host.origin);
    const started = Date.now();
    const navigation = await browser.executeTool({
      name: 'navigate',
      args: { url: host.origin },
    });
    const elapsedMs = Date.now() - started;
    assert.equal(navigation.status, 'succeeded');
    assert.equal(
      navigation.data.settled,
      false,
      'the observation admits the page was still changing',
    );
    assert.ok(
      elapsedMs < 4500,
      `the wait stays bounded by the cap (${elapsedMs} ms)`,
    );
    await browser.close();
  } finally {
    await manager.close();
    await host.close();
  }
});

test('same-document observe, click, scroll, hash navigation, and forceFresh retain main-document responseStatus while cross-document 404 or about:blank updates it', async () => {
  const host = await listen((req, res) => {
    if (req.url === '/missing') {
      res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><html><body><p>未找到页面</p></body></html>');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><html><body style="min-height: 1600px">
      <main>
        <button type="button" id="open-modal" onclick="location.hash='#modal';document.getElementById('dlg').hidden=false">打开详情</button>
        <div id="dlg" hidden>详情内容</div>
        <a href="/missing" id="go-missing">跳转404</a>
      </main>
    </body></html>`);
  });
  const manager = new BrowserManager();
  try {
    const browser = await session(manager, host.origin);
    const initialBlank = await browser.getSnapshot();
    assert.equal(initialBlank.responseStatus, null);

    const nav = await browser.executeTool({
      name: 'navigate',
      args: { url: `${host.origin}/list` },
    });
    assert.equal(nav.status, 'succeeded');
    assert.equal(nav.data.responseStatus, 200);

    const observed = await browser.executeTool({
      name: 'observe',
      args: { pageId: nav.data.pageId },
    });
    assert.equal(observed.status, 'succeeded');
    assert.equal(observed.data.responseStatus, 200);

    const modalBtn = observed.data.nodes.find(
      (node) => node.role === 'button' && node.name === '打开详情',
    );
    assert.ok(modalBtn);
    const clicked = await browser.executeTool({
      name: 'click',
      args: { target: target(observed.data, modalBtn) },
    });
    assert.equal(clicked.status, 'succeeded');
    assert.equal(clicked.data.responseStatus, 200);

    const scrolled = await browser.executeTool({
      name: 'scroll',
      args: { pageId: clicked.data.pageId, direction: 'down', pixels: 240 },
    });
    assert.equal(scrolled.status, 'succeeded');
    assert.equal(scrolled.data.responseStatus, 200);

    const hashNav = await browser.executeTool({
      name: 'navigate',
      args: { url: `${host.origin}/list#section-2` },
    });
    assert.equal(hashNav.status, 'succeeded');
    assert.equal(hashNav.data.responseStatus, 200);

    const fresh200 = await browser.getSnapshot({ forceFresh: true });
    assert.equal(fresh200.responseStatus, 200);

    const link404 = fresh200.nodes.find(
      (node) => node.role === 'link' && node.name === '跳转404',
    );
    assert.ok(link404);
    const clicked404 = await browser.executeTool({
      name: 'click',
      args: { target: target(fresh200, link404) },
    });
    assert.equal(clicked404.status, 'succeeded');
    assert.equal(clicked404.data.responseStatus, 404);

    const fresh404 = await browser.getSnapshot({ forceFresh: true });
    assert.equal(fresh404.responseStatus, 404);

    await browser.getPage().goto('about:blank');
    const resetBlank = await browser.getSnapshot({ forceFresh: true });
    assert.equal(resetBlank.responseStatus, null);

    await browser.close();
  } finally {
    await manager.close();
    await host.close();
  }
});
