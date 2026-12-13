import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { chromium } from 'playwright';
import { captureBrowserSnapshot, resolveTarget } from '../dist/index.js';

test(
  'P52 Chromium: associates only owned collapsed menus and refuses hidden item targets',
  {
    timeout: 30000,
  },
  async () => {
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage();
      const longItems = Array.from(
        { length: 105 },
        (_, index) =>
          `<li role="menuitem" class="el-dropdown-menu__item">${'超长菜单项名称'.repeat(8)}${index}</li>`,
      ).join('');
      await page.setContent(`<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8"><title>下拉菜单观察</title></head>
<body>
  <button id="owned-trigger" aria-owns="owned-portal">所属菜单</button>
  <div id="owned-portal" style="display: none">
    <ul class="el-dropdown-menu">
      <li role="menuitem" class="el-dropdown-menu__item" aria-label="只有 aria 标签的菜单项"></li>
      <li role="menuitem" class="el-dropdown-menu__item">导出数据</li>
    </ul>
  </div>
  <button id="labelled-trigger">反向标签菜单</button>
  <div class="ant-dropdown" aria-labelledby="labelled-trigger" style="display: none">
    <ul class="ant-dropdown-menu"><li role="menuitem">反向关联项</li></ul>
  </div>
  <button aria-owns="shared-menu">候选操作甲</button>
  <button aria-owns="shared-menu">候选操作乙</button>
  <div id="shared-menu" style="display: none">
    <li role="menuitem" aria-label="归属不唯一"></li>
  </div>
  <ul role="menu" style="display: none">
    <li role="menuitem">未关联菜单项</li>
  </ul>
  <div class="el-dropdown">
    <button class="el-dropdown-link">更多操作</button>
    <ul class="el-dropdown-menu" style="display: none">${longItems}</ul>
  </div>
  <button aria-haspopup="menu" aria-controls="not-rendered" aria-expanded="false">未渲染菜单入口</button>
  <button aria-haspopup="menu" aria-expanded="false"></button>
  <button style="display: none">普通隐藏按钮</button>
  <select aria-owns="select-popup"><option>原生选择项</option></select>
  <div id="select-popup" style="display: none">
    <div role="listbox"><div role="menuitem">选择控件选项</div></div>
  </div>
</body>
</html>`);
      const pageId = randomUUID();
      const snapshot = await captureBrowserSnapshot(page, { pageId });
      const inventory = snapshot.dropdownInventory;
      assert.ok(inventory);
      assert.equal(inventory.collapsedItems.length, 100);
      assert.equal(inventory.collapsedItemsOmitted, 10);
      assert.ok(
        inventory.collapsedItems.some(
          (item) =>
            item.name === '只有 aria 标签的菜单项' &&
            item.triggerName === '所属菜单',
        ),
      );
      assert.ok(
        inventory.collapsedItems.some(
          (item) =>
            item.name === '反向关联项' && item.triggerName === '反向标签菜单',
        ),
      );
      assert.ok(
        inventory.collapsedItems.some(
          (item) => item.name === '归属不唯一' && !item.triggerName,
        ),
      );
      assert.ok(
        inventory.collapsedItems.some(
          (item) => item.name === '未关联菜单项' && !item.triggerName,
        ),
      );
      const longMenuItems = inventory.collapsedItems.filter((item) =>
        item.name.startsWith('超长菜单项名称'),
      );
      assert.ok(longMenuItems.length > 0);
      assert.ok(
        longMenuItems.every(
          (item) =>
            Array.from(item.name).length === 40 &&
            item.triggerName === '更多操作',
        ),
      );
      assert.deepEqual(inventory.unexpandedTriggers, [
        '未渲染菜单入口',
        '未命名下拉触发器',
      ]);
      assert.equal(inventory.scanIncomplete, false);
      assert.ok(!JSON.stringify(inventory).includes('普通隐藏按钮'));
      assert.ok(!JSON.stringify(inventory).includes('选择控件选项'));

      const hiddenItem = snapshot.nodes.find(
        (node) => node.name === '导出数据',
      );
      assert.ok(hiddenItem);
      assert.equal(hiddenItem.visible, false);
      const targetResult = await resolveTarget(
        page,
        {
          pageId,
          snapshotId: snapshot.snapshotId,
          nodeId: hiddenItem.nodeId,
          frameId: hiddenItem.frameId,
        },
        snapshot,
      );
      assert.equal(targetResult.status, 'rejected');
      assert.equal(targetResult.reasonCode, 'TARGET_HIDDEN');

      await page.setContent(`<!doctype html><meta charset="utf-8">
        <button class="ant-dropdown-trigger" aria-controls="p" aria-haspopup="menu">操作</button>
        <div id="p" class="ant-dropdown ant-dropdown-hidden" style="display:none">
          <ul class="ant-dropdown-menu" role="menu"><li role="menuitem">导出</li></ul>
        </div>`);
      const antPortal = await captureBrowserSnapshot(page, {
        pageId: randomUUID(),
      });
      assert.deepEqual(antPortal.dropdownInventory?.collapsedItems, [
        { name: '导出', triggerName: '操作' },
      ]);
      assert.deepEqual(antPortal.dropdownInventory?.unexpandedTriggers, []);

      await page.setContent(`<!doctype html><meta charset="utf-8">
        <button aria-controls="m" aria-haspopup="menu">操作</button>
        <ul id="m" role="menu" hidden><li role="menuitem">导出</li></ul>
        <button aria-haspopup="menu" aria-expanded="false">另一个</button>`);
      const lazySibling = await captureBrowserSnapshot(page, {
        pageId: randomUUID(),
      });
      assert.deepEqual(lazySibling.dropdownInventory?.collapsedItems, [
        { name: '导出', triggerName: '操作' },
      ]);
      assert.deepEqual(lazySibling.dropdownInventory?.unexpandedTriggers, [
        '另一个',
      ]);
    } finally {
      await browser.close();
    }
  },
);
