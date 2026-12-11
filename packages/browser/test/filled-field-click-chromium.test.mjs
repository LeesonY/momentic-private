/* global document, window */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { BrowserManager } from '../dist/index.js';

// Element Plus 2.1.10 multiple cascader as 114's search box uses it: the close
// icon of a short selected tag covers the field's centre, and the arrow turns
// into a clear icon while the pointer is over a field that holds a value.
const PAGE = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>组合查询</title>
<style>
  body { margin: 0; padding: 20px; font: 12px sans-serif; }
  .el-cascader { position: relative; display: inline-block; width: 160px; height: 32px; }
  .el-input__wrapper { display: flex; width: 158px; height: 30px; border: 1px solid #ccc; }
  .el-input__inner { flex: 1; min-width: 0; border: 0; }
  .el-input__suffix, .el-input__suffix .el-icon { display: block; width: 24px; height: 30px; }
  .el-cascader__tags { position: absolute; left: 0; top: 4px; display: flex; }
  .el-tag { display: flex; width: 90px; height: 24px; background: #eee; }
  .el-tag__content { width: 70px; }
  .el-tag__close { width: 20px; }
  .el-cascader__dropdown { position: absolute; left: 20px; top: 120px; border: 1px solid #ccc; }
  .el-cascader-node { width: 120px; height: 28px; }
  .el-checkbox__inner { display: inline-block; width: 14px; height: 14px; border: 1px solid #ccc; }
  .el-checkbox__original { position: absolute; opacity: 0; width: 0; height: 0; margin: 0; z-index: -1; }
</style></head><body>
<div class="el-input el-input-group el-input-group--prepend fc-search-power">
  <div class="el-input-group__prepend">
    <div class="el-cascader el-tooltip__trigger" data-testid="field">
      <div class="el-input el-input--suffix"><div class="el-input__wrapper">
        <input class="el-input__inner" id="input" type="text" readonly placeholder="请选择" value=" ">
        <span class="el-input__suffix"><i class="el-icon icon-arrow-down" id="icon">v</i></span>
      </div></div>
      <div class="el-cascader__tags" id="tags"></div>
    </div>
  </div>
</div>
<div class="el-popper el-cascader__dropdown" id="popper" role="tooltip" style="display:none">
  <div class="el-cascader-panel"><div class="el-cascader-menu">
    <ul class="el-cascader-menu__list" role="menu" id="list"></ul></div></div>
</div>
<script>
  window.cleared = 0;
  const chosen = new Set(['用户名称']);
  const field = document.querySelector('.el-cascader');
  const icon = document.getElementById('icon');
  const popper = document.getElementById('popper');
  const clear = (event) => {
    event.stopPropagation();
    window.cleared += 1;
    chosen.clear();
    render();
  };
  function render() {
    document.getElementById('input').value = chosen.size ? ' ' : '';
    document.getElementById('tags').innerHTML = [...chosen].map((label) =>
      '<span class="el-tag is-closable"><span class="el-tag__content">' + label +
      '</span><i class="el-icon el-tag__close">x</i></span>').join('');
    document.querySelectorAll('.el-tag__close').forEach((node) =>
      node.addEventListener('click', clear));
    const list = document.getElementById('list');
    list.innerHTML = '';
    for (const label of ['用户名称', '创建时间']) {
      const item = document.createElement('li');
      item.className = 'el-cascader-node' + (chosen.has(label) ? ' is-active' : '');
      item.setAttribute('role', 'menuitem');
      item.innerHTML = '<label class="el-checkbox' + (chosen.has(label) ? ' is-checked' : '') +
        '"><span class="el-checkbox__input"><span class="el-checkbox__inner"></span>' +
        '<input class="el-checkbox__original" type="checkbox"' + (chosen.has(label) ? ' checked' : '') +
        '></span></label><span class="el-cascader-node__label">' + label + '</span>';
      item.querySelector('.el-checkbox').addEventListener('click', (event) => event.stopPropagation());
      item.querySelector('input').addEventListener('change', (event) => {
        if (event.target.checked) chosen.add(label); else chosen.delete(label);
        render();
      });
      list.append(item);
    }
  }
  field.addEventListener('mouseenter', () => {
    if (chosen.size) icon.className = 'el-icon icon-circle-close';
  });
  field.addEventListener('mouseleave', () => {
    icon.className = 'el-icon icon-arrow-down';
  });
  icon.addEventListener('click', (event) => {
    if (icon.classList.contains('icon-circle-close')) clear(event);
  });
  field.addEventListener('click', () => {
    popper.style.display = popper.style.display === 'none' ? 'block' : 'none';
  });
  render();
</script></body></html>`;

async function openPage(t) {
  const server = createServer((_request, response) => {
    response
      .writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
      .end(PAGE);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  const manager = new BrowserManager();
  t.after(async () => {
    await manager.close();
    await new Promise((resolve) => server.close(resolve));
  });
  const session = await manager.createSession({
    projectId: randomUUID(),
    runId: randomUUID(),
    taskId: randomUUID(),
    allowedOrigins: [origin],
    mode: 'non_submitting',
  });
  const { status, data: snapshot } = await session.executeTool({
    name: 'navigate',
    args: { url: origin },
  });
  assert.equal(status, 'succeeded');
  const page = session.getPage();
  assert.equal(
    await page.evaluate(() => {
      const box = document
        .querySelector('.el-cascader')
        .getBoundingClientRect();
      return document.elementFromPoint(
        box.left + box.width / 2,
        box.top + box.height / 2,
      ).className;
    }),
    'el-icon el-tag__close',
    "the fixture puts a remove icon at the field's centre",
  );
  const node = snapshot.nodes.find((item) => item.nodeId === 'testid_field');
  assert.equal(node?.role, 'combobox');
  return {
    session,
    page,
    target: {
      pageId: snapshot.pageId,
      frameId: node.frameId,
      snapshotId: snapshot.snapshotId,
      nodeId: node.nodeId,
    },
  };
}

const state = (page) =>
  page.evaluate(() => ({
    cleared: window.cleared,
    open: document.getElementById('popper').style.display !== 'none',
    tags: [...document.querySelectorAll('.el-tag__content')].map(
      (node) => node.textContent,
    ),
  }));

test('clicking a field that holds a value opens it instead of removing the value', async (t) => {
  const { session, page, target } = await openPage(t);
  const result = await session.executeTool({ name: 'click', args: { target } });
  assert.equal(result.status, 'succeeded', JSON.stringify(result));
  assert.deepEqual(await state(page), {
    cleared: 0,
    open: true,
    tags: ['用户名称'],
  });
});

test('select_option adds a second search field and keeps the first', async (t) => {
  const { session, page, target } = await openPage(t);
  const result = await session.executeTool({
    name: 'select_option',
    args: { target, value: '创建时间' },
  });
  assert.equal(result.status, 'succeeded', JSON.stringify(result));
  const after = await state(page);
  assert.equal(after.cleared, 0);
  assert.deepEqual(after.tags, ['用户名称', '创建时间']);
});
