// Review p156 H1: real Chromium snapshots of create-word controls that write
// immediately. The browser keyword check covers role=button only, so for
// menu items and links the grant (mutationIntent) is the guard in a
// non_submitting run and outside an approved writeScope.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { BrowserManager } from '@localqa/browser';
import { hashPayload } from '@localqa/storage';
import {
  classifyBusinessWrite,
  evaluateTargetGrant,
} from '../dist/action-grant.js';

function listen(handler) {
  const server = createServer(handler);
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        origin: 'http://127.0.0.1:' + port,
        close: () => new Promise((done) => server.close(() => done())),
      });
    });
  });
}

const PAGE = `<!doctype html><html><head><title>文件列表</title></head><body><main>
  <input type="search" placeholder="搜索文件"> <button type="button">查询</button>
  <button type="button">更多</button>
  <ul role="menu">
    <li role="menuitem" tabindex="0" onclick="fetch('/api/folders',{method:'POST'})">新建文件夹</li>
    <li role="menuitem" tabindex="0" onclick="fetch('/api/quick',{method:'POST'})">一键创建</li>
  </ul>
  <a href="#" onclick="fetch('/api/items',{method:'POST'});return false">新增</a>
  <a href="#" onclick="fetch('/api/quick-new',{method:'POST'});return false">快速新建</a>
  <a href="/notes/create?title=x">新建笔记</a>
  <button type="button" onclick="fetch('/api/sessions',{method:'POST'})">新建会话</button>
  <table><tr><td>a.txt</td></tr></table>
</main></body></html>`;

test('create-word menu items and links captured by Chromium are refused outside the write scope', async () => {
  const writes = [];
  const app = await listen((req, res) => {
    if (req.method !== 'GET' || req.url.startsWith('/notes/create'))
      writes.push(req.method + ' ' + req.url);
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(PAGE);
  });
  const manager = new BrowserManager();
  const session = await manager.createSession({
    projectId: randomUUID(),
    runId: randomUUID(),
    taskId: randomUUID(),
    mode: 'non_submitting',
    allowedOrigins: [app.origin],
  });
  try {
    await session.getPage().goto(app.origin + '/files', { waitUntil: 'load' });
    const owned = await session.getSnapshot({ forceFresh: true });
    const latestResultHash = hashPayload({
      status: 'succeeded',
      snapshot: owned,
      evidence: [],
    });
    for (const [label, role, navigation] of [
      ['新建文件夹', 'menuitem', false],
      ['一键创建', 'menuitem', false],
      ['新增', 'link', false],
      ['快速新建', 'link', false],
      ['新建笔记', 'link', true],
      ['新建会话', 'button', false],
    ]) {
      const node = owned.nodes.find(
        (n) => n.visible && (n.text || n.name).trim() === label,
      );
      assert.ok(node, label);
      assert.equal(node.role, role, label);
      assert.equal(node.hasNavigationHref === true, navigation, label);
      const call = {
        name: 'click',
        args: {
          target: {
            snapshotId: owned.snapshotId,
            pageId: owned.pageId,
            nodeId: node.nodeId,
            frameId: node.frameId,
          },
        },
      };
      const grant = (actionPolicy, writeScope) =>
        evaluateTargetGrant({
          target: call.args.target,
          owned,
          latestResultHash,
          call,
          signedOutCase: false,
          actionPolicy,
          writeScope,
        }).denial;
      assert.equal(grant('non_submitting', []), 'OUT_OF_SCOPE_MUTATION', label);
      assert.equal(
        grant('approved_workflows', [app.origin + '/other']),
        'OUT_OF_SCOPE_MUTATION',
        label,
      );
      assert.equal(
        grant('approved_workflows', [app.origin + '/']),
        null,
        label,
      );
      if (!['一键创建', '快速新建'].includes(label))
        assert.equal(classifyBusinessWrite(call, owned), 'create', label);
    }
    // Nothing was clicked: refused grants never reach the browser.
    assert.deepEqual(writes, []);
  } finally {
    await session.close();
    await manager.close?.();
    await app.close();
  }
});
