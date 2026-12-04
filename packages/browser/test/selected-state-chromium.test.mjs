// The current page of a pager, the current tab or menu item and a checked box
// are reported as selected, so a judge can tell that paging or switching
// worked. Component libraries often mark them only with a state class.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { BrowserManager } from '../dist/index.js';

const PAGE = `<!doctype html><html><body><main>
  <ul class="el-pager"><li class="number">1</li><li class="number active">2</li><li class="number">3</li></ul>
  <ul class="ant-pagination"><li class="ant-pagination-item"><a>7</a></li><li class="ant-pagination-item ant-pagination-item-active"><a>8</a></li></ul>
  <div role="tablist"><div role="tab" aria-selected="false">普通攻击源</div><div role="tab" aria-selected="true">高危攻击源</div></div>
  <nav><a href="#a">总览</a><a href="#b" aria-current="page">威胁事件</a></nav>
  <label><input type="checkbox" checked> 只看未处置</label>
  <label><input type="checkbox"> 包含已关闭</label>
  <span class="status inactive">已停用</span>
  <span class="interactive-hint">提示</span>
</main></body></html>`;

test('the current page, tab, nav item and a checked box are selected; nothing else is', async () => {
  const manager = new BrowserManager();
  const session = await manager.createSession({
    projectId: randomUUID(),
    runId: randomUUID(),
    taskId: randomUUID(),
    mode: 'non_submitting',
  });
  try {
    await session.getPage().setContent(PAGE);
    const snapshot = await session.getSnapshot({ forceFresh: true });
    const label = (node) => (node.text || node.name).trim();
    const selected = snapshot.nodes
      .filter((node) => node.selected)
      .map((node) =>
        node.role === 'checkbox' ? 'checkbox:' + node.inputType : label(node),
      );
    for (const expected of ['2', '8', '高危攻击源', '威胁事件'])
      assert.ok(
        selected.includes(expected),
        `${expected} selected: ${JSON.stringify(selected)}`,
      );
    for (const other of ['1', '3', '7', '普通攻击源', '总览', '已停用', '提示'])
      assert.ok(
        !selected.includes(other),
        `${other} not selected: ${JSON.stringify(selected)}`,
      );
    const boxes = snapshot.nodes.filter(
      (node) => node.inputType === 'checkbox',
    );
    assert.deepEqual(
      boxes.map((node) => node.selected === true),
      [true, false],
    );
  } finally {
    await session.close();
    await manager.close?.();
  }
});
