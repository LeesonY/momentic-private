import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { chromium } from 'playwright';
import { captureBrowserSnapshot } from '../dist/index.js';

async function capture(html) {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    await page.setContent(
      `<style>body{font:14px sans-serif}.el-table,.ant-table,table,[role=grid]{display:block;min-height:80px}.el-table table,.ant-table table,table{border-collapse:collapse}td,th{min-width:80px;height:28px}</style>${html}`,
    );
    return await captureBrowserSnapshot(page, { pageId: randomUUID() });
  } finally {
    await browser.close();
  }
}

test('Element Plus split tables merge header/body/fixed copies and exclude checkbox/action/pager rows', async () => {
  const snapshot = await capture(`<div class="el-table" style="height:180px">
    <div class="el-table__header-wrapper"><table><thead><tr>
      <th><div class="cell"><input type="checkbox"></div></th>
      <th class="is-sortable" aria-sort="descending"><div class="cell">资产IP</div></th>
      <th><div class="cell">资产信息</div></th><th><div class="cell">操作</div></th>
    </tr></thead></table></div>
    <div class="el-table__body-wrapper"><table><tbody>
      <tr><td><input type="checkbox"></td><td>10.0.0.1</td><td><div>设备<br>负责人</div><span>王五</span></td><td><button>详情</button></td></tr>
      <tr><td><input type="checkbox"></td><td>10.0.0.2</td><td>服务器</td><td><button>详情</button></td></tr>
    </tbody></table></div>
    <div class="el-table__fixed"><table><tbody><tr><td>10.0.0.1</td></tr></tbody></table></div>
    <div class="el-pagination"><button class="number is-active">1</button><button>2</button><span>共 2 条</span><div class="el-pagination__sizes"><input class="el-input__inner" value="20"></div></div>
  </div>`);
  assert.equal(snapshot.tables?.length, 1);
  const [table] = snapshot.tables;
  assert.deepEqual(table.headers, ['资产IP', '资产信息']);
  assert.deepEqual(
    table.rows.map((row) => row.cells),
    [
      ['10.0.0.1', '设备 负责人 王五'],
      ['10.0.0.2', '服务器'],
    ],
  );
  assert.equal(table.totalRows, 2);
  assert.match(table.pagination, /共 2 条/);
  assert.match(table.pagination, /每页=20/);
  assert.match(table.pagination, /当前页=1/);
  assert.deepEqual(table.sort, [{ column: '资产IP', direction: 'descending' }]);
  assert.ok(
    table.rows[0].controlNodeIds.some((id) =>
      snapshot.nodes.some((node) => node.nodeId === id && node.name === '详情'),
    ),
  );
  assert.equal(
    table.rows.some(
      (row) => row.cells.includes('1') || row.cells.includes('2'),
    ),
    false,
  );
});

test('Ant table header/body are one logical table', async () => {
  const snapshot =
    await capture(`<div class="ant-table"><div class="ant-table-container">
    <div class="ant-table-header"><table><thead><tr><th>订单号</th><th>状态</th><th>操作</th></tr></thead></table></div>
    <div class="ant-table-body"><table><tbody><tr><td>A-1</td><td>已完成</td><td><a href="#">详情</a></td></tr></tbody></table></div>
    <div class="ant-table-fixed-left"><table><tbody><tr><td>A-1</td></tr></tbody></table></div>
  </div><ul class="ant-pagination"><li class="ant-pagination-item ant-pagination-item-active" aria-current="page">1</li></ul></div>`);
  assert.equal(snapshot.tables?.length, 1);
  assert.deepEqual(snapshot.tables[0].headers, ['订单号', '状态']);
  assert.deepEqual(
    snapshot.tables[0].rows.map((row) => row.cells),
    [['A-1', '已完成']],
  );
});

test('native table rows and headers are collected', async () => {
  const snapshot = await capture(
    '<table><thead><tr><th>姓名</th><th>部门</th></tr></thead><tbody><tr><td>李雷</td><td>研发</td></tr></tbody></table>',
  );
  assert.equal(snapshot.tables?.length, 1);
  assert.deepEqual(snapshot.tables[0].headers, ['姓名', '部门']);
  assert.deepEqual(snapshot.tables[0].rows[0].cells, ['李雷', '研发']);
});

test('ARIA grid is collected while pagination list items are not business rows', async () => {
  const snapshot = await capture(`<div role="grid" aria-label="用户">
    <div role="row"><span role="columnheader">用户</span><span role="columnheader">状态</span></div>
    <div role="row"><span role="gridcell">张三</span><span role="gridcell">启用</span></div>
    <ul><li role="listitem">1</li><li role="listitem">2</li></ul>
  </div>`);
  assert.equal(snapshot.tables?.length, 1);
  assert.deepEqual(snapshot.tables[0].headers, ['用户', '状态']);
  assert.deepEqual(
    snapshot.tables[0].rows.map((row) => row.cells),
    [['张三', '启用']],
  );
});

test('hidden tables are skipped; sensitive cell text is redacted; no-table pages omit tables', async () => {
  const hidden = await capture(
    '<div class="el-table" style="display:none"><table><tbody><tr><td>隐私</td></tr></tbody></table></div>',
  );
  assert.equal(hidden.tables, undefined);
  const privateSnapshot = await capture(
    '<table><thead><tr><th>账号</th><th>备注</th></tr></thead><tbody><tr><td data-sensitive="true">user-secret</td><td><span data-sensitive="true">token-secret</span>公开</td></tr></tbody></table>',
  );
  assert.deepEqual(privateSnapshot.tables[0].rows[0].cells, ['', '公开']);
  assert.equal(
    JSON.stringify(privateSnapshot.tables).includes('secret'),
    false,
  );
  const plain = await capture(
    '<main><h1>没有表格</h1><ul><li>1</li><li>2</li></ul></main>',
  );
  assert.equal(plain.tables, undefined);
});

test('grouped headers, merged cells, switches, link columns and an outer pager stay aligned', async () => {
  const snapshot = await capture(`<section><div><div class="el-table">
    <div class="el-table__header-wrapper"><table><thead>
      <tr><th rowspan="2">名称</th><th colspan="2">归属</th><th rowspan="2">启用</th><th rowspan="2">操作</th></tr>
      <tr><th>部门</th><th class="ascending">时间</th></tr>
    </thead></table></div>
    <div class="el-table__body-wrapper"><table><tbody>
      <tr><td><a href="#a">LQA-<em>TEST</em>-A</a></td><td rowspan="2">研发</td><td><div>2026-01-01</div><div>10:00</div></td><td><div class="el-switch is-checked"><input role="switch" type="checkbox" style="opacity:0;width:0;height:0"><span style="display:inline-block;width:40px;height:20px"></span></div></td><td><button>详情</button></td></tr>
      <tr><td><button>名称按钮</button></td><td>2026-01-02</td><td><div class="el-switch"><input role="switch" type="checkbox" style="opacity:0;width:0;height:0"><span style="display:inline-block;width:40px;height:20px"></span></div></td><td><button>详情</button></td></tr>
    </tbody></table></div></div></div>
    <div><div class="el-pagination"><span>共 209 条</span><button class="btn-prev">‹</button><ul class="el-pager"><li class="number is-active">2</li></ul><button class="btn-next" disabled>›</button></div></div></section>`);
  const [table] = snapshot.tables;
  assert.deepEqual(table.headers, [
    '名称',
    '归属 / 部门',
    '归属 / 时间',
    '启用',
  ]);
  assert.deepEqual(
    table.rows.map((row) => row.cells),
    [
      ['LQA-TEST-A', '研发', '2026-01-01 10:00', '开'],
      ['名称按钮', '研发', '2026-01-02', '关'],
    ],
  );
  assert.deepEqual(
    table.sort.filter((item) => item.direction !== 'default'),
    [{ column: '归属 / 时间', direction: 'ascending' }],
  );
  assert.match(table.pagination, /共 209 条/);
  assert.match(table.pagination, /当前页=2/);
  assert.match(table.pagination, /上一页=可点/);
  assert.match(table.pagination, /下一页=不可点/);
});

test('an operation-log column named 操作 keeps its text; calendars are not tables; two tables do not share a pager', async () => {
  const snapshot =
    await capture(`<div><table><thead><tr><th>用户</th><th>操作</th></tr></thead><tbody><tr><td>张三</td><td>新增策略</td></tr></tbody></table>
    <table class="el-date-table" role="grid"><tbody><tr><td>1</td><td>2</td></tr></tbody></table></div>
    <div><table><thead><tr><th>编号</th></tr></thead><tbody><tr><td>B-1</td></tr></tbody></table><div class="el-pagination"><span>共 1 条</span></div></div>`);
  assert.equal(snapshot.tables.length, 2);
  assert.deepEqual(snapshot.tables[0].headers, ['用户', '操作']);
  assert.deepEqual(snapshot.tables[0].rows[0].cells, ['张三', '新增策略']);
  assert.equal(snapshot.tables[0].pagination, undefined);
  assert.match(snapshot.tables[1].pagination, /共 1 条/);
});
