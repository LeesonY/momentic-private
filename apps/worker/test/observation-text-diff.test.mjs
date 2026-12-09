// Pure Node: what one action changed on screen, in words. The fixtures mirror
// the 114 login page where a field's placeholder and its validation message are
// the same string, and every snapshot renumbers its node ids.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  dialogLine,
  focusChange,
  focusChangeLine,
  focusLabel,
  MAX_SELECTION_CHANGE_ITEMS,
  MAX_TEXT_CHANGE_ITEMS,
  selectedLabels,
  selectionChanges,
  selectionChangeLine,
  textChanges,
  textChangeLine,
} from '../dist/observation-text-diff.js';
import {
  actionObservation,
  compactObservation,
  trailEntry,
} from '../dist/index.js';

const pageId = '22222222-2222-4222-8222-222222222222';
let seed = 0;

function snapshot(extraNodes = []) {
  seed += 1;
  return {
    snapshotId: `11111111-1111-4111-8111-${String(seed).padStart(12, '0')}`,
    pageId,
    frameIds: ['main'],
    displayUrl: 'http://192.168.111.114:38445/login',
    title: '登录',
    responseStatus: 200,
    capturedAt: '2026-10-17T00:00:00.000Z',
    stateVersion: seed,
    viewport: { width: 1280, height: 720 },
    nodes: [
      {
        nodeId: `main_node_0`,
        frameId: 'main',
        role: 'text',
        inputType: 'text',
        name: '请输入账号',
        placeholder: '请输入账号',
        text: '',
        value: '',
        visible: true,
        enabled: true,
        bounds: { left: 0, top: 0, width: 10, height: 10 },
      },
      {
        nodeId: `main_node_1`,
        frameId: 'main',
        role: 'password',
        inputType: 'password',
        name: '请输入密码',
        placeholder: '请输入密码',
        text: '[redacted]',
        value: '',
        sensitive: true,
        visible: true,
        enabled: true,
        bounds: { left: 0, top: 0, width: 10, height: 10 },
      },
      {
        nodeId: `main_node_2`,
        frameId: 'main',
        role: 'button',
        inputType: 'button',
        name: '登录',
        text: '登录',
        visible: true,
        enabled: true,
        bounds: { left: 0, top: 0, width: 10, height: 10 },
      },
      ...extraNodes,
    ],
    screenshotRef: null,
    networkSummary: [],
    consoleSummary: [],
    truncated: false,
    redacted: true,
  };
}

const message = (nodeId, text, relatedNodeId) => ({
  nodeId,
  frameId: 'main',
  role: 'statictext',
  name: text,
  text,
  visible: true,
  enabled: true,
  bounds: { left: 0, top: 0, width: 10, height: 10 },
  ...(relatedNodeId ? { relatedNodeId } : {}),
});

test('a message that repeats the placeholder is reported as newly appeared', () => {
  const before = snapshot();
  const after = snapshot([
    message('main_text_1', '请输入账号', 'main_node_0'),
    message('main_text_2', '请输入密码', 'main_node_1'),
  ]);
  const changes = textChanges(before, after);
  assert.deepEqual(changes, {
    appeared: ['请输入账号（请输入账号）', '请输入密码（请输入密码）'],
    disappeared: [],
  });
  // The report view names the action, as the case report reads it.
  assert.equal(
    textChangeLine('click', changes),
    '点击后新出现：请输入账号（请输入账号）、请输入密码（请输入密码）',
  );

  // The action observation carries the same evidence next to the fields.
  const observation = actionObservation(after, changes);
  assert.deepEqual(observation.textChanges, changes);
  const field = observation.nodes.find((node) => node.nodeId === 'main_node_0');
  assert.equal(field.placeholder, '请输入账号');
  assert.equal(field.name, '请输入账号');
  const hint = observation.nodes.find((node) => node.nodeId === 'main_text_1');
  assert.equal(hint.relatedNodeId, 'main_node_0');

  // The report projection can resolve the same references from its own ids.
  const report = compactObservation(after);
  const reportedField = report.nodes.find(
    (node) => node.nodeId === 'main_node_0',
  );
  assert.equal(reportedField.placeholder, '请输入账号');
  const reportedHint = report.nodes.find(
    (node) => node.nodeId === 'main_text_1',
  );
  assert.equal(reportedHint.relatedNodeId, 'main_node_0');

  // The trail keeps the line the report prompt reads back.
  const entry = trailEntry(
    { name: 'click', args: { target: { nodeId: 'main_node_2' } } },
    before,
    true,
    null,
    changes,
  );
  assert.equal(
    entry.textChanges,
    '点击后新出现：请输入账号（请输入账号）、请输入密码（请输入密码）',
  );
});

test('renumbered ids for the same text are not a change', () => {
  const before = snapshot([
    message('main_text_9', '请输入账号', 'main_node_0'),
  ]);
  const after = snapshot([message('main_text_1', '请输入账号', 'main_node_0')]);
  assert.equal(textChanges(before, after), null);
});

test('a notice that disappears is reported, and an ordinary action stays quiet', () => {
  const before = snapshot([message('main_text_5', '登录成功', null)]);
  const after = snapshot();
  assert.deepEqual(textChanges(before, after), {
    appeared: [],
    disappeared: ['登录成功'],
  });
  assert.equal(textChanges(before, before), null);
  assert.equal(textChanges(null, after), null);
  assert.ok(
    textChangeLine('click', textChanges(before, after)).includes(
      '消失：登录成功',
    ),
  );
});

test('the list keeps up to 32 detail/table items intact and reports omitted count past MAX_TEXT_CHANGE_ITEMS', () => {
  assert.equal(MAX_TEXT_CHANGE_ITEMS, 32);
  const before = snapshot();
  // 20 detail drawer fields fit completely without any omitted suffix.
  const detail20 = snapshot(
    Array.from({ length: 20 }, (_, index) =>
      message(`detail_field_${index}`, `字段值 ${index}`, 'main_node_0'),
    ),
  );
  const fullDetailChanges = textChanges(before, detail20);
  assert.equal(fullDetailChanges.appeared.length, 20);
  assert.ok(
    fullDetailChanges.appeared.every((item) => !item.startsWith('…（另有')),
  );

  // 40 items are capped at 32 items + 1 accurate omitted summary line.
  const overlong = `${'长字段内容'.repeat(20)}`;
  const after = snapshot(
    Array.from({ length: 40 }, (_, index) =>
      message(
        `main_text_${index}`,
        index === 0 ? overlong : `提示 ${index}`,
        'main_node_0',
      ),
    ),
  );
  const changes = textChanges(before, after);
  assert.equal(changes.appeared.length, 33);
  assert.equal(changes.appeared.at(-1), '…（另有 8 条）');
  // Single-item text truncation (80 chars + ellipsis) and owner attribution remain intact.
  assert.ok(changes.appeared[0].includes('…（请输入账号）'));
  assert.ok(changes.appeared[1].endsWith('（请输入账号）'));
});

test('a control flagged aria-invalid is marked for the model', () => {
  const invalid = snapshot();
  invalid.nodes[0] = { ...invalid.nodes[0], invalid: true };
  const observation = actionObservation(invalid);
  assert.equal(
    observation.nodes.find((node) => node.nodeId === 'main_node_0').invalid,
    true,
  );
  assert.equal(
    actionObservation(snapshot()).nodes.find(
      (node) => node.nodeId === 'main_node_0',
    ).invalid,
    undefined,
  );
});

const withFocus = (snapshot, nodeId, extra = []) => ({
  ...snapshot,
  nodes: [
    ...snapshot.nodes.map((node) => ({
      ...node,
      ...(node.nodeId === nodeId ? { focused: true } : {}),
    })),
    ...extra,
  ],
});

test('focus moving between two steps is reported in words', () => {
  const before = withFocus(snapshot(), 'main_node_0');
  const after = withFocus(snapshot(), 'main_node_1');
  const change = focusChange(before, after);
  assert.deepEqual(change, { from: '请输入账号', to: '请输入密码' });
  assert.equal(
    focusChangeLine('press', change),
    '按键后焦点：请输入账号 → 请输入密码',
  );

  // A Tab that does not move focus is not a change.
  assert.equal(focusChange(after, withFocus(snapshot(), 'main_node_1')), null);
  // Focus leaving the page is reported as well.
  assert.deepEqual(focusChange(after, snapshot()), {
    from: '请输入密码',
    to: null,
  });
  assert.equal(
    focusChangeLine('press', focusChange(after, snapshot())),
    '按键后焦点：请输入密码 → 无',
  );
  assert.equal(focusChange(null, after), null);
});

test('the trail and the action observation both carry the focus move', () => {
  const before = withFocus(snapshot(), 'main_node_0');
  const after = withFocus(snapshot(), 'main_node_1');
  const change = focusChange(before, after);
  const entry = trailEntry(
    { name: 'press', args: { target: { nodeId: 'main_node_0' } } },
    before,
    true,
    null,
    null,
    change,
  );
  assert.equal(entry.focusChange, '按键后焦点：请输入账号 → 请输入密码');
  assert.equal(entry.textChanges, undefined);

  const observation = actionObservation(after, null, change);
  assert.deepEqual(observation.focusChange, change);
  assert.equal(
    observation.nodes.find((node) => node.nodeId === 'main_node_1').focused,
    true,
  );
  // The report view keeps the same flag (it carries ids only for referenced
  // nodes, so the field is found by its role).
  const report = compactObservation(after);
  assert.equal(
    report.nodes.find((node) => node.role === 'password').focused,
    true,
  );
});

test('a focused child frame control wins over the iframe that hosts it', () => {
  const frame = snapshot([
    {
      nodeId: 'frame_node',
      frameId: 'frame-1',
      role: 'iframe',
      name: '登录框',
      text: '',
      visible: true,
      enabled: true,
      bounds: { left: 0, top: 0, width: 10, height: 10 },
      focused: true,
    },
    {
      nodeId: 'frame_input',
      frameId: 'frame-1',
      role: 'textbox',
      name: '账号',
      text: '',
      visible: true,
      enabled: true,
      bounds: { left: 0, top: 0, width: 10, height: 10 },
      focused: true,
    },
  ]);
  assert.equal(focusLabel(frame), '账号');
});

test('a notice seen only in the action observation is reported both ways', () => {
  // The settle window keeps a ~1.5 s notice inside the action observation; by
  // report time it is gone. Both ends of the story must reach the report.
  const before = snapshot();
  const actionResult = snapshot([
    message('main_text_9', '登录失败，请检查账号'),
  ]);
  const atReport = snapshot();
  assert.deepEqual(textChanges(before, actionResult), {
    appeared: ['登录失败，请检查账号'],
    disappeared: [],
  });
  assert.deepEqual(textChanges(actionResult, atReport), {
    appeared: [],
    disappeared: ['登录失败，请检查账号'],
  });
});

test('dialogLine returns null when dialogs are undefined or empty', () => {
  assert.equal(dialogLine(undefined), null);
  assert.equal(dialogLine([]), null);
});

test('dialogLine formats single and multiple dialogs and flattens whitespace', () => {
  assert.equal(
    dialogLine([
      {
        type: 'confirm',
        message: '确定删除记录 R-001 吗？',
        outcome: 'dismissed',
        reason: '这一步没有要求确认，默认点了取消',
      },
    ]),
    '弹出确认框「确定删除记录 R-001 吗？」→ 已取消（这一步没有要求确认，默认点了取消）',
  );

  assert.equal(
    dialogLine([
      {
        type: 'alert',
        message: '  保存成功\n  编号 A-01  ',
        outcome: 'accepted',
        reason: '提示框只有「确定」',
      },
    ]),
    '弹出提示框「保存成功 编号 A-01」→ 已确定（提示框只有「确定」）',
  );

  assert.equal(
    dialogLine([
      {
        type: 'confirm',
        message: '确定提交表单？',
        outcome: 'accepted',
        reason: '按这一步的要求点了确定',
      },
      {
        type: 'alert',
        message: '提交成功',
        outcome: 'accepted',
        reason: '提示框只有「确定」',
      },
    ]),
    '弹出确认框「确定提交表单？」→ 已确定（按这一步的要求点了确定）；弹出提示框「提交成功」→ 已确定（提示框只有「确定」）',
  );
});

test('dialogLine does not report a driver reply failure as a successful cancellation', () => {
  assert.equal(
    dialogLine([
      {
        type: 'confirm',
        message: '继续吗？',
        outcome: 'dismissed',
        reason: '答复失败（页面可能已关闭）',
      },
    ]),
    '弹出确认框「继续吗？」→ 答复未确认（答复失败（页面可能已关闭））',
  );
});

test('dialogLine truncates overlong messages past 120 characters', () => {
  const exact120 = '甲'.repeat(120);
  assert.equal(
    dialogLine([
      {
        type: 'alert',
        message: exact120,
        outcome: 'accepted',
        reason: '提示框只有「确定」',
      },
    ]),
    `弹出提示框「${exact120}」→ 已确定（提示框只有「确定」）`,
  );

  const overlong = `${'乙'.repeat(120)}丙丁戊己庚`;
  assert.equal(
    dialogLine([
      {
        type: 'confirm',
        message: overlong,
        outcome: 'dismissed',
        reason: '默认取消',
      },
    ]),
    `弹出确认框「${'乙'.repeat(120)}…」→ 已取消（默认取消）`,
  );
});

test('dialogLine covers all four dialog types, both outcomes, and empty reason', () => {
  assert.equal(
    dialogLine([
      {
        type: 'alert',
        message: '操作已完成',
        outcome: 'accepted',
        reason: '提示框只有「确定」',
      },
      {
        type: 'confirm',
        message: '确认覆盖？',
        outcome: 'accepted',
        reason: '按这一步的要求点了确定',
      },
      {
        type: 'prompt',
        message: '请输入新名称',
        outcome: 'accepted',
        reason: '按这一步的要求点了确定',
      },
      {
        type: 'beforeunload',
        message: '系统可能不会保存您所做的更改。',
        outcome: 'accepted',
        reason: '离开页面的确认，按继续离开处理',
      },
    ]),
    [
      '弹出提示框「操作已完成」→ 已确定（提示框只有「确定」）',
      '弹出确认框「确认覆盖？」→ 已确定（按这一步的要求点了确定）',
      '弹出输入框「请输入新名称」→ 已确定（按这一步的要求点了确定）',
      '弹出离开页面确认「系统可能不会保存您所做的更改。」→ 已确定（离开页面的确认，按继续离开处理）',
    ].join('；'),
  );

  assert.equal(
    dialogLine([
      {
        type: 'alert',
        message: '无原因说明',
        outcome: 'dismissed',
        reason: '',
      },
      {
        type: 'confirm',
        message: '放弃编辑？',
        outcome: 'dismissed',
        reason: '按这一步的要求点了取消',
      },
      {
        type: 'prompt',
        message: '请输入备注',
        outcome: 'dismissed',
        reason: '',
      },
      {
        type: 'beforeunload',
        message: '',
        outcome: 'dismissed',
        reason: '',
      },
    ]),
    [
      '弹出提示框「无原因说明」→ 已取消（）',
      '弹出确认框「放弃编辑？」→ 已取消（按这一步的要求点了取消）',
      '弹出输入框「请输入备注」→ 已取消（）',
      '弹出离开页面确认「」→ 已取消（）',
    ].join('；'),
  );
});

test('hover action uses 悬停 in textChangeLine, focusChangeLine, and trailEntry', () => {
  const before = withFocus(snapshot(), 'main_node_0');
  const after = withFocus(
    snapshot([message('submenu_item', '个人资料')]),
    'main_node_2',
  );
  const changes = textChanges(before, after);
  const focus = focusChange(before, after);

  assert.equal(textChangeLine('hover', changes), '悬停后新出现：个人资料');
  assert.equal(
    textChangeLine('hover', textChanges(after, before)),
    '悬停后消失：个人资料',
  );
  assert.equal(
    focusChangeLine('hover', focus),
    '悬停后焦点：请输入账号 → 登录',
  );

  const entry = trailEntry(
    { name: 'hover', args: { target: { nodeId: 'main_node_2' } } },
    before,
    true,
    null,
    changes,
    focus,
  );
  assert.deepEqual(entry, {
    action: 'hover',
    target: 'button 登录',
    executed: true,
    textChanges: '悬停后新出现：个人资料',
    focusChange: '悬停后焦点：请输入账号 → 登录',
  });
});

test('selectionChanges tracks pagination 1 -> 2 -> 1, tabs, options, and radios while ignoring renumbered static state', () => {
  const pagerNode = (id, page, selected, role = 'button') => ({
    nodeId: id,
    frameId: 'main',
    role,
    name: String(page),
    text: String(page),
    visible: true,
    enabled: true,
    bounds: { left: 0, top: 0, width: 28, height: 28 },
    ...(selected ? { selected: true } : {}),
  });

  const page1 = snapshot([
    pagerNode('p1_a', 1, true),
    pagerNode('p2_a', 2, false),
  ]);
  const page2 = snapshot([
    pagerNode('p1_b', 1, false),
    pagerNode('p2_b', 2, true),
  ]);
  const backToPage1 = snapshot([
    pagerNode('p1_c', 1, true),
    pagerNode('p2_c', 2, false),
  ]);

  const toPage2 = selectionChanges(page1, page2);
  assert.deepEqual(toPage2, {
    selected: ['button 2'],
    deselected: ['button 1'],
  });
  assert.equal(
    selectionChangeLine('click', toPage2),
    '点击后选中：button 2；取消选中：button 1',
  );

  const toPage1 = selectionChanges(page2, backToPage1);
  assert.deepEqual(toPage1, {
    selected: ['button 1'],
    deselected: ['button 2'],
  });
  assert.equal(
    selectionChangeLine('click', toPage1),
    '点击后选中：button 1；取消选中：button 2',
  );
  assert.deepEqual(selectedLabels(page2), ['button 2']);

  // Renumbered nodeIds with unchanged selection stay quiet.
  assert.equal(selectionChanges(page1, backToPage1), null);

  // Tab, option, radio, and menuitemradio transitions are captured too.
  const tabBefore = snapshot([
    { ...pagerNode('tab_1', '基本信息', true, 'tab') },
    { ...pagerNode('tab_2', '操作日志', false, 'tab') },
    { ...pagerNode('radio_1', '启用', true, 'radio') },
    { ...pagerNode('radio_2', '停用', false, 'radio') },
  ]);
  const tabAfter = snapshot([
    { ...pagerNode('tab_1_next', '基本信息', false, 'tab') },
    { ...pagerNode('tab_2_next', '操作日志', true, 'tab') },
    { ...pagerNode('radio_1_next', '启用', false, 'radio') },
    { ...pagerNode('radio_2_next', '停用', true, 'radio') },
    { ...pagerNode('opt_20', '20条/页', true, 'option') },
    { ...pagerNode('menu_desc', '倒序排列', true, 'menuitemradio') },
  ]);
  const multi = selectionChanges(tabBefore, tabAfter);
  assert.deepEqual(multi, {
    selected: [
      'tab 操作日志',
      'radio 停用',
      'option 20条/页',
      'menuitemradio 倒序排列',
    ],
    deselected: ['tab 基本信息', 'radio 启用'],
  });

  // Trail entry and actionObservation carry selectionChanges only when non-null.
  const entry = trailEntry(
    { name: 'click', args: { target: { nodeId: 'p2_a' } } },
    page1,
    true,
    null,
    null,
    null,
    toPage2,
  );
  assert.equal(
    entry.selectionChanges,
    '点击后选中：button 2；取消选中：button 1',
  );
  const observed = actionObservation(page2, null, null, true, toPage2);
  assert.deepEqual(observed.selectionChanges, toPage2);

  // Covering a pager with a modal (no other pager selected) does not report false deselection.
  assert.equal(selectionChanges(page1, snapshot()), null);

  // Selection items past MAX_SELECTION_CHANGE_ITEMS=16 report exact omitted count.
  assert.equal(MAX_SELECTION_CHANGE_ITEMS, 16);
  const manySelected = snapshot(
    Array.from({ length: 20 }, (_, i) =>
      pagerNode(`opt_${i}`, `选项 ${i}`, true, 'option'),
    ),
  );
  const capped = selectionChanges(snapshot(), manySelected);
  assert.equal(capped.selected.length, 17);
  assert.equal(capped.selected.at(-1), '…（另有 4 条）');
});

test('P23 D1: opening and closing a blocking modal over a list page with preserved background text never reports list rows as disappeared or newly appeared', () => {
  const rowText = (nodeId, role, text) => ({
    nodeId,
    frameId: 'main',
    role,
    name: text,
    text,
    visible: true,
    enabled: true,
    bounds: { left: 20, top: 80, width: 200, height: 32 },
  });
  const buttonNode = (nodeId, name) => ({
    nodeId,
    frameId: 'main',
    role: 'button',
    name,
    text: name,
    visible: true,
    enabled: true,
    bounds: { left: 240, top: 80, width: 64, height: 32 },
  });

  const makeListSnapshot = (nodes) => {
    seed += 1;
    return {
      snapshotId: `11111111-1111-4111-8111-${String(seed).padStart(12, '0')}`,
      pageId,
      frameIds: ['main'],
      displayUrl: 'http://192.168.111.114:38445/orders',
      title: '订单列表',
      responseStatus: 200,
      capturedAt: '2026-12-09T12:00:00.000Z',
      stateVersion: seed,
      viewport: { width: 1280, height: 720 },
      nodes,
      screenshotRef: null,
      networkSummary: [],
      consoleSummary: [],
      truncated: false,
      redacted: true,
    };
  };

  // List page before opening modal: table rows (cells + paragraph) and row buttons.
  const backgroundTextNodes = (prefix, enabled = true) => [
    { ...rowText(`${prefix}_c1`, 'cell', '行一甲：订单 ORD-1001'), enabled },
    { ...rowText(`${prefix}_c2`, 'cell', '行一乙：待审核'), enabled },
    { ...rowText(`${prefix}_c3`, 'cell', '行二甲：订单 ORD-1002'), enabled },
    { ...rowText(`${prefix}_c4`, 'cell', '行二乙：已完成'), enabled },
    { ...rowText(`${prefix}_p1`, 'paragraph', '共 2 条订单记录'), enabled },
  ];

  const listBefore = makeListSnapshot([
    ...backgroundTextNodes('before', true),
    buttonNode('before_edit_1', '编辑'),
    buttonNode('before_del_1', '删除'),
    buttonNode('before_edit_2', '编辑'),
  ]);

  // Blocking modal open under D1: background interactive buttons are suppressed,
  // background text nodes are preserved with visible=true, enabled=false (even
  // with renumbered nodeIds), and modal dialog text + controls are added.
  const modalOpen = makeListSnapshot([
    {
      nodeId: 'modal_dialog',
      frameId: 'main',
      role: 'dialog',
      name: '删除确认',
      text: '删除确认',
      visible: true,
      enabled: true,
      bounds: { left: 400, top: 200, width: 420, height: 240 },
    },
    rowText('modal_msg', 'paragraph', '确认删除订单 ORD-1001 吗？'),
    buttonNode('modal_confirm', '确定'),
    buttonNode('modal_cancel', '取消'),
    ...backgroundTextNodes('modal', false),
  ]);

  const openDiff = textChanges(listBefore, modalOpen);
  assert.deepEqual(openDiff, {
    appeared: ['确认删除订单 ORD-1001 吗？'],
    disappeared: [],
  });
  const openLine = textChangeLine('click', openDiff);
  assert.equal(openLine, '点击后新出现：确认删除订单 ORD-1001 吗？');
  assert.ok(!openLine.includes('消失'));
  assert.ok(!openLine.includes('行一甲'));
  assert.ok(!openLine.includes('行二甲'));

  const openObservation = actionObservation(modalOpen, openDiff);
  assert.deepEqual(openObservation.textChanges, openDiff);
  assert.ok(
    !openObservation.nodes.some((node) => node.name === '删除'),
    'background interactive row buttons stay suppressed behind the modal',
  );
  assert.ok(
    openObservation.nodes.some((node) => node.name === '确定'),
    'modal interactive buttons remain visible',
  );

  // Closing the modal restores background buttons and removes only modal nodes.
  const listAfterClose = makeListSnapshot([
    ...backgroundTextNodes('after'),
    buttonNode('after_edit_1', '编辑'),
    buttonNode('after_del_1', '删除'),
    buttonNode('after_edit_2', '编辑'),
  ]);

  const closeDiff = textChanges(modalOpen, listAfterClose);
  assert.deepEqual(closeDiff, {
    appeared: [],
    disappeared: ['确认删除订单 ORD-1001 吗？'],
  });
  const closeLine = textChangeLine('click', closeDiff);
  assert.equal(closeLine, '点击后消失：确认删除订单 ORD-1001 吗？');
  assert.ok(!closeLine.includes('新出现'));
  assert.ok(!closeLine.includes('行一甲'));
  assert.ok(!closeLine.includes('行二甲'));

  const closeCompact = compactObservation(listAfterClose);
  assert.ok(
    closeCompact.nodes.some((node) => node.name === '行一甲：订单 ORD-1001'),
  );
});
