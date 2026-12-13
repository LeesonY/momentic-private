import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { BrowserManager } from '../dist/index.js';

async function fixture(t, html) {
  const manager = new BrowserManager();
  t.after(() => manager.close());
  const session = await manager.createSession({
    projectId: randomUUID(),
    runId: randomUUID(),
    taskId: randomUUID(),
    mode: 'non_submitting',
  });
  t.after(() => session.close());
  const page = session.getPage();
  await page.setContent(`<!doctype html><meta charset="utf-8"><style>
    .el-checkbox__original {position:absolute; opacity:0; width:0; height:0}
    .ant-checkbox-input {position:absolute; inset:0; opacity:0; pointer-events:none}
    .el-checkbox__inner, .ant-checkbox-inner, .ant-radio-inner {display:inline-block; width:18px; height:18px; background:#ccc}
    label, .ant-checkbox, .ant-radio {position:relative;display:inline-flex}
  </style>${html}`);
  const snapshot = await session.getSnapshot({ forceFresh: true });
  const act = (name, node, current = snapshot) =>
    session.executeTool({
      name,
      args: {
        target: {
          pageId: current.pageId,
          snapshotId: current.snapshotId,
          frameId: node.frameId,
          nodeId: node.nodeId,
        },
      },
    });
  return { page, snapshot, act };
}

for (const [kind, control] of [
  [
    'Element UI',
    '<label class="el-checkbox"><span class="el-checkbox__input"><span class="el-checkbox__inner"></span><input class="el-checkbox__original" type="checkbox"></span></label>',
  ],
  [
    'Ant Design',
    '<label class="ant-checkbox-wrapper"><span class="ant-checkbox"><input type="checkbox" class="ant-checkbox-input"><span class="ant-checkbox-inner"></span></span></label>',
  ],
]) {
  test(`${kind}: anonymous header and row selections use the visible surface and native state`, async (t) => {
    const { page, snapshot, act } = await fixture(
      t,
      `<table><thead><tr><th>${control}</th><th>名称</th></tr></thead>
      <tbody><tr><td>${control}</td><td>甲</td></tr><tr><td>${control}</td><td>乙</td></tr></tbody></table>`,
    );
    const boxes = snapshot.nodes.filter((n) => n.role === 'checkbox');
    assert.deepEqual(
      boxes.map((n) => n.name),
      ['全选', '选择行：甲', '选择行：乙'],
    );
    for (const node of boxes) {
      assert.ok(node.visible && node.enabled && node.bounds.width >= 18);
      assert.ok(!node.selected);
    }
    const hover = await act('hover', boxes[2]);
    assert.equal(hover.status, 'succeeded', hover.reasonCode);
    assert.equal(
      await page.locator('tbody tr:last-child label:hover').count(),
      1,
    );
    const click = await act('click', boxes[2], hover.data);
    assert.equal(click.status, 'succeeded', click.reasonCode);
    assert.deepEqual(
      await page
        .locator('input')
        .evaluateAll((inputs) => inputs.map((el) => el.checked)),
      [false, false, true],
    );
    assert.equal(
      click.data.nodes.find((n) => n.name === '选择行：乙').selected,
      true,
    );
    const all = await act('click', boxes[0], click.data);
    assert.equal(all.status, 'succeeded', all.reasonCode);
    assert.ok(await page.locator('thead input').isChecked());
  });
}

test('for-labels, component parents and native controls work independently', async (t) => {
  const { page, snapshot, act } = await fixture(
    t,
    `<input type="radio" id="external" style="position:absolute; left:-9000px"><label for="external">外部</label>
    <span class="ant-radio" onclick="this.firstElementChild.checked=true"><input type="radio" aria-label="内部" hidden><span class="ant-radio-inner"></span></span>
    <label><input type="checkbox" role="switch" hidden>开关</label>
    <table><tbody><tr><td><input type="checkbox"></td><td>原生</td></tr></tbody></table>`,
  );
  let current = snapshot;
  for (const name of ['外部', '内部', '开关', '选择行：原生']) {
    const control = current.nodes.find((n) => n.name === name && n.inputType);
    assert.ok(control?.visible, name);
    const result = await act('click', control, current);
    assert.equal(result.status, 'succeeded', result.reasonCode);
    current = result.data;
    assert.equal(
      current.nodes.find((n) => n.name === name && n.inputType).selected,
      true,
    );
  }
  assert.equal(await page.locator('input:checked').count(), 4);
});

test('hidden, disabled and unrelated click surfaces remain refused', async (t) => {
  const { page, snapshot, act } = await fixture(
    t,
    `<label style="display:none"><input type="checkbox" hidden aria-label="隐藏">不可见</label>
    <label><input type="checkbox" disabled hidden aria-label="禁用">不可点</label>
    <div><input type="radio" style="opacity:0" aria-label="无外层">旁边的文字</div>
    <label><input type="checkbox" hidden aria-label="含链接"><a href="#other">其他操作</a></label>
    <label style="opacity:0"><input type="checkbox" aria-label="透明">透明</label>`,
  );
  let current = snapshot;
  for (const name of ['隐藏', '禁用', '无外层', '含链接', '透明']) {
    const node = current.nodes.find((n) => n.name === name && n.inputType);
    assert.equal(node.visible, name === '禁用', name);
    if (name === '禁用') assert.equal(node.enabled, false);
    const result = await act('click', node, current);
    assert.equal(
      result.reasonCode,
      name === '禁用' ? 'TARGET_DISABLED' : 'TARGET_HIDDEN',
      name,
    );
    current = result.data;
  }
  assert.equal(await page.locator('input:checked').count(), 0);
});

test('external labels retain the native form policy check', async (t) => {
  const { page, snapshot, act } = await fixture(
    t,
    `<form action="https://fixture.test/api/records/delete"><input type="checkbox" hidden id="inside"></form><label for="inside">外部</label>`,
  );
  const node = snapshot.nodes.find((n) => n.role === 'checkbox');
  assert.ok(node.visible);
  const result = await act('click', node);
  assert.equal(result.reasonCode, 'POLICY_DENIED');
  assert.equal(await page.locator('input').isChecked(), false);
});

test('a recycled row must still match the observed public caption', async (t) => {
  const { page, snapshot, act } = await fixture(
    t,
    `<table><tr><td><label><input type="checkbox" hidden><span class="el-checkbox__inner"></span></label></td><td hidden>隐藏</td><td data-sensitive="true">私有</td><td>原行</td></tr></table>`,
  );
  const node = snapshot.nodes.find((n) => n.role === 'checkbox');
  assert.equal(node.name, '选择行：原行');
  await page.locator('td:last-child').evaluate((el) => {
    el.textContent = '新行';
  });
  const result = await act('click', node);
  assert.equal(result.reasonCode, 'VERSION_CONFLICT');
  assert.equal(await page.locator('input').isChecked(), false);
});

test('a label reassigned after observation cannot select a different control', async (t) => {
  const { page, snapshot, act } = await fixture(
    t,
    `<label for="a">行</label><input type="checkbox" hidden id="a"><input type="checkbox" hidden id="b">`,
  );
  const node = snapshot.nodes.find(
    (n) => n.role === 'checkbox' && n.name === '行',
  );
  assert.ok(node.visible);
  await page.locator('label').evaluate((el) => {
    el.htmlFor = 'b';
  });
  const result = await act('click', node);
  assert.equal(result.reasonCode, 'VERSION_CONFLICT');
  assert.equal(await page.locator('input:checked').count(), 0);
});
