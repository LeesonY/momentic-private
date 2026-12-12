// Review p156 / P5: browser evidence that a classified click used no write
// channel. Production 52665f97 / a7dd052d: 新建Workflow on a list page only
// opened a blank form, the SPA changed its route and the create became
// ACTION_OUTCOME_UNKNOWN. Every write channel must still count as a write.
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { BrowserManager } from '../dist/index.js';

function listen(handler) {
  const server = createServer(handler);
  const sockets = new Set();
  let frames = 0;
  server.on('upgrade', (req, socket) => {
    const accept = createHash('sha1')
      .update(
        req.headers['sec-websocket-key'] +
          '258EAFA5-E914-47DA-95CA-C5AB0DC85B11',
      )
      .digest('base64');
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' +
        accept +
        '\r\n\r\n',
    );
    sockets.add(socket);
    socket.on('data', () => {
      frames += 1;
    });
    socket.on('error', () => {});
    socket.on('close', () => sockets.delete(socket));
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        origin: 'http://127.0.0.1:' + port,
        frames: () => frames,
        close: () =>
          new Promise((done) => {
            for (const socket of sockets) socket.destroy();
            server.close(() => done());
          }),
      });
    });
  });
}

const LIST = (
  origin,
) => `<!doctype html><html><head><title>Agent 管理</title></head><body><main>
  <input type="search" placeholder="搜索名称"> <button type="button">查询</button>
  <button type="button" id="new-agent">新建Agent</button>
  <button type="button" id="new-workflow">新建Workflow</button>
  <button type="button" id="quick">一键创建</button>
  <button type="button" id="socket">新建会话</button>
  <button type="button" id="popup">新建窗口</button>
  <form method="get" action="/search"><input name="q" value="x"><button type="submit">新建查询</button></form>
  <table><tr><td>agent-1</td></tr></table>
  <div id="drawer"></div>
</main><script>
  const ws = new WebSocket('${origin.replace('http', 'ws')}/ws');
  document.getElementById('new-agent').addEventListener('click', async () => {
    history.pushState({}, '', '/agents/new');
    const options = await fetch('/api/agent-options').then((r) => r.text());
    document.getElementById('drawer').innerHTML =
      '<div role="dialog" aria-label="新建Agent"><label>名称<input id="name"></label><span>' + options +
      '</span><button type="button" id="cancel">取消</button><button type="button">确定</button></div>';
    document.getElementById('cancel').addEventListener('click', () => {
      document.getElementById('drawer').innerHTML = '';
      history.back();
    });
    history.replaceState({}, '', '/agents/new?mode=create');
  });
  document.getElementById('new-workflow').addEventListener('click', () => {
    location.href = '/workflows/create';
  });
  document.getElementById('quick').addEventListener('click', () => {
    fetch('/api/quick', { method: 'POST', body: '{}' });
  });
  document.getElementById('socket').addEventListener('click', () => ws.send('create'));
  document.getElementById('popup').addEventListener('click', () => window.open('/agents/new'));
</script></body></html>`;

const WORKFLOW = `<!doctype html><html><head><title>新建 Workflow</title></head><body><main>
  <label>名称<input id="name"></label><button type="button">取消</button><button type="button">创建</button>
</main><script>history.replaceState({}, '', '/workflows/create?step=1');</script></body></html>`;

async function harness() {
  const writes = [];
  let origin = '';
  const app = await listen((req, res) => {
    if (req.method !== 'GET') writes.push(req.method + ' ' + req.url);
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    if (req.url.startsWith('/api/agent-options')) return res.end('类型: 通用');
    if (req.url.startsWith('/workflows/create')) return res.end(WORKFLOW);
    if (req.url.startsWith('/api/') || req.url.startsWith('/search'))
      return res.end('ok');
    res.end(LIST(origin));
  });
  origin = app.origin;
  const manager = new BrowserManager();
  const session = await manager.createSession({
    projectId: randomUUID(),
    runId: randomUUID(),
    taskId: randomUUID(),
    mode: 'approved_workflows',
    writeScope: [origin + '/'],
    allowedOrigins: [origin],
  });
  const targetOf = (snap, node) => ({
    snapshotId: snap.snapshotId,
    pageId: snap.pageId,
    nodeId: node.nodeId,
    frameId: node.frameId,
  });
  const click = async (label) => {
    await session.getPage().goto(origin + '/agents', { waitUntil: 'load' });
    await session.getPage().waitForTimeout(150); // let the WebSocket open
    const snap = await session.getSnapshot({ forceFresh: true });
    const node = snap.nodes.find(
      (n) => n.visible && (n.text || n.name).trim() === label,
    );
    assert.ok(node, label);
    const phases = [];
    const evidence = [];
    const before = writes.length;
    const result = await session.executeTool(
      { name: 'click', args: { target: targetOf(snap, node) } },
      {
        onWritePhase: (phase) => phases.push(phase),
        onWriteEvidence: (value) => evidence.push(value),
      },
    );
    return { result, phases, evidence, writes: writes.slice(before) };
  };
  return {
    app,
    session,
    click,
    targetOf,
    close: async () => {
      await session.close();
      await manager.close?.();
      await app.close();
    },
  };
}

test('P5: 新建Agent opening a blank drawer (SPA route changes, GET fetch) proves no write; 取消 follows', async () => {
  const h = await harness();
  try {
    const open = await h.click('新建Agent');
    assert.equal(open.result.status, 'succeeded');
    assert.deepEqual(open.evidence, [{ mutationObserved: false }]);
    assert.deepEqual(open.writes, []);
    const snap = await h.session.getSnapshot({ forceFresh: true });
    const cancel = snap.nodes.find(
      (n) => n.visible && n.text.trim() === '取消',
    );
    assert.ok(cancel, 'the blank drawer is open');
    const closed = await h.session.executeTool({
      name: 'click',
      args: { target: h.targetOf(snap, cancel) },
    });
    assert.equal(closed.status, 'succeeded');
  } finally {
    await h.close();
  }
});

test('P5: 新建Workflow opening a create page by GET navigation plus a route change proves no write', async () => {
  const h = await harness();
  try {
    const open = await h.click('新建Workflow');
    assert.equal(open.result.status, 'succeeded');
    assert.deepEqual(open.phases, ['pre_dispatch', 'dispatching']);
    assert.deepEqual(open.evidence, [{ mutationObserved: false }]);
    assert.deepEqual(open.writes, []);
  } finally {
    await h.close();
  }
});

test('every write channel keeps the write: POST, WebSocket frame, native form submission, new page', async () => {
  const h = await harness();
  try {
    const post = await h.click('一键创建');
    assert.deepEqual(post.evidence, [{ mutationObserved: true }]);
    assert.ok(!post.phases.includes('unconfirmed'), post.phases.join(','));
    assert.deepEqual(post.writes, ['POST /api/quick']);

    const framesBefore = h.app.frames();
    const socket = await h.click('新建会话');
    assert.deepEqual(socket.evidence, [
      { mutationObserved: true, outcomeUnknown: true },
    ]);
    assert.ok(socket.phases.includes('unconfirmed'), socket.phases.join(','));
    assert.ok(h.app.frames() > framesBefore, 'the frame reached the server');

    const form = await h.click('新建查询');
    assert.deepEqual(form.evidence, [
      { mutationObserved: true, outcomeUnknown: true },
    ]);
    assert.ok(form.phases.includes('unconfirmed'), form.phases.join(','));

    const popup = await h.click('新建窗口');
    assert.deepEqual(popup.evidence, [
      { mutationObserved: true, outcomeUnknown: true },
    ]);
    assert.ok(popup.phases.includes('unconfirmed'), popup.phases.join(','));
  } finally {
    await h.close();
  }
});

test('ordinary clicks never start the evidence watch', async () => {
  const h = await harness();
  try {
    await h.session
      .getPage()
      .goto(h.app.origin + '/agents', { waitUntil: 'load' });
    const snap = await h.session.getSnapshot({ forceFresh: true });
    const node = snap.nodes.find((n) => n.visible && n.text.trim() === '查询');
    const evidence = [];
    const result = await h.session.executeTool(
      { name: 'click', args: { target: h.targetOf(snap, node) } },
      { onWriteEvidence: (value) => evidence.push(value) },
    );
    assert.equal(result.status, 'succeeded');
    assert.deepEqual(evidence, [], 'only together with onWritePhase');
  } finally {
    await h.close();
  }
});
