// The planner sees a page's controls even when layout and headings come first.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { planningNodes } from '../dist/session-schemas.js';

const n = (role, text = '') => ({ role, name: text, text });

test('controls come first, empty wrappers are dropped, page order is kept', () => {
  const page = [
    n('div'),
    n('h1', 'FIX-15：弹窗与悬停操作'),
    n('nav'),
    n('link', '返回首页'),
    n('main'),
    ...Array.from({ length: 20 }, (_, i) => n('paragraph', `说明 ${i}`)),
    n('button', '显示提示'),
    n('button', '删除记录 R-001'),
    n('div', '已取消删除'),
  ];
  const picked = planningNodes(page, 6);
  assert.deepEqual(
    picked.map((node) => node.text),
    [
      'FIX-15：弹窗与悬停操作',
      '返回首页',
      '说明 0',
      '说明 1',
      '显示提示',
      '删除记录 R-001',
    ],
  );
  assert.ok(planningNodes(page, 100).every((node) => node.text));
  assert.equal(planningNodes(page, 100).at(-1).text, '已取消删除');
});
