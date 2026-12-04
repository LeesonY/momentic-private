// The planner sees a page's controls even when layout and headings come first.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { planningNodes, sessionModelContext } from '../dist/session-schemas.js';
import { redactText } from '@localqa/model-gateway';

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

test('inputs by type, feedback before copy, and test-id-only wrappers dropped', () => {
  const page = [
    { role: 'div', name: 'testid-card', text: '' },
    ...Array.from({ length: 6 }, (_, i) => n('paragraph', `说明 ${i}`)),
    { role: 'text', name: '账号', text: '', inputType: 'text' },
    {
      role: 'statictext',
      name: '',
      text: '账号不能为空',
      relatedNodeId: 'acc',
    },
    n('status', '保存成功'),
  ];
  const picked = planningNodes(page, 4).map((node) => node.name || node.text);
  assert.deepEqual(picked, ['说明 0', '账号', '账号不能为空', '保存成功']);
  assert.ok(
    !planningNodes(page, 100).some((node) => node.name === 'testid-card'),
  );
});

test('the planner state survives the gateway redaction that blanks "session"', () => {
  const context = {
    session: {
      objective: '测试柔性系统的查询功能',
      round: 2,
      status: 'working',
      plan: '先探索再派工',
      history: [
        {
          round: 1,
          reason: '探索首页',
          caseIds: [],
          exploreTargets: ['http://x.test/'],
        },
      ],
      coverageGaps: ['已探索过，不会重复探索：http://x.test/'],
      summary: '',
      assumptions: ['未注明分页大小，按默认验证'],
      reviewedTaskIds: [],
    },
    actionPolicy: 'non_submitting',
    taskIntent: 'flow',
    writeScope: [],
    assertionCapabilities: [],
    signIn: null,
    remainingCases: 4,
    remainingPages: 2,
    concurrency: 2,
    activeTasks: [],
    sources: [],
    observations: [],
    cases: [],
    findings: [],
  };
  const wire = redactText(JSON.stringify(sessionModelContext(context)));
  assert.match(wire, /测试柔性系统的查询功能/);
  assert.match(wire, /已探索过，不会重复探索/);
  assert.match(wire, /按默认验证/);
});
