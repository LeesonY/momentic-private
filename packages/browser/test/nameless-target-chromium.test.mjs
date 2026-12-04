/* global document, window */
// Icon-only buttons have no accessible name or text; the snapshot names them
// `button_<n>`. They must still be clickable and hoverable through the element
// the snapshot pinned.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { BrowserManager } from '../dist/index.js';

const identity = () => ({
  projectId: randomUUID(),
  runId: randomUUID(),
  taskId: randomUUID(),
});
const targetFor = (snapshot, node) => ({
  snapshotId: snapshot.snapshotId,
  pageId: snapshot.pageId,
  nodeId: node.nodeId,
  frameId: node.frameId,
});

const PAGE = `<!doctype html><html><body><main>
  <div class="pager">
    <button type="button" id="prev" class="btn-prev"><i class="el-icon-arrow-left"></i></button>
    <span id="page">1</span>
    <button type="button" id="next" class="btn-next"><i class="el-icon-arrow-right"></i></button>
  </div>
  <div class="menu"><button type="button" id="more"><svg width="12" height="12"></svg></button>
    <ul id="sub" style="display:none"><li><button type="button">导出报表</button></li></ul></div>
</main><script>
  let page = 1;
  document.getElementById('next').addEventListener('click', () => { page += 1; document.getElementById('page').textContent = String(page); });
  document.getElementById('prev').addEventListener('click', () => { page -= 1; document.getElementById('page').textContent = String(page); });
  document.getElementById('more').addEventListener('mouseenter', () => { document.getElementById('sub').style.display = 'block'; });
</script></body></html>`;

test('a nameless icon button is clicked through its pinned element', async () => {
  const manager = new BrowserManager();
  const session = await manager.createSession({
    ...identity(),
    mode: 'non_submitting',
  });
  try {
    const page = session.getPage();
    await page.setContent(PAGE);
    const snapshot = await session.getSnapshot({ forceFresh: true });
    const buttons = snapshot.nodes.filter(
      (node) => node.role === 'button' && !node.text,
    );
    assert.ok(buttons.length >= 3, 'three nameless buttons observed');
    assert.ok(
      buttons.every((node) => /^button_\d+$/.test(node.name)),
      'synthetic names',
    );
    const next = buttons[1];
    const result = await session.executeTool({
      name: 'click',
      args: { target: targetFor(snapshot, next) },
    });
    assert.equal(result.status, 'succeeded', JSON.stringify(result.reasonCode));
    assert.equal(await page.textContent('#page'), '2');
  } finally {
    await session.close();
    await manager.close();
  }
});

test('a nameless menu trigger is hovered through its pinned element', async () => {
  const manager = new BrowserManager();
  const session = await manager.createSession({
    ...identity(),
    mode: 'non_submitting',
  });
  try {
    const page = session.getPage();
    await page.setContent(PAGE);
    const snapshot = await session.getSnapshot({ forceFresh: true });
    const trigger = snapshot.nodes.filter(
      (node) => node.role === 'button' && !node.text,
    )[2];
    const result = await session.executeTool({
      name: 'hover',
      args: { target: targetFor(snapshot, trigger) },
    });
    assert.equal(result.status, 'succeeded', JSON.stringify(result.reasonCode));
    assert.ok(
      result.data.nodes.some(
        (node) => node.text === '导出报表' && node.visible,
      ),
    );
  } finally {
    await session.close();
    await manager.close();
  }
});

test('a nameless button that was replaced is still refused', async () => {
  const manager = new BrowserManager();
  const session = await manager.createSession({
    ...identity(),
    mode: 'non_submitting',
  });
  try {
    const page = session.getPage();
    await page.setContent(PAGE);
    const snapshot = await session.getSnapshot({ forceFresh: true });
    const next = snapshot.nodes.filter(
      (node) => node.role === 'button' && !node.text,
    )[1];
    await page.evaluate(() => {
      const old = document.getElementById('next');
      old.replaceWith(old.cloneNode(true));
    });
    const result = await session.executeTool({
      name: 'click',
      args: { target: targetFor(snapshot, next) },
    });
    assert.notEqual(result.status, 'succeeded');
    assert.equal(await page.textContent('#page'), '1');
  } finally {
    await session.close();
    await manager.close();
  }
});
