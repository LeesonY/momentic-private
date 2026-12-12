/* global window */
// Real Chromium, built Session/Executor, and local HTTP fixtures only. The
// phase callback reports observation confidence, not a database commit.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { BrowserManager, WaitAndRecoveryManager } from '../dist/index.js';

const TEST_OPTIONS = { timeout: 40_000 };
const DRAFT = '待保存的测试记录';
const RECEIPT = '测试记录已保存';
const CONFIRM_MESSAGE = '确认保存这条测试记录？';
const HEADERS_RECEIVED = '已收到响应头';
const POST_REDIRECT_GET = ['GET /start', 'POST /save', 'GET /saved'];
const RESULT_KEYS = [
  'actionId',
  'data',
  'evidenceRefs',
  'reasonCode',
  'requestId',
  'status',
];

function html(title, body, script = '') {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<title>${title}</title></head><body><main>${body}</main>
${script ? `<script>${script}</script>` : ''}</body></html>`;
}

function savePage({ newTab = false, script } = {}) {
  return html(
    DRAFT,
    `<h1 id="state">${DRAFT}</h1>
     <form method="post" action="/save"${newTab ? ' target="_blank"' : ''}>
       <button type="submit">保存</button>
     </form>`,
    script,
  );
}

// An async POST lets the click return before the response body finishes. A
// navigation-blocking click would exercise the driver's timeout instead.
const FETCH_SAVE = `
  document.querySelector('form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const state = document.getElementById('state');
    try {
      const response = await fetch('/save', { method: 'POST' });
      state.textContent = '${HEADERS_RECEIVED}';
      await response.text();
      state.textContent = '已读完响应体';
    } catch {
      state.textContent = '读响应失败';
    }
  });`;

function sendHtml(res, body) {
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(body);
}

function receiptRoutes(script) {
  return {
    'POST /save': (res) => res.writeHead(303, { Location: '/saved' }).end(),
    'GET /saved': (res) =>
      sendHtml(res, html(RECEIPT, `<h1 id="receipt">${RECEIPT}</h1>`, script)),
  };
}

async function fixture(t, start, routes, mode = 'approved_workflows') {
  const requests = [];
  const server = createServer((req, res) => {
    req.resume();
    const key = `${req.method} ${req.url}`;
    if (key === 'GET /favicon.ico') return res.writeHead(204).end();
    requests.push(key);
    res.setHeader('Cache-Control', 'no-store');
    if (key === 'GET /start') return sendHtml(res, start);
    if (routes[key]) return routes[key](res);
    res.writeHead(404).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  const manager = new BrowserManager();
  t.after(async () => {
    try {
      await manager.close();
    } finally {
      const closed = new Promise((resolve) => server.close(resolve));
      server.closeAllConnections(); // Some fixture responses never end.
      await closed;
    }
  });
  const session = await manager.createSession({
    projectId: randomUUID(),
    runId: randomUUID(),
    taskId: randomUUID(),
    allowedOrigins: [origin],
    mode,
    ...(mode === 'approved_workflows' ? { writeScope: [origin] } : {}),
  });
  const result = await session.executeTool({
    name: 'navigate',
    args: { url: `${origin}/start` },
  });
  assertSucceeded(result);
  return { session, origin, requests, before: result.data };
}

function assertSucceeded(result) {
  assert.equal(result.status, 'succeeded', result.reasonCode ?? undefined);
  assert.equal(result.reasonCode, null);
  assert.deepEqual(Object.keys(result).sort(), RESULT_KEYS);
}

function assertVisible(snapshot, label) {
  assert.ok(
    snapshot.nodes.some(
      (node) => node.visible && (node.text === label || node.name === label),
    ),
    `snapshot includes visible ${label}`,
  );
}

function target(snapshot, node) {
  assert.ok(node?.visible && node.enabled, 'target is visible and operable');
  return {
    snapshotId: snapshot.snapshotId,
    pageId: snapshot.pageId,
    frameId: node.frameId,
    nodeId: node.nodeId,
  };
}

function click(snapshot, label, args = {}) {
  const button = snapshot.nodes.find(
    (node) => node.role === 'button' && node.name === label && node.visible,
  );
  assert.ok(button, `button ${label} exists`);
  return { name: 'click', args: { target: target(snapshot, button), ...args } };
}

async function save({ session, before }, args) {
  const tool = click(before, '保存', args);
  const phases = [];
  const started = performance.now();
  const result = await session.executeTool(tool, {
    onWritePhase: (phase) => phases.push(phase),
  });
  const elapsedMs = performance.now() - started;
  assertSucceeded(result);
  return { snapshot: result.data, phases, elapsedMs };
}

function assertPhases(phases, unconfirmed = false) {
  assert.deepEqual(phases, [
    'pre_dispatch',
    'dispatching',
    ...(unconfirmed ? ['unconfirmed'] : []),
  ]);
}

function assertReceipt(snapshot, url) {
  assert.equal(snapshot.displayUrl, url);
  assert.equal(snapshot.title, RECEIPT);
  assertVisible(snapshot, RECEIPT);
}

test(
  'opt-in 保存 observes the POST → 303 → GET receipt',
  TEST_OPTIONS,
  async (t) => {
    const host = await fixture(t, savePage(), receiptRoutes());
    const { snapshot, phases } = await save(host);
    assertPhases(phases);
    assertReceipt(snapshot, `${host.origin}/saved`);
    assert.deepEqual(host.requests, POST_REDIRECT_GET);
  },
);

test(
  'a completed POST remains known through list navigation, sustained DOM updates and failed polling GETs, then edit/delete continue',
  TEST_OPTIONS,
  async (t) => {
    const listPage = html(
      '记录列表',
      `<h1 id="state">记录列表</h1><div id="pulse"></div>
       <button type="button" id="edit">编辑</button>
       <button type="button" id="delete">删除</button>`,
      `setInterval(() => {
         const node = document.createElement('i');
         document.getElementById('pulse').appendChild(node);
         setTimeout(() => node.remove(), 5);
       }, 30);
       setInterval(() => fetch('/poll').catch(() => {}), 100);
       document.getElementById('edit').onclick = async () => {
         await (await fetch('/edit', { method: 'POST' })).text();
         document.getElementById('state').textContent = '编辑完成';
       };
       document.getElementById('delete').onclick = async () => {
         await (await fetch('/delete', { method: 'DELETE' })).text();
         document.getElementById('state').textContent = '清理完成';
       };`,
    );
    const host = await fixture(
      t,
      savePage({
        script: `document.querySelector('form').addEventListener('submit', async (event) => {
          event.preventDefault();
          await (await fetch('/save', { method: 'POST' })).text();
          window.location.href = '/list';
        });`,
      }),
      {
        'POST /save': (res) => res.writeHead(200).end('saved'),
        'GET /list': (res) => sendHtml(res, listPage),
        'GET /poll': (res) => res.writeHead(502).end('poll unavailable'),
        'POST /edit': (res) => res.writeHead(200).end('edited'),
        'DELETE /delete': (res) => res.writeHead(200).end('deleted'),
      },
    );
    const saved = await save(host);
    assert.equal(saved.snapshot.displayUrl, `${host.origin}/list`);
    assert.equal(saved.snapshot.title, '记录列表');
    assertPhases(saved.phases);
    assert.equal(
      saved.snapshot.settled,
      false,
      'DOM churn only degrades the observation',
    );
    const edited = await host.session.executeTool(
      click(saved.snapshot, '编辑'),
      {
        onWritePhase: (phase) => saved.phases.push(phase),
      },
    );
    assertSucceeded(edited);
    const deleted = await host.session.executeTool(click(edited.data, '删除'), {
      onWritePhase: (phase) => saved.phases.push(phase),
    });
    assertSucceeded(deleted);
    assertVisible(deleted.data, '清理完成');
    assert.ok(!saved.phases.includes('unconfirmed'), saved.phases.join(','));
    assert.deepEqual(host.requests.slice(0, 4), [
      'GET /start',
      'POST /save',
      'GET /list',
      'GET /poll',
    ]);
    assert.ok(host.requests.includes('POST /edit'));
    assert.ok(host.requests.includes('DELETE /delete'));
  },
);

test(
  'a completed HTTP 500 is a known response and the observed error remains available',
  TEST_OPTIONS,
  async (t) => {
    const host = await fixture(
      t,
      savePage({
        script: `document.querySelector('form').addEventListener('submit', async (event) => {
          event.preventDefault();
          const response = await fetch('/save', { method: 'POST' });
          await response.text();
          document.getElementById('state').textContent = 'HTTP ' + response.status;
        });`,
      }),
      {
        'POST /save': (res) =>
          res
            .writeHead(500, { 'Content-Type': 'text/plain' })
            .end('save rejected'),
      },
    );
    const { snapshot, phases } = await save(host);
    assertPhases(phases);
    assertVisible(snapshot, 'HTTP 500');
    assert.deepEqual(host.requests, ['GET /start', 'POST /save']);
  },
);

test(
  'a failed POST connection remains outcome unknown',
  TEST_OPTIONS,
  async (t) => {
    const host = await fixture(t, savePage({ script: FETCH_SAVE }), {
      'POST /save': (res) => res.socket.destroy(),
    });
    const { snapshot, phases } = await save(host);
    assertPhases(phases, true);
    assertVisible(snapshot, '读响应失败');
    // Chromium itself may resend a POST once when a reused connection is
    // reset before any response byte; the page and platform sent it once.
    assert.equal(host.requests[0], 'GET /start');
    assert.ok(
      host.requests.length >= 2 &&
        host.requests.slice(1).every((r) => r === 'POST /save'),
      host.requests.join(','),
    );
  },
);

test(
  'POST response with headers but no body end is unconfirmed, without replay',
  TEST_OPTIONS,
  async (t) => {
    const host = await fixture(t, savePage({ script: FETCH_SAVE }), {
      'POST /save': (res) => {
        res.writeHead(200, {
          'Content-Type': 'text/plain; charset=utf-8',
          'X-Content-Type-Options': 'nosniff',
        });
        res.write('partial body'); // Keep the request pending until teardown.
      },
    });
    const { snapshot, phases, elapsedMs } = await save(host);
    assertPhases(phases, true);
    assertVisible(snapshot, HEADERS_RECEIVED);
    assert.ok(
      elapsedMs >= 2400,
      `returned before the write wait cap: ${elapsedMs} ms`,
    );
    assert.deepEqual(host.requests, ['GET /start', 'POST /save']); // Exactly one POST.
  },
);

test(
  'a target=_blank save is unconfirmed even when the new tab gets its receipt',
  TEST_OPTIONS,
  async (t) => {
    const host = await fixture(t, savePage({ newTab: true }), receiptRoutes());
    const context = host.session.getPage().context();
    const [popup, { phases }] = await Promise.all([
      context.waitForEvent('page', { timeout: 8_000 }),
      save(host),
    ]);
    await popup.waitForURL(`${host.origin}/saved`, {
      waitUntil: 'domcontentloaded',
      timeout: 8_000,
    });
    assert.equal(await popup.title(), RECEIPT);
    assert.equal(host.session.getPage().url(), `${host.origin}/start`);
    assertPhases(phases, true);
    assert.deepEqual(host.requests, POST_REDIRECT_GET);
  },
);

test(
  'main-frame navigation during capture never confirms a mixed-document snapshot',
  TEST_OPTIONS,
  async (t) => {
    const host = await fixture(t, savePage({ script: FETCH_SAVE }), {
      'POST /save': (res) => res.writeHead(204).end(),
      'GET /replacement': (res) =>
        sendHtml(res, html(RECEIPT, `<h1>${RECEIPT}</h1>`)),
    });
    const page = host.session.getPage();
    const replacement = `${host.origin}/replacement`;
    const readTitle = page.title.bind(page);
    let reads = 0;
    let firstTitle;
    let replacementStatus;
    // Capture already read page.url() when it asks for the title. Let the
    // real Chromium title read complete, then replace the document before node
    // extraction. This schedules the race without faking any browser evidence.
    t.mock.method(page, 'title', async () => {
      const title = await readTitle();
      if (++reads === 1) {
        firstTitle = title;
        const response = await page.goto(replacement, {
          waitUntil: 'domcontentloaded',
          timeout: 8_000,
        });
        replacementStatus = response?.status();
      }
      return title;
    });

    const { snapshot, phases } = await save(host);
    assert.equal(firstTitle, DRAFT, 'capture started in the old document');
    assert.equal(
      replacementStatus,
      200,
      'the real navigation committed during capture',
    );
    assert.equal(page.url(), replacement);
    const unconfirmed = phases.includes('unconfirmed');
    assertPhases(phases, unconfirmed);
    if (!unconfirmed) {
      assert.ok(reads >= 2, 'confirmation requires a new capture');
      assertReceipt(snapshot, replacement);
      assert.ok(
        !snapshot.nodes.some(
          (node) => node.role === 'button' && node.name === '保存',
        ),
      );
      assert.notEqual(snapshot.settled, false);
    }
    assert.deepEqual(host.requests, [
      'GET /start',
      'POST /save',
      'GET /replacement',
    ]);
  },
);

test(
  'accepting a native confirm submits once and observes the save normally',
  TEST_OPTIONS,
  async (t) => {
    const host = await fixture(
      t,
      savePage({
        script: `
          document.querySelector('form').addEventListener('submit', (event) => {
            if (!window.confirm('${CONFIRM_MESSAGE}')) event.preventDefault();
          });`,
      }),
      receiptRoutes(),
    );
    const { snapshot, phases } = await save(host, { onDialog: 'accept' });
    assertPhases(phases);
    assertReceipt(snapshot, `${host.origin}/saved`);
    assert.deepEqual(
      snapshot.dialogs?.map(({ type, message, outcome }) => ({
        type,
        message,
        outcome,
      })),
      [{ type: 'confirm', message: CONFIRM_MESSAGE, outcome: 'accepted' }],
    );
    assert.deepEqual(host.requests, POST_REDIRECT_GET);
  },
);

const LEGACY_PAGE = html(
  '普通列表',
  `<button type="button" id="menu-toggle">展开菜单</button>
   <p id="menu" hidden>菜单已展开</p>
   <button type="button" id="next">下一页</button>
   <h1 id="page-number">第 1 页</h1>
   <div class="el-select"><div class="el-input el-input--suffix">
     <input class="el-input__inner" data-testid="element-trigger" readonly
       placeholder="事件状态" value="全部事件">
   </div><div class="el-select-dropdown el-popper" id="options" hidden>
     <ul><li class="el-select-dropdown__item">已分析事件</li></ul>
   </div></div>`,
  `window.fixture = { menu: 0, next: 0, opened: 0, picked: 0 };
   document.getElementById('menu-toggle').addEventListener('click', () => {
     window.fixture.menu++;
     document.getElementById('menu').hidden = false;
   });
   document.getElementById('next').addEventListener('click', () => {
     window.fixture.next++;
     document.getElementById('page-number').textContent = '第 2 页';
     // The pager moves immediately while the new page of items streams in.
     void fetch('/items?page=2').catch(() => {});
   });
   const trigger = document.querySelector('.el-input__inner');
   const options = document.getElementById('options');
   trigger.addEventListener('click', () => {
     window.fixture.opened++;
     trigger.parentElement.classList.add('is-focus');
     document.body.appendChild(options);
     options.hidden = false;
   });
   options.addEventListener('click', (event) => {
     const row = event.target.closest('.el-select-dropdown__item');
     if (!row) return;
     window.fixture.picked++;
     trigger.value = row.textContent.trim();
     trigger.parentElement.classList.remove('is-focus');
     options.hidden = true;
   });`,
);

async function legacyAction(t, session, tool, label) {
  const page = session.getPage();
  const context = page.context();
  const clickWait = tool.name === 'click';
  const expectedWaits = {
    beginNetworkSettle: clickWait ? 1 : 0,
    beginDomSettle: 1,
    watchWriteNetwork: 0,
    beginWriteDomSettle: 0,
  };
  const waits = Object.entries(expectedWaits).map(([name, expected]) => ({
    name,
    expected,
    // With no replacement implementation, the spy still runs the real waiter.
    calls: t.mock.method(WaitAndRecoveryManager.prototype, name).mock,
  }));
  const pageAdds = [];
  const contextAdds = [];
  const recordPage = (event) => pageAdds.push(event);
  const recordContext = (event) => contextAdds.push(event);
  const requestListeners = page.listenerCount('request');
  // Count even transient listeners that are cleaned up before the result.
  page.on('newListener', recordPage);
  context.on('newListener', recordContext);
  try {
    const started = performance.now();
    const result = await session.executeTool(tool); // Deliberately no callback.
    const elapsedMs = performance.now() - started;
    assertSucceeded(result);
    for (const { name, expected, calls } of waits)
      assert.equal(calls.callCount(), expected, `${label}: ${name} calls`);
    assert.deepEqual(contextAdds, [], `${label}: no new context listeners`);
    assert.deepEqual(
      pageAdds,
      clickWait ? ['request'] : [],
      `${label}: only the legacy click request listener is allowed`,
    );
    assert.equal(page.listenerCount('request'), requestListeners);
    // Leave headroom for Chromium RPCs in the worker; still below the 2.5 s
    // network cap. This is a smoke check, not an application latency SLA.
    assert.ok(elapsedMs < 2000, `${label} took ${elapsedMs} ms`);
    assert.notEqual(result.data.settled, false);
    return result.data;
  } finally {
    page.off('newListener', recordPage);
    context.off('newListener', recordContext);
    for (const { calls } of waits) calls.restore();
  }
}

test(
  'without a callback, menu, pagination and Element select keep legacy waits/listeners',
  TEST_OPTIONS,
  async (t) => {
    const { session, before, requests } = await fixture(
      t,
      LEGACY_PAGE,
      {
        'GET /items?page=2': (res) => {
          res.writeHead(200, {
            'Content-Type': 'text/plain; charset=utf-8',
            'X-Content-Type-Options': 'nosniff',
          });
          res.write('list body still streaming'); // A read need not wait for EOF.
        },
      },
      'non_submitting',
    );
    const menu = await legacyAction(
      t,
      session,
      click(before, '展开菜单'),
      'menu',
    );
    assertVisible(menu, '菜单已展开');
    const paged = await legacyAction(
      t,
      session,
      click(menu, '下一页'),
      'pagination',
    );
    assertVisible(paged, '第 2 页');
    const triggerId = 'testid_element-trigger';
    const trigger = paged.nodes.find((node) => node.nodeId === triggerId);
    assert.equal(trigger?.value, '全部事件');
    const selected = await legacyAction(
      t,
      session,
      {
        name: 'select_option',
        args: { target: target(paged, trigger), value: '已分析事件' },
      },
      'Element select',
    );
    assert.equal(
      selected.nodes.find((node) => node.nodeId === triggerId)?.value,
      '已分析事件',
    );
    assert.deepEqual(await session.getPage().evaluate(() => window.fixture), {
      menu: 1,
      next: 1,
      opened: 1,
      picked: 1,
    });
    assert.deepEqual(requests, ['GET /start', 'GET /items?page=2']);
  },
);

test(
  'main-frame hash change after a completed write affects only observation stability',
  TEST_OPTIONS,
  async (t) => {
    const host = await fixture(
      t,
      savePage(),
      receiptRoutes(`
        document.addEventListener('DOMContentLoaded', () => {
          window.location.hash = 'receipt';
        }, { once: true });
      `),
    );
    const { snapshot, phases } = await save(host);
    assertPhases(phases);
    assertReceipt(snapshot, `${host.origin}/saved#receipt`);
    assert.deepEqual(host.requests, POST_REDIRECT_GET);
  },
);
