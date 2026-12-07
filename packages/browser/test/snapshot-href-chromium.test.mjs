import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { validateContract } from '@localqa/contracts';
import { BrowserManager } from '../dist/index.js';

function listen(handler) {
  const server = createServer(handler);
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      resolve({
        origin: `http://127.0.0.1:${address.port}`,
        close: () => new Promise((done) => server.close(() => done())),
      });
    });
  });
}

test('real Chromium snapshot projects normalized same-origin href across main and child frames while filtering cross-origin, pseudo protocols, fragments, and hidden links', async () => {
  const foreign = await listen((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><title>Foreign</title><p>External</p>');
  });
  let mainOrigin = '';
  const app = await listen((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    if (req.url === '/subframe.html') {
      res.end(`<!doctype html><html><body>
        <a href="sub-users.html">子帧账号列表</a>
        <a href="${foreign.origin}/escape">子帧外链</a>
      </body></html>`);
      return;
    }
    res.end(`<!doctype html><html><head><title>靶场导航首页</title></head><body>
      <nav>
        <a href="fix-01-table.html">列表与表格</a>
        <a href="/system/config?tab=audit&token=live-secret-token#top">系统配置</a>
        <a href="http://user:pwd@${new URL(mainOrigin).host}/logs">操作日志</a>
        <a href="#">空锚点</a>
        <a href="#details-tab">页内Tab</a>
        <a href="javascript:void(0)">脚本动作</a>
        <a href="mailto:qa@example.com">邮件反馈</a>
        <a href="tel:4008000000">电话支持</a>
        <a href="data:text/plain,hello">内联数据</a>
        <a href="blob:${mainOrigin}/abcd-1234">Blob资源</a>
        <a href="${foreign.origin}/phish">外部站点</a>
        <a href="/hidden-route" style="display:none">隐藏链接</a>
      </nav>
      <iframe name="navframe" src="/subframe.html"></iframe>
    </body></html>`);
  });
  mainOrigin = app.origin;

  const manager = new BrowserManager();
  const session = await manager.createSession({
    projectId: randomUUID(),
    runId: randomUUID(),
    taskId: randomUUID(),
    mode: 'non_submitting',
  });
  try {
    await session.getPage().goto(`${app.origin}/`, { waitUntil: 'load' });
    const snapshot = await session.getSnapshot({ forceFresh: true });
    assert.equal(validateContract('BrowserSnapshot', snapshot).success, true);

    const byLabel = new Map(
      snapshot.nodes.map((n) => [(n.text || n.name).trim(), n]),
    );
    assert.equal(
      byLabel.get('列表与表格')?.href,
      `${app.origin}/fix-01-table.html`,
    );
    assert.equal(
      byLabel.get('系统配置')?.href,
      `${app.origin}/system/config?tab=audit&token=%5Bredacted%5D`,
    );
    assert.equal(byLabel.get('操作日志')?.href, `${app.origin}/logs`);
    assert.equal(
      byLabel.get('子帧账号列表')?.href,
      `${app.origin}/sub-users.html`,
    );

    for (const omitted of [
      '空锚点',
      '页内Tab',
      '脚本动作',
      '邮件反馈',
      '电话支持',
      '内联数据',
      'Blob资源',
      '外部站点',
      '子帧外链',
      '隐藏链接',
    ]) {
      assert.equal(byLabel.get(omitted)?.href, undefined, omitted);
    }
    assert.doesNotMatch(
      JSON.stringify(snapshot),
      /live-secret-token|user:pwd|#top/u,
    );
  } finally {
    await session.close();
    await manager.close?.();
    await app.close();
    await foreign.close();
  }
});
