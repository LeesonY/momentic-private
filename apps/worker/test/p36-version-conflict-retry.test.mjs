import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { markPreDispatchVersionConflict } from '@localqa/browser';
import { parseContract } from '@localqa/contracts';
import { denialGuidance, Worker } from '../dist/index.js';

const PAGE_ID = '22222222-2222-4222-8222-222222222222';

function makeNode(nodeId, overrides = {}) {
  return {
    nodeId,
    frameId: 'main',
    role: 'button',
    name: '查询',
    text: '查询',
    visible: true,
    enabled: true,
    bounds: { left: 0, top: 0, width: 120, height: 36 },
    ...overrides,
  };
}

function makeSnapshot(stateVersion, nodes, overrides = {}) {
  return parseContract('BrowserSnapshot', {
    snapshotId: randomUUID(),
    pageId: PAGE_ID,
    frameIds: [...new Set(['main', ...nodes.map((node) => node.frameId)])],
    displayUrl: 'http://fixture.local/orders',
    title: 'Orders',
    responseStatus: 200,
    capturedAt: '2026-12-10T10:00:00.000Z',
    stateVersion,
    viewport: { width: 1280, height: 720 },
    nodes,
    screenshotRef: null,
    networkSummary: [],
    consoleSummary: [],
    truncated: false,
    redacted: true,
    ...overrides,
  });
}

function targetOf(snap, node) {
  return {
    snapshotId: snap.snapshotId,
    pageId: snap.pageId,
    frameId: node.frameId,
    nodeId: node.nodeId,
  };
}

async function runWorkerScenario({
  first,
  refreshed,
  decisions,
  executeTool,
  grant,
  sameTargetLocation = async () => true,
  onRecord,
  actionPolicy = 'approved_workflows',
  maxActionsPerCase = 10,
}) {
  const ids = {
    project: randomUUID(),
    run: randomUUID(),
    task: randomUUID(),
    context: randomUUID(),
  };
  const scratch = mkdtempSync(join(tmpdir(), 'localqa-p36-vc-retry-'));
  const records = [];
  const finishes = [];
  const modelPayloads = [];
  const grants = [];
  const browserCalls = [];
  let latestSnapshotId = null;
  let round = 0;

  const runtime = {
    async claim() {
      return {
        task: { id: ids.task, role: 'explorer' },
        fencingToken: 1,
        leaseToken: 'fake',
        contextVersion: 1,
      };
    },
    async work() {
      return {
        stage: 'explore',
        task: { id: ids.task, role: 'explorer' },
        targetUrl: first.displayUrl,
        contextId: ids.context,
        run: {
          projectId: ids.project,
          id: ids.run,
          executionMode: 'smoke',
          effectiveConfig: {
            authProfileVersion: null,
            actionPolicy,
            ...(actionPolicy === 'approved_workflows'
              ? { writeScope: ['http://fixture.local/'] }
              : {}),
            allowedOrigins: ['http://fixture.local'],
            budget: { maxActionsPerCase, maxPages: 4, maxDepth: 2 },
          },
        },
      };
    },
    async requireAnonymousOrInput() {
      return true;
    },
    async model(_proof, _role, payload) {
      modelPayloads.push(payload);
      const planned = decisions({ first, refreshed });
      const decision = planned[round] ?? { done: true, toolCalls: [] };
      round += 1;
      return { requestResult: 'ok', data: decision };
    },
    async grant(_proof, call, _source, note) {
      grants.push({ call, note });
      if (grant) return grant(call, { latestSnapshotId, seq: grants.length });
      const target = call.args?.target;
      if (target && target.snapshotId !== latestSnapshotId) {
        throw Object.assign(new Error('stale snapshot in grant'), {
          code: 'VERSION_CONFLICT',
        });
      }
      return { step: { id: randomUUID(), seq: grants.length } };
    },
    async record(_proof, _grant, status, recorded, evidence, reasonCode) {
      onRecord?.(status, recorded);
      if (status === 'succeeded' && recorded) {
        latestSnapshotId = recorded.snapshotId;
      }
      records.push({
        status,
        reasonCode: reasonCode ?? null,
        snapshot: recorded,
        evidence: evidence ?? [],
      });
    },
    async finish(_proof, result) {
      finishes.push(result);
    },
    async stop() {
      throw new Error('unexpected run stop');
    },
    async heartbeat() {
      return { contextVersion: 1, cancelRequested: false };
    },
  };

  const browser = {
    async createSession() {
      return {
        id: ids.context,
        activePageId: first.pageId,
        getContext: () => ({
          browser: () => ({ isConnected: () => true }),
          pages: () => [{ isClosed: () => false }],
        }),
        getPageById() {
          return undefined;
        },
        sameTargetLocation,
        executeTool(call, options) {
          options?.onWritePhase?.('pre_dispatch');
          browserCalls.push(call);
          return executeTool(call, { first, refreshed, browserCalls });
        },
        async close() {},
      };
    },
  };

  try {
    const worker = new Worker({
      runtime,
      browser,
      scratch,
      heartbeatMs: 10_000,
    });
    assert.equal(await worker.once(), true);
    return {
      records,
      finishes,
      modelPayloads,
      grants,
      browserCalls,
    };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

test('P36 3b: pre_dispatch VERSION_CONFLICT on read-only click/hover/press/type_text auto-observes and retries once with rebound target', async () => {
  const cases = [
    {
      name: 'click',
      node1: makeNode('main_node_0', {
        role: 'button',
        name: '查询',
        text: '查询',
      }),
      node2: makeNode('main_node_7', {
        role: 'button',
        name: '查询',
        text: '查询',
      }),
      extraArgs: {},
      failStatus: 'failed',
    },
    {
      name: 'hover',
      node1: makeNode('testid_menu_orders', {
        role: 'menuitem',
        name: '订单列表',
        text: '订单列表',
      }),
      node2: makeNode('testid_menu_orders', {
        role: 'menuitem',
        name: '订单列表',
        text: '订单列表',
      }),
      extraArgs: {},
      failStatus: 'failed',
    },
    {
      name: 'type_text',
      node1: makeNode('main_node_1', {
        role: 'textbox',
        name: '订单号',
        text: '',
        placeholder: '请输入订单号',
        inputType: 'text',
      }),
      node2: makeNode('main_node_4', {
        role: 'textbox',
        name: '订单号',
        text: '',
        placeholder: '请输入订单号',
        inputType: 'text',
      }),
      extraArgs: { text: 'ORD-2026' },
      failStatus: 'failed',
    },
    {
      name: 'press',
      node1: makeNode('main_node_2', {
        role: 'textbox',
        name: '关键词',
        text: '',
        inputType: 'search',
      }),
      node2: makeNode('main_node_9', {
        role: 'textbox',
        name: '关键词',
        text: '',
        inputType: 'search',
      }),
      extraArgs: { key: 'Enter' },
      // Covers inspectedEnterButton pre-dispatch denial as well.
      failStatus: 'denied',
    },
  ];

  for (const tc of cases) {
    const first = makeSnapshot(1, [tc.node1]);
    const refreshed = makeSnapshot(2, [tc.node2]);
    const afterRetry = makeSnapshot(3, [tc.node2]);
    let actionAttempts = 0;

    const { browserCalls, finishes, modelPayloads } = await runWorkerScenario({
      first,
      refreshed,
      decisions: ({ first: snap1 }) => [
        {
          done: false,
          toolCalls: [
            {
              name: tc.name,
              args: { target: targetOf(snap1, tc.node1), ...tc.extraArgs },
            },
          ],
        },
        { done: true, toolCalls: [] },
      ],
      executeTool: (call) => {
        if (call.name === 'navigate') {
          return { status: 'succeeded', reasonCode: null, data: first };
        }
        if (call.name === 'observe') {
          return { status: 'succeeded', reasonCode: null, data: refreshed };
        }
        if (call.name === tc.name) {
          actionAttempts += 1;
          if (actionAttempts === 1) {
            return markPreDispatchVersionConflict({
              requestId: randomUUID(),
              actionId: null,
              status: tc.failStatus,
              reasonCode: 'VERSION_CONFLICT',
              data: null,
              evidenceRefs: [],
            });
          }
          assert.equal(call.args.target.snapshotId, refreshed.snapshotId);
          assert.equal(call.args.target.nodeId, tc.node2.nodeId);
          return { status: 'succeeded', reasonCode: null, data: afterRetry };
        }
        assert.fail(`unexpected call: ${call.name}`);
      },
    });

    assert.equal(actionAttempts, 2, `${tc.name} must retry exactly once`);
    assert.deepEqual(
      browserCalls.map((c) => c.name),
      ['navigate', tc.name, 'observe', tc.name],
    );
    assert.equal(finishes[0].modelActionDenials, 0);
    const secondPrompt = modelPayloads[1].messages
      .flatMap((m) => m.content.map((p) => p.text ?? ''))
      .join('\n');
    assert.match(secondPrompt, /目标已按当前页面重新定位/);
    assert.match(
      secondPrompt,
      new RegExp(`"executed":true.*"action":"${tc.name}"`),
    );
  }
});

test('P36 3b: write/dangerous targets and grant.businessWriteKind NEVER auto-replay even when marked pre_dispatch', async () => {
  const writeScenarios = [
    {
      label: 'grant.businessWriteKind',
      node: makeNode('main_node_0', {
        role: 'button',
        name: '查询',
        text: '查询',
      }),
      businessWriteKind: 'submit',
    },
    {
      label: 'isDangerousMutation',
      node: makeNode('main_node_0', {
        role: 'button',
        name: '查询',
        text: '查询',
        isDangerousMutation: true,
      }),
    },
    {
      label: 'formActionEvidence',
      node: makeNode('main_node_0', {
        role: 'button',
        name: '查询',
        text: '查询',
        formActionEvidence: 'write',
      }),
    },
    {
      label: 'nativeFormAction',
      node: makeNode('main_node_0', {
        role: 'button',
        name: '查询',
        text: '查询',
        nativeFormAction: 'implicit_post_button',
      }),
    },
    {
      label: 'inputType=submit',
      node: makeNode('main_node_0', {
        role: 'button',
        name: '查询',
        text: '查询',
        inputType: 'submit',
      }),
    },
    {
      label: 'mutationIntent(保存)',
      node: makeNode('main_node_0', {
        role: 'button',
        name: '保存',
        text: '保存',
      }),
    },
  ];

  for (const scenario of writeScenarios) {
    const first = makeSnapshot(1, [scenario.node]);
    const refreshed = makeSnapshot(2, [scenario.node]);
    let clickAttempts = 0;

    const { browserCalls, finishes } = await runWorkerScenario({
      first,
      refreshed,
      decisions: ({ first: snap1 }) => [
        {
          done: false,
          toolCalls: [
            { name: 'click', args: { target: targetOf(snap1, scenario.node) } },
          ],
        },
        { done: true, toolCalls: [] },
      ],
      grant: (call, { seq }) => ({
        step: { id: randomUUID(), seq },
        ...(call.name === 'click' && scenario.businessWriteKind
          ? { businessWriteKind: scenario.businessWriteKind }
          : {}),
      }),
      executeTool: (call) => {
        if (call.name === 'navigate') {
          return { status: 'succeeded', reasonCode: null, data: first };
        }
        if (call.name === 'observe') {
          return { status: 'succeeded', reasonCode: null, data: refreshed };
        }
        if (call.name === 'click') {
          clickAttempts += 1;
          return markPreDispatchVersionConflict({
            requestId: randomUUID(),
            actionId: null,
            status: 'failed',
            reasonCode: 'VERSION_CONFLICT',
            data: null,
            evidenceRefs: [],
          });
        }
        assert.fail(`unexpected call: ${call.name}`);
      },
    });

    assert.equal(
      clickAttempts,
      1,
      `write target (${scenario.label}) must NEVER auto-replay`,
    );
    assert.deepEqual(
      browserCalls.map((c) => c.name),
      ['navigate', 'click', 'observe'],
    );
    assert.equal(finishes[0].modelActionDenials, 1);
  }
});

test('P36 3b: post_dispatch (unmarked) VERSION_CONFLICT never auto-retries', async () => {
  const node = makeNode('main_node_0', {
    role: 'combobox',
    name: '状态',
    text: '',
  });
  const first = makeSnapshot(1, [node]);
  const refreshed = makeSnapshot(2, [node]);
  let selectAttempts = 0;

  const { browserCalls, finishes } = await runWorkerScenario({
    first,
    refreshed,
    decisions: ({ first: snap1 }) => [
      {
        done: false,
        toolCalls: [
          {
            name: 'select_option',
            args: { target: targetOf(snap1, node), value: '全部' },
          },
        ],
      },
      { done: true, toolCalls: [] },
    ],
    executeTool: (call) => {
      if (call.name === 'navigate') {
        return { status: 'succeeded', reasonCode: null, data: first };
      }
      if (call.name === 'observe') {
        return { status: 'succeeded', reasonCode: null, data: refreshed };
      }
      if (call.name === 'select_option') {
        selectAttempts += 1;
        // Intentionally NOT marked with markPreDispatchVersionConflict.
        return {
          requestId: randomUUID(),
          actionId: null,
          status: 'failed',
          reasonCode: 'VERSION_CONFLICT',
          data: null,
          evidenceRefs: [],
        };
      }
      assert.fail(`unexpected call: ${call.name}`);
    },
  });

  assert.equal(selectAttempts, 1);
  assert.deepEqual(
    browserCalls.map((c) => c.name),
    ['navigate', 'select_option', 'observe'],
  );
  assert.equal(finishes[0].modelActionDenials, 1);
});

test('P36 3b: ambiguous matches or cross-page pathname jump abandon auto-retry without double observe', async () => {
  const queryBtn = makeNode('main_node_0', {
    role: 'button',
    name: '详情',
    text: '详情',
  });

  // 1. Ambiguous: refreshed snapshot has 2 identical "详情" buttons -> abandon retry.
  {
    const first = makeSnapshot(1, [queryBtn]);
    const refreshed = makeSnapshot(2, [
      makeNode('main_node_1', { role: 'button', name: '详情', text: '详情' }),
      makeNode('main_node_2', { role: 'button', name: '详情', text: '详情' }),
    ]);
    let clickAttempts = 0;
    let observeCount = 0;

    const { browserCalls, finishes } = await runWorkerScenario({
      first,
      refreshed,
      decisions: ({ first: snap1 }) => [
        {
          done: false,
          toolCalls: [
            { name: 'click', args: { target: targetOf(snap1, queryBtn) } },
          ],
        },
        { done: true, toolCalls: [] },
      ],
      executeTool: (call) => {
        if (call.name === 'navigate')
          return { status: 'succeeded', reasonCode: null, data: first };
        if (call.name === 'observe') {
          observeCount += 1;
          return { status: 'succeeded', reasonCode: null, data: refreshed };
        }
        if (call.name === 'click') {
          clickAttempts += 1;
          return markPreDispatchVersionConflict({
            requestId: randomUUID(),
            actionId: null,
            status: 'failed',
            reasonCode: 'VERSION_CONFLICT',
            data: null,
            evidenceRefs: [],
          });
        }
        assert.fail(`unexpected call: ${call.name}`);
      },
    });

    assert.equal(clickAttempts, 1);
    assert.equal(
      observeCount,
      1,
      'must reuse already fetched recovery observation',
    );
    assert.deepEqual(
      browserCalls.map((c) => c.name),
      ['navigate', 'click', 'observe'],
    );
    assert.equal(finishes[0].modelActionDenials, 1);
  }

  // 2. Cross-page pathname jump (/orders -> /users) -> abandon retry.
  {
    const first = makeSnapshot(1, [queryBtn], {
      displayUrl: 'http://fixture.local/orders',
    });
    const refreshed = makeSnapshot(2, [queryBtn], {
      displayUrl: 'http://fixture.local/users',
    });
    let clickAttempts = 0;
    let observeCount = 0;

    const { finishes } = await runWorkerScenario({
      first,
      refreshed,
      decisions: ({ first: snap1 }) => [
        {
          done: false,
          toolCalls: [
            { name: 'click', args: { target: targetOf(snap1, queryBtn) } },
          ],
        },
        { done: true, toolCalls: [] },
      ],
      executeTool: (call) => {
        if (call.name === 'navigate')
          return { status: 'succeeded', reasonCode: null, data: first };
        if (call.name === 'observe') {
          observeCount += 1;
          return { status: 'succeeded', reasonCode: null, data: refreshed };
        }
        if (call.name === 'click') {
          clickAttempts += 1;
          return markPreDispatchVersionConflict({
            requestId: randomUUID(),
            actionId: null,
            status: 'failed',
            reasonCode: 'VERSION_CONFLICT',
            data: null,
            evidenceRefs: [],
          });
        }
        assert.fail(`unexpected call: ${call.name}`);
      },
    });

    assert.equal(clickAttempts, 1);
    assert.equal(observeCount, 1);
    assert.equal(finishes[0].modelActionDenials, 1);
  }
});

test('P36 3b: same-round multi-toolCalls [type_text(snap1), press(Enter, snap1)] rebinds non-write call to snap2 before grant', async () => {
  const inputSnap1 = makeNode('main_node_0', {
    role: 'textbox',
    name: '搜索关键词',
    text: '',
    placeholder: '请输入关键词',
    inputType: 'text',
  });
  const inputSnap2 = makeNode('main_node_5', {
    role: 'textbox',
    name: '搜索关键词',
    text: '',
    placeholder: '请输入关键词',
    inputType: 'text',
    value: '测试单号',
  });
  const first = makeSnapshot(1, [inputSnap1]);
  const afterType = makeSnapshot(2, [inputSnap2]);
  const afterPress = makeSnapshot(3, [inputSnap2]);

  const { browserCalls, grants, finishes } = await runWorkerScenario({
    first,
    refreshed: afterType,
    decisions: ({ first: snap1 }) => [
      {
        done: false,
        toolCalls: [
          {
            name: 'type_text',
            args: { target: targetOf(snap1, inputSnap1), text: '测试单号' },
          },
          {
            name: 'press',
            args: { target: targetOf(snap1, inputSnap1), key: 'Enter' },
          },
        ],
      },
      { done: true, toolCalls: [] },
    ],
    executeTool: (call) => {
      if (call.name === 'navigate') {
        return { status: 'succeeded', reasonCode: null, data: first };
      }
      if (call.name === 'type_text') {
        assert.equal(call.args.target.snapshotId, first.snapshotId);
        assert.equal(call.args.target.nodeId, 'main_node_0');
        return { status: 'succeeded', reasonCode: null, data: afterType };
      }
      if (call.name === 'press') {
        assert.equal(call.args.target.snapshotId, afterType.snapshotId);
        assert.equal(call.args.target.nodeId, 'main_node_5');
        return { status: 'succeeded', reasonCode: null, data: afterPress };
      }
      assert.fail(`unexpected call: ${call.name}`);
    },
  });

  assert.deepEqual(
    browserCalls.map((c) => c.name),
    ['navigate', 'type_text', 'press'],
  );
  const pressGrant = grants.find((entry) => entry.call.name === 'press');
  assert.ok(pressGrant);
  assert.equal(pressGrant.call.args.target.snapshotId, afterType.snapshotId);
  assert.equal(pressGrant.call.args.target.nodeId, 'main_node_5');
  assert.equal(finishes[0].modelActionDenials, 0);
});

test('P36 3b: same-round multi-toolCalls never rebinds a write button click', async () => {
  const inputNode = makeNode('main_node_0', {
    role: 'textbox',
    name: '备注',
    text: '',
    inputType: 'text',
  });
  const saveBtn = makeNode('main_node_1', {
    role: 'button',
    name: '保存',
    text: '保存',
  });
  const first = makeSnapshot(1, [inputNode, saveBtn]);
  const afterType = makeSnapshot(2, [inputNode, saveBtn]);

  const { browserCalls, grants, finishes } = await runWorkerScenario({
    first,
    refreshed: afterType,
    decisions: ({ first: snap1 }) => [
      {
        done: false,
        toolCalls: [
          {
            name: 'type_text',
            args: { target: targetOf(snap1, inputNode), text: 'hello' },
          },
          {
            name: 'click',
            args: { target: targetOf(snap1, saveBtn) },
          },
        ],
      },
      { done: true, toolCalls: [] },
    ],
    executeTool: (call) => {
      if (call.name === 'navigate')
        return { status: 'succeeded', reasonCode: null, data: first };
      if (call.name === 'type_text')
        return { status: 'succeeded', reasonCode: null, data: afterType };
      if (call.name === 'observe')
        return { status: 'succeeded', reasonCode: null, data: afterType };
      assert.fail(
        `write click must be refused at grant, never executed: ${call.name}`,
      );
    },
  });

  const clickGrant = grants.find((entry) => entry.call.name === 'click');
  assert.ok(clickGrant);
  assert.equal(
    clickGrant.call.args.target.snapshotId,
    first.snapshotId,
    'write button must NOT be rebound to snap2',
  );
  assert.deepEqual(
    browserCalls.map((c) => c.name),
    ['navigate', 'type_text', 'observe'],
  );
  assert.equal(finishes[0].modelActionDenials, 1);
  assert.deepEqual(finishes[0].modelActionDenialReasons, {
    VERSION_CONFLICT: 1,
  });
});

test('P36 3b: at most 1 retry when retry also fails with pre_dispatch VERSION_CONFLICT, and press(Enter) bound to write enterButton never retries', async () => {
  // 1. Retry also fails with pre_dispatch VERSION_CONFLICT -> stops after 1 retry (2 total click calls).
  {
    const btn = makeNode('main_node_0', {
      role: 'button',
      name: '查询',
      text: '查询',
    });
    const first = makeSnapshot(1, [btn]);
    const refreshed1 = makeSnapshot(2, [btn]);
    const refreshed2 = makeSnapshot(3, [btn]);
    let clickAttempts = 0;
    let observeCount = 0;

    const { finishes } = await runWorkerScenario({
      first,
      refreshed: refreshed1,
      decisions: ({ first: snap1 }) => [
        {
          done: false,
          toolCalls: [
            { name: 'click', args: { target: targetOf(snap1, btn) } },
          ],
        },
        { done: true, toolCalls: [] },
      ],
      executeTool: (call) => {
        if (call.name === 'navigate')
          return { status: 'succeeded', reasonCode: null, data: first };
        if (call.name === 'observe') {
          observeCount += 1;
          return {
            status: 'succeeded',
            reasonCode: null,
            data: observeCount === 1 ? refreshed1 : refreshed2,
          };
        }
        if (call.name === 'click') {
          clickAttempts += 1;
          return markPreDispatchVersionConflict({
            requestId: randomUUID(),
            actionId: null,
            status: 'failed',
            reasonCode: 'VERSION_CONFLICT',
            data: null,
            evidenceRefs: [],
          });
        }
        assert.fail(`unexpected call: ${call.name}`);
      },
    });

    assert.equal(clickAttempts, 2, 'must retry at most once');
    assert.equal(finishes[0].modelActionDenials, 1);
  }

  // 2. press(Enter) on an input whose enterButtonNodeId points to a write button ("保存") must never retry.
  {
    const saveBtn = makeNode('main_node_1', {
      role: 'button',
      name: '保存',
      text: '保存',
    });
    const input = makeNode('main_node_0', {
      role: 'textbox',
      name: '标题',
      text: '',
      inputType: 'text',
      enterButtonNodeId: 'main_node_1',
    });
    const first = makeSnapshot(1, [input, saveBtn]);
    const refreshed = makeSnapshot(2, [input, saveBtn]);
    let pressAttempts = 0;

    const { finishes } = await runWorkerScenario({
      first,
      refreshed,
      decisions: ({ first: snap1 }) => [
        {
          done: false,
          toolCalls: [
            {
              name: 'press',
              args: { target: targetOf(snap1, input), key: 'Enter' },
            },
          ],
        },
        { done: true, toolCalls: [] },
      ],
      executeTool: (call) => {
        if (call.name === 'navigate')
          return { status: 'succeeded', reasonCode: null, data: first };
        if (call.name === 'observe')
          return { status: 'succeeded', reasonCode: null, data: refreshed };
        if (call.name === 'press') {
          pressAttempts += 1;
          return markPreDispatchVersionConflict({
            requestId: randomUUID(),
            actionId: null,
            status: 'denied',
            reasonCode: 'VERSION_CONFLICT',
            data: null,
            evidenceRefs: [],
          });
        }
        assert.fail(`unexpected call: ${call.name}`);
      },
    });

    assert.equal(
      pressAttempts,
      1,
      'press(Enter) targeting write enterButton must not retry',
    );
    assert.equal(finishes[0].modelActionDenials, 1);
  }
});

// Start with an observed field, then let a separate decision advance the
// snapshot. Grant rejects old IDs before the browser can possibly see them.
async function staleTurn({
  old = {},
  fresh = {},
  extra = [],
  page = {},
  proof = true,
  grant,
  missing = false,
} = {}) {
  const field = makeNode('main_node_1', {
    role: 'textbox',
    name: '编号',
    text: '',
    inputType: 'text',
    ...old,
  });
  const current = { ...field, nodeId: 'main_node_6', ...fresh };
  const first = makeSnapshot(1, [field]);
  const refreshed = makeSnapshot(2, missing ? [] : [current, ...extra], page);
  const latest = { ...refreshed, snapshotId: randomUUID(), stateVersion: 3 };
  const target = targetOf(first, field);
  const call =
    field.role === 'button'
      ? { name: 'click', args: { target } }
      : { name: 'type_text', args: { target, text: '123' } };
  let observed = 0;
  const result = await runWorkerScenario({
    first,
    refreshed,
    grant,
    sameTargetLocation: async (from, to) => {
      assert.deepEqual(from, target);
      assert.equal(to.nodeId, current.nodeId);
      return typeof proof === 'function' ? proof() : proof;
    },
    decisions: () => [
      { done: false, toolCalls: [{ name: 'observe', args: {} }] },
      { done: false, toolCalls: [call] },
    ],
    executeTool: (tool) => {
      if (tool.name === 'navigate')
        return { status: 'succeeded', reasonCode: null, data: first };
      if (tool.name === 'observe')
        return {
          status: 'succeeded',
          reasonCode: null,
          data: ++observed === 1 ? refreshed : latest,
        };
      assert.deepEqual(tool.args.target, targetOf(refreshed, current));
      return { status: 'succeeded', reasonCode: null, data: latest };
    },
  });
  const feedback = result.modelPayloads
    .at(-1)
    .messages.at(-1)
    .content.map((p) => p.text)
    .join('\n');
  return { ...result, feedback, latest, current };
}

test('P50: previous-turn field remount goes through grant once with the new target and returns a notice', async () => {
  const { grants, browserCalls, feedback, finishes } = await staleTurn();
  assert.deepEqual(
    grants.map((g) => g.call.name),
    ['navigate', 'observe', 'type_text'],
  );
  assert.deepEqual(browserCalls.at(-1), grants.at(-1).call);
  assert.equal(browserCalls.at(-1).args.text, '123');
  assert.equal(finishes[0].modelActionDenials, 0);
  assert.match(feedback, /目标已按当前页面重新定位/);
});

test('P50: ambiguous, missing, disabled, hidden, inaccessible and moved targets stay denied', async () => {
  for (const scenario of [
    {
      extra: [
        makeNode('other', {
          role: 'textbox',
          name: '编号',
          placeholder: '不同',
        }),
      ],
    },
    { missing: true },
    { fresh: { enabled: false } },
    { fresh: { visible: false } },
    { fresh: { frameId: 'child' } },
    { fresh: { sensitive: true } },
    { proof: false },
    { page: { truncated: true } },
    { page: { pageId: randomUUID() } },
    { page: { displayUrl: 'http://fixture.local/orders?tab=detail' } },
    { page: { displayUrl: 'http://fixture.local/orders#detail' } },
    {
      old: { nodeId: 'testid_input' },
      fresh: { nodeId: 'testid_input', name: '另一字段' },
    },
    {
      old: { nodeId: 'testid_input' },
      fresh: { nodeId: 'testid_input', role: 'combobox' },
    },
  ]) {
    const { browserCalls, feedback, latest } = await staleTurn(scenario);
    assert.deepEqual(
      browserCalls.map((c) => c.name),
      ['navigate', 'observe', 'observe'],
      JSON.stringify(scenario),
    );
    assert.match(feedback, /VERSION_CONFLICT/);
    assert.match(feedback, new RegExp(latest.snapshotId));
    assert.doesNotMatch(feedback, /retryTarget|目标已按当前页面重新定位/);
  }
});

test('P50: a classified write stays denied with the exact new retryTarget for review', async () => {
  const { browserCalls, feedback, latest, current } = await staleTurn({
    old: { role: 'button', inputType: 'button', name: '保存', text: '保存' },
  });
  assert.deepEqual(
    browserCalls.map((c) => c.name),
    ['navigate', 'observe', 'observe'],
  );
  assert.match(feedback, /VERSION_CONFLICT/);
  assert.ok(
    feedback.includes(
      `"retryTarget":${JSON.stringify(targetOf(latest, current))}`,
    ),
  );
});

test('P50: a URL change during grant invalidates a previously proven relocation', async () => {
  let navigated = false;
  const { browserCalls, records, feedback } = await staleTurn({
    proof: () => !navigated,
    grant: (call, { seq }) => {
      if (call.name === 'type_text') navigated = true;
      return { step: { id: randomUUID(), seq } };
    },
  });
  assert.equal(navigated, true);
  assert.deepEqual(
    browserCalls.map((c) => c.name),
    ['navigate', 'observe', 'observe'],
  );
  assert.equal(records[2].reasonCode, 'VERSION_CONFLICT');
  assert.doesNotMatch(feedback, /retryTarget|目标已按当前页面重新定位/);
});

test('P50: final write grant vetoes even an apparently read-only relocation', async () => {
  const { browserCalls, records, feedback } = await staleTurn({
    old: { role: 'button', inputType: 'button', name: '查看', text: '查看' },
    grant: (call, { seq }) => ({
      step: { id: randomUUID(), seq },
      ...(call.name === 'click' ? { businessWriteKind: 'save' } : {}),
    }),
  });
  assert.deepEqual(
    browserCalls.map((c) => c.name),
    ['navigate', 'observe', 'observe'],
  );
  assert.equal(records[2].reasonCode, 'VERSION_CONFLICT');
  assert.match(feedback, /VERSION_CONFLICT/);
});

test('P50: a stale grant can recover, but a conflict recording a completed effect cannot replay it', async () => {
  for (const conflictAt of ['grant', 'record']) {
    const first = makeSnapshot(1, [makeNode('old')]);
    const refreshed = makeSnapshot(2, [makeNode('new')]);
    const conflict = () => {
      throw Object.assign(new Error('stale'), { code: 'VERSION_CONFLICT' });
    };
    const { browserCalls, modelPayloads } = await runWorkerScenario({
      first,
      refreshed,
      decisions: () => [
        {
          done: false,
          toolCalls: [
            {
              name: 'click',
              args: { target: targetOf(first, first.nodes[0]) },
            },
          ],
        },
      ],
      grant: (call, { seq }) => {
        if (conflictAt === 'grant' && call.args.target?.nodeId === 'old')
          conflict();
        return { step: { id: randomUUID(), seq } };
      },
      onRecord: (status, snap) => {
        if (
          conflictAt === 'record' &&
          status === 'succeeded' &&
          snap?.stateVersion === 3
        )
          conflict();
      },
      executeTool: (call) => ({
        status: 'succeeded',
        reasonCode: null,
        data:
          call.name === 'navigate'
            ? first
            : call.name === 'observe'
              ? refreshed
              : makeSnapshot(3, [makeNode('after')]),
      }),
    });
    const clicks = browserCalls.filter((c) => c.name === 'click');
    assert.deepEqual(
      clicks.map((c) => c.args.target.nodeId),
      [conflictAt === 'grant' ? 'new' : 'old'],
    );
    const content = modelPayloads.at(-1).messages.at(-1).content;
    if (conflictAt === 'record') {
      assert.match(content[1].text, /先核对动作是否已生效/);
      assert.match(content[1].text, /请先调用 observe/);
    }
    assert.match(
      content[0].text,
      conflictAt === 'grant' ? /目标已按当前页面重新定位/ : /VERSION_CONFLICT/,
    );
  }
});

test('P36 4c: denialGuidance(CAPTURE_FAILED) instructs agent not to loop on capture and rely on existing observation', () => {
  const guidance = denialGuidance('CAPTURE_FAILED');
  assert.match(guidance, /截图失败/);
  assert.match(guidance, /不要反复/);
  assert.match(guidance, /capture/);
  assert.match(guidance, /已有页面观察/);
  assert.match(guidance, /gaps/);
});
