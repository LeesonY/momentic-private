import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseContract } from '@localqa/contracts';
import {
  classifyBusinessWriteTarget,
  makeExplorerWriteRefusal,
} from '@localqa/orchestrator';
import { StorageError } from '@localqa/storage';
import { denialGuidance, Worker } from '../dist/index.js';

const snapshot = (stateVersion, nodeId) =>
  parseContract('BrowserSnapshot', {
    snapshotId: randomUUID(),
    pageId: '22222222-2222-4222-8222-222222222222',
    frameIds: ['main'],
    displayUrl: 'http://fixture.local/login',
    title: 'Login',
    responseStatus: 200,
    capturedAt: '2026-10-16T13:33:49.000Z',
    stateVersion,
    viewport: { width: 1280, height: 720 },
    nodes: [
      {
        nodeId,
        frameId: 'main',
        role: 'text',
        name: '请输入账号',
        text: '',
        visible: true,
        enabled: true,
        bounds: { left: 0, top: 0, width: 200, height: 40 },
      },
    ],
    screenshotRef: null,
    networkSummary: [],
    consoleSummary: [],
    truncated: false,
    redacted: true,
  });

/**
 * One explorer job with a fake runtime and browser. `decisions` is consumed
 * per model round; `executeTool` decides the browser receipt per call.
 */
async function runExplorer({
  decisions,
  executeTool,
  grant,
  first = snapshot(1, 'main_node_0'),
  refreshed = snapshot(2, 'main_node_0'),
  actionPolicy = 'non_submitting',
  maxActionsPerCase = 4,
}) {
  const ids = {
    project: randomUUID(),
    run: randomUUID(),
    task: randomUUID(),
    context: randomUUID(),
  };
  const scratch = mkdtempSync(join(tmpdir(), 'localqa-denial-recovery-'));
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
            budget: { maxActionsPerCase, maxPages: 2, maxDepth: 1 },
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
      if (grant) return grant(call, { latestSnapshotId });
      return { step: { id: randomUUID(), seq: grants.length } };
    },
    async record(_proof, _grant, status, recorded, evidence, reasonCode) {
      if (status === 'succeeded' && recorded)
        latestSnapshotId = recorded.snapshotId;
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
      throw new Error('unexpected run termination');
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
        getPageById() {
          return undefined;
        },
        executeTool(call) {
          browserCalls.push(call);
          return executeTool(call, { first, refreshed });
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
      heartbeatMs: 10000,
    });
    assert.equal(await worker.once(), true);
    return {
      records,
      finishes,
      modelPayloads,
      grants,
      browserCalls,
      first,
      refreshed,
    };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

const text = (payload) =>
  payload.messages
    .flatMap((message) => message.content.map((part) => part.text ?? ''))
    .join('\n');

test('second refusal of the same target/reason tells the agent the count and to stop retrying', async () => {
  const { modelPayloads, records } = await runExplorer({
    decisions: ({ first }) => {
      const action = {
        done: false,
        toolCalls: [
          {
            name: 'type_text',
            args: {
              target: {
                snapshotId: first.snapshotId,
                pageId: first.pageId,
                nodeId: 'main_node_0',
              },
              text: 'WrongPwd_123',
            },
          },
        ],
      };
      return [action, action, action, { done: true, toolCalls: [] }];
    },
    grant: (call) => {
      if (call.name === 'type_text')
        throw Object.assign(new Error('SENSITIVE_INPUT_FORBIDDEN'), {
          code: 'SENSITIVE_INPUT_FORBIDDEN',
        });
      return { step: { id: randomUUID() } };
    },
    executeTool: (_call, { first }) => ({
      status: 'succeeded',
      reasonCode: null,
      data: first,
    }),
  });
  assert.doesNotMatch(text(modelPayloads[1]), /第 2 次被拒/);
  assert.match(text(modelPayloads[2]), /第 2 次被拒/);
  assert.match(text(modelPayloads[3]), /第 3 次被拒/);
  assert.match(text(modelPayloads[2]), /必须换目标或结束/);
  // Only initial navigation was granted/recorded; refusals never spend an intent.
  assert.equal(records.length, 1);
});

test('only the first step from a multi-tool decision receives its optional annotation', async () => {
  const result = await runExplorer({
    decisions: () => [
      {
        done: false,
        note: '检查页面状态和提示。',
        toolCalls: [
          { name: 'observe', args: {} },
          { name: 'observe', args: {} },
        ],
      },
      { done: false, toolCalls: [{ name: 'observe', args: {} }] },
      { done: true, toolCalls: [] },
    ],
    executeTool: (_call, { first }) => ({
      status: 'succeeded',
      reasonCode: null,
      data: first,
      evidenceRefs: [],
    }),
  });
  assert.deepEqual(
    result.grants.map(({ note }) => note),
    [undefined, '检查页面状态和提示。', undefined, undefined],
  );
});

test('a version conflict refreshes the observation and tells the model why', async () => {
  const { records, finishes, modelPayloads, refreshed } = await runExplorer({
    decisions: ({ first }) => [
      {
        done: false,
        toolCalls: [
          {
            name: 'type_text',
            args: {
              target: {
                snapshotId: first.snapshotId,
                pageId: first.pageId,
                nodeId: 'main_node_0',
              },
              text: 'smoke_user_114',
            },
          },
        ],
      },
      { done: true, toolCalls: [] },
    ],
    executeTool: (call, { first: initial, refreshed: fresh }) => {
      if (call.name === 'navigate')
        return { status: 'succeeded', reasonCode: null, data: initial };
      if (call.name === 'observe')
        return { status: 'succeeded', reasonCode: null, data: fresh };
      if (call.name === 'type_text')
        return { status: 'failed', reasonCode: 'VERSION_CONFLICT', data: null };
      return { status: 'failed', reasonCode: 'TARGET_NOT_FOUND', data: null };
    },
  });
  // The failed action is settled with its reason code, then the platform
  // re-observes so the next decision starts from an accepted snapshot.
  assert.deepEqual(
    records.map((record) => [record.status, record.reasonCode]),
    [
      ['succeeded', null],
      ['failed', 'VERSION_CONFLICT'],
      ['succeeded', null],
    ],
  );
  assert.equal(JSON.stringify(records).includes('smoke_user_114'), false);
  const settled = finishes.at(-1);
  assert.equal(settled.stage, 'explore');
  assert.equal(settled.modelActionDenials, 1);
  assert.deepEqual(settled.modelActionDenialReasons, {
    VERSION_CONFLICT: 1,
  });
  const second = text(modelPayloads[1]);
  assert.match(second, /VERSION_CONFLICT/);
  assert.match(second, /不要重复提交同一个目标/);
  assert.match(second, new RegExp(refreshed.snapshotId));
});

test('an action denied before its grant is counted by reason code', async () => {
  const { records, finishes, modelPayloads } = await runExplorer({
    decisions: () => [
      {
        done: false,
        toolCalls: [
          { name: 'finish_case', args: { summary: '越权', gaps: [] } },
        ],
      },
      { done: true, toolCalls: [] },
    ],
    executeTool: (call, { first }) => {
      if (call.name === 'navigate')
        return { status: 'succeeded', reasonCode: null, data: first };
      return { status: 'failed', reasonCode: 'TARGET_NOT_FOUND', data: null };
    },
  });
  // The dispatcher denied the tool before any grant/action intent existed.
  assert.deepEqual(
    records.map((record) => record.status),
    ['succeeded'],
  );
  const settled = finishes.at(-1);
  assert.equal(settled.modelActionDenials, 1);
  assert.deepEqual(settled.modelActionDenialReasons, { POLICY_DENIED: 1 });
  assert.match(text(modelPayloads[1]), /POLICY_DENIED/);
});

test('a grant-stage stale snapshot is a version conflict and recovers after the automatic observe', async () => {
  const afterAccount = snapshot(3, 'main_node_0');
  const afterPassword = snapshot(4, 'main_node_1');
  const typed = [];
  const { records, finishes, modelPayloads, refreshed } = await runExplorer({
    decisions: ({ first, refreshed: observed }) => [
      {
        done: false,
        toolCalls: [
          {
            name: 'type_text',
            args: {
              target: {
                snapshotId: first.snapshotId,
                pageId: first.pageId,
                nodeId: 'main_node_0',
              },
              text: 'WrongUser_123',
            },
          },
        ],
      },
      {
        done: false,
        // Still cites the navigate observation; the account action advanced it.
        toolCalls: [
          {
            name: 'type_text',
            args: {
              target: {
                snapshotId: first.snapshotId,
                pageId: first.pageId,
                nodeId: 'main_node_1',
              },
              text: 'WrongPwd_123',
            },
          },
        ],
      },
      {
        done: false,
        toolCalls: [
          {
            name: 'type_text',
            args: {
              target: {
                snapshotId: observed.snapshotId,
                pageId: observed.pageId,
                nodeId: 'main_node_1',
              },
              text: 'WrongPwd_123',
            },
          },
        ],
      },
      { done: true, toolCalls: [] },
    ],
    grant: (call, { latestSnapshotId }) => {
      const target = call.args?.target;
      if (target && target.snapshotId !== latestSnapshotId) {
        throw Object.assign(new Error('stale'), {
          code: 'VERSION_CONFLICT',
          denial: { role: 'password', name: '请输入密码' },
        });
      }
      return { step: { id: randomUUID() } };
    },
    executeTool: (call, { first: initial, refreshed: fresh }) => {
      if (call.name === 'navigate')
        return { status: 'succeeded', reasonCode: null, data: initial };
      if (call.name === 'observe')
        return { status: 'succeeded', reasonCode: null, data: fresh };
      if (call.name === 'type_text') {
        typed.push({ nodeId: call.args.target.nodeId, text: call.args.text });
        return {
          status: 'succeeded',
          reasonCode: null,
          data:
            call.args.target.nodeId === 'main_node_0'
              ? afterAccount
              : afterPassword,
        };
      }
      return { status: 'failed', reasonCode: 'TARGET_NOT_FOUND', data: null };
    },
  });
  // The stale attempt was refused before the browser; the retry after the
  // platform's automatic observe reached the password field.
  assert.deepEqual(typed, [
    { nodeId: 'main_node_0', text: 'WrongUser_123' },
    { nodeId: 'main_node_1', text: 'WrongPwd_123' },
  ]);
  assert.deepEqual(
    records.map((record) => record.status),
    ['succeeded', 'succeeded', 'succeeded', 'succeeded'],
  );
  const settled = finishes.at(-1);
  assert.equal(settled.modelActionDenials, 1);
  assert.deepEqual(settled.modelActionDenialReasons, {
    VERSION_CONFLICT: 1,
  });
  assert.deepEqual(settled.grantDenials, [
    {
      tool: 'type_text',
      reasonCode: 'VERSION_CONFLICT',
      role: 'password',
      name: '请输入密码',
    },
  ]);
  const persisted = JSON.stringify(settled);
  assert.equal(persisted.includes('WrongPwd_123'), false);
  assert.equal(persisted.includes('WrongUser_123'), false);
  const third = text(modelPayloads[2]);
  assert.match(third, /VERSION_CONFLICT/);
  assert.match(third, new RegExp(refreshed.snapshotId));
});

test('an out-of-scope refusal is explained and the case continues', async () => {
  const afterAccount = snapshot(3, 'main_node_0');
  const typed = [];
  const { records, finishes, modelPayloads } = await runExplorer({
    decisions: ({ first }) => [
      {
        done: false,
        toolCalls: [
          {
            name: 'press',
            args: {
              target: {
                snapshotId: first.snapshotId,
                pageId: first.pageId,
                nodeId: 'main_node_0',
              },
              key: 'Enter',
            },
          },
        ],
      },
      {
        done: false,
        toolCalls: [
          {
            name: 'type_text',
            args: {
              target: {
                snapshotId: first.snapshotId,
                pageId: first.pageId,
                nodeId: 'main_node_0',
              },
              text: 'WrongUser_123',
            },
          },
        ],
      },
      { done: true, toolCalls: [] },
    ],
    grant: (call, { latestSnapshotId }) => {
      if (call.name === 'press' && call.args.key === 'Enter')
        throw Object.assign(new Error('denied'), {
          code: 'OUT_OF_SCOPE_MUTATION',
          denial: {
            role: 'text',
            name: '请输入账号',
            enterButton: { role: 'button', name: '保存' },
          },
        });
      const target = call.args?.target;
      if (target && target.snapshotId !== latestSnapshotId)
        throw Object.assign(new Error('stale'), { code: 'VERSION_CONFLICT' });
      return { step: { id: randomUUID() } };
    },
    executeTool: (call, { first: initial }) => {
      if (call.name === 'navigate')
        return { status: 'succeeded', reasonCode: null, data: initial };
      if (call.name === 'type_text') {
        typed.push(call.args.text);
        return { status: 'succeeded', reasonCode: null, data: afterAccount };
      }
      return { status: 'succeeded', reasonCode: null, data: initial };
    },
  });
  // The refusal is reported, not fatal: the next round still typed.
  assert.deepEqual(typed, ['WrongUser_123']);
  assert.deepEqual(
    records.map((record) => record.status),
    ['succeeded', 'succeeded'],
  );
  const settled = finishes.at(-1);
  assert.equal(settled.stage, 'explore');
  assert.equal(settled.modelActionDenials, 1);
  assert.deepEqual(settled.modelActionDenialReasons, {
    OUT_OF_SCOPE_MUTATION: 1,
  });
  assert.deepEqual(settled.grantDenials, [
    {
      tool: 'press',
      reasonCode: 'OUT_OF_SCOPE_MUTATION',
      role: 'text',
      name: '请输入账号',
      enterButton: { role: 'button', name: '保存' },
    },
  ]);
  assert.equal(JSON.stringify(settled).includes('WrongUser_123'), false);
  assert.match(text(modelPayloads[1]), /回车只在它等效的按钮可点时放行/);
  assert.match(
    text(modelPayloads[1]),
    /在筛选\/搜索框里按回车被拒时，改为点击旁边的「查询」「搜索」按钮或放大镜图标来执行查询/,
  );
});

test('an out-of-scope click refusal omits the Enter-only search fallback', async () => {
  const { modelPayloads } = await runExplorer({
    decisions: ({ first }) => [
      {
        done: false,
        toolCalls: [
          {
            name: 'click',
            args: {
              target: {
                snapshotId: first.snapshotId,
                pageId: first.pageId,
                nodeId: 'main_node_0',
              },
            },
          },
        ],
      },
      { done: true, toolCalls: [] },
    ],
    grant: (call) => {
      if (call.name === 'click')
        throw Object.assign(new Error('denied'), {
          code: 'OUT_OF_SCOPE_MUTATION',
        });
      return { step: { id: randomUUID() } };
    },
    executeTool: (_call, { first }) => ({
      status: 'succeeded',
      reasonCode: null,
      data: first,
    }),
  });
  const guidance = text(modelPayloads[1]);
  assert.match(guidance, /OUT_OF_SCOPE_MUTATION/);
  assert.doesNotMatch(guidance, /在筛选\/搜索框里按回车被拒时/);
});

const requiresCase = 'BUSINESS_WRITE_REQUIRES_CASE';
const explorerWriteScope = {
  actionPolicy: 'approved_workflows',
  maxActionsPerCase: 30,
};
const businessNode = (nodeId, name, fields = {}) => ({
  nodeId,
  frameId: 'main',
  role: 'button',
  name,
  text: name,
  visible: true,
  enabled: true,
  bounds: { left: 0, top: 0, width: 200, height: 40 },
  ...fields,
});
const businessSnapshot = (version, nodes) =>
  parseContract('BrowserSnapshot', {
    ...snapshot(version, 'unused'),
    frameIds: [...new Set(['main', ...nodes.map(({ frameId }) => frameId)])],
    displayUrl: 'http://fixture.local/orders',
    title: 'Orders',
    nodes,
  });
const toolDecision = (name, args) => ({
  done: false,
  toolCalls: [{ name, args }],
});
const targetOf = (snap, node) => ({
  snapshotId: snap.snapshotId,
  pageId: snap.pageId,
  frameId: node.frameId,
  nodeId: node.nodeId,
});
const click = (snap, node) =>
  toolDecision('click', { target: targetOf(snap, node) });
const enter = (snap, node) =>
  toolDecision('press', { target: targetOf(snap, node), key: 'Enter' });
const success = (data) => ({ status: 'succeeded', reasonCode: null, data });
const writeDenied = (denial, writeRefusal) =>
  Object.assign(new StorageError(requiresCase), { denial, writeRefusal });
const writeRef = (snap, node, controlType = 'button') => ({
  kind: 'save',
  controlType,
  snapshotId: snap.snapshotId,
  pageRef: `page:${createHash('sha256')
    .update(JSON.stringify([snap.pageId, snap.displayUrl]))
    .digest('hex')
    .slice(0, 24)}`,
  frameIndex: snap.frameIds.indexOf(node.frameId),
  controlIndex: snap.nodes.indexOf(node) + 1,
});

// Exercise the dispatch, grant, recovery observation and job-result paths.
async function runMissingTarget(observations, decisions, denial) {
  let shown = 0;
  const result = await runExplorer({
    first: observations[0],
    maxActionsPerCase: 30,
    decisions: () => decisions,
    grant(call) {
      if (call.args.target)
        throw Object.assign(new StorageError('TARGET_NOT_FOUND'), { denial });
      return { step: { id: randomUUID() } };
    },
    executeTool(call) {
      assert.ok(['navigate', 'observe'].includes(call.name));
      return success(observations[shown++] ?? observations.at(-1));
    },
  });
  const feedback = result.modelPayloads
    .at(-1)
    .messages.filter((msg) => msg.role === 'tool')
    .at(-1);
  return {
    job: result.finishes[0],
    feedback: feedback.content.map((part) => part.text).join('\n'),
    ...result,
  };
}

test('P57: never-observed IDs retain only shape, even for page text and frame names', async () => {
  const first = businessSnapshot(1, [businessNode('main_node_1', '查找')]);
  const cases = [
    ['testid_页面标记' + '尾'.repeat(90), 'testid_prefix'],
    ['frame-3-页面标记_text_12', 'generated_text'],
    ['main_node_123', 'generated_node'],
    ['页面标记_node_12', 'other'],
  ];
  for (const [nodeId, shape] of cases) {
    const target = {
      snapshotId: first.snapshotId,
      pageId: first.pageId,
      nodeId,
    };
    const { job, feedback, browserCalls } = await runMissingTarget(
      [first],
      [toolDecision('type_text', { target, text: '输入内容不进入诊断' })],
    );
    assert.deepEqual(job.grantDenials, [
      {
        tool: 'type_text',
        reasonCode: 'TARGET_NOT_FOUND',
        role: null,
        name: null,
        targetNotFound: {
          nodeIdShape: shape,
          snapshotLag: 0,
          inCurrentSnapshot: false,
          inPriorSnapshots: false,
          observedLag: null,
          fromOldSnapshot: false,
          observationTruncated: false,
        },
      },
    ]);
    assert.deepEqual(job.targetNotFoundCounts, {
      total: 1,
      neverObserved: 1,
      fromOldSnapshot: 0,
      observationTruncated: 0,
    });
    assert.doesNotMatch(JSON.stringify(job), /页面标记|输入内容不进入诊断/);
    assert.ok(!JSON.stringify(job.grantDenials).includes(nodeId));
    assert.ok(shape.length <= 60);
    assert.match(
      feedback,
      /该 nodeId 不在任何观察里，只能使用最新观察中的 nodeId/,
    );
    assert.doesNotMatch(
      feedback,
      /页面标记|快照已过期|suggestedTarget|retryTarget/,
    );
    assert.deepEqual(
      browserCalls.map((call) => call.name),
      ['navigate', 'observe'],
    );
  }
});

test('P57: a reused old ID yields only the unique usable target in the recovery observation', async () => {
  const original = businessNode('main_node_5', '查询');
  const first = businessSnapshot(1, [original]);
  const next = businessSnapshot(2, [businessNode('main_node_8', '查询')]);
  const current = businessSnapshot(3, [businessNode('main_node_9', '查询')]);
  const match = businessNode('main_node_10', '查询');
  const recovered = businessSnapshot(4, [
    match,
    businessNode('another', '查询', { role: 'link' }),
    businessNode('hidden', '查询', { visible: false }),
    businessNode('disabled', '查询', { enabled: false }),
  ]);
  for (const cited of [first, current]) {
    const { job, feedback, grants, browserCalls } = await runMissingTarget(
      [first, next, current, recovered],
      [
        toolDecision('observe', {}),
        toolDecision('observe', {}),
        click(cited, original),
      ],
    );
    assert.deepEqual(job.grantDenials[0].targetNotFound, {
      nodeIdShape: 'generated_node',
      snapshotLag: cited === first ? 2 : 0,
      inCurrentSnapshot: false,
      inPriorSnapshots: true,
      observedLag: 2,
      fromOldSnapshot: true,
      observationTruncated: false,
    });
    assert.deepEqual(job.targetNotFoundCounts, {
      total: 1,
      neverObserved: 0,
      fromOldSnapshot: 1,
      observationTruncated: 0,
    });
    assert.match(feedback, /旧快照.*最新观察/);
    assert.match(feedback, /仅供核对.*未自动执行/);
    assert.ok(
      feedback.includes(
        `"suggestedTarget":${JSON.stringify(targetOf(recovered, match))}`,
      ),
    );
    assert.doesNotMatch(
      feedback,
      /不在任何观察里|retryTarget|已按当前页面重新定位/,
    );
    assert.equal(grants.filter(({ call }) => call.name === 'click').length, 1);
    assert.deepEqual(
      browserCalls.map((call) => call.name),
      ['navigate', 'observe', 'observe', 'observe'],
    );
  }
});

test('P57: coordinator labels can identify a new ID but ambiguous or unusable matches cannot', async () => {
  const first = businessSnapshot(1, [businessNode('first', '菜单')]);
  const actual = businessNode('testid_new', '更多');
  const target = {
    ...targetOf(first, actual),
    snapshotId: randomUUID(),
    nodeId: 'unseen',
  };
  for (const nodes of [
    [actual],
    [actual, { ...actual, nodeId: 'second' }],
    [{ ...actual, visible: false }],
    [{ ...actual, enabled: false }],
    [{ ...actual, sensitive: true }],
    [{ ...actual, role: 'link' }],
    [actual, { ...actual, name: '重复编号' }],
  ]) {
    const recovered = businessSnapshot(2, nodes);
    const { job, feedback } = await runMissingTarget(
      [first, recovered],
      [toolDecision('hover', { target })],
      actual,
    );
    assert.equal(job.grantDenials[0].targetNotFound.snapshotLag, null);
    assert.equal(job.targetNotFoundCounts.fromOldSnapshot, 0);
    if (nodes.length === 1 && nodes[0] === actual) {
      assert.ok(
        feedback.includes(
          `"suggestedTarget":${JSON.stringify(targetOf(recovered, actual))}`,
        ),
      );
    } else {
      assert.doesNotMatch(feedback, /suggestedTarget/);
    }
    assert.ok(!JSON.stringify(job.grantDenials).includes('testid_new'));
  }
});

test('P57: distinguish raw snapshot hits, promoted nodes and a truncated acting window', async () => {
  const controls = Array.from({ length: 200 }, (_, n) =>
    businessNode(`main_node_${n}`, `查询 ${n}`),
  );
  const omitted = controls.at(-1);
  const notice = businessNode('main_text_7', '消息', { role: 'alert' });
  const large = businessSnapshot(1, [...controls, notice]);
  const small = businessSnapshot(2, [businessNode('new', '重新查询')]);
  for (const [first, node, observedLag] of [
    [large, omitted, null],
    [large, notice, 0],
    [{ ...small, truncated: true }, businessNode('never', '其他'), null],
    [businessSnapshot(3, controls), omitted, 0],
  ]) {
    const { job, feedback } = await runMissingTarget(
      [first, small],
      [click(first, node)],
    );
    const trace = job.grantDenials[0].targetNotFound;
    assert.equal(trace.inCurrentSnapshot, node.nodeId !== 'never');
    assert.equal(trace.observedLag, observedLag);
    assert.equal(
      job.targetNotFoundCounts.neverObserved,
      Number(!trace.inCurrentSnapshot && !trace.inPriorSnapshots),
    );
    const truncated = first.stateVersion !== 3;
    assert.equal(trace.observationTruncated, truncated);
    assert.equal(
      job.targetNotFoundCounts.observationTruncated,
      Number(truncated),
    );
    assert.equal(/观察被截断.*滚动或聚焦.*observe/.test(feedback), truncated);
  }
});

test('P57: an explicit frame ID permits a unique subframe replacement', async () => {
  const original = businessNode('frame-1-panel_node_2', '筛选', {
    frameId: 'frame-1-panel',
  });
  const first = businessSnapshot(1, [original]);
  const fresh = { ...original, nodeId: 'frame-1-panel_node_7' };
  const refreshed = businessSnapshot(2, [fresh]);
  const { job, feedback } = await runMissingTarget(
    [first, refreshed],
    [
      toolDecision('click', {
        target: {
          snapshotId: first.snapshotId,
          pageId: first.pageId,
          frameId: original.frameId,
          nodeId: original.nodeId,
        },
      }),
    ],
  );
  assert.equal(job.grantDenials[0].targetNotFound.observedLag, 0);
  assert.ok(
    feedback.includes(
      `"suggestedTarget":${JSON.stringify(targetOf(refreshed, fresh))}`,
    ),
  );
});

test('P57: same node IDs in another frame or page are not target evidence', async () => {
  const subframe = businessNode('testid_save', '保存', {
    frameId: 'frame-1-checkout',
  });
  const first = businessSnapshot(1, [subframe]);
  const target = {
    snapshotId: first.snapshotId,
    pageId: first.pageId,
    nodeId: subframe.nodeId,
  };
  const current = businessSnapshot(2, [subframe]);
  const { job, feedback } = await runMissingTarget(
    [first, current],
    [toolDecision('observe', {}), toolDecision('hover', { target })],
    { role: 'button', name: '保存' },
  );
  assert.equal(job.grantDenials[0].targetNotFound.inCurrentSnapshot, false);
  assert.equal(job.grantDenials[0].targetNotFound.inPriorSnapshots, false);
  assert.doesNotMatch(feedback, /suggestedTarget/);

  const otherPage = {
    ...businessSnapshot(3, [businessNode('testid_save', '保存')]),
    pageId: '33333333-3333-4333-8333-333333333333',
  };
  const sameIdOnCurrentPage = {
    ...businessSnapshot(4, [businessNode('main_save', '保存')]),
    pageId: '44444444-4444-4444-8444-444444444444',
  };
  const pageTarget = {
    snapshotId: otherPage.snapshotId,
    pageId: sameIdOnCurrentPage.pageId,
    nodeId: 'testid_save',
  };
  const crossPage = await runMissingTarget(
    [otherPage, sameIdOnCurrentPage],
    [
      toolDecision('observe', {}),
      toolDecision('hover', { target: pageTarget }),
    ],
    { role: 'button', name: '保存' },
  );
  assert.equal(
    crossPage.job.grantDenials[0].targetNotFound.inCurrentSnapshot,
    false,
  );
  assert.equal(
    crossPage.job.grantDenials[0].targetNotFound.inPriorSnapshots,
    false,
  );
  assert.doesNotMatch(crossPage.feedback, /suggestedTarget/);
});

test('P57: an aged-out cross-page citation cannot borrow a current-page suggestion', async () => {
  const pageA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const pageB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const original = businessNode('old_save', '保存');
  const first = {
    ...businessSnapshot(1, [original]),
    pageId: pageA,
  };
  const later = Array.from({ length: 6 }, (_, index) => ({
    ...businessSnapshot(index + 2, [
      businessNode(`current_save_${index}`, '保存'),
    ]),
    pageId: pageB,
  }));
  const { job, feedback } = await runMissingTarget(
    [first, ...later],
    [
      toolDecision('observe', {}),
      toolDecision('observe', {}),
      toolDecision('observe', {}),
      toolDecision('observe', {}),
      toolDecision('observe', {}),
      toolDecision('hover', {
        target: {
          snapshotId: first.snapshotId,
          pageId: pageB,
          frameId: 'main',
          nodeId: original.nodeId,
        },
      }),
    ],
    { role: 'button', name: '保存', sourcePageId: pageA },
  );
  assert.equal(job.grantDenials[0].targetNotFound.snapshotLag, null);
  assert.equal(job.grantDenials[0].targetNotFound.inCurrentSnapshot, false);
  assert.doesNotMatch(feedback, /suggestedTarget/);
});

test('P57: raw target outside the acting window is not called never observed', async () => {
  const nodes = Array.from({ length: 200 }, (_, index) =>
    businessNode(`main_node_${index}`, `按钮 ${index}`),
  );
  const omitted = businessNode('main_node_omitted', '最后一个');
  const first = businessSnapshot(1, [...nodes, omitted]);
  const { job, feedback } = await runMissingTarget(
    [first],
    [click(first, omitted)],
  );
  const diagnostic = job.grantDenials[0].targetNotFound;
  assert.equal(diagnostic.inCurrentSnapshot, true);
  assert.equal(diagnostic.observedLag, null);
  assert.equal(job.targetNotFoundCounts.neverObserved, 0);
  assert.match(feedback, /观察被截断/);
  assert.doesNotMatch(feedback, /不在任何观察里/);
});

test('P57: browser-side TARGET_NOT_FOUND also records bounded diagnostics', async () => {
  const node = businessNode('main_node_2', '查询');
  const first = businessSnapshot(1, [node]);
  const current = businessSnapshot(2, [node]);
  const { finishes, modelPayloads, grants } = await runExplorer({
    first,
    decisions: () => [click(first, node)],
    grant: () => ({ step: { id: randomUUID() } }),
    executeTool(call) {
      if (call.name === 'click')
        return {
          status: 'failed',
          reasonCode: 'TARGET_NOT_FOUND',
          data: first,
        };
      return success(call.name === 'navigate' ? first : current);
    },
  });
  const result = finishes[0];
  assert.equal(grants.filter(({ call }) => call.name === 'click').length, 1);
  assert.equal(result.grantDenials.length, 1);
  assert.deepEqual(result.grantDenials[0].targetNotFound, {
    nodeIdShape: 'generated_node',
    snapshotLag: 0,
    inCurrentSnapshot: true,
    inPriorSnapshots: false,
    observedLag: 0,
    fromOldSnapshot: false,
    observationTruncated: false,
  });
  assert.deepEqual(result.targetNotFoundCounts, {
    total: 1,
    neverObserved: 0,
    fromOldSnapshot: 0,
    observationTruncated: 0,
  });
  assert.ok(
    modelPayloads[1].messages.some((message) => message.role === 'tool'),
  );
});

test('P57: exhausted recovery budget preserves the denial without an empty message or unchanged suggestion', async () => {
  const node = businessNode('main_node_2', '查询');
  const first = businessSnapshot(1, [node]);
  const { modelPayloads, browserCalls, finishes } = await runExplorer({
    first,
    decisions: () => [click(first, node)],
    grant(call) {
      if (call.name === 'click') throw new StorageError('TARGET_NOT_FOUND');
      if (call.name === 'observe') throw new StorageError('BUDGET_EXCEEDED');
      return { step: { id: randomUUID() } };
    },
    executeTool: () => success(first),
  });
  const tool = modelPayloads[1].messages.find(
    (message) => message.role === 'tool',
  );
  assert.ok(tool.content.every((part) => part.text?.trim()));
  const feedback = tool.content.map((part) => part.text).join('\n');
  assert.match(feedback, /未找到目标.*先调用 observe/);
  assert.doesNotMatch(feedback, /suggestedTarget|retryTarget|不在任何观察里/);
  assert.deepEqual(
    browserCalls.map((call) => call.name),
    ['navigate'],
  );
  assert.equal(finishes[0].targetNotFoundCounts.total, 1);
});

test('P57: counts overlap and outlive the four-snapshot window and 20-entry denial trace', async () => {
  const original = businessNode('main_node_0', '旧控件');
  const first = businessSnapshot(1, [original]);
  const recent = Array.from({ length: 4 }, (_, i) => ({
    ...businessSnapshot(i + 2, [businessNode(`next_${i}`, '新控件')]),
    truncated: true,
  }));
  const { job, feedback } = await runMissingTarget(
    [first, ...recent],
    [
      ...recent.map(() => toolDecision('observe', {})),
      click(recent[0], businessNode('unknown', '无')),
      ...Array.from({ length: 20 }, () => click(first, original)),
    ],
  );
  assert.equal(job.grantDenials.length, 20);
  assert.ok(
    job.grantDenials.every(
      ({ targetNotFound: d }) =>
        d.snapshotLag === null && !d.inPriorSnapshots && d.observedLag === null,
    ),
  );
  assert.deepEqual(job.targetNotFoundCounts, {
    total: 21,
    neverObserved: 21,
    fromOldSnapshot: 1,
    observationTruncated: 21,
  });
  assert.match(feedback, /不在任何观察里/);
  assert.doesNotMatch(feedback, /旧快照或旧节点/);
});

async function runRefusalSequence(observations, decisions) {
  const byId = new Map(observations.map((snap) => [snap.snapshotId, snap]));
  const classify = (call) =>
    classifyBusinessWriteTarget(call, byId.get(call.args.target?.snapshotId));
  let shown = 0;
  const { modelPayloads, browserCalls, grants, finishes } = await runExplorer({
    ...explorerWriteScope,
    first: observations[0],
    decisions: () => decisions,
    grant(call, { latestSnapshotId }) {
      if (call.args.target)
        assert.equal(call.args.target.snapshotId, latestSnapshotId);
      const activation = classify(call);
      if (activation)
        throw writeDenied(
          { role: activation.node.role, name: activation.node.name },
          makeExplorerWriteRefusal(
            byId.get(latestSnapshotId),
            activation.node,
            activation.kind,
          ),
        );
      return { step: { id: randomUUID() } };
    },
    executeTool: () => success(observations[shown++]),
  });
  assert.deepEqual(
    finishes.map(({ stage }) => stage),
    ['explore'],
  );
  const [result] = finishes;
  const writeDispatches = browserCalls.filter(classify).length;
  return {
    counts: {
      decisions: modelPayloads.length,
      modelWriteDenials: result.modelActionDenialReasons?.[requiresCase] ?? 0,
      writeGrantRequests: grants.filter(({ call }) => classify(call)).length,
      refusalRefs: result.exploreWriteRefusals?.length ?? 0,
      readCalls: browserCalls.length - writeDispatches,
      writeDispatches,
    },
    browserCalls: browserCalls.map(
      (call) => call.args.target?.nodeId ?? call.name,
    ),
    result,
  };
}

const observeDecision = toolDecision('observe', {});

test('30 identical approved-workflows Save decisions spend one grant and stop after three rounds', async () => {
  const save = businessNode('save', '保存订单');
  const first = businessSnapshot(1, [save]);
  const decision = toolDecision('click', {
    target: targetOf(first, save),
    onDialog: 'accept',
    promptText: 'refused-dialog-value',
  });
  const { browserCalls, records, grants, finishes, modelPayloads } =
    await runExplorer({
      ...explorerWriteScope,
      first,
      decisions: () => Array(30).fill(decision),
      grant(call) {
        if (call.name === 'click')
          throw writeDenied(
            { role: save.role, name: save.name },
            writeRef(first, save),
          );
        return { step: { id: randomUUID() } };
      },
      executeTool: () => success(first),
    });

  const instruction = JSON.parse(modelPayloads[0].messages[1].content[0].text);
  assert.equal(instruction.actionPolicy, 'approved_workflows');
  assert.match(
    instruction.instruction,
    /即使是 approved_workflows 且页面在 writeScope 内，也只能观察、浏览、查询或筛选，不能保存、提交或执行任何业务写操作/,
  );
  assert.match(
    instruction.instruction,
    /说明哪个可见控件及操作受阻.*主规划器先创建具体用例/,
  );
  assert.equal(modelPayloads.length, 3);
  assert.match(text(modelPayloads[1]), /只读路线（例如查询）/);
  assert.match(text(modelPayloads[2]), /不会再次申请授权/);
  assert.deepEqual(
    grants.map(({ call }) => call.name),
    ['navigate', 'click'],
  );
  assert.deepEqual(
    browserCalls.map(({ name }) => name),
    ['navigate'],
  );
  assert.deepEqual(
    records.map(({ status }) => status),
    ['succeeded'],
  );
  assert.equal(finishes.length, 1);
  const [result] = finishes;
  assert.equal(result.stage, 'explore');
  assert.equal(result.pages.length, 1);
  assert.equal(result.modelActionDenials, 3);
  assert.deepEqual(result.modelActionDenialReasons, { [requiresCase]: 3 });
  assert.deepEqual(result.grantDenials, [
    {
      tool: 'click',
      reasonCode: requiresCase,
      role: 'button',
      name: null,
    },
  ]);
  assert.match(result.warnings.join('\n'), /没有业务进展.*已结束本次探索/);
  assert.match(result.warnings.join('\n'), /没有关联具体用例.*请先规划用例/);
  assert.deepEqual(result.exploreWriteRefusals, [writeRef(first, save)]);
  assert.doesNotMatch(JSON.stringify(result), /refused-dialog-value|保存订单/);
});

test('a clock and unread counter cannot reopen the same write or reset no-progress accounting', async () => {
  const save = businessNode('save', '保存订单');
  const observations = Array.from({ length: 16 }, (_, i) =>
    businessSnapshot(i + 1, [
      save,
      businessNode('clock', `服务器时间：09:00:${String(i).padStart(2, '0')}`, {
        role: 'paragraph',
      }),
      businessNode('badge', `未读消息计数：${i}`, { role: 'status' }),
      businessNode('inbox', `消息中心（${i}）`, {
        role: 'link',
        text: '',
        activationLabel: `消息中心（${i}）`,
      }),
      businessNode('order', '工单 WO-8001 待处理', { role: 'gridcell' }),
    ]),
  );
  const first = observations[0];
  let shown = 0;
  const { browserCalls, grants, finishes, modelPayloads } = await runExplorer({
    ...explorerWriteScope,
    first,
    decisions: () =>
      observations
        .slice(0, 15)
        .flatMap((snap) => [click(snap, save), toolDecision('observe', {})]),
    grant(call) {
      if (call.name === 'click')
        throw writeDenied({ role: 'button', name: '保存订单' });
      return { step: { id: randomUUID() } };
    },
    executeTool: (call) =>
      success(observations[call.name === 'navigate' ? 0 : ++shown]),
  });
  assert.equal(grants.filter(({ call }) => call.name === 'click').length, 1);
  assert.equal(modelPayloads.length, 5);
  assert.deepEqual(
    browserCalls.map(({ name }) => name),
    ['navigate', 'observe', 'observe'],
  );
  assert.equal(finishes[0].modelActionDenials, 3);
  assert.match(finishes[0].warnings.join('\n'), /没有业务进展.*已结束本次探索/);
});

test('v6-D #4: a visible cell cannot reopen Save through a CSS-hidden related field', async (t) => {
  for (const [label, relatedNodeId] of [
    ['hidden related field', 'css-hidden-field'],
    ['unlinked hidden field', undefined],
  ])
    await t.test(label, async () => {
      const save = businessNode('save', '保存订单');
      const cell = businessNode('main_text_0', '待处理', {
        role: 'cell',
        ...(relatedNodeId ? { relatedNodeId } : {}),
      });
      const observations = Array.from({ length: 16 }, (_, i) =>
        businessSnapshot(i + 1, [
          save,
          cell,
          businessNode('css-hidden-field', `hidden-field-${i}`, {
            role: 'text',
            text: '',
            inputType: 'text',
            visible: false,
          }),
        ]),
      );
      const { counts, browserCalls, result } = await runRefusalSequence(
        observations,
        observations
          .slice(0, 15)
          .flatMap((snap) => [click(snap, save), observeDecision]),
      );
      assert.deepEqual(counts, {
        decisions: 5,
        modelWriteDenials: 3,
        writeGrantRequests: 1,
        refusalRefs: 1,
        readCalls: 3,
        writeDispatches: 0,
      });
      assert.deepEqual(browserCalls, ['navigate', 'observe', 'observe']);
      assert.deepEqual(result.exploreWriteRefusals, [
        writeRef(observations[0], save),
      ]);
      assert.match(result.warnings.join('\n'), /没有业务进展.*已结束本次探索/);
    });
});

test('v6-D #4: changing a cell relation between visible fields still changes its context', async () => {
  const save = businessNode('save', '保存订单');
  const fields = ['order', 'reference'].map((id) =>
    businessNode(id, '订单编号', { role: 'text', inputType: 'text' }),
  );
  const [first, refreshed] = fields.map((field, i) =>
    businessSnapshot(i + 1, [
      save,
      ...fields,
      businessNode('main_text_0', '待处理', {
        role: 'cell',
        relatedNodeId: field.nodeId,
      }),
    ]),
  );
  const { counts, browserCalls, result } = await runRefusalSequence(
    [first, refreshed],
    [click(first, save), observeDecision, click(refreshed, save)],
  );
  assert.deepEqual(counts, {
    decisions: 4,
    modelWriteDenials: 2,
    writeGrantRequests: 2,
    refusalRefs: 2,
    readCalls: 2,
    writeDispatches: 0,
  });
  assert.deepEqual(browserCalls, ['navigate', 'observe']);
  assert.deepEqual(result.exploreWriteRefusals, [
    writeRef(first, save),
    writeRef(refreshed, save),
  ]);
});

test('v6-D #4: a CSS-hidden native POST default still binds Enter and carries progress', async () => {
  const observations = ['保存订单', '保存订单', '保存模板'].map((name, i) => {
    const submitter = businessNode(`main_node_${i}`, name, {
      inputType: 'submit',
      visible: false,
    });
    const field = businessNode(`main_node_${i + 1}`, '订单编号', {
      role: 'text',
      inputType: 'text',
      nativeFormAction: 'implicit_post_button',
      nativeImplicitSubmitNodeId: submitter.nodeId,
    });
    return businessSnapshot(i + 1, [submitter, field]);
  });
  const [first, refreshed, changed] = observations;
  const { counts, browserCalls, result } = await runRefusalSequence(
    observations,
    [
      enter(first, first.nodes[1]),
      observeDecision,
      enter(refreshed, refreshed.nodes[1]),
      observeDecision,
      enter(changed, changed.nodes[1]),
    ],
  );
  assert.deepEqual(counts, {
    decisions: 6,
    modelWriteDenials: 3,
    writeGrantRequests: 2,
    refusalRefs: 2,
    readCalls: 3,
    writeDispatches: 0,
  });
  assert.deepEqual(browserCalls, ['navigate', 'observe', 'observe']);
  assert.deepEqual(result.exploreWriteRefusals, [
    writeRef(first, first.nodes[0], 'submit'),
    writeRef(changed, changed.nodes[0], 'submit'),
  ]);
});

test('30 alternating Save and read proposals cannot reopen a grant by renumbering hidden nodes', async () => {
  const observations = Array.from({ length: 16 }, (_, version) => {
    const hidden = Array.from({ length: version }, (_, slot) =>
      businessNode(`main_node_${slot}`, `hidden_${slot}`, {
        inputType: 'hidden',
        visible: false,
        value: `hidden-${version}`,
      }),
    );
    const save = businessNode(`main_node_${version}`, `button_${version}`, {
      text: '',
      inputType: 'submit',
      isDangerousMutation: true,
      bounds: { left: 0, top: version * 8, width: 200, height: 40 },
      focused: version % 2 === 1,
    });
    const field = businessNode(
      `main_node_${version + 1}`,
      `text_${version + 1}`,
      {
        role: 'text',
        text: '',
        inputType: 'text',
        value: 'unchanged',
        enterButtonNodeId: save.nodeId,
        nativeImplicitSubmitNodeId: save.nodeId,
      },
    );
    const note = businessNode('main_text_0', '选一条订单', {
      role: 'statictext',
      relatedNodeId: field.nodeId,
    });
    return {
      snap: businessSnapshot(version + 1, [...hidden, save, field, note]),
      save,
      field,
    };
  });
  const first = observations[0].snap;
  let shown = 0;
  const { browserCalls, grants, finishes, modelPayloads } = await runExplorer({
    ...explorerWriteScope,
    first,
    decisions: () =>
      observations.slice(0, 15).flatMap(({ snap, save, field }, index) => [
        index === 1
          ? enter(snap, field)
          : index === 2
            ? enter(snap, save)
            : click(snap, save),
        index === 0
          ? toolDecision('observe', {})
          : toolDecision('scroll', {
              pageId: snap.pageId,
              direction: 'down',
              pixels: 100,
            }),
      ]),
    grant(call) {
      if (call.name === 'click' || call.name === 'press')
        throw writeDenied({ role: 'button', name: '保存订单' });
      return { step: { id: randomUUID() } };
    },
    executeTool: (call) =>
      success(observations[call.name === 'navigate' ? 0 : ++shown].snap),
  });
  // Unchanged visible business state despite new IDs, a regenerated label,
  // a renumbered text→control/native-submit link, focus and coordinates.
  assert.equal(modelPayloads.length, 5);
  assert.deepEqual(
    grants.map(({ call }) => call.name),
    ['navigate', 'click', 'observe', 'scroll'],
  );
  assert.deepEqual(
    browserCalls.map(({ name }) => name),
    ['navigate', 'observe', 'scroll'],
  );
  assert.equal(finishes[0].grantDenials.length, 1);
  assert.deepEqual(finishes[0].modelActionDenialReasons, { [requiresCase]: 3 });
  assert.match(finishes[0].warnings.join('\n'), /已结束本次探索/);
});

test('click and two proven native Enter proxies share the submitter grant, not the nearby guess', async () => {
  const save = businessNode('save', '保存订单', { inputType: 'submit' });
  const search = businessNode('search', '本地搜索', {
    role: 'search',
    inputType: 'search',
    enterButtonNodeId: save.nodeId,
  });
  const fields = ['order', 'reference'].map((nodeId) =>
    businessNode(nodeId, nodeId, {
      role: 'text',
      inputType: 'text',
      enterButtonNodeId: search.nodeId,
      nativeImplicitSubmitNodeId: save.nodeId,
    }),
  );
  const first = businessSnapshot(1, [save, search, ...fields]);
  const act = (call) => call.args.target?.nodeId ?? call.name;
  for (const enterFirst of [false, true]) {
    const { browserCalls, grants, finishes, modelPayloads } = await runExplorer(
      {
        ...explorerWriteScope,
        first,
        decisions: () => [
          enterFirst ? enter(first, fields[0]) : click(first, save),
          enter(first, search),
          enter(first, fields[1]),
          enterFirst ? click(first, save) : enter(first, fields[0]),
        ],
        grant(call) {
          if (call.args.target && call.args.target.nodeId !== search.nodeId)
            throw writeDenied({ role: save.role, name: save.name });
          return { step: { id: randomUUID() } };
        },
        executeTool: () => success(first),
      },
    );
    assert.deepEqual(
      grants.map(({ call }) => act(call)),
      ['navigate', enterFirst ? 'order' : 'save', 'search'],
    );
    assert.deepEqual(browserCalls.map(act), ['navigate', 'search']);
    assert.equal(modelPayloads.length, 4);
    assert.deepEqual(finishes[0].modelActionDenialReasons, {
      [requiresCase]: 3,
    });
    assert.equal(finishes[0].grantDenials.length, 1);
  }
});

test('an Enter refusal stores only the activation reference, never the mutable name or invalid Unicode', async (t) => {
  const save = businessNode('save', '保存订单', { inputType: 'submit' });
  const field = businessNode('order', '订单编号', {
    role: 'text',
    inputType: 'text',
    enterButtonNodeId: save.nodeId,
    nativeImplicitSubmitNodeId: save.nodeId,
    value: 'private-editable-value',
  });
  const query = businessNode('query', '查询订单');
  const first = businessSnapshot(1, [field, save, query]);
  const refreshed = businessSnapshot(2, [
    field,
    save,
    query,
    businessNode('row', '查询结果', { role: 'statictext' }),
  ]);
  const validRef = writeRef(first, save, 'submit');
  for (const [label, name] of [
    ['Chinese quoted credential', '保存配置 访问凭证：“v5-demo 甲乙”'],
    ['Unicode cut boundary', `${'长'.repeat(39)}🚀`],
  ])
    await t.test(label, async () => {
      const { browserCalls, grants, records, finishes, modelPayloads } =
        await runExplorer({
          ...explorerWriteScope,
          first,
          refreshed,
          decisions: () => [
            enter(first, field),
            click(first, field),
            click(first, query),
          ],
          grant(call) {
            if (call.name === 'press')
              throw writeDenied(
                {
                  role: 'button',
                  name,
                  enterButton: {
                    role: 'button',
                    name,
                    value: 'private-submit-value',
                  },
                },
                {
                  ...validRef,
                  href: 'http://fixture.local/private-path?ref=private-query',
                  name,
                  raw: 'private-extras',
                },
              );
            return { step: { id: randomUUID() } };
          },
          executeTool: (call) =>
            success(
              call.args.target?.nodeId === query.nodeId ? refreshed : first,
            ),
        });
      assert.deepEqual(
        grants.map(({ call }) => call.name),
        ['navigate', 'press', 'click', 'click'],
      );
      assert.deepEqual(
        browserCalls.map((call) => call.args.target?.nodeId ?? call.name),
        ['navigate', 'order', 'query'],
      );
      assert.ok(
        records.some(
          ({ snapshot: current }) =>
            current?.snapshotId === refreshed.snapshotId,
        ),
      );
      assert.match(text(modelPayloads[3]), /查询结果/);
      assert.equal(finishes.length, 1);
      const [result] = finishes;
      assert.equal(result.stage, 'explore');
      // A clipped surrogate in a warning used to make PostgreSQL reject the
      // whole exploration result. Check the actual strings before JSON.stringify.
      assert.ok(result.warnings.every((line) => line.isWellFormed()));
      assert.doesNotMatch(
        JSON.stringify(result),
        /v5-demo|甲乙|访问凭证|\p{Cs}|\\ud83d|private-/u,
      );
      assert.ok(!JSON.stringify(result).includes(name));
      assert.deepEqual(result.exploreWriteRefusals, [validRef]);
      assert.deepEqual(result.grantDenials, [
        { tool: 'press', reasonCode: requiresCase, role: 'submit', name: null },
      ]);
    });
});

test('a mixed write refusal and ordinary clipped-label denial still produce a JSONB-safe result', async () => {
  const save = businessNode('save', '保存订单');
  const query = businessNode('query', '查询订单', { enabled: false });
  const first = businessSnapshot(1, [save, query]);
  const { browserCalls, finishes } = await runExplorer({
    ...explorerWriteScope,
    first,
    decisions: () => [click(first, save), click(first, query)],
    executeTool: () => success(first),
    grant(call) {
      if (call.args.target?.nodeId === save.nodeId)
        throw writeDenied(
          { role: 'button', name: save.name },
          writeRef(first, save),
        );
      if (call.args.target?.nodeId === query.nodeId)
        throw Object.assign(new StorageError('TARGET_DISABLED'), {
          denial: {
            role: 'button',
            name: `${'x'.repeat(199)}🚀`.slice(0, 200),
          },
        });
      return { step: { id: randomUUID() } };
    },
  });
  assert.deepEqual(
    browserCalls.map(({ name }) => name),
    ['navigate'],
  );
  assert.equal(finishes.length, 1);
  const [result] = finishes;
  assert.ok(
    result.grantDenials
      .find((trace) => trace.reasonCode === 'TARGET_DISABLED')
      .name.isWellFormed(),
  );
  assert.doesNotMatch(JSON.stringify(result), /\\ud83d/i);
  assert.deepEqual(result.exploreWriteRefusals, [writeRef(first, save)]);
});

test('same-label controls on distinct nodes, frames and relevant observations use their own grant', async () => {
  const save = businessNode('overlapping-id', '保存');
  const query = businessNode('other-node', save.name, { text: '查询订单' });
  const details = businessNode(save.nodeId, save.name, {
    frameId: 'frame-details',
    text: '查看详情',
  });
  const resultNode = businessNode('result', '查询结果', { role: 'statictext' });
  const first = businessSnapshot(1, [save, query, details, resultNode]);
  const refreshed = businessSnapshot(2, [
    save,
    query,
    details,
    { ...resultNode, text: '找到一条记录' },
  ]);
  const separatePage = {
    ...refreshed,
    pageId: randomUUID(),
    snapshotId: randomUUID(),
  };
  const id = (call) =>
    call.args.target
      ? [call.args.target.frameId, call.args.target.nodeId]
      : ['', call.name];
  const { browserCalls, grants, finishes, modelPayloads } = await runExplorer({
    ...explorerWriteScope,
    first,
    refreshed,
    decisions: () => [
      click(first, save),
      click(first, query),
      click(first, details),
      click(refreshed, save),
      click(refreshed, details),
      click(separatePage, save),
    ],
    grant(call, { latestSnapshotId }) {
      if (call.args.target)
        assert.equal(call.args.target.snapshotId, latestSnapshotId);
      if (
        call.name === 'click' &&
        call.args.target.nodeId === save.nodeId &&
        call.args.target.frameId === 'main'
      )
        throw writeDenied({ role: save.role, name: save.name });
      return { step: { id: randomUUID() } };
    },
    executeTool(call) {
      return success(
        call.args.target?.frameId === 'frame-details'
          ? call.args.target.snapshotId === first.snapshotId
            ? refreshed
            : separatePage
          : first,
      );
    },
  });
  assert.deepEqual(
    grants.map(({ call }) => id(call)),
    [
      ['', 'navigate'],
      ['main', 'overlapping-id'],
      ['main', 'other-node'],
      ['frame-details', 'overlapping-id'],
      ['main', 'overlapping-id'],
      ['frame-details', 'overlapping-id'],
      ['main', 'overlapping-id'],
    ],
  );
  assert.deepEqual(browserCalls.map(id), [
    ['', 'navigate'],
    ['main', 'other-node'],
    ['frame-details', 'overlapping-id'],
    ['frame-details', 'overlapping-id'],
  ]);
  assert.equal(modelPayloads.length, 7);
  assert.equal(finishes[0].stage, 'explore');
  assert.equal(finishes[0].grantDenials.length, 3);
  assert.doesNotMatch(finishes[0].warnings.join('\n'), /已结束本次探索/);
});

test('identical visible labels in two slots are separate, and duplicate IDs still reach normal validation', async () => {
  const save = businessNode('main_node_0', '保存订单');
  const otherSave = { ...save, nodeId: 'main_node_1' };
  const first = businessSnapshot(1, [save, otherSave]);
  // The normalized visible list still has two identical labels/slots. Here
  // the current IDs are ambiguous, so neither can stand in for a cached slot.
  const refreshed = businessSnapshot(2, [
    save,
    { ...otherSave, nodeId: save.nodeId },
  ]);
  const { browserCalls, grants, finishes } = await runExplorer({
    ...explorerWriteScope,
    first,
    refreshed,
    decisions: () => [
      click(first, save),
      click(first, otherSave),
      toolDecision('observe', {}),
      click(refreshed, save),
    ],
    grant(call) {
      const target = call.args.target;
      if (target?.snapshotId === refreshed.snapshotId)
        throw new StorageError('POLICY_DENIED');
      if (target) throw writeDenied({ role: save.role, name: save.name });
      return { step: { id: randomUUID() } };
    },
    executeTool: (call) => success(call.name === 'observe' ? refreshed : first),
  });
  assert.deepEqual(
    grants.map(({ call }) => call.args.target?.nodeId ?? call.name),
    ['navigate', save.nodeId, otherSave.nodeId, 'observe', save.nodeId],
  );
  assert.deepEqual(
    browserCalls.map(({ name }) => name),
    ['navigate', 'observe'],
  );
  assert.deepEqual(finishes[0].modelActionDenialReasons, {
    [requiresCase]: 2,
    POLICY_DENIED: 1,
  });
});

test('v6-D #5: a read that switches order cards leaves distinct Save refusals', async (t) => {
  for (const [label, ids, keepPeer] of [
    ['generated slots swap visibility', ['main_node_0', 'main_node_1'], true],
    ['stable IDs swap visibility', ['save-one', 'save-two'], true],
    ['a generated peer disappears', ['main_node_0', 'main_node_1'], false],
  ])
    await t.test(label, async () => {
      const save = businessNode(ids[0], '保存');
      const otherSave = businessNode(ids[1], '保存');
      const next = businessNode('next', '查看下一工单', { role: 'link' });
      const card = (id) => businessNode('heading', id, { role: 'heading' });
      const first = businessSnapshot(1, [
        save,
        { ...otherSave, visible: false },
        next,
        card('WO-8001'),
      ]);
      const refreshed = businessSnapshot(2, [
        ...(keepPeer ? [{ ...save, visible: false }] : []),
        otherSave,
        next,
        card('WO-8002'),
      ]);
      const { counts, browserCalls, result } = await runRefusalSequence(
        [first, refreshed],
        [click(first, save), click(first, next), click(refreshed, otherSave)],
      );
      assert.deepEqual(counts, {
        decisions: 4,
        modelWriteDenials: 2,
        writeGrantRequests: 2,
        refusalRefs: 2,
        readCalls: 2,
        writeDispatches: 0,
      });
      assert.deepEqual(browserCalls, ['navigate', 'next']);
      assert.deepEqual(result.exploreWriteRefusals, [
        writeRef(first, save),
        writeRef(refreshed, otherSave),
      ]);
    });
});

test('a local filter value change distinguishes two otherwise identical Save observations', async () => {
  const save = businessNode('save', '保存订单');
  const filter = businessNode('filter', '筛选', {
    role: 'search',
    inputType: 'search',
    value: 'pending',
  });
  const first = businessSnapshot(1, [save, filter]);
  const refreshed = businessSnapshot(2, [
    save,
    { ...filter, value: 'complete' },
  ]);
  const { browserCalls, grants, finishes } = await runExplorer({
    ...explorerWriteScope,
    first,
    refreshed,
    decisions: () => [
      click(first, save),
      toolDecision('type_text', {
        target: targetOf(first, filter),
        text: 'complete',
      }),
      click(refreshed, save),
      click(refreshed, save),
    ],
    grant(call) {
      if (call.name === 'click')
        throw writeDenied({ role: save.role, name: save.name });
      return { step: { id: randomUUID() } };
    },
    executeTool: (call) =>
      success(call.name === 'type_text' ? refreshed : first),
  });
  assert.deepEqual(
    grants
      .filter(({ call }) => call.name === 'click')
      .map(({ call }) => call.args.target.snapshotId),
    [first.snapshotId, refreshed.snapshotId],
  );
  assert.deepEqual(
    browserCalls.map(({ name }) => name),
    ['navigate', 'type_text'],
  );
  assert.equal(finishes[0].grantDenials.length, 2);
  assert.deepEqual(finishes[0].modelActionDenialReasons, { [requiresCase]: 3 });
  assert.doesNotMatch(finishes[0].warnings.join('\n'), /已结束本次探索/);
});

test('v6-D #6: a changed query result reopens Save only in the result frame', async (t) => {
  for (const [role, frameId, expected] of [
    ['listitem', 'main', 2],
    ['cell', 'main', 2],
    ['listitem', 'other-frame', 1],
  ])
    await t.test(`${role} in ${frameId}`, async () => {
      const save = businessNode('save', '保存订单');
      const query = businessNode('query', '查询订单');
      const [first, refreshed] = ['WO-8001', 'WO-8002'].map((id, i) =>
        businessSnapshot(i + 1, [
          save,
          query,
          businessNode(`${frameId}_text_0`, id, { role, frameId }),
        ]),
      );
      const { counts, browserCalls, result } = await runRefusalSequence(
        [first, refreshed],
        [click(first, save), click(first, query), click(refreshed, save)],
      );
      assert.deepEqual(counts, {
        decisions: 4,
        modelWriteDenials: 2,
        writeGrantRequests: expected,
        refusalRefs: expected,
        readCalls: 2,
        writeDispatches: 0,
      });
      assert.deepEqual(browserCalls, ['navigate', 'query']);
      assert.deepEqual(
        result.exploreWriteRefusals,
        [first, refreshed]
          .slice(0, expected)
          .map((snap) => writeRef(snap, save)),
      );
    });
});

test('v6-D #6: badges and counters in navigation lists do not reopen Save', async (t) => {
  for (const role of ['status', 'listitem'])
    await t.test(`unread counter as ${role}`, async () => {
      const save = businessNode('save', '保存订单');
      const observations = Array.from({ length: 16 }, (_, i) =>
        businessSnapshot(i + 1, [
          save,
          businessNode('main_text_0', `消息中心（${i}）`, { role: 'listitem' }),
          businessNode('main_text_1', `未读消息计数：${i}`, { role }),
        ]),
      );
      const { counts, browserCalls, result } = await runRefusalSequence(
        observations,
        observations
          .slice(0, 15)
          .flatMap((snap) => [click(snap, save), observeDecision]),
      );
      assert.deepEqual(counts, {
        decisions: 5,
        modelWriteDenials: 3,
        writeGrantRequests: 1,
        refusalRefs: 1,
        readCalls: 3,
        writeDispatches: 0,
      });
      assert.deepEqual(browserCalls, ['navigate', 'observe', 'observe']);
      assert.match(result.warnings.join('\n'), /没有业务进展.*已结束本次探索/);
    });
});

test('opening a real dialog advances exploration and does not reuse the list Save refusal', async () => {
  const save = businessNode('save', '保存订单');
  const open = businessNode('details', '查看订单详情', { role: 'link' });
  const first = businessSnapshot(1, [save, open]);
  const dialog = businessSnapshot(2, [
    save,
    businessNode('dialog', '订单详情', { role: 'dialog' }),
    businessNode('close', '关闭详情'),
  ]);
  const close = dialog.nodes[2];
  const { grants, browserCalls, finishes } = await runExplorer({
    ...explorerWriteScope,
    first,
    decisions: () => [
      click(first, save),
      click(first, save),
      click(first, open),
      click(dialog, save),
      click(dialog, close),
    ],
    grant(call) {
      if (call.args.target?.nodeId === save.nodeId) {
        const targetSnap =
          call.args.target.snapshotId === first.snapshotId ? first : dialog;
        throw writeDenied(
          { role: 'button', name: '保存订单' },
          writeRef(targetSnap, save),
        );
      }
      return { step: { id: randomUUID() } };
    },
    executeTool: (call) =>
      success(call.args.target?.nodeId === open.nodeId ? dialog : first),
  });
  assert.deepEqual(
    grants
      .filter(({ call }) => call.args.target?.nodeId === save.nodeId)
      .map(({ call }) => call.args.target.snapshotId),
    [first.snapshotId, dialog.snapshotId],
  );
  assert.deepEqual(
    browserCalls.map((call) => call.args.target?.nodeId ?? call.name),
    ['navigate', 'details', 'close'],
  );
  assert.deepEqual(finishes[0].exploreWriteRefusals, [
    writeRef(first, save),
    writeRef(dialog, save),
  ]);
  assert.equal(finishes[0].modelActionDenials, 3);
  assert.doesNotMatch(finishes[0].warnings.join('\n'), /已结束本次探索/);
});

test('a changed ARIA activation label or native button caption is a different write', async (t) => {
  for (const property of ['activationLabel', 'value'])
    await t.test(property, async () => {
      const save = businessNode('testid_action', 'action', {
        text: '',
        [property]: 'Save',
        ...(property === 'value' ? { inputType: 'button' } : {}),
      });
      const remove = { ...save, [property]: 'Delete' };
      const first = businessSnapshot(1, [save]);
      const refreshed = businessSnapshot(2, [remove]);
      const saveRef = writeRef(first, save);
      const deleteRef = { ...writeRef(refreshed, remove), kind: 'delete' };
      const { grants, browserCalls, finishes } = await runExplorer({
        ...explorerWriteScope,
        first,
        decisions: () => [
          click(first, save),
          click(first, save),
          toolDecision('observe', {}),
          click(refreshed, remove),
          toolDecision('observe', {}),
        ],
        grant(call) {
          if (call.name === 'click')
            throw writeDenied(
              { role: 'button', name: 'action' },
              call.args.target.snapshotId === first.snapshotId
                ? saveRef
                : deleteRef,
            );
          return { step: { id: randomUUID() } };
        },
        executeTool: (call) =>
          success(call.name === 'observe' ? refreshed : first),
      });
      assert.deepEqual(
        grants
          .filter(({ call }) => call.name === 'click')
          .map(({ call }) => call.args.target.snapshotId),
        [first.snapshotId, refreshed.snapshotId],
      );
      assert.deepEqual(
        browserCalls.map(({ name }) => name),
        ['navigate', 'observe', 'observe'],
      );
      assert.deepEqual(finishes[0].exploreWriteRefusals, [saveRef, deleteRef]);
    });
});

test('read visits A→B→A→C→A reset the stop streak but remember the refused Save on A', async () => {
  const save = businessNode('save', '保存订单');
  const openB = businessNode('details', '查看详情', { role: 'link' });
  const openC = businessNode('history', '查看历史', { role: 'link' });
  const query = businessNode('query', '查询订单');
  const backB = businessNode('back-b', '返回订单', { role: 'link' });
  const backC = businessNode('back-c', '返回订单', { role: 'link' });
  const home = [save, openB, openC, query];
  const first = businessSnapshot(1, home);
  const b = {
    ...businessSnapshot(2, [backB]),
    displayUrl: `${first.displayUrl}/details`,
  };
  const a2 = businessSnapshot(3, home);
  const c = {
    ...businessSnapshot(4, [backC]),
    displayUrl: `${first.displayUrl}/history`,
  };
  const a3 = businessSnapshot(5, home);
  const readResults = new Map([
    [openB.nodeId, b],
    [backB.nodeId, a2],
    [openC.nodeId, c],
    [backC.nodeId, a3],
    [query.nodeId, a3],
  ]);
  const nodeId = (call) => call.args.target?.nodeId ?? call.name;
  const { browserCalls, grants, finishes, modelPayloads } = await runExplorer({
    ...explorerWriteScope,
    first,
    decisions: () => [
      click(first, save),
      click(first, openB),
      click(b, backB),
      click(a2, save),
      click(a2, openC),
      click(c, backC),
      click(a3, save),
      click(a3, query),
    ],
    grant(call, { latestSnapshotId }) {
      if (call.args.target)
        assert.equal(call.args.target.snapshotId, latestSnapshotId);
      if (nodeId(call) === save.nodeId)
        throw writeDenied({ role: save.role, name: save.name });
      return { step: { id: randomUUID() } };
    },
    executeTool: (call) =>
      success(call.name === 'navigate' ? first : readResults.get(nodeId(call))),
  });
  const executed = [
    'navigate',
    'details',
    'back-b',
    'history',
    'back-c',
    'query',
  ];
  assert.deepEqual(
    grants.map(({ call }) => nodeId(call)),
    ['navigate', 'save', ...executed.slice(1)],
  );
  assert.deepEqual(browserCalls.map(nodeId), executed);
  assert.equal(modelPayloads.length, 9);
  assert.equal(finishes[0].grantDenials.length, 1);
  assert.deepEqual(finishes[0].modelActionDenialReasons, { [requiresCase]: 3 });
  assert.doesNotMatch(finishes[0].warnings.join('\n'), /已结束本次探索/);
});

test('P23 #7: denialGuidance provides dedicated guidance for SELECT_TARGET_UNSUPPORTED', () => {
  const guidance = denialGuidance('SELECT_TARGET_UNSUPPORTED', {
    name: 'select_option',
    args: {
      target: {
        snapshotId: randomUUID(),
        pageId: '22222222-2222-4222-8222-222222222222',
        nodeId: 'main_node_cascader',
      },
      value: '华东',
    },
  });
  assert.match(guidance, /select_option/);
  assert.match(guidance, /级联/);
  assert.match(guidance, /click/);
  assert.match(guidance, /combobox/);
  assert.doesNotMatch(guidance, /看 reasonCode 换一个可行的操作/);
});

test('P23 #7: non-mutating SELECT_TARGET_UNSUPPORTED keeps original snapshot so next click succeeds without VERSION_CONFLICT or extra observe', async () => {
  const cascader = parseContract('BrowserSnapshot', {
    ...snapshot(1, 'main_node_cascader'),
    nodes: [
      {
        nodeId: 'main_node_cascader',
        frameId: 'main',
        role: 'combobox',
        name: '所属区域',
        text: '请选择',
        visible: true,
        enabled: true,
        bounds: { left: 0, top: 0, width: 200, height: 36 },
      },
    ],
  });
  const expanded = parseContract('BrowserSnapshot', {
    ...snapshot(2, 'main_node_menuitem'),
    nodes: [
      ...cascader.nodes,
      {
        nodeId: 'main_node_menuitem',
        frameId: 'main',
        role: 'menuitem',
        name: '华东区',
        text: '华东区',
        visible: true,
        enabled: true,
        bounds: { left: 0, top: 40, width: 160, height: 32 },
      },
    ],
  });
  let browserCurrent = cascader;
  const { records, modelPayloads, browserCalls, finishes } = await runExplorer({
    first: cascader,
    decisions: () => [
      {
        done: false,
        toolCalls: [
          {
            name: 'select_option',
            args: {
              target: {
                snapshotId: cascader.snapshotId,
                pageId: cascader.pageId,
                nodeId: 'main_node_cascader',
              },
              value: '华东区',
            },
          },
        ],
      },
      {
        done: false,
        toolCalls: [
          {
            name: 'click',
            args: {
              target: {
                snapshotId: cascader.snapshotId,
                pageId: cascader.pageId,
                nodeId: 'main_node_cascader',
              },
            },
          },
        ],
      },
      { done: true, toolCalls: [] },
    ],
    grant(call, { latestSnapshotId }) {
      if (call.args.target)
        assert.equal(call.args.target.snapshotId, latestSnapshotId);
      return { step: { id: randomUUID() } };
    },
    executeTool(call) {
      if (call.name === 'navigate') {
        browserCurrent = cascader;
        return { status: 'succeeded', reasonCode: null, data: cascader };
      }
      if (call.name === 'select_option') {
        assert.equal(call.args.target.snapshotId, browserCurrent.snapshotId);
        // Unchanged snapshotId/stateVersion: pre-check rejection did not mutate DOM.
        return {
          status: 'failed',
          reasonCode: 'SELECT_TARGET_UNSUPPORTED',
          data: {
            reason: '级联选择器不支持 select_option',
            snapshot: cascader,
          },
        };
      }
      if (call.name === 'click') {
        assert.equal(call.args.target.snapshotId, browserCurrent.snapshotId);
        browserCurrent = expanded;
        return { status: 'succeeded', reasonCode: null, data: expanded };
      }
      throw new Error(`unexpected tool call: ${call.name}`);
    },
  });
  assert.deepEqual(
    browserCalls.map((c) => c.name),
    ['navigate', 'select_option', 'click'],
  );
  assert.deepEqual(
    records.map((r) => [r.status, r.reasonCode]),
    [
      ['succeeded', null],
      ['failed', 'SELECT_TARGET_UNSUPPORTED'],
      ['succeeded', null],
    ],
  );
  const denialMessage = text(modelPayloads[1]);
  assert.match(denialMessage, /SELECT_TARGET_UNSUPPORTED/);
  assert.match(denialMessage, /级联选择器/);
  assert.doesNotMatch(denialMessage, /这是平台重新采集的最新观察/);
  assert.deepEqual(finishes[0].modelActionDenialReasons, {
    SELECT_TARGET_UNSUPPORTED: 1,
  });
});

test('P23 #7: OPTION_NOT_FOUND with advanced snapshot aligns ledger via recovery_observation so next click has zero VERSION_CONFLICT', async () => {
  const s1 = parseContract('BrowserSnapshot', {
    ...snapshot(1, 'main_node_select'),
    responseStatus: 200,
    nodes: [
      {
        nodeId: 'main_node_select',
        frameId: 'main',
        role: 'combobox',
        name: '状态筛选',
        text: '请选择',
        visible: true,
        enabled: true,
        bounds: { left: 0, top: 0, width: 200, height: 36 },
      },
    ],
  });
  const optionNode = {
    nodeId: 'main_node_opt_active',
    frameId: 'main',
    role: 'option',
    name: '运行中',
    text: '运行中',
    visible: true,
    enabled: true,
    bounds: { left: 0, top: 44, width: 200, height: 32 },
  };
  const s2 = parseContract('BrowserSnapshot', {
    ...s1,
    snapshotId: randomUUID(),
    stateVersion: 2,
    responseStatus: null,
    nodes: [...s1.nodes, optionNode],
  });
  const s3 = parseContract('BrowserSnapshot', {
    ...s2,
    snapshotId: randomUUID(),
    stateVersion: 3,
    responseStatus: null,
  });
  const s4 = parseContract('BrowserSnapshot', {
    ...s1,
    snapshotId: randomUUID(),
    stateVersion: 4,
    responseStatus: null,
  });

  let browserCurrent = s1;
  const { records, modelPayloads, browserCalls, finishes } = await runExplorer({
    first: s1,
    maxActionsPerCase: 6,
    decisions: () => [
      {
        done: false,
        toolCalls: [
          {
            name: 'select_option',
            args: {
              target: {
                snapshotId: s1.snapshotId,
                pageId: s1.pageId,
                nodeId: 'main_node_select',
              },
              value: '不存在的选项',
            },
          },
        ],
      },
      {
        done: false,
        toolCalls: [
          {
            name: 'click',
            args: {
              target: {
                snapshotId: s3.snapshotId,
                pageId: s3.pageId,
                nodeId: 'main_node_opt_active',
              },
            },
          },
        ],
      },
      { done: true, toolCalls: [] },
    ],
    grant(call, { latestSnapshotId }) {
      if (call.args.target)
        assert.equal(call.args.target.snapshotId, latestSnapshotId);
      return { step: { id: randomUUID() } };
    },
    executeTool(call) {
      if (call.name === 'navigate') {
        browserCurrent = s1;
        return { status: 'succeeded', reasonCode: null, data: s1 };
      }
      if (call.name === 'select_option') {
        assert.equal(call.args.target.snapshotId, browserCurrent.snapshotId);
        browserCurrent = s2;
        return {
          status: 'failed',
          reasonCode: 'OPTION_NOT_FOUND',
          data: {
            reason: '下拉浮层内没有文字完全匹配的可见选项。',
            snapshot: s2,
          },
        };
      }
      if (call.name === 'observe') {
        browserCurrent = s3;
        return { status: 'succeeded', reasonCode: null, data: s3 };
      }
      if (call.name === 'click') {
        assert.equal(call.args.target.snapshotId, browserCurrent.snapshotId);
        browserCurrent = s4;
        return { status: 'succeeded', reasonCode: null, data: s4 };
      }
      throw new Error(`unexpected tool call: ${call.name}`);
    },
  });

  assert.deepEqual(
    browserCalls.map((c) => c.name),
    ['navigate', 'select_option', 'observe', 'click'],
  );
  assert.deepEqual(
    records.map((r) => [r.status, r.reasonCode]),
    [
      ['succeeded', null],
      ['failed', 'OPTION_NOT_FOUND'],
      ['succeeded', null],
      ['succeeded', null],
    ],
  );
  // SPA responseStatus=200 must stay preserved across failed S2 and recovery S3.
  assert.equal(records[2].snapshot.responseStatus, 200);
  const denialMessage = text(modelPayloads[1]);
  assert.match(denialMessage, /OPTION_NOT_FOUND/);
  assert.match(denialMessage, new RegExp(s3.snapshotId));
  assert.match(denialMessage, /main_node_opt_active/);
  assert.deepEqual(finishes[0].modelActionDenialReasons, {
    OPTION_NOT_FOUND: 1,
  });
});

test('P23 #7: ACTION_TIMEOUT returning a direct advanced BrowserSnapshot aligns ledger via recovery_observation and clears VERSION_CONFLICT', async () => {
  const s1 = snapshot(1, 'main_node_0');
  const s2 = snapshot(2, 'main_node_after_timeout');
  const s3 = snapshot(3, 'main_node_after_timeout');
  const s4 = snapshot(4, 'main_node_done');
  let browserCurrent = s1;

  const { records, modelPayloads, browserCalls, finishes } = await runExplorer({
    first: s1,
    maxActionsPerCase: 6,
    decisions: () => [
      {
        done: false,
        toolCalls: [
          {
            name: 'select_option',
            args: {
              target: {
                snapshotId: s1.snapshotId,
                pageId: s1.pageId,
                nodeId: 'main_node_0',
              },
              value: '慢选项',
            },
          },
        ],
      },
      {
        done: false,
        toolCalls: [
          {
            name: 'click',
            args: {
              target: {
                snapshotId: s3.snapshotId,
                pageId: s3.pageId,
                nodeId: 'main_node_after_timeout',
              },
            },
          },
        ],
      },
      { done: true, toolCalls: [] },
    ],
    grant(call, { latestSnapshotId }) {
      if (call.args.target)
        assert.equal(call.args.target.snapshotId, latestSnapshotId);
      return { step: { id: randomUUID() } };
    },
    executeTool(call) {
      if (call.name === 'navigate') {
        browserCurrent = s1;
        return { status: 'succeeded', reasonCode: null, data: s1 };
      }
      if (call.name === 'select_option') {
        assert.equal(call.args.target.snapshotId, browserCurrent.snapshotId);
        browserCurrent = s2;
        // Direct BrowserSnapshot shape (e.g. timeout catch fallback).
        return {
          status: 'failed',
          reasonCode: 'ACTION_TIMEOUT',
          data: s2,
        };
      }
      if (call.name === 'observe') {
        browserCurrent = s3;
        return { status: 'succeeded', reasonCode: null, data: s3 };
      }
      if (call.name === 'click') {
        assert.equal(call.args.target.snapshotId, browserCurrent.snapshotId);
        browserCurrent = s4;
        return { status: 'succeeded', reasonCode: null, data: s4 };
      }
      throw new Error(`unexpected tool call: ${call.name}`);
    },
  });

  assert.deepEqual(
    browserCalls.map((c) => c.name),
    ['navigate', 'select_option', 'observe', 'click'],
  );
  assert.deepEqual(
    records.map((r) => [r.status, r.reasonCode]),
    [
      ['succeeded', null],
      ['failed', 'ACTION_TIMEOUT'],
      ['succeeded', null],
      ['succeeded', null],
    ],
  );
  const denialMessage = text(modelPayloads[1]);
  assert.match(denialMessage, /ACTION_TIMEOUT/);
  assert.match(denialMessage, new RegExp(s3.snapshotId));
  assert.match(denialMessage, /main_node_after_timeout/);
  assert.deepEqual(finishes[0].modelActionDenialReasons, {
    ACTION_TIMEOUT: 1,
  });
});

test('P23 #7: when recovery_observation hits action budget exhaustion, worker falls back to synced S2 observation with preserved documentStatus', async () => {
  for (const limitCode of [
    'BUDGET_EXCEEDED',
    'EXPLORE_PAGE_LIMIT',
    'CASE_ACTION_LIMIT',
  ]) {
    const s1 = parseContract('BrowserSnapshot', {
      ...snapshot(1, 'main_node_select'),
      responseStatus: 200,
    });
    const s2 = parseContract('BrowserSnapshot', {
      ...snapshot(2, 'main_node_opt_fallback'),
      responseStatus: null,
    });

    const { records, modelPayloads, browserCalls, finishes } =
      await runExplorer({
        first: s1,
        decisions: () => [
          {
            done: false,
            toolCalls: [
              {
                name: 'select_option',
                args: {
                  target: {
                    snapshotId: s1.snapshotId,
                    pageId: s1.pageId,
                    nodeId: 'main_node_select',
                  },
                  value: '不存在的选项',
                },
              },
            ],
          },
          { done: true, toolCalls: [] },
        ],
        grant(call) {
          if (call.name === 'observe') throw new StorageError(limitCode);
          return { step: { id: randomUUID() } };
        },
        executeTool(call) {
          if (call.name === 'navigate')
            return { status: 'succeeded', reasonCode: null, data: s1 };
          if (call.name === 'select_option')
            return {
              status: 'failed',
              reasonCode: 'OPTION_NOT_FOUND',
              data: {
                reason: '下拉浮层内没有文字完全匹配的可见选项。',
                snapshot: s2,
              },
            };
          throw new Error(`unexpected tool call: ${call.name}`);
        },
      });

    assert.deepEqual(
      browserCalls.map((c) => c.name),
      ['navigate', 'select_option'],
    );
    assert.deepEqual(
      records.map((r) => [r.status, r.reasonCode]),
      [
        ['succeeded', null],
        ['failed', 'OPTION_NOT_FOUND'],
      ],
    );
    assert.deepEqual(finishes[0].modelActionDenialReasons, {
      OPTION_NOT_FOUND: 1,
    });
    if (limitCode === 'CASE_ACTION_LIMIT') {
      // CASE_ACTION_LIMIT sets caseLimitReached and exits the loop cleanly.
      assert.equal(modelPayloads.length, 1);
    } else {
      assert.equal(modelPayloads.length, 2);
      const denialMessage = text(modelPayloads[1]);
      assert.match(denialMessage, /OPTION_NOT_FOUND/);
      assert.match(denialMessage, new RegExp(s2.snapshotId));
      assert.match(denialMessage, /main_node_opt_fallback/);
      // Preserved SPA responseStatus=200 must appear in the fallback observation payload.
      const toolMessage = modelPayloads[1].messages.at(-1);
      const observationPart = toolMessage.content
        .map((part) => part.text ?? '')
        .find((part) => part.includes('"observation"'));
      assert.ok(observationPart);
      const parsedObservation = JSON.parse(observationPart).observation;
      assert.equal(parsedObservation.snapshotId, s2.snapshotId);
      assert.equal(parsedObservation.status, 200);
      assert.ok(
        parsedObservation.nodes.some(
          (node) => node.nodeId === 'main_node_opt_fallback',
        ),
      );
    }
  }
});
