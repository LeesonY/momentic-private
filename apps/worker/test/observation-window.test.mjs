// Pure Node: the model-facing node window. No Chromium, no model, no database.
// It proves that a validation message and its field reach the model even when a
// page has far more controls than the observation slice, and that ordinary
// pages keep their plain page-order head.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { observeWindow } from '../dist/observation-window.js';
import {
  actionLedger,
  actionObservation,
  actionReadFailuresForStep,
  authExpiryReadRetryCandidate,
  hasAuthenticationExpiryHint,
  compactObservation,
} from '../dist/index.js';
import { DIALOG_REPLY_UNCONFIRMED_REASON } from '@localqa/browser';

const node = (nodeId, role, name, extra = {}) => ({
  nodeId,
  frameId: 'main',
  role,
  name,
  text: '',
  visible: true,
  enabled: true,
  bounds: { left: 0, top: 0, width: 10, height: 10 },
  ...extra,
});

/** A form with 250 fields; the last one shows a validation message. */
function longForm() {
  const nodes = [];
  for (let index = 0; index < 250; index += 1) {
    nodes.push(node(`field_${index}`, 'textbox', `字段 ${index}`));
    if (index === 230)
      nodes.push(
        node('field_230_error', 'statictext', '此字段不能为空', {
          relatedNodeId: 'field_230',
        }),
      );
  }
  return nodes;
}

test('action observations and report ledger expose only bounded sanitized per-step read failures', () => {
  const snapshot = {
    snapshotId: 'snapshot-1',
    pageId: 'page-1',
    displayUrl: 'https://app.example/list',
    title: '列表',
    responseStatus: 200,
    truncated: false,
    settled: true,
    nodes: [node('search', 'button', '查询')],
    consoleSummary: [],
  };
  const observation = actionObservation(
    snapshot,
    null,
    null,
    true,
    null,
    null,
    {
      items: [
        { method: 'GET', path: '/api/list/[redacted]', status: 401 },
        { method: 'HEAD', path: '/api/detail', status: null },
        { method: 'POST', path: '/api/search', status: 502 },
      ],
      omitted: 3,
    },
  );
  assert.deepEqual(observation.readFailures, [
    { method: 'GET', path: '/api/list/[redacted]', status: 401 },
    { method: 'HEAD', path: '/api/detail', status: null },
    { method: 'POST', path: '/api/search', status: 502 },
  ]);
  assert.equal(observation.readFailuresOmitted, 3);
  assert.equal('readFailures' in actionObservation(snapshot), false);
  assert.deepEqual(
    actionLedger([
      {
        action: 'click',
        executed: true,
        readFailures: observation.readFailures,
        readFailuresOmitted: observation.readFailuresOmitted,
      },
    ]),
    [
      '1. click；已执行；读取请求失败 GET /api/list/[redacted] → 401；读取请求失败 HEAD /api/detail → 网络错误；读取请求失败 POST /api/search → 502；另有 3 条读取请求失败已省略',
    ],
  );
});

test('expired auth hints plus two same-scope 401/403 read failures allow only one recovery', () => {
  const expirySnapshot = {
    nodes: [
      {
        visible: true,
        sensitive: false,
        role: 'alert',
        text: '登录会话已过期，请重新登录',
      },
    ],
  };
  const counts = new Map();
  const hints = new Set();
  const failure = { method: 'GET', path: '/api/list', status: 401 };
  assert.equal(hasAuthenticationExpiryHint(expirySnapshot), true);
  assert.equal(
    authExpiryReadRetryCandidate(
      [failure],
      'https://app.example.test',
      expirySnapshot,
      counts,
      hints,
      false,
    ),
    null,
    'the first failed read does not reauthenticate before the allowed reread',
  );
  assert.deepEqual(
    authExpiryReadRetryCandidate(
      [failure],
      'https://app.example.test',
      { nodes: [] },
      counts,
      hints,
      false,
    ),
    failure,
    'an expiry hint on the first attempt and a repeated same-scope 401 triggers one bounded recovery',
  );
  assert.equal(
    authExpiryReadRetryCandidate(
      [failure],
      'https://app.example.test',
      expirySnapshot,
      counts,
      hints,
      true,
    ),
    null,
    'a resumed job never schedules a second recovery',
  );
});

test('reauth recovery requires a visible generic expiry hint and only 401/403 reads', () => {
  const counts = new Map();
  const hints = new Set();
  const noHint = {
    nodes: [{ visible: true, sensitive: false, text: '请求失败' }],
  };
  const failure = { method: 'GET', path: '/api/list', status: 401 };
  assert.equal(hasAuthenticationExpiryHint(noHint), false);
  assert.equal(
    authExpiryReadRetryCandidate(
      [failure, { ...failure, status: 502 }],
      'https://app.example.test',
      noHint,
      counts,
      hints,
      false,
    ),
    null,
  );
  const expired = {
    nodes: [
      {
        visible: true,
        sensitive: false,
        text: 'Session expired, sign in again',
      },
    ],
  };
  assert.deepEqual(
    authExpiryReadRetryCandidate(
      [{ ...failure, status: 403 }],
      'https://app.example.test',
      expired,
      counts,
      hints,
      false,
    ),
    { ...failure, status: 403 },
  );
  assert.equal(
    authExpiryReadRetryCandidate(
      [],
      'https://app.example.test',
      expired,
      counts,
      hints,
      false,
    ),
    null,
    'write actions supply no readFailures and cannot trigger auth recovery',
  );
});

test('expired-auth reread recovery requires two same-scope 401/403 failures and a generic expiry hint', () => {
  const counts = new Map();
  const hints = new Set();
  const expired = {
    nodes: [
      {
        visible: true,
        sensitive: false,
        role: 'alert',
        text: '会话已过期，请重新登录',
      },
    ],
  };
  const failure = { method: 'GET', path: '/api/read-only', status: 401 };
  assert.equal(hasAuthenticationExpiryHint(expired), true);
  assert.equal(
    authExpiryReadRetryCandidate(
      [failure],
      'https://app.example.test',
      expired,
      counts,
      hints,
      false,
    ),
    null,
    'one failed read is left to the existing bounded reread instruction',
  );
  assert.deepEqual(
    authExpiryReadRetryCandidate(
      [failure],
      'https://app.example.test',
      { nodes: [] },
      counts,
      hints,
      false,
    ),
    failure,
    'the second same-scope failure after an expiry hint is eligible',
  );
  assert.equal(
    authExpiryReadRetryCandidate(
      [failure],
      'https://app.example.test',
      expired,
      counts,
      hints,
      true,
    ),
    null,
    'a job already requeued for expiry never gets another recovery',
  );
});

test('expired-auth recovery rejects unrelated errors, missing hints, and write failures', () => {
  const counts = new Map();
  const hints = new Set();
  const noHint = {
    nodes: [{ visible: true, sensitive: false, text: '请求失败' }],
  };
  const failure = { method: 'GET', path: '/api/read-only', status: 401 };
  assert.equal(hasAuthenticationExpiryHint(noHint), false);
  assert.equal(
    authExpiryReadRetryCandidate(
      [failure, { ...failure, status: 502 }],
      'https://app.example.test',
      noHint,
      counts,
      hints,
      false,
    ),
    null,
  );
  const expired = {
    nodes: [
      {
        visible: true,
        sensitive: false,
        text: 'Session expired, sign in again',
      },
    ],
  };
  const forbidden = { ...failure, status: 403 };
  const expiryCounts = new Map();
  const expiryHints = new Set();
  assert.equal(
    authExpiryReadRetryCandidate(
      [forbidden],
      'https://app.example.test',
      expired,
      expiryCounts,
      expiryHints,
      false,
    ),
    null,
    'the first 403 is not retried by the platform',
  );
  assert.deepEqual(
    authExpiryReadRetryCandidate(
      [forbidden],
      'https://app.example.test',
      expired,
      expiryCounts,
      expiryHints,
      false,
    ),
    forbidden,
  );
  assert.equal(
    authExpiryReadRetryCandidate(
      [],
      'https://app.example.test',
      expired,
      counts,
      hints,
      false,
    ),
    null,
    'business writes yield no readFailures and cannot trigger recovery',
  );
});

test('writes never request or expose the read-failure retry evidence', () => {
  let calls = 0;
  const session = {
    getActionReadFailures: () => {
      calls++;
      return {
        items: [{ method: 'GET', path: '/api/list', status: 401 }],
        omitted: 0,
      };
    },
  };
  assert.deepEqual(actionReadFailuresForStep(session, true, 10, 20), {
    items: [],
    omitted: 0,
  });
  assert.equal(calls, 0);
  assert.deepEqual(actionReadFailuresForStep(session, false, 10, 20), {
    items: [{ method: 'GET', path: '/api/list', status: 401 }],
    omitted: 0,
  });
  assert.equal(calls, 1);
});

test('nameless iconHint appears as an explicitly non-name hint in action and report projections', () => {
  const snapshot = {
    snapshotId: '11111111-1111-4111-8111-111111111111',
    pageId: '22222222-2222-4222-8222-222222222222',
    displayUrl: 'https://fixture.test/list',
    title: 'list',
    responseStatus: 200,
    truncated: false,
    consoleSummary: [],
    nodes: [
      node('button_56', 'button', 'button_56', {
        iconHint: { text: '生成报表', source: 'component' },
      }),
      node('button_57', 'button', 'button_57', {
        iconHint: { text: 'download', source: 'icon-token' },
      }),
    ],
  };
  const acting = actionObservation(snapshot).nodes;
  const report = compactObservation(snapshot).nodes;
  for (const view of [acting, report]) {
    assert.equal(view[0].name, 'button_56');
    assert.equal(view[0].text, undefined);
    assert.match(view[0].hint, /提示.*不是按钮名.*组件提示.*生成报表/u);
    assert.equal(view[1].name, 'button_57');
    assert.match(view[1].hint, /图标线索.*不是按钮名.*低置信度.*download/u);
    assert.doesNotMatch(view[1].hint, /读|安全|允许/u);
  }
});

test('a message under control #230 and its field reach the model window', () => {
  const nodes = longForm();
  const window = observeWindow(nodes, 200);
  assert.ok(window.length <= 200);
  const ids = window.map((entry) => entry.nodeId);
  assert.ok(
    ids.includes('field_230_error'),
    'the validation message is promoted',
  );
  assert.ok(ids.includes('field_230'), 'its field is promoted with it');
  // Page order is preserved inside the window.
  assert.ok(ids.indexOf('field_230') < ids.indexOf('field_230_error'));
  const pageOrder = nodes.map((entry) => entry.nodeId);
  const positions = ids.map((id) => pageOrder.indexOf(id));
  assert.deepEqual(
    positions,
    [...positions].sort((l, r) => l - r),
  );

  // The real Worker projections (exported test seams) keep it as well.
  const snapshot = {
    snapshotId: '11111111-1111-4111-8111-111111111111',
    pageId: '22222222-2222-4222-8222-222222222222',
    displayUrl: 'https://fixture.test/form',
    title: 'form',
    responseStatus: 200,
    truncated: false,
    consoleSummary: [],
    nodes,
  };
  const acting = actionObservation(snapshot);
  const seen = acting.nodes.map((entry) => entry.nodeId);
  assert.ok(seen.includes('field_230_error'));
  assert.ok(seen.includes('field_230'));
  assert.equal(acting.truncated, true);
  // The report view carries text only, so it is checked by the message itself.
  const reported = compactObservation(snapshot);
  assert.ok(reported.nodes.some((entry) => entry.name === '此字段不能为空'));
  assert.equal(reported.truncated, true);
});

test('a live-region notice is promoted even when it is far down the page', () => {
  const nodes = [];
  for (let index = 0; index < 260; index += 1)
    nodes.push(node(`button_${index}`, 'button', `操作 ${index}`));
  nodes.push(node('toast', 'alert', '保存成功'));
  const ids = observeWindow(nodes, 200).map((entry) => entry.nodeId);
  assert.ok(ids.includes('toast'));
});

test('a page inside the limit is returned unchanged and in page order', () => {
  const nodes = Array.from({ length: 12 }, (_, index) =>
    node(`node_${index}`, 'button', `按钮 ${index}`),
  );
  const window = observeWindow(nodes, 200);
  assert.deepEqual(
    window.map((entry) => entry.nodeId),
    nodes.map((entry) => entry.nodeId),
  );
});

test('promotion stays bounded and never exceeds the limit', () => {
  const nodes = [];
  for (let index = 0; index < 400; index += 1) {
    nodes.push(node(`field_${index}`, 'textbox', `字段 ${index}`));
    nodes.push(
      node(`field_${index}_error`, 'statictext', '不能为空', {
        relatedNodeId: `field_${index}`,
      }),
    );
  }
  const window = observeWindow(nodes, 200);
  assert.equal(window.length, 200);
  assert.ok(window.some((entry) => entry.relatedNodeId));
});

test("a long form's labels cannot spend the promotion budget", () => {
  // Every field has a label text node plus its control, exactly like a real
  // Element form. The one validation message arrives last.
  const nodes = [];
  for (let index = 0; index < 250; index += 1) {
    nodes.push(
      node(`label_${index}`, 'label', `字段 ${index}`, {
        relatedNodeId: `field_${index}`,
      }),
    );
    nodes.push(node(`field_${index}`, 'textbox', `字段 ${index}`));
    if (index === 230)
      nodes.push(
        node('message', 'statictext', '此字段不能为空', {
          relatedNodeId: 'field_230',
        }),
      );
  }
  const ids = observeWindow(nodes, 200).map((entry) => entry.nodeId);
  assert.ok(ids.includes('message'), 'the message is promoted past the labels');
  assert.ok(ids.includes('field_230'));
});

test('actionObservation preserves confirmed replies and marks unconfirmed replies as unknown', () => {
  const baseSnapshot = {
    snapshotId: '11111111-1111-4111-8111-111111111111',
    pageId: '22222222-2222-4222-8222-222222222222',
    displayUrl: 'https://fixture.test/list',
    title: 'list',
    responseStatus: 200,
    truncated: false,
    consoleSummary: [],
    nodes: [node('delete_btn', 'button', '删除')],
  };

  const withoutDialogs = actionObservation(baseSnapshot);
  assert.equal('dialogs' in withoutDialogs, false);
  assert.equal(withoutDialogs.dialogs, undefined);

  const withEmptyDialogs = actionObservation({
    ...baseSnapshot,
    dialogs: [],
  });
  assert.equal('dialogs' in withEmptyDialogs, false);
  assert.equal(withEmptyDialogs.dialogs, undefined);

  const dialogs = [
    {
      type: 'confirm',
      message: '确定删除记录 R-001 吗？',
      outcome: 'dismissed',
      reason: '这一步没有要求确认，默认点了取消',
    },
    {
      type: 'alert',
      message: '操作已取消',
      outcome: 'accepted',
      reason: '提示框只有「确定」',
    },
    {
      type: 'prompt',
      message: '这次未收到驱动确认',
      outcome: 'dismissed',
      reason: DIALOG_REPLY_UNCONFIRMED_REASON,
    },
  ];
  const withDialogs = actionObservation({
    ...baseSnapshot,
    dialogs,
  });
  assert.equal('dialogs' in withDialogs, true);
  assert.deepEqual(withDialogs.dialogs, [
    dialogs[0],
    dialogs[1],
    { ...dialogs[2], outcome: 'unknown' },
  ]);
  assert.equal(
    dialogs[2].outcome,
    'dismissed',
    'the stored snapshot stays contract-shaped',
  );
});
