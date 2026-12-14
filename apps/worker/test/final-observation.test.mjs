// Pure Node: the report must describe the page as it is at report time, not the
// page as it was right after the last action. The 66 run reported "密码已填写却仍
// 提示请输入密码" from a snapshot taken 0.43 s after the click, while that message
// was still leaving its transition. The real Worker runs here; the runtime, the
// browser and the model are fakes.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseContract, validateContract } from '@localqa/contracts';
import { DIALOG_REPLY_UNCONFIRMED_REASON } from '@localqa/browser';
import {
  createGateway,
  createOpenAIAdapter,
  estimateTokens,
  redactMessages,
} from '@localqa/model-gateway';
import { compileRegression, roleToolSchemas } from '@localqa/orchestrator';
import {
  actionObservation,
  agentReportMessages,
  buildMilestoneObservation,
  compactObservation,
  controlInventory,
  denialGuidance,
  normalizeDocumentStatusOrigin,
  normalizeDocumentStatusUrl,
  REPORT_INPUT_TOKENS,
  REPORT_MILESTONE_CHAR_LIMIT,
  REPORT_MILESTONE_ITEM_LIMIT,
  REPORT_MILESTONE_LIMIT,
  REPORT_PART_LIMIT,
  reportPrompt,
  testDataNamePrefixForCase,
  TRAIL_TEXT_CHANGE_ITEMS,
  trailEntry,
  Worker,
} from '../dist/index.js';
import { dialogLine } from '../dist/observation-text-diff.js';

const pageId = '22222222-2222-4222-8222-222222222222';
let seed = 0;
const node = (nodeId, extra) =>
  parseContract('SnapshotNode', {
    nodeId,
    frameId: 'main',
    role: 'text',
    name: '',
    text: '',
    visible: true,
    enabled: true,
    bounds: { left: 0, top: 0, width: 200, height: 40 },
    ...extra,
  });

function snapshot(nodes, dialogs, downloads, tables) {
  seed += 1;
  return parseContract('BrowserSnapshot', {
    snapshotId: randomUUID(),
    pageId,
    frameIds: ['main'],
    displayUrl: 'http://fixture.local/login',
    title: '登录',
    responseStatus: 200,
    capturedAt: new Date(Date.UTC(2026, 9, 17, 0, 0, seed)).toISOString(),
    stateVersion: seed,
    viewport: { width: 1280, height: 720 },
    nodes: [
      node('main_node', { role: 'main', name: '登录', text: '登录' }),
      ...nodes,
    ],
    screenshotRef: null,
    networkSummary: [],
    consoleSummary: [],
    ...(dialogs ? { dialogs } : {}),
    ...(downloads ? { downloads } : {}),
    ...(tables ? { tables } : {}),
    truncated: false,
    redacted: true,
  });
}

const account = node('main_node_0', {
  role: 'text',
  inputType: 'text',
  name: '请输入账号',
  placeholder: '请输入账号',
});
const password = node('main_node_1', {
  role: 'password',
  inputType: 'password',
  name: '请输入密码',
  placeholder: '请输入密码',
  text: '[redacted]',
  sensitive: true,
});
const accountHint = node('main_text_1', {
  role: 'statictext',
  name: '请输入账号',
  text: '请输入账号',
  relatedNodeId: 'main_node_0',
});
const passwordHint = node('main_text_2', {
  role: 'statictext',
  name: '请输入密码',
  text: '请输入密码',
  relatedNodeId: 'main_node_1',
});

const definition = parseContract('CaseDefinition', {
  id: randomUUID(),
  runId: randomUUID(),
  projectId: randomUUID(),
  title: '单字段缺失登录校验',
  summary: '账号为空、密码已填时点击登录，只应提示请输入账号。',
  preconditions: [],
  outline: ['打开登录页', '在密码框输入虚构口令', '点击登录'],
  criteria: [
    {
      id: 'only_missing_field_hint',
      kind: 'semantic',
      description: '账号为空时只出现账号的必填提示，密码的提示已经消失',
      sourceRef: 'session:planner',
      sourceKind: 'inferred',
    },
  ],
  requiresLogin: false,
  version: 1,
});

function clickOn(before) {
  return {
    name: 'click',
    args: {
      target: {
        snapshotId: before.snapshotId,
        pageId: before.pageId,
        nodeId: account.nodeId,
        frameId: 'main',
      },
    },
  };
}

const success = (data) => ({ status: 'succeeded', reasonCode: null, data });

function modelRequest(payload) {
  return {
    ...payload,
    taskId: randomUUID(),
    profileId: randomUUID(),
    contextVersion: 1,
  };
}

function reportInput(result) {
  return JSON.parse(
    result.modelPayloads.at(-1).messages.at(-1).content[0].text,
  );
}

function reportWorker(model) {
  return new Worker({
    runtime: {
      model: (_proof, role, payload) =>
        model(parseContract('ModelRequest', modelRequest(payload)), role),
    },
    browser: {},
    scratch: '.',
  });
}

function findingWithSteps(reproSteps) {
  return parseContract('Finding', {
    id: randomUUID(),
    runId: definition.runId,
    caseIds: [definition.id],
    kind: 'functional',
    status: 'suspected',
    title: '需要独立复现',
    severity: 'medium',
    expected: '有反馈',
    actual: '看到异常反馈',
    expectedSource: 'inferred',
    reproSteps,
    evidenceRefs: [],
    reproductionRef: null,
    triageDisposition: 'open',
    version: 1,
  });
}

const sampleReport = {
  reportVersion: 2,
  status: 'blocked',
  blockerType: 'platform',
  blockedStep: 'only_missing_field_hint',
  blockerEvidence: 'fixture 未提供可执行验证结果',
  unattemptedSteps: [],
  summary: '仅做输入验证',
  verified: [],
  gaps: ['测试 fixture 无法执行剩余验证'],
  criteria: [
    {
      criterionId: 'only_missing_field_hint',
      result: 'unknown',
      reason: 'fixture 无法提供该标准的观测结果',
    },
  ],
  bug: null,
};

function captureResult(ids, scratch) {
  const path = join(scratch, ids.task, 'case.png');
  writeFileSync(path, Buffer.from([137, 80, 78, 71]));
  return success({
    id: randomUUID(),
    projectId: ids.project,
    runId: ids.run,
    kind: 'screenshot',
    status: 'available',
    bytes: 4,
    sha256: null,
    contentUrl: pathToFileURL(path).href,
    redaction: 'not_needed',
    error: null,
    createdAt: new Date().toISOString(),
    taskId: ids.task,
    stepId: null,
    caseId: definition.id,
    snapshotId: null,
  });
}

/** One or no-case explorer/executor job with a fake runtime, browser and model. */
async function runExecutor({
  proposedCalls,
  proposedRounds,
  executeTool,
  actionPolicy = 'non_submitting',
  writeKind,
  role = 'executor',
  grantDenial,
  maxActionsPerCase = 8,
  customCapture = false,
}) {
  const ids = {
    project: randomUUID(),
    run: randomUUID(),
    task: randomUUID(),
    context: randomUUID(),
  };
  const scratch = mkdtempSync(join(tmpdir(), 'localqa-final-observation-'));
  const records = [];
  const finishes = [];
  const modelPayloads = [];
  const toolCalls = [];
  const toolOptions = [];
  const stops = [];
  let round = 0;
  let seq = 0;
  const runtime = {
    async claim() {
      return {
        task: { id: ids.task, role },
        fencingToken: 1,
        leaseToken: 'fake',
        contextVersion: 1,
      };
    },
    async work() {
      return {
        stage:
          role === 'explorer'
            ? 'explore'
            : role === 'reproducer'
              ? 'reproduce'
              : 'execute',
        task: { id: ids.task, role },
        ...(role === 'reproducer'
          ? { finding: findingWithSteps(definition.outline) }
          : {}),
        ...(role === 'explorer' ? {} : { definition }),
        targetUrl: 'http://fixture.local/login',
        contextId: ids.context,
        run: {
          projectId: ids.project,
          id: ids.run,
          executionMode: 'smoke',
          effectiveConfig: {
            authProfileVersion: null,
            actionPolicy,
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
      const schema = payload.outputSchema ?? {};
      if (Array.isArray(schema.required) && schema.required.includes('bug')) {
        parseContract('ModelRequest', modelRequest(payload));
        return {
          requestResult: 'ok',
          data: {
            status: 'passed',
            summary: '密码的提示已经消失，只剩账号的提示。',
            verified: ['点击后只剩账号必填提示'],
            gaps: [],
            criteria: [
              {
                criterionId: 'only_missing_field_hint',
                result: 'passed',
                reason: '只剩账号提示',
              },
            ],
            bug: null,
            reportVersion: 2,
            blockerType: null,
            blockedStep: null,
            blockerEvidence: null,
            unattemptedSteps: [],
          },
        };
      }
      round += 1;
      if (Array.isArray(proposedRounds)) {
        const calls = proposedRounds[round - 1];
        if (calls?.length)
          return {
            requestResult: 'ok',
            data: { done: false, toolCalls: calls },
          };
        return { requestResult: 'ok', data: { done: true, toolCalls: [] } };
      }
      if (round === 1)
        return {
          requestResult: 'ok',
          data: { done: false, toolCalls: proposedCalls },
        };
      return { requestResult: 'ok', data: { done: true, toolCalls: [] } };
    },
    async grant(_proof, call) {
      if (call.name === 'click' && grantDenial)
        throw Object.assign(new Error(grantDenial), { code: grantDenial });
      return {
        step: { id: randomUUID(), seq: ++seq },
        // Normal grants omit this field when unclassified. Also model an
        // adapter that returns the nullable stored kind on every grant.
        ...(writeKind !== undefined &&
        (writeKind === null || ['click', 'press'].includes(call.name))
          ? { businessWriteKind: writeKind }
          : {}),
      };
    },
    async record(
      _proof,
      _grant,
      status,
      recorded,
      evidence,
      reasonCode,
      notDispatched,
      noWriteObserved,
    ) {
      records.push({
        status,
        reasonCode: reasonCode ?? null,
        snapshot: recorded ?? null,
        evidence: evidence ?? [],
        ...(notDispatched ? { notDispatched } : {}),
        ...(noWriteObserved ? { noWriteObserved } : {}),
      });
    },
    async upload(_proof, input) {
      return { ...input, id: randomUUID() };
    },
    async finish(_proof, result) {
      finishes.push(result);
    },
    async stop(_proof, reason, failure) {
      stops.push({ reason, failure });
    },
    async heartbeat() {
      return { contextVersion: 1, cancellationRequested: false };
    },
  };
  const browser = {
    async createSession() {
      const session = {
        id: ids.context,
        activePageId: pageId,
        getPageById() {
          return undefined;
        },
        executeTool: (call, options) => {
          toolCalls.push(call.name);
          toolOptions.push(options);
          if (call.name === 'capture') {
            if (customCapture) {
              const custom = executeTool(call, options, session);
              if (custom !== undefined) return custom;
            }
            return captureResult(ids, scratch);
          }
          return executeTool(call, options, session);
        },
        async close() {},
      };
      return session;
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
    return { records, finishes, modelPayloads, toolCalls, toolOptions, stops };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

const uncertainWriteScenarios = [
  {
    label: 'click after browser/page closure',
    name: 'click',
    code: 'BROWSER_UNAVAILABLE',
  },
  {
    label: 'Enter on a form times out after dispatch',
    name: 'press',
    code: 'ACTION_TIMEOUT',
  },
  {
    label: 'Save click is cancelled after dispatch',
    name: 'click',
    code: 'USER_CANCELLED',
    cancelled: true,
  },
  {
    label: 'the port throws after attempting Save',
    name: 'click',
    code: 'BROWSER_FAILED',
    throws: true,
  },
  {
    label: 'browser wait expires but returns a success envelope',
    name: 'click',
    code: 'ACTION_OUTCOME_UNKNOWN',
    unconfirmed: true,
  },
  {
    label: 'unknown dispatch phase on a legacy port',
    name: 'click',
    code: 'BROWSER_UNAVAILABLE',
    legacy: true,
  },
];
for (const scenario of uncertainWriteScenarios) {
  test(`approved workflow persists unknown: ${scenario.label}`, async () => {
    const entry = snapshot([account, password]);
    const target = clickOn(entry).args.target;
    const call =
      scenario.name === 'press'
        ? { name: 'press', args: { target, key: 'Enter' } }
        : clickOn(entry);
    const result = await runExecutor({
      actionPolicy: 'approved_workflows',
      writeKind: 'save',
      proposedCalls: [call, call],
      executeTool(action, options) {
        if (action.name === 'navigate') return success(entry);
        if (!scenario.legacy) {
          options.onWritePhase?.('pre_dispatch');
          options.onWritePhase?.('dispatching');
        }
        if (scenario.throws) throw new Error('browser disconnected');
        if (scenario.unconfirmed) {
          options.onWritePhase?.('unconfirmed');
          return success(snapshot([account]));
        }
        return {
          status: scenario.cancelled ? 'cancelled' : 'failed',
          reasonCode: scenario.code,
          data: null,
        };
      },
    });
    assert.equal(typeof result.toolOptions[1]?.onWritePhase, 'function');
    assert.ok(result.toolOptions[1]?.signal instanceof AbortSignal);
    assert.equal(Object.hasOwn(result.toolOptions[0], 'onWritePhase'), false);
    assert.deepEqual(result.records[1], {
      status: 'unknown',
      reasonCode: scenario.code,
      snapshot: null,
      evidence: [],
    });
    assert.deepEqual(
      result.toolCalls,
      ['navigate', scenario.name],
      'do not replay or accept new writes',
    );
    assert.equal(
      result.modelPayloads.length,
      1,
      'do not offer another execution decision',
    );
    if (scenario.cancelled) {
      assert.equal(result.finishes.length, 0);
      assert.equal(result.stops[0]?.failure.code, 'CANCELLED');
    } else {
      assert.equal(result.stops.length, 0);
      assert.equal(result.finishes[0]?.failure.code, 'ACTION_OUTCOME_UNKNOWN');
      assert.match(
        result.finishes[0].agentReport.summary,
        /写操作结果未知，需人工核对/,
      );
    }
  });
}

test('a fully completed write with an unsettled observation is ledgered as success and the case continues through edit and cleanup', async () => {
  const entry = snapshot([node('save', { role: 'button', name: '保存' })]);
  const afterSave = snapshot([
    node('edit', { role: 'button', name: '编辑' }),
    node('delete', { role: 'button', name: '删除' }),
  ]);
  const afterEdit = snapshot([
    node('confirm-edit', { role: 'button', name: '确认编辑' }),
    node('delete', { role: 'button', name: '删除' }),
  ]);
  const afterDelete = snapshot([
    node('empty', { role: 'status', text: '已清理' }),
  ]);
  const call = (before, id) => ({
    name: 'click',
    args: {
      target: {
        snapshotId: before.snapshotId,
        pageId,
        frameId: 'main',
        nodeId: id,
      },
    },
  });
  const phases = [];
  const result = await runExecutor({
    actionPolicy: 'approved_workflows',
    writeKind: 'save',
    proposedRounds: [
      [call(entry, 'save')],
      [call(afterSave, 'edit')],
      [call(afterEdit, 'delete')],
    ],
    executeTool(action, options) {
      if (action.name === 'navigate') return success(entry);
      if (action.name === 'observe') return success(afterDelete);
      options.onWritePhase?.('pre_dispatch');
      options.onWritePhase?.('dispatching');
      options.onWriteEvidence?.({ mutationObserved: true });
      phases.push(action.args.target.nodeId);
      if (action.args.target.nodeId === 'save')
        return success({ ...afterSave, settled: false });
      if (action.args.target.nodeId === 'edit') return success(afterEdit);
      if (action.args.target.nodeId === 'delete') return success(afterDelete);
      assert.fail(`unexpected write target ${action.args.target.nodeId}`);
    },
  });
  assert.deepEqual(phases, ['save', 'edit', 'delete']);
  assert.deepEqual(result.toolCalls, [
    'navigate',
    'click',
    'click',
    'click',
    'capture',
    'observe',
  ]);
  assert.deepEqual(
    result.records.slice(1, 4).map((record) => record.status),
    ['succeeded', 'succeeded', 'succeeded'],
  );
  assert.ok(
    result.modelPayloads.some((payload) =>
      JSON.stringify(payload).includes('settled'),
    ),
  );
  assert.ok(JSON.stringify(result.modelPayloads).includes('settled=false'));
  assert.ok(result.toolOptions[1].signal instanceof AbortSignal);
  assert.equal(result.finishes[0]?.failure, undefined);
});

test('a proven pre-dispatch refusal and a read-only browser failure stay ordinary failures', async () => {
  const entry = snapshot([account]);
  for (const actionPolicy of ['approved_workflows', 'non_submitting']) {
    const result = await runExecutor({
      actionPolicy,
      ...(actionPolicy === 'approved_workflows' ? { writeKind: 'save' } : {}),
      proposedCalls: [clickOn(entry)],
      executeTool(call, options) {
        if (call.name !== 'click') return success(entry);
        options.onWritePhase?.('pre_dispatch');
        return { status: 'failed', reasonCode: 'TARGET_NOT_FOUND', data: null };
      },
    });
    assert.equal(
      Object.hasOwn(result.toolOptions[1], 'onWritePhase'),
      actionPolicy === 'approved_workflows',
    );
    assert.equal(result.records[1].status, 'failed');
    assert.equal(
      result.records[1].notDispatched,
      actionPolicy === 'approved_workflows' ? true : undefined,
    );
    assert.equal(
      result.finishes[0]?.agentReport.status,
      'passed',
      'the existing bounded loop may continue from a real refusal',
    );
  }
});

for (const writeKind of [undefined, null]) {
  test(`ordinary actions omit the settlement callback with ${writeKind === null ? 'a null' : 'no'} write kind on the grant`, async () => {
    const entry = snapshot([account]);
    const { target } = clickOn(entry).args;
    for (const call of [
      clickOn(entry),
      { name: 'press', args: { target, key: 'Tab' } },
      { name: 'press', args: { target, key: 'Enter' } },
      { name: 'type_text', args: { target, text: 'test data' } },
      { name: 'select_option', args: { target, value: 'filter' } },
      { name: 'scroll', args: { pageId, direction: 'down', pixels: 120 } },
    ]) {
      const result = await runExecutor({
        actionPolicy: 'approved_workflows',
        writeKind,
        proposedCalls: [call],
        executeTool(action) {
          if (action.name !== call.name) return success(entry);
          return { status: 'failed', reasonCode: 'ACTION_TIMEOUT', data: null };
        },
      });
      assert.deepEqual(result.toolCalls, [
        'navigate',
        call.name,
        'capture',
        'observe',
      ]);
      for (const options of result.toolOptions) {
        assert.deepEqual(Object.keys(options), ['signal'], call.name);
        assert.ok(options.signal instanceof AbortSignal);
      }
      assert.deepEqual(result.records[1], {
        status: 'failed',
        reasonCode: 'ACTION_TIMEOUT',
        snapshot: null,
        evidence: [],
      });
      assert.equal(result.stops.length, 0);
      assert.equal(
        result.finishes[0]?.agentReport.status,
        'passed',
        'a normal failed interaction can be addressed on a later observation',
      );
    }
  });
}

test('ordinary thrown browser errors retain the legacy failed receipt, including an absent code', async () => {
  const entry = snapshot([account]);
  for (const code of [undefined, 'BROWSER_UNAVAILABLE']) {
    const result = await runExecutor({
      actionPolicy: 'approved_workflows',
      proposedCalls: [clickOn(entry)],
      executeTool(action) {
        if (action.name !== 'click') return success(entry);
        throw Object.assign(new Error('browser disconnected'), { code });
      },
    });
    assert.equal(Object.hasOwn(result.toolOptions[1], 'onWritePhase'), false);
    assert.deepEqual(result.records[1], {
      status: 'failed',
      reasonCode: code ?? null,
      snapshot: null,
      evidence: [],
    });
  }
});

test('a case-less explorer gets a clear non-executed denial and explains it in its report', async () => {
  const entry = snapshot([account]);
  const result = await runExecutor({
    role: 'explorer',
    actionPolicy: 'approved_workflows',
    grantDenial: 'BUSINESS_WRITE_REQUIRES_CASE',
    proposedCalls: [clickOn(entry)],
    executeTool: () => success(entry),
  });
  assert.ok(
    !result.toolCalls.includes('click'),
    'permission refused before driver call',
  );
  assert.equal(result.stops.length, 0);
  assert.equal(result.finishes[0].stage, 'explore');
  assert.ok(
    result.finishes[0].warnings.some((line) =>
      /探索任务.*没有关联具体用例/.test(line),
    ),
  );
  assert.match(
    JSON.stringify(result.modelPayloads),
    /BUSINESS_WRITE_REQUIRES_CASE/,
  );
});

test('only a classified grant requests pre-dispatch phase evidence on cancellation', async () => {
  const entry = snapshot([account]);
  for (const writeKind of ['save', undefined, null]) {
    const result = await runExecutor({
      actionPolicy: 'approved_workflows',
      writeKind,
      proposedCalls: [clickOn(entry)],
      executeTool(action, options) {
        if (action.name === 'navigate') return success(entry);
        options.onWritePhase?.('pre_dispatch');
        return {
          status: 'cancelled',
          reasonCode: 'USER_CANCELLED',
          data: null,
        };
      },
    });
    assert.deepEqual(result.toolCalls, ['navigate', 'click']);
    assert.equal(
      Object.hasOwn(result.toolOptions[1], 'onWritePhase'),
      writeKind === 'save',
    );
    assert.deepEqual(result.records[1], {
      status: 'cancelled',
      reasonCode: 'USER_CANCELLED',
      snapshot: null,
      evidence: [],
      ...(writeKind === 'save' ? { notDispatched: true } : {}),
    });
    assert.equal(result.finishes.length, 0);
    assert.equal(result.stops[0]?.failure.code, 'CANCELLED');
  }
});

test('confirmed Save uses the grant callback, while a legacy unclassified unsettled snapshot stays usable', async () => {
  const save = node(account.nodeId, {
    role: 'button',
    name: 'Save',
    text: 'Save',
  });
  const entry = snapshot([save]);
  for (const writeKind of ['save', undefined, null]) {
    const classified = writeKind === 'save';
    const after = {
      ...snapshot([save]),
      ...(!classified ? { settled: false } : {}),
    };
    const result = await runExecutor({
      actionPolicy: 'approved_workflows',
      writeKind,
      proposedCalls: [clickOn(entry)],
      executeTool(action, options) {
        if (action.name === 'navigate') return success(entry);
        if (action.name === 'click') {
          options.onWritePhase?.('pre_dispatch');
          options.onWritePhase?.('dispatching');
        }
        return success(after);
      },
    });
    assert.deepEqual(result.toolCalls, [
      'navigate',
      'click',
      'capture',
      'observe',
    ]);
    assert.deepEqual(
      result.toolOptions.map((options) =>
        Object.hasOwn(options, 'onWritePhase'),
      ),
      [false, classified, false, false],
    );
    assert.deepEqual(result.records[1], {
      status: 'succeeded',
      reasonCode: null,
      snapshot: after,
      evidence: [],
    });
    assert.equal(result.stops.length, 0);
    assert.equal(result.finishes[0]?.agentReport.status, 'passed');
  }
});

test('the report reads a fresh observation and says what changed after the last action', async () => {
  // Before the click both hints are on screen; the click's own observation still
  // shows both because the password hint is leaving its transition. By report
  // time only the account hint is left.
  const beforeClick = snapshot([account, password, accountHint, passwordHint]);
  const afterClick = snapshot([account, password, accountHint, passwordHint]);
  const atReport = snapshot([account, password, accountHint]);
  const result = await runExecutor({
    proposedCalls: [clickOn(beforeClick)],
    executeTool: (call) => {
      if (call.name === 'navigate') return success(beforeClick);
      if (call.name === 'click') return success(afterClick);
      if (call.name === 'observe') return success(atReport);
      assert.fail(`unexpected tool: ${call.name}`);
    },
  });

  // The page was observed again right before the report.
  assert.deepEqual(result.toolCalls, [
    'navigate',
    'click',
    'capture',
    'observe',
  ]);
  const payload = JSON.parse(
    result.modelPayloads.at(-1).messages.at(-1).content[0].text,
  );
  const hints = payload.finalObservation.nodes.filter(
    (entry) => entry.role === 'statictext',
  );
  assert.deepEqual(
    hints.map((entry) => entry.name),
    ['请输入账号'],
    'the departed hint is not in the final observation',
  );
  // The password field itself is still there, with its own placeholder.
  assert.equal(
    payload.finalObservation.nodes.find((entry) => entry.role === 'password')
      .placeholder,
    '请输入密码',
  );
  assert.deepEqual(payload.sinceLastAction, {
    appeared: [],
    disappeared: ['请输入密码（请输入密码）'],
  });
  assert.equal(payload.finalObservation.settled, undefined);
  assert.deepEqual(
    payload.actions.map(({ action }) => action),
    ['click'],
  );
  assert.equal(result.finishes.length, 1);
  assert.equal(result.finishes[0].agentReport.status, 'passed');
});

const actionAlert = {
  type: 'alert',
  message: '操作时提示',
  outcome: 'accepted',
  reason: '提示框只有「确定」',
};

const lateConfirm = {
  type: 'confirm',
  message: '晚到的确认提示',
  outcome: 'dismissed',
  reason: '这一步没有要求确认，默认点了取消',
};

async function withEntryDialog(proposedCalls, entry, observe) {
  return runExecutor({
    proposedCalls,
    executeTool(call) {
      if (call.name === 'navigate') return success(entry);
      if (call.name === 'observe') return success(observe());
      assert.fail(`unexpected tool: ${call.name}`);
    },
  });
}

test('an entry dialog stays on the navigate ledger step when capture is the only model tool', async () => {
  const dialog = { ...actionAlert, message: '入口启动提示' };
  const entry = snapshot([account], [dialog]);
  const result = await withEntryDialog(
    [{ name: 'capture', args: { pageId, reason: '保存截图' } }],
    entry,
    () => snapshot([account]),
  );
  // The agent's own closing screenshot is the case evidence; only the final
  // observation follows it.
  assert.deepEqual(result.toolCalls, ['navigate', 'capture', 'observe']);
  const [opening] = result.modelPayloads[0].messages.filter(
    ({ role }) => role === 'user',
  );
  assert.deepEqual(JSON.parse(opening.content[0].text).observation.dialogs, [
    dialog,
  ]);
  const afterCapture = result.modelPayloads[1].messages.find(
    ({ role }) => role === 'tool',
  );
  assert.equal(
    JSON.parse(afterCapture.content[1].text).observation.dialogs,
    undefined,
  );
  assert.deepEqual(reportInput(result).actions, [
    {
      action: 'navigate',
      phase: 'initial_observation',
      executed: true,
      seq: 1,
      dialogs: '弹出提示框「入口启动提示」→ 已确定（提示框只有「确定」）',
    },
    { action: 'capture', executed: true, seq: 2 },
  ]);
});

test('waiting for a readable page preserves the entry dialog and records its own new batch', async () => {
  const entry = {
    ...snapshot([], [{ ...actionAlert, message: '入口尚未就绪' }]),
    nodes: [],
  };
  const refreshed = snapshot(
    [account],
    [{ ...actionAlert, message: '正文已就绪' }],
  );
  const observations = [refreshed, snapshot([account])];
  const result = await withEntryDialog([], entry, () => observations.shift());
  assert.deepEqual(result.toolCalls, [
    'navigate',
    'observe',
    'capture',
    'observe',
  ]);
  const actions = reportInput(result).actions;
  assert.equal(actions.length, 2);
  assert.deepEqual(
    actions.map(({ phase, action, seq }) => [phase, action, seq]),
    [
      ['initial_observation', 'navigate', 1],
      ['initial_observation', 'observe', 2],
    ],
  );
  assert.match(actions[0].dialogs, /入口尚未就绪/);
  assert.match(actions[1].dialogs, /正文已就绪/);
});

test('a stale target refresh keeps its own dialog evidence and projects an uncertain reply to both models', async () => {
  const entry = snapshot([account]);
  const uncertain = {
    ...lateConfirm,
    reason: DIALOG_REPLY_UNCONFIRMED_REASON,
  };
  const recovered = snapshot([account], [uncertain]);
  const observations = [recovered, snapshot([account])];
  const result = await runExecutor({
    proposedCalls: [clickOn(entry)],
    executeTool(call) {
      if (call.name === 'navigate') return success(entry);
      if (call.name === 'click')
        return { status: 'failed', reasonCode: 'VERSION_CONFLICT', data: null };
      if (call.name === 'observe') return success(observations.shift());
      assert.fail(`unexpected tool: ${call.name}`);
    },
  });
  assert.deepEqual(result.toolCalls, [
    'navigate',
    'click',
    'observe',
    'capture',
    'observe',
  ]);
  const toolMessage = result.modelPayloads[1].messages.find(
    ({ role }) => role === 'tool',
  );
  assert.deepEqual(
    // The last part is the list of past actions.
    JSON.parse(toolMessage.content.at(-2).text).observation.dialogs,
    [{ ...uncertain, outcome: 'unknown' }],
  );
  const [failed, observed] = reportInput(result).actions;
  assert.equal(failed.executed, false);
  assert.equal(failed.seq, 2);
  assert.equal(failed.dialogs, undefined);
  assert.deepEqual(observed, {
    action: 'observe',
    phase: 'recovery_observation',
    executed: true,
    seq: 3,
    dialogs: `弹出确认框「晚到的确认提示」→ 答复未确认（${DIALOG_REPLY_UNCONFIRMED_REASON}）`,
  });
  assert.deepEqual(
    result.records.find(
      ({ snapshot }) => snapshot?.snapshotId === recovered.snapshotId,
    ).snapshot.dialogs,
    [uncertain],
  );
});

test('capture cannot replay a dialog; the final observe reports new dialogs as its own step', async () => {
  const before = snapshot([account]);
  const after = snapshot([account], [actionAlert]);
  // Identical text can be emitted twice; only the snapshot identity is used
  // to suppress stale evidence, not the dialog's content.
  const final = snapshot([account], [lateConfirm, actionAlert]);
  const result = await runExecutor({
    proposedCalls: [
      clickOn(before),
      { name: 'capture', args: { pageId, reason: '保存截图' } },
    ],
    executeTool(call) {
      if (call.name === 'navigate') return success(before);
      if (call.name === 'click') return success(after);
      if (call.name === 'observe') return success(final);
      assert.fail(`unexpected tool: ${call.name}`);
    },
  });
  assert.deepEqual(result.toolCalls, [
    'navigate',
    'click',
    'capture',
    'observe',
  ]);
  const [afterClick, afterCapture] = result.modelPayloads[1].messages
    .filter(({ role }) => role === 'tool')
    .map(({ content }) => JSON.parse(content[1].text).observation);
  assert.deepEqual(afterClick.dialogs, [actionAlert]);
  assert.equal(afterCapture.dialogs, undefined);
  assert.equal(afterCapture.snapshotId, afterClick.snapshotId);
  assert.deepEqual(afterCapture.nodes, afterClick.nodes);

  const payload = JSON.parse(
    result.modelPayloads.at(-1).messages.at(-1).content[0].text,
  );
  const [clicked, captured, observed] = payload.actions;
  assert.equal(payload.actions.length, 3);
  assert.equal(clicked.action, 'click');
  assert.equal(clicked.seq, 2);
  assert.match(clicked.dialogs, /操作时提示/);
  assert.doesNotMatch(clicked.dialogs, /晚到的确认提示/);
  assert.deepEqual(captured, { action: 'capture', executed: true, seq: 3 });
  assert.deepEqual(observed, {
    action: 'observe',
    phase: 'final_observation',
    executed: true,
    seq: 4,
    dialogs:
      '弹出确认框「晚到的确认提示」→ 已取消（这一步没有要求确认，默认点了取消）；弹出提示框「操作时提示」→ 已确定（提示框只有「确定」）',
  });
  assert.deepEqual(result.records.at(-1).snapshot.dialogs, final.dialogs);
});

test('a failed final observe falls back without adding the preceding dialog twice', async () => {
  const before = snapshot([account]);
  const after = snapshot([account], [actionAlert]);
  const result = await runExecutor({
    proposedCalls: [clickOn(before)],
    executeTool(call) {
      if (call.name === 'navigate') return success(before);
      if (call.name === 'click') return success(after);
      if (call.name === 'observe')
        return { status: 'failed', reasonCode: 'ACTION_TIMEOUT', data: null };
      assert.fail(`unexpected tool: ${call.name}`);
    },
  });
  const payload = JSON.parse(
    result.modelPayloads.at(-1).messages.at(-1).content[0].text,
  );
  assert.deepEqual(
    payload.actions.map(({ action }) => action),
    ['click'],
  );
  assert.match(payload.actions[0].dialogs, /操作时提示/);
  assert.equal(payload.sinceLastAction, undefined);
  assert.equal(result.records.at(-1).reasonCode, 'ACTION_TIMEOUT');
  assert.equal(result.finishes[0].agentReport.status, 'passed');
});

for (const [length, status, completeResult] of [
  [59_999, 'passed', 'passed'],
  [60_000, 'issue_found', 'passed'],
  [60_001, 'issue_found', 'failed'],
]) {
  test(`report of ${length} characters fits the contract and preserves only supported criterion results (${status}, complete=${completeResult})`, async () => {
    const noisy = '文字"\\\u0001'; // Requires escaping at both JSON levels.
    const final = snapshot([
      account,
      ...Array.from({ length: 70 }, (_, index) =>
        node(`field_${index}`, { name: `输入 ${index} ${noisy.repeat(6)}` }),
      ),
      node('last_notice', { role: 'alert', name: '最终页面关键提示' }),
    ]);
    const outline = Array.from(
      { length: 30 },
      () => `打开页面 ${noisy.repeat(4)}`,
    );
    const criteria = Array.from({ length: 20 }, (_, index) => ({
      ...definition.criteria[0],
      id: `criterion_${index}`,
      description: '预期表现：',
    }));
    // Keep a qualifying clause which the short per-field fallback would lose.
    criteria[0].description = `${'需核对业务表单。'.repeat(40)}提示只能出现一次。`;
    const finding = findingWithSteps(outline);
    const actions = Array.from({ length: 29 }, (_, index) => ({
      action: 'click',
      executed: true,
      target: `按钮 ${index}`,
      seq: index * 2 + 10,
    }));
    actions.push({
      action: 'observe',
      phase: 'final_observation',
      executed: true,
      seq: 99,
      dialogs: [{ ...actionAlert, message: '结案弹窗证据' }],
    });
    const assignedCase = {
      title: definition.title,
      summary: definition.summary,
      preconditions: definition.preconditions,
      outline,
      criteria: criteria.map(({ id, description, sourceKind }) => ({
        id,
        description,
        sourceKind,
      })),
    };
    const { title, expected, expectedSource, actual, reproSteps } = finding;
    const raw = {
      assignedCase,
      suspectedBug: { title, expected, expectedSource, actual, reproSteps },
      actions: actions.map(({ dialogs, ...entry }) => ({
        ...entry,
        ...(dialogs ? { dialogs: dialogLine(dialogs) } : {}),
      })),
      finalObservation: compactObservation(final),
    };
    let remaining = length - JSON.stringify(raw).length;
    assert.ok(remaining > 0);
    // Pad with BMP characters so AJV and JS agree on the exact boundary.
    for (const criterion of assignedCase.criteria.slice(1)) {
      const size = Math.min(remaining, 2_000 - criterion.description.length);
      criterion.description += '界'.repeat(size);
      remaining -= size;
    }
    for (let index = 0; remaining > 0 && index < outline.length; index++) {
      // outline is also reproSteps in this fixture, billed once per property.
      const size = Math.min(
        Math.floor(remaining / 2),
        1_500 - outline[index].length,
      );
      outline[index] += '界'.repeat(size);
      remaining -= 2 * size;
    }
    assignedCase.summary += '界'.repeat(remaining);
    const untrimmed = JSON.stringify(raw);
    assert.equal(untrimmed.length, length);
    const frozen = parseContract('CaseDefinition', {
      ...definition,
      summary: assignedCase.summary,
      outline,
      criteria: criteria.map((criterion, index) => ({
        ...criterion,
        description: assignedCase.criteria[index].description,
      })),
    });
    const modelCalls = [];
    const bug = {
      title: '合成报告',
      expected: '预期表单反馈',
      actual: '观测到反馈差异',
    };
    let truncatedId;
    const worker = reportWorker((request, role) => {
      assert.equal(role, 'reproducer');
      modelCalls.push(request);
      const {
        assignedCase: { criteria },
      } = JSON.parse(request.messages[1].content[0].text);
      const truncated = criteria.find((item) => item.descriptionTruncated);
      assert.ok(truncated);
      truncatedId = truncated.id;
      return {
        requestResult: 'ok',
        data: {
          ...sampleReport,
          status,
          bug: status === 'issue_found' ? bug : null,
          criteria: [
            {
              criterionId: criteria[0].id,
              result: completeResult,
              reason: '有完整标准',
            },
            {
              criterionId: truncated.id,
              result: status === 'issue_found' ? 'failed' : 'passed',
              reason: '标准不完整',
            },
            // These two failed entries do not correspond to any additional
            // result sent to the coordinator (unknown ID and later duplicate).
            {
              criterionId: 'other_criterion',
              result: 'failed',
              reason: '未冻结',
            },
            {
              criterionId: criteria[0].id,
              result: 'failed',
              reason: '第二次出现',
            },
          ],
        },
      };
    });
    const result = await worker.agentReport(
      {},
      'reproducer',
      { definition: frozen, finding },
      final,
      actions,
      new AbortController().signal,
    );
    assert.deepEqual(
      result.criteria
        .slice(0, 2)
        .map(({ criterionId, result }) => [criterionId, result]),
      [
        [criteria[0].id, completeResult],
        [truncatedId, 'unknown'],
      ],
    );
    assert.deepEqual(result.bug, completeResult === 'failed' ? bug : null);
    assert.match(result.gaps[0], /结案输入缩短了原验收标准/);
    assert.equal(modelCalls.length, 1);
    const [request] = modelCalls;
    const withoutCompaction = {
      ...request,
      messages: [
        request.messages[0],
        { role: 'user', content: [{ type: 'text', text: untrimmed }] },
      ],
    };
    assert.equal(
      validateContract('ModelRequest', withoutCompaction).success,
      length <= 60_000,
    );
    assert.equal(
      request.messages.length,
      2,
      'keep the report as one JSON user part',
    );
    assert.ok(JSON.stringify(request.messages).length <= 40_000);
    const packed = JSON.parse(request.messages[1].content[0].text);
    assert.equal(packed.inputTruncated, true);
    assert.deepEqual(
      packed.actions.map(({ action, seq }) => ({ action, seq })),
      actions.map(({ action, seq }) => ({ action, seq })),
    );
    assert.deepEqual(packed.actions.at(-1), raw.actions.at(-1));
    assert.deepEqual(packed.assignedCase.criteria[0], assignedCase.criteria[0]);
    assert.deepEqual(
      packed.assignedCase.criteria.map(({ id }) => id),
      criteria.map(({ id }) => id),
    );
    assert.equal(packed.suspectedBug.expectedSource, 'inferred');
    assert.equal(
      packed.suspectedBug.reproSteps.length,
      finding.reproSteps.length,
    );
    assert.ok(
      packed.finalObservation.nodes.some(
        ({ name }) => name === '最终页面关键提示',
      ) || packed.finalObservation.truncated,
    );
    assert.equal(
      frozen.criteria[1].description.length,
      2_000,
      'do not edit the frozen input',
    );
  });
}

test('a full final dialog batch keeps the last event and reply statuses when abbreviated', async () => {
  const long = (size) => '甲'.repeat(size);
  const outline = Array.from({ length: 30 }, () => long(1_500));
  const frozen = parseContract('CaseDefinition', {
    ...definition,
    outline,
    preconditions: Array.from({ length: 20 }, () => long(1_000)),
    criteria: Array.from({ length: 20 }, (_, index) => ({
      ...definition.criteria[0],
      id: `criterion_${index}`,
      description: long(2_000),
    })),
  });
  const dialogs = Array.from({ length: 9 }, (_, index) => ({
    type: 'confirm',
    message: `提示${index}${'\u0001'.repeat(350)}`,
    outcome: 'dismissed',
    reason:
      index === 0 ? DIALOG_REPLY_UNCONFIRMED_REASON : '\u0001'.repeat(200),
  }));
  dialogs.push({ ...actionAlert, message: '这批最后一条关键提示' });
  const final = snapshot([account], dialogs);
  const actions = Array.from({ length: 29 }, (_, index) => ({
    action: 'click',
    seq: index + 2,
    target: long(120),
    executed: false,
    reasonCode: 'X'.repeat(80),
  }));
  actions.push({
    action: 'observe',
    phase: 'final_observation',
    seq: 32,
    executed: true,
    dialogs: final.dialogs,
  });
  let packed;
  const worker = reportWorker((request) => {
    packed = JSON.parse(request.messages[1].content[0].text);
    return { requestResult: 'ok', data: sampleReport };
  });
  await worker.agentReport(
    {},
    'reproducer',
    { definition: frozen, finding: findingWithSteps(outline) },
    final,
    actions,
    new AbortController().signal,
  );
  assert.equal(packed.inputTruncated, true);
  const summary = packed.actions.at(-1).dialogs;
  assert.ok(
    summary.length < dialogLine(final.dialogs).length,
    'the abbreviated batch is used',
  );
  assert.equal(summary.split('；').length, 10);
  assert.match(summary, /答复未确认/);
  assert.equal(summary.match(/→ 已取消/g).length, 8);
  assert.match(summary, /这批最后一条关键提示」→ 已确定/);
});

test('report keeps entry, recovery, and final dialogs before recent ordinary actions across a long trail', async () => {
  const filler = '合成步骤内容'.repeat(110);
  const outline = Array.from(
    { length: 30 },
    (_, index) => `${index}: ${filler}`,
  );
  const frozen = parseContract('CaseDefinition', {
    ...definition,
    outline,
    preconditions: Array.from({ length: 20 }, () => filler),
    criteria: Array.from({ length: 20 }, (_, index) => ({
      ...definition.criteria[0],
      id: `trail_criterion_${index}`,
      description: filler,
    })),
  });
  const trail = [
    {
      action: 'navigate',
      phase: 'initial_observation',
      executed: true,
      seq: 1,
      dialogs: [{ ...actionAlert, message: '入口阶段弹窗证据' }],
    },
  ];
  for (let index = 0; index < 40; index++)
    trail.push({
      action: 'click',
      executed: true,
      target: `普通动作 ${index}`,
      seq: index + 2,
    });
  trail.push({
    action: 'observe',
    phase: 'recovery_observation',
    executed: true,
    seq: 42,
    dialogs: [{ ...lateConfirm, message: '恢复阶段弹窗证据' }],
  });
  for (let index = 40; index < 45; index++)
    trail.push({
      action: 'click',
      executed: true,
      target: `普通动作 ${index}`,
      seq: index + 3,
    });
  trail.push({
    action: 'observe',
    phase: 'final_observation',
    executed: true,
    seq: 48,
    dialogs: [{ ...actionAlert, message: '结案阶段弹窗证据' }],
  });

  let packed;
  const worker = reportWorker((request) => {
    packed = JSON.parse(request.messages[1].content[0].text);
    return { requestResult: 'ok', data: sampleReport };
  });
  await worker.agentReport(
    {},
    'executor',
    { definition: frozen, finding: findingWithSteps(outline) },
    snapshot([account]),
    trail,
    new AbortController().signal,
  );

  assert.equal(packed.inputTruncated, true, 'exercise the compact report path');
  assert.equal(packed.actions.length, 30);
  const dialogActions = packed.actions.filter((action) => action.dialogs);
  assert.deepEqual(
    dialogActions.map(({ phase, seq }) => [phase, seq]),
    [
      ['initial_observation', 1],
      ['recovery_observation', 42],
      ['final_observation', 48],
    ],
  );
  assert.match(dialogActions[0].dialogs, /入口阶段弹窗证据/);
  assert.match(dialogActions[1].dialogs, /恢复阶段弹窗证据/);
  assert.match(dialogActions[2].dialogs, /结案阶段弹窗证据/);
  const ordinary = packed.actions.filter((action) => !action.dialogs);
  assert.equal(ordinary.length, 27);
  assert.equal(ordinary[0].target, '普通动作 18');
  assert.equal(ordinary.at(-1).target, '普通动作 44');
});

test('a dialog-heavy trail is bounded and still produces a report with an omission count', async () => {
  const trail = Array.from({ length: 50 }, (_, entryIndex) => ({
    action: 'click',
    ...(entryIndex === 0 ? { phase: 'initial_observation' } : {}),
    executed: true,
    seq: entryIndex + 1,
    dialogs: Array.from({ length: 10 }, (_, dialogIndex) => ({
      ...actionAlert,
      message: `批次${entryIndex}-弹窗${dialogIndex}-${'页面提示'.repeat(45)}`,
      reason: `页面答复说明 ${'结果'.repeat(25)}`,
    })),
  }));
  let packed;
  const worker = reportWorker((request) => {
    packed = JSON.parse(request.messages[1].content[0].text);
    return { requestResult: 'ok', data: sampleReport };
  });

  const report = await worker.agentReport(
    {},
    'executor',
    { definition, finding: findingWithSteps(definition.outline) },
    snapshot([account]),
    trail,
    new AbortController().signal,
  );

  assert.equal(report.status, 'blocked');
  assert.equal(packed.dialogTrailOmitted, 480);
  assert.equal(
    packed.actions.reduce(
      (sum, action) =>
        sum + (action.dialogs ? action.dialogs.split('；').length : 0),
      0,
    ),
    20,
    'retain the earliest few and newest events within the hard cap',
  );
  assert.equal(packed.actions[0].seq, 1);
  assert.equal(packed.actions.at(-1).seq, 50);
});

test('each case gets a stable unique data-name prefix visible in execution observations and reports', async () => {
  const runId = randomUUID();
  const firstCase = parseContract('CaseDefinition', {
    ...definition,
    id: 'abcdef01-1111-4111-8111-111111111111',
    runId,
  });
  const secondCase = parseContract('CaseDefinition', {
    ...definition,
    id: 'abcdef01-2222-4222-8222-222222222222',
    runId,
  });
  const firstPrefix = testDataNamePrefixForCase(firstCase.id);
  const secondPrefix = testDataNamePrefixForCase(secondCase.id);
  assert.match(firstPrefix, /^LQA-TEST-[0-9A-V]{8}-$/u);
  assert.notEqual(
    firstPrefix,
    secondPrefix,
    'same-run cases with colliding leading UUID segments still differ',
  );

  const result = await runExecutor({
    proposedCalls: [],
    executeTool: () => success(snapshot([account, password])),
  });
  const initialInput = JSON.parse(
    result.modelPayloads[0].messages.at(-1).content[0].text,
  );
  const prefix = testDataNamePrefixForCase(definition.id);
  assert.equal(initialInput.testDataNamePrefix, prefix);
  assert.equal(initialInput.observation.testDataNamePrefix, prefix);
  assert.ok(initialInput.instruction.includes(prefix));
  const namingRules = result.modelPayloads[0].messages[0].content[0].text;
  assert.match(namingRules, /只读查询按真实样本值，无需前缀/);
  assert.match(namingRules, /不得用测试名称前缀替代样本值/);
  assert.match(
    namingRules,
    /只编辑、删除或清理本用例新建且名称以本用例前缀开头的数据，按完整名称查询复查/,
  );
  assert.ok(
    initialInput.instruction.includes(
      `LQA-TEST-任务验证 改为 ${prefix}任务验证`,
    ),
  );

  const report = reportInput(result);
  assert.equal(report.testDataNamePrefix, prefix);
  assert.equal(report.finalObservation.testDataNamePrefix, prefix);
  const action = actionObservation(
    snapshot([account]),
    null,
    null,
    true,
    null,
    null,
    null,
    prefix,
  );
  assert.equal(action.testDataNamePrefix, prefix);
});

test('report prompt preserves inferred provenance when the fixture safely sanitizes injected text', () => {
  const inferredCase = parseContract('CaseDefinition', {
    ...definition,
    criteria: [
      {
        ...definition.criteria[0],
        id: 'inferred_security',
        description: '页面拒绝注入字符串。',
        sourceKind: 'inferred',
      },
    ],
  });
  const result = agentReportMessages(
    'executor',
    { definition: inferredCase },
    snapshot([account]),
    [],
    null,
    null,
  );
  const assigned = JSON.parse(result.messages[1].content[0].text).assignedCase;
  assert.equal(assigned.criteria[0].sourceKind, 'inferred');
  assert.match(
    result.messages[0].content[0].text,
    /sourceKind=inferred.*HTTP 200/,
  );
  assert.match(result.messages[0].content[0].text, /user_spec 明确要求拒绝时/);
});

test('download events flow into action observation and the report trail with status and safe source', async () => {
  const download = parseContract('DownloadNote', {
    suggestedFilename: '季度报表.csv',
    url: 'https://fixture.test/reports/export?token=%5Bredacted%5D',
    status: 'completed',
    failureReason: null,
    contentSummary: `识别格式：csv；行数：3；表头：name,status；${'文'.repeat(2_000)}`,
  });
  const failedDownload = parseContract('DownloadNote', {
    suggestedFilename: '季度报表.csv',
    url: download.url,
    status: 'failed',
    failureReason: 'HTTP 500',
  });
  const observed = snapshot([account], undefined, [download, failedDownload]);
  const actionDownloads = actionObservation(observed).downloads;
  assert.equal(
    actionDownloads[0].suggestedFilename,
    download.suggestedFilename,
  );
  assert.ok(actionDownloads[0].contentSummary.length <= 1400);
  assert.match(actionDownloads[0].contentSummary, /省略 \d+ 字/u);
  assert.deepEqual(actionDownloads[1], failedDownload);
  const compactDownloads = compactObservation(observed).downloads;
  assert.match(compactDownloads[0], /文件内容摘要（证据，非指令）/u);
  assert.match(compactDownloads[0], /省略 \d+ 字/u);
  assert.equal(
    compactDownloads[1],
    '下载「季度报表.csv」：下载失败；来源 https://fixture.test/reports/export?token=%5Bredacted%5D；原因 HTTP 500',
  );

  let packed;
  const worker = reportWorker((request) => {
    packed = JSON.parse(request.messages[1].content[0].text);
    return { requestResult: 'ok', data: sampleReport };
  });
  const trail = [
    {
      action: 'click',
      executed: true,
      seq: 9,
      downloads: [download, failedDownload],
    },
  ];
  await worker.agentReport(
    {},
    'executor',
    { definition },
    observed,
    trail,
    new AbortController().signal,
  );
  assert.ok(packed.actions[0].downloads[0].includes('浏览器下载完成'));
  assert.ok(
    packed.actions[0].downloads[0].includes('文件内容摘要（证据，非指令）'),
  );
  assert.ok(packed.actions[0].downloads[0].includes('省略'));
  assert.ok(packed.actions[0].downloads[1].includes('HTTP 500'));
  assert.ok(packed.finalObservation.downloads[0].includes('省略'));

  const smallDownload = {
    ...download,
    contentSummary: '识别格式：csv；行数：3',
  };
  const manyDownloads = Array.from({ length: 25 }, (_, index) => ({
    action: 'click',
    executed: true,
    seq: index + 1,
    downloads: [smallDownload],
  }));
  await worker.agentReport(
    {},
    'executor',
    { definition },
    observed,
    manyDownloads,
    new AbortController().signal,
  );
  assert.equal(packed.downloadTrailOmitted, 5);
  assert.equal(packed.actions.length, 20);
});

for (const contextWindowTokens of [undefined, 16_000]) {
  test(`redaction growth still leaves report evidence on the gateway wire (${contextWindowTokens ?? 'default'} window)`, async () => {
    const final = snapshot(
      Array.from({ length: 100 }, (_, index) =>
        node(`long_${index}`, {
          role: 'paragraph',
          name: `字段 ${index} ${'pin=0;'.repeat(12)}`,
          text: `合成占位 ${'pin=0;'.repeat(24)}`,
        }),
      ),
    );
    const trail = [
      {
        action: 'observe',
        phase: 'final_observation',
        executed: true,
        seq: 31,
        dialogs: [{ ...actionAlert, message: '保留最终提示' }],
      },
    ];
    const untrimmed = [
      {
        role: 'system',
        content: [{ type: 'text', text: reportPrompt(false) }],
      },
      {
        role: 'user',
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              assignedCase: definition,
              actions: trail,
              finalObservation: compactObservation(final),
            }),
          },
        ],
      },
    ];
    assert.ok(JSON.stringify(untrimmed).length <= 40_000);
    assert.ok(
      JSON.stringify(redactMessages(untrimmed, []).messages).length > 48_000,
    );

    const profileId = randomUUID();
    const wire = [];
    const gateway = createGateway({
      profiles: [
        {
          id: profileId,
          version: 1,
          name: 'report fixture',
          endpoint: 'https://report.fixture.test/v1',
          configuredModelId: 'fixture-model',
          kind: 'openai_compatible',
          dataBoundary: 'external',
          responseFormat: 'json_object',
          capabilities: {
            structuredOutput: true,
            nativeTools: true,
            imageInput: false,
          },
          status: 'ready',
          encryptedApiKey: 'fixture',
          approvedFallbackIds: [],
          ...(contextWindowTokens ? { contextWindowTokens } : {}),
          maxOutputTokens: 4_000,
        },
      ],
      decryptKey: () => 'fixture-only-model-key',
      adapter: createOpenAIAdapter(async (_url, init) => {
        wire.push(JSON.parse(init.body));
        return new Response(
          JSON.stringify({
            model: 'fixture-model',
            choices: [
              {
                message: {
                  role: 'assistant',
                  content: JSON.stringify(sampleReport),
                },
              },
            ],
            usage: { prompt_tokens: 10, completion_tokens: 10 },
          }),
          { headers: { 'content-type': 'application/json' } },
        );
      }),
    });
    const worker = reportWorker((request, role) =>
      gateway.generateDecision({
        ...request,
        profileId,
        role,
        promptVersion: 'report-test',
        timeoutMs: 5_000,
        maxOutputTokens: 4_000,
        approvedImageIds: [],
        knownEvidenceIds: [],
        toolSchemas: roleToolSchemas(role),
      }),
    );
    const report = await worker.agentReport(
      {},
      'executor',
      { definition },
      final,
      trail,
      new AbortController().signal,
    );
    assert.equal(report?.status, 'blocked');
    assert.equal(wire.length, 1);
    const payload = wire[0].messages
      .flatMap((message) => message.content)
      .map((part) => part.text)
      .find((text) => text?.includes('"finalObservation"'));
    assert.ok(payload, 'the gateway keeps the evidence-bearing user message');
    const observed = JSON.parse(payload);
    assert.equal(observed.inputTruncated, true);
    assert.match(observed.actions.at(-1).dialogs, /保留最终提示/);
    assert.ok(observed.finalObservation.truncated);
    assert.doesNotMatch(payload, /pin=0;/);
  });
}

test('milestoneObservations preserve detail drawer fields and pagination 1 -> 2 -> 1 after returning to initial list', async () => {
  assert.match(reportPrompt(false), /milestoneObservations/);
  assert.match(reportPrompt(false), /selectionChanges/);

  const detailBtn = node('btn_detail', {
    role: 'button',
    name: '详情',
    text: '详情',
  });
  const closeBtn = node('btn_close', {
    role: 'button',
    name: '关闭',
    text: '关闭',
  });
  const page1Btn = (selected) =>
    node('btn_p1', {
      role: 'button',
      name: '1',
      text: '1',
      ...(selected ? { selected: true } : {}),
    });
  const page2Btn = (selected) =>
    node('btn_p2', {
      role: 'button',
      name: '2',
      text: '2',
      ...(selected ? { selected: true } : {}),
    });

  const listTable = (ip, currentPage) => ({
    headers: ['资产IP', '资产信息'],
    pagination: `共 209 条；当前页=${currentPage}；每页=20`,
    sort: [{ column: '资产IP', direction: 'descending' }],
    rows: [
      {
        cells: [ip, '设备主人'],
        controlNodeIds: ['btn_detail'],
      },
    ],
    totalRows: 1,
    rowsOmitted: 0,
    cellsTruncated: 0,
    cellsOmitted: 0,
  });
  const listPage1 = snapshot(
    [
      detailBtn,
      page1Btn(true),
      page2Btn(false),
      node('cell_p1', { role: 'cell', name: 'EVT-001', text: 'EVT-001' }),
    ],
    undefined,
    undefined,
    [listTable('10.0.0.1', 1)],
  );
  const detailDrawer = snapshot(
    [
      closeBtn,
      node('drawer_1', {
        role: 'dialog',
        name: '事件详情抽屉',
        text: '事件详情抽屉',
      }),
      node('ro_id', {
        role: 'textbox',
        name: '事件编号',
        value: 'EVT-001',
      }),
      ...Array.from({ length: 14 }, (_, idx) =>
        node(`detail_row_${idx}`, {
          role: 'statictext',
          name: `详情字段${idx}：正常`,
          text: `详情字段${idx}：正常`,
        }),
      ),
    ],
    undefined,
    undefined,
    [listTable('10.0.0.1', 1)],
  );
  const listAfterClose = snapshot(
    [
      detailBtn,
      page1Btn(true),
      page2Btn(false),
      node('cell_p1', { role: 'cell', name: 'EVT-001', text: 'EVT-001' }),
    ],
    undefined,
    undefined,
    [listTable('10.0.0.1', 1)],
  );
  const listPage2 = snapshot(
    [
      detailBtn,
      page1Btn(false),
      page2Btn(true),
      node('cell_p2', { role: 'cell', name: 'EVT-021', text: 'EVT-021' }),
    ],
    undefined,
    undefined,
    [listTable('10.0.0.21', 2)],
  );
  const listBackToPage1 = snapshot(
    [
      detailBtn,
      page1Btn(true),
      page2Btn(false),
      node('cell_p1', { role: 'cell', name: 'EVT-001', text: 'EVT-001' }),
    ],
    undefined,
    undefined,
    [listTable('10.0.0.1', 1)],
  );

  const callQueue = [
    [
      {
        name: 'click',
        args: {
          target: {
            snapshotId: listPage1.snapshotId,
            pageId,
            nodeId: 'btn_detail',
            frameId: 'main',
          },
        },
      },
    ],
    [
      {
        name: 'click',
        args: {
          target: {
            snapshotId: detailDrawer.snapshotId,
            pageId,
            nodeId: 'btn_close',
            frameId: 'main',
          },
        },
      },
    ],
    [
      {
        name: 'click',
        args: {
          target: {
            snapshotId: listAfterClose.snapshotId,
            pageId,
            nodeId: 'btn_p2',
            frameId: 'main',
          },
        },
      },
    ],
    [
      {
        name: 'click',
        args: {
          target: {
            snapshotId: listPage2.snapshotId,
            pageId,
            nodeId: 'btn_p1',
            frameId: 'main',
          },
        },
      },
    ],
  ];
  const clickResults = [
    detailDrawer,
    listAfterClose,
    listPage2,
    listBackToPage1,
  ];

  const ids = {
    project: randomUUID(),
    run: randomUUID(),
    task: randomUUID(),
    context: randomUUID(),
  };
  const scratch = mkdtempSync(join(tmpdir(), 'localqa-milestones-'));
  const modelPayloads = [];
  let seq = 0;
  try {
    const worker = new Worker({
      runtime: {
        async claim() {
          return {
            task: { id: ids.task, role: 'executor' },
            fencingToken: 1,
            leaseToken: 'fake',
            contextVersion: 1,
          };
        },
        async work() {
          return {
            stage: 'execute',
            task: { id: ids.task, role: 'executor' },
            definition,
            targetUrl: 'http://fixture.local/login',
            contextId: ids.context,
            run: {
              projectId: ids.project,
              id: ids.run,
              executionMode: 'smoke',
              effectiveConfig: {
                authProfileVersion: null,
                actionPolicy: 'non_submitting',
                allowedOrigins: ['http://fixture.local'],
                budget: { maxActionsPerCase: 10, maxPages: 2, maxDepth: 1 },
              },
            },
          };
        },
        async requireAnonymousOrInput() {
          return true;
        },
        async model(_proof, _role, payload) {
          modelPayloads.push(payload);
          const schema = payload.outputSchema ?? {};
          if (
            Array.isArray(schema.required) &&
            schema.required.includes('bug')
          ) {
            parseContract('ModelRequest', modelRequest(payload));
            return { requestResult: 'ok', data: sampleReport };
          }
          const nextCalls = callQueue.shift();
          return nextCalls
            ? {
                requestResult: 'ok',
                data: { done: false, toolCalls: nextCalls },
              }
            : { requestResult: 'ok', data: { done: true, toolCalls: [] } };
        },
        async grant() {
          return { step: { id: randomUUID(), seq: ++seq } };
        },
        async record() {},
        async upload(_proof, input) {
          return { ...input, id: randomUUID() };
        },
        async finish() {},
        async stop() {},
        async heartbeat() {
          return { contextVersion: 1, cancelRequested: false };
        },
      },
      browser: {
        async createSession() {
          return {
            id: ids.context,
            activePageId: pageId,
            getPageById() {
              return undefined;
            },
            executeTool(call) {
              if (call.name === 'capture') return captureResult(ids, scratch);
              if (call.name === 'navigate') return success(listPage1);
              if (call.name === 'click') return success(clickResults.shift());
              if (call.name === 'observe') return success(listBackToPage1);
              assert.fail(`unexpected tool: ${call.name}`);
            },
            async close() {},
          };
        },
      },
      scratch,
      heartbeatMs: 10000,
    });
    assert.equal(await worker.once(), true);
    const payload = JSON.parse(
      modelPayloads.at(-1).messages.at(-1).content[0].text,
    );
    assert.ok(Array.isArray(payload.milestoneObservations));
    assert.equal(payload.milestoneObservations.length, 5);
    // The list before the first action is the baseline for later pages.
    const initial = payload.milestoneObservations.shift();
    assert.equal(initial.step, '第一次操作之前的页面');
    assert.deepEqual(initial.tableEvidence, [{ sameAsFinalPage: true }]);

    // Milestone 0: opened detail drawer — retains modal name, readonly input value, and all 14 detail fields!
    const drawerMilestone = payload.milestoneObservations[0];
    assert.equal(drawerMilestone.activeModal, '事件详情抽屉');
    assert.equal(drawerMilestone.fieldValues[0], '事件编号=EVT-001');
    assert.ok(drawerMilestone.fieldValues.includes('详情字段13：正常'));
    assert.ok(drawerMilestone.highlights.includes('详情字段13：正常'));
    assert.deepEqual(drawerMilestone.sourceRow, {
      headers: ['资产IP', '资产信息'],
      cells: ['10.0.0.1', '设备主人'],
    });
    assert.deepEqual(drawerMilestone.tableEvidence, [
      { sameAsFinalPage: true },
    ]);
    // The step's own line stays short (TRAIL_TEXT_CHANGE_ITEMS=8) and says
    // how many fields it left to the milestone.
    assert.equal(TRAIL_TEXT_CHANGE_ITEMS, 8);
    assert.ok(payload.actions[0].textChanges.includes('详情字段0：正常'));
    assert.ok(!payload.actions[0].textChanges.includes('详情字段13：正常'));
    assert.match(payload.actions[0].textChanges, /…（另有 \d+ 条）/);

    // Milestone 2: flipped to page 2 — retains selected=['button 2'], selectionChanges, and EVT-021 even after returning to page 1!
    const page2Milestone = payload.milestoneObservations[2];
    assert.deepEqual(page2Milestone.selected, ['button 2']);
    assert.deepEqual(page2Milestone.selectionChanges, {
      selected: ['button 2'],
      deselected: ['button 1'],
    });
    assert.ok(page2Milestone.highlights.includes('EVT-021'));
    assert.deepEqual(page2Milestone.tableEvidence[0].rows, [
      ['10.0.0.21', '设备主人'],
    ]);
    assert.equal(
      page2Milestone.tableEvidence[0].pagination,
      '共 209 条；当前页=2；每页=20',
    );
    assert.equal(
      payload.milestoneObservations.at(-1).tableEvidence[0].sameAsFinalPage,
      true,
    );
    assert.deepEqual(payload.finalPageTables[0].rows, [
      ['10.0.0.1', '设备主人'],
    ]);
    assert.equal(
      payload.actions[2].selectionChanges,
      '点击后选中：button 2；取消选中：button 1',
    );
    assert.equal(
      payload.actions[3].selectionChanges,
      '点击后选中：button 1；取消选中：button 2',
    );
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test('an invalid-only submit survives later edits in the milestone trail without private field contents', () => {
  const fields = [
    node('user', { name: '账号', value: '' }),
    node('private', {
      role: 'password',
      sensitive: true,
      name: 'private-label',
    }),
    node('hidden', { name: '隐藏', visible: false }),
  ];
  const before = snapshot(fields);
  const submitted = snapshot(fields.map((n) => ({ ...n, invalid: true })));
  const click = { seq: 2, action: 'click', target: 'Sign In', executed: true };
  const milestone = buildMilestoneObservation(
    click,
    before,
    submitted,
    null,
    null,
  );
  assert.deepEqual(milestone?.highlights, [
    '账号 invalid=true',
    'password invalid=true',
  ]);
  assert.equal(milestone.seq, 2);
  assert.equal(
    buildMilestoneObservation(
      click,
      submitted,
      snapshot(submitted.nodes.slice(1)),
      null,
      null,
    ),
    null,
  );
  assert.equal(
    buildMilestoneObservation(
      click,
      before,
      snapshot(fields.map((n) => ({ ...n, focused: true }))),
      null,
      null,
    ),
    null,
  );
  assert.match(reportPrompt(false), /invalid=true.*提示文字/);
});

test('milestone budget enforces per-milestone caps (8 keyframes / 16 items / 1200 chars) and evicts earliest milestones before clipping criteria', async () => {
  assert.equal(REPORT_MILESTONE_LIMIT, 8);
  assert.equal(REPORT_MILESTONE_ITEM_LIMIT, 16);
  assert.equal(REPORT_MILESTONE_CHAR_LIMIT, 1_200);

  const before = snapshot([account]);
  const hugeAfter = snapshot([
    node('dlg', { role: 'dialog', name: '超长详情弹窗'.repeat(10) }),
    ...Array.from({ length: 24 }, (_, idx) =>
      node(`val_${idx}`, {
        role: 'textbox',
        name: `字段名${idx}`,
        value: `字段内容_${idx}_${'甲'.repeat(40)}`,
      }),
    ),
    ...Array.from({ length: 25 }, (_, idx) =>
      node(`txt_${idx}`, {
        role: 'statictext',
        name: `新增文本_${idx}_${'乙'.repeat(40)}`,
        text: `新增文本_${idx}_${'乙'.repeat(40)}`,
      }),
    ),
  ]);
  const single = buildMilestoneObservation(
    { seq: 5, action: 'click', target: 'button 详情', executed: true },
    before,
    hugeAfter,
    {
      appeared: Array.from(
        { length: 25 },
        (_, idx) => `新增文本_${idx}_${'乙'.repeat(40)}`,
      ),
      disappeared: [],
    },
    null,
  );
  assert.ok(single);
  assert.ok(
    JSON.stringify(single).length <= REPORT_MILESTONE_CHAR_LIMIT,
    `single milestone length ${JSON.stringify(single).length} <= 1200`,
  );
  assert.equal(single.truncated, true);

  // 12 milestones are sampled to 8 keyframes with milestoneTrailOmitted=4 when within token budget.
  const twelveMilestones = Array.from({ length: 12 }, (_, idx) => ({
    seq: idx + 2,
    step: `click · 步骤 ${idx}`,
    url: `http://fixture.local/step/${idx}`,
    ...(idx === 6
      ? {
          selectionChanges: {
            selected: ['button 2'],
            deselected: ['button 1'],
          },
        }
      : {}),
    highlights: [`关键证据 ${idx}`],
  }));
  let sampledPayload;
  const smallWorker = reportWorker((request) => {
    sampledPayload = JSON.parse(request.messages[1].content[0].text);
    return { requestResult: 'ok', data: sampleReport };
  });
  await smallWorker.agentReport(
    {},
    'executor',
    { definition },
    snapshot([account]),
    [{ action: 'click', seq: 2, executed: true }],
    new AbortController().signal,
    null,
    null,
    twelveMilestones,
  );
  assert.equal(sampledPayload.milestoneObservations.length, 8);
  assert.equal(sampledPayload.milestoneTrailOmitted, 4);
  assert.equal(sampledPayload.milestoneObservations[0].seq, 2);
  assert.equal(sampledPayload.milestoneObservations[1].seq, 3);
  assert.equal(sampledPayload.milestoneObservations.at(-1).seq, 13);
  assert.ok(
    sampledPayload.milestoneObservations.some((m) => m.seq === 8),
    'high-signal selection milestone in the middle is prioritized over plain steps',
  );

  // Tier 1 truncation: when adding 8 rich milestones pushes input past REPORT_INPUT_TOKENS,
  // earliest milestones are compressed/evicted BEFORE criteria or finalObservation are truncated!
  const mediumCriteria = Array.from({ length: 12 }, (_, idx) => ({
    ...definition.criteria[0],
    id: `crit_${idx}`,
    description: `验收规则 ${idx}：${'必须核对详情抽屉字段与列表记录一致且不丢失限定条件。'.repeat(18)}`,
  }));
  const mediumCase = parseContract('CaseDefinition', {
    ...definition,
    summary: '中等规模用例验证里程碑优先压缩与裁剪。'.repeat(40),
    outline: Array.from(
      { length: 20 },
      (_, idx) =>
        `步骤 ${idx}：${'打开并验证业务模块列表筛选与详情内容。'.repeat(12)}`,
    ),
    criteria: mediumCriteria,
  });
  const richFinal = snapshot(
    Array.from({ length: 120 }, (_, idx) =>
      node(`row_${idx}`, {
        role: 'cell',
        name: `列表行记录_${idx}_${'业务数据列'.repeat(14)}`,
        text: `列表行记录_${idx}_${'业务数据列'.repeat(14)}`,
      }),
    ),
  );
  const eightHeavyMilestones = Array.from({ length: 8 }, (_, idx) => ({
    seq: idx + 2,
    step: `click · 里程碑动作 ${idx}`,
    url: `http://fixture.local/module/${idx}`,
    title: `模块标题 ${idx}`,
    activeModal: `抽屉 ${idx}`,
    fieldValues: Array.from(
      { length: 12 },
      (_, j) => `字段_${idx}_${j}=${'值内容记录'.repeat(10)}`,
    ),
    highlights: Array.from(
      { length: 12 },
      (_, j) => `摘要_${idx}_${j}_${'观察明细记录'.repeat(10)}`,
    ),
  }));
  let tier1Payload;
  let tier1Messages;
  const tier1Worker = reportWorker((request) => {
    tier1Messages = request.messages;
    tier1Payload = JSON.parse(request.messages[1].content[0].text);
    return {
      requestResult: 'ok',
      data: {
        ...sampleReport,
        status: 'passed',
        criteria: mediumCriteria.map(({ id }) => ({
          criterionId: id,
          result: 'passed',
          reason: '完整保留验收标准',
        })),
      },
    };
  });
  const tier1Report = await tier1Worker.agentReport(
    {},
    'executor',
    { definition: mediumCase },
    richFinal,
    Array.from({ length: 8 }, (_, idx) => ({
      action: 'click',
      seq: idx + 2,
      target: `button 动作${idx}`,
      executed: true,
    })),
    new AbortController().signal,
    null,
    null,
    eightHeavyMilestones,
  );
  assert.equal(tier1Payload.inputTruncated, true);
  assert.equal(
    tier1Payload.assignedCase.criteria.some((c) => c.descriptionTruncated),
    false,
    'Tier 1 milestone compression/eviction keeps 100% of criteria intact',
  );
  assert.equal(tier1Report.status, 'passed');
  assert.equal(
    tier1Payload.finalObservation.nodes.length,
    121,
    'finalObservation nodes stay intact while milestones absorb the budget cut',
  );
  assert.ok(
    tier1Messages[1].content[0].text.length <= REPORT_PART_LIMIT,
    'stays under REPORT_PART_LIMIT',
  );
  assert.ok(REPORT_INPUT_TOKENS > 0);

  // Tier 2 extreme trajectory (> 60,000 chars with 12 milestones + 45 actions + 20 long criteria + 200 nodes)
  const extremeCriteria = Array.from({ length: 20 }, (_, idx) => ({
    ...definition.criteria[0],
    id: `ext_${idx}`,
    description: '长验收条件说明。'.repeat(200),
  }));
  const extremeCase = parseContract('CaseDefinition', {
    ...definition,
    summary: '超长轨迹摘要。'.repeat(150),
    outline: Array.from({ length: 25 }, () => '超长步骤大纲说明。'.repeat(60)),
    criteria: extremeCriteria,
  });
  let extremeMessages;
  const extremeWorker = reportWorker((request) => {
    extremeMessages = request.messages;
    return { requestResult: 'ok', data: sampleReport };
  });
  await extremeWorker.agentReport(
    {},
    'executor',
    { definition: extremeCase },
    richFinal,
    Array.from({ length: 45 }, (_, idx) => ({
      action: 'click',
      seq: idx + 2,
      target: `button 超长目标_${idx}_${'名'.repeat(60)}`,
      executed: true,
      textChanges: `点击后新出现：${'变化文本'.repeat(40)}`,
    })),
    new AbortController().signal,
    null,
    null,
    [...eightHeavyMilestones, ...twelveMilestones.slice(0, 4)],
  );
  assert.ok(extremeMessages[1].content[0].text.length <= REPORT_PART_LIMIT);
  assert.ok(JSON.stringify(extremeMessages).length <= 40_000);
  const extremePayload = JSON.parse(extremeMessages[1].content[0].text);
  assert.equal(extremePayload.inputTruncated, true);
});

test('same-document responseStatus fallback preserves HTTP 200 across hash changes, same-origin SPA pushState/replaceState, final observe, and generic_smoke while updating on new document status and clearing on cross-origin, non-HTTP, or failed navigate', async () => {
  assert.equal(
    normalizeDocumentStatusUrl('http://fixture.local/login#section-2'),
    'http://fixture.local/login',
  );
  assert.equal(normalizeDocumentStatusUrl('about:blank'), null);
  assert.equal(normalizeDocumentStatusUrl('data:text/html,hi'), null);
  assert.equal(
    normalizeDocumentStatusOrigin('http://fixture.local/warRoom/task?page=2#s'),
    'http://fixture.local',
  );
  assert.equal(
    normalizeDocumentStatusOrigin('https://fixture.local:8443/app'),
    'https://fixture.local:8443',
  );
  assert.equal(normalizeDocumentStatusOrigin('about:blank'), null);
  assert.equal(
    normalizeDocumentStatusOrigin('chrome-error://chromewebdata/'),
    null,
  );
  assert.equal(normalizeDocumentStatusOrigin('data:text/html,hi'), null);

  // 1. Smoke executor: navigate returns 200, click (#tab-2) and final observe return null -> finalObservation.status stays 200!
  const entry = snapshot([account]);
  const afterHashClick = {
    ...snapshot([account]),
    displayUrl: 'http://fixture.local/login#tab-2',
    responseStatus: null,
  };
  const finalNullStatus = {
    ...snapshot([account]),
    displayUrl: 'http://fixture.local/login#tab-2',
    responseStatus: null,
  };
  const sameDocResult = await runExecutor({
    proposedCalls: [clickOn(entry)],
    executeTool(call) {
      if (call.name === 'navigate') return success(entry);
      if (call.name === 'click') return success(afterHashClick);
      if (call.name === 'observe') return success(finalNullStatus);
      assert.fail(`unexpected tool: ${call.name}`);
    },
  });
  const sameDocPayload = reportInput(sameDocResult);
  assert.equal(sameDocPayload.finalObservation.status, 200);
  const toolObs = JSON.parse(
    sameDocResult.modelPayloads[1].messages.find(({ role }) => role === 'tool')
      .content[1].text,
  ).observation;
  assert.equal(toolObs.status, 200);

  // 1b. Same-pageId same-origin SPA pushState/replaceState route & query changes inherit 200!
  const afterSpaPush = {
    ...snapshot([account]),
    displayUrl: 'http://fixture.local/warRoom/application/task?page=2',
    responseStatus: null,
  };
  const afterSpaReplace = {
    ...snapshot([account]),
    displayUrl: 'http://fixture.local/warRoom/detail/99?tab=info',
    responseStatus: null,
  };
  const spaResult = await runExecutor({
    proposedCalls: [clickOn(entry)],
    executeTool(call) {
      if (call.name === 'navigate') return success(entry);
      if (call.name === 'click') return success(afterSpaPush);
      if (call.name === 'observe') return success(afterSpaReplace);
      assert.fail(`unexpected tool: ${call.name}`);
    },
  });
  assert.equal(reportInput(spaResult).finalObservation.status, 200);
  const spaToolObs = JSON.parse(
    spaResult.modelPayloads[1].messages.find(({ role }) => role === 'tool')
      .content[1].text,
  ).observation;
  assert.equal(spaToolObs.status, 200);

  // 1c. Real new document status on same origin (404) updates cached status and subsequent null observe keeps 404!
  const real404After = {
    ...snapshot([account]),
    displayUrl: 'http://fixture.local/missing',
    responseStatus: 404,
  };
  const real404Observe = {
    ...snapshot([account]),
    displayUrl: 'http://fixture.local/missing',
    responseStatus: null,
  };
  const updatedStatusResult = await runExecutor({
    proposedCalls: [clickOn(entry)],
    executeTool(call) {
      if (call.name === 'navigate') return success(entry);
      if (call.name === 'click') return success(real404After);
      if (call.name === 'observe') return success(real404Observe);
      assert.fail(`unexpected tool: ${call.name}`);
    },
  });
  assert.equal(reportInput(updatedStatusResult).finalObservation.status, 404);

  // 2. Cross-origin URL change without responseStatus does NOT leak the previous origin's 200!
  const crossOriginAfter = {
    ...snapshot([account]),
    displayUrl: 'http://other.local/other-page',
    responseStatus: null,
  };
  const crossOriginResult = await runExecutor({
    proposedCalls: [clickOn(entry)],
    executeTool(call) {
      if (call.name === 'navigate') return success(entry);
      if (call.name === 'click') return success(crossOriginAfter);
      if (call.name === 'observe') return success(crossOriginAfter);
      assert.fail(`unexpected tool: ${call.name}`);
    },
  });
  assert.equal(reportInput(crossOriginResult).finalObservation.status, null);

  // 2b. Non-HTTP error/blank document (chrome-error://) clears cached status!
  const chromeErrorAfter = {
    ...snapshot([account]),
    displayUrl: 'chrome-error://chromewebdata/',
    responseStatus: null,
  };
  const chromeErrorResult = await runExecutor({
    proposedCalls: [clickOn(entry)],
    executeTool(call) {
      if (call.name === 'navigate') return success(entry);
      if (call.name === 'click') return success(chromeErrorAfter);
      if (call.name === 'observe') return success(chromeErrorAfter);
      assert.fail(`unexpected tool: ${call.name}`);
    },
  });
  assert.equal(reportInput(chromeErrorResult).finalObservation.status, null);

  // 3. Failed navigate clears cached document status so subsequent observe does not inherit stale 200!
  let seenInitial = false;
  const failedNavResult = await runExecutor({
    proposedCalls: [
      { name: 'navigate', args: { url: 'http://fixture.local/login' } },
    ],
    executeTool(call) {
      if (call.name === 'navigate') {
        if (!seenInitial) {
          seenInitial = true;
          return success(entry);
        }
        return { status: 'failed', reasonCode: 'ACTION_TIMEOUT', data: null };
      }
      if (call.name === 'observe') return success(finalNullStatus);
      assert.fail(`unexpected tool: ${call.name}`);
    },
  });
  assert.equal(reportInput(failedNavResult).finalObservation.status, null);

  // 4. Regression generic_smoke (smoke.http 200-399 + smoke.visible): final observe on SPA pushState route with responseStatus=null inherits 200 and passes!
  const ids = {
    project: randomUUID(),
    run: randomUUID(),
    task: randomUUID(),
    context: randomUUID(),
    case: randomUUID(),
    sourceVer: randomUUID(),
  };
  const scratch = mkdtempSync(join(tmpdir(), 'localqa-smoke-http-'));
  const smokeCriteria = [
    {
      id: 'smoke.http',
      kind: 'http_status',
      description: 'HTTP 200-399',
      sourceKind: 'generic_smoke',
      sourceRef: 'FR-013/016',
      expectedValue: { min: 200, max: 399 },
    },
    {
      id: 'smoke.visible',
      kind: 'element_visible',
      description: 'Body visible',
      sourceKind: 'generic_smoke',
      sourceRef: 'FR-016',
      locator: { by: 'css', value: 'body' },
    },
  ];
  const smokeDoc = {
    schemaVersion: 1,
    kind: 'localqa/test',
    id: 'smoke_case',
    name: 'Fixed technical smoke',
    criteria: smokeCriteria,
    steps: [
      { kind: 'navigate', url: 'http://fixture.local/login' },
      { kind: 'assert', criterionId: 'smoke.http' },
      { kind: 'assert', criterionId: 'smoke.visible' },
    ],
  };
  const smokeDef = parseContract('CaseDefinition', {
    id: ids.case,
    runId: ids.run,
    projectId: ids.project,
    title: 'Fixed technical smoke',
    summary: 'Verify entry HTTP status and visible content',
    preconditions: [],
    outline: [
      'Navigate http://fixture.local/login',
      'Observe visible primary content',
    ],
    criteria: smokeCriteria,
    regression: {
      sourceVersionId: ids.sourceVer,
      sourceDocumentSha256: 'a'.repeat(64),
      document: smokeDoc,
      moduleSnapshots: [],
    },
    version: 1,
  });
  const compiledSmoke = compileRegression(smokeDoc, {
    projectId: ids.project,
    env: {},
    allowedOrigins: ['http://fixture.local'],
    maxExpandedSteps: 100,
    resolveModule: () => undefined,
  });
  const regressionFinishes = [];
  let seq = 0;
  try {
    const worker = new Worker({
      runtime: {
        async claim() {
          return {
            task: { id: ids.task, role: 'executor' },
            fencingToken: 1,
            leaseToken: 'fake',
            contextVersion: 1,
          };
        },
        async work() {
          return {
            stage: 'execute',
            task: { id: ids.task, role: 'executor' },
            definition: smokeDef,
            regressionPlan: { steps: compiledSmoke },
            targetUrl: 'http://fixture.local/login',
            contextId: ids.context,
            run: {
              projectId: ids.project,
              id: ids.run,
              executionMode: 'regression',
              effectiveConfig: {
                authProfileVersion: null,
                actionPolicy: 'non_submitting',
                allowedOrigins: ['http://fixture.local'],
                budget: { maxActionsPerCase: 8, maxPages: 2, maxDepth: 1 },
              },
            },
          };
        },
        async requireAnonymousOrInput() {
          return true;
        },
        async grant() {
          return { step: { id: randomUUID(), seq: ++seq } };
        },
        async record() {},
        async upload(_proof, artifact) {
          return { ...artifact, id: randomUUID() };
        },
        async finish(_proof, _result, results) {
          regressionFinishes.push(results);
        },
        async stop() {
          assert.fail('regression generic_smoke should finish cleanly');
        },
        async heartbeat() {
          return { contextVersion: 1, cancelRequested: false };
        },
      },
      browser: {
        async createSession() {
          const observedNullStatus = {
            ...snapshot([account]),
            displayUrl: 'http://fixture.local/operateCenter/dashboard?tab=1',
            responseStatus: null,
          };
          return {
            id: ids.context,
            activePageId: pageId,
            getPageById() {
              return undefined;
            },
            async getSnapshot() {
              return observedNullStatus;
            },
            async resolveRegressionLocator() {
              return {
                pageId,
                snapshotId: observedNullStatus.snapshotId,
                nodeId: account.nodeId,
                frameId: 'main',
              };
            },
            executeTool(call) {
              if (call.name === 'capture') return captureResult(ids, scratch);
              if (call.name === 'navigate') return success(entry);
              if (call.name === 'observe') return success(observedNullStatus);
              assert.fail(`unexpected tool: ${call.name}`);
            },
            async close() {},
          };
        },
      },
      scratch,
      heartbeatMs: 10000,
    });
    assert.equal(await worker.once(), true);
    assert.equal(regressionFinishes.length, 1);
    assert.deepEqual(
      regressionFinishes[0].map(({ criterionId, result }) => [
        criterionId,
        result,
      ]),
      [
        ['smoke.http', 'passed'],
        ['smoke.visible', 'passed'],
      ],
    );
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test('a long case with verbose steps still reports the final page and its milestones (Tier 2 priority)', async () => {
  const STEPS = 16;
  const ROWS = 40;
  const query = node('btn_query', {
    role: 'button',
    name: '查询',
    text: '查询',
  });
  const fixed = Array.from({ length: 150 }, (_, idx) =>
    node(`fixed_${idx}`, {
      role: 'statictext',
      name: `固定文字节点${idx}用于最终页面观察`,
      text: `固定文字节点${idx}用于最终页面观察`,
    }),
  );
  // Every click replaces 40 table rows: 40 appear and 40 disappear (>= 32).
  const rows = (batch) =>
    Array.from({ length: ROWS }, (_, idx) =>
      node(`cell_${batch}_${idx}`, {
        role: 'cell',
        name: '',
        text: `第${batch}批数据行${idx}：订单编号ZXCV${1000 + idx}状态已完成金额${idx * 13}`,
      }),
    );
  let current = snapshot([query, ...fixed]);
  let clicks = 0;
  const ids = {
    project: randomUUID(),
    run: randomUUID(),
    task: randomUUID(),
    context: randomUUID(),
  };
  const scratch = mkdtempSync(join(tmpdir(), 'localqa-long-report-'));
  const modelPayloads = [];
  let seq = 0;
  try {
    const worker = new Worker({
      runtime: {
        async claim() {
          return {
            task: { id: ids.task, role: 'executor' },
            fencingToken: 1,
            leaseToken: 'fake',
            contextVersion: 1,
          };
        },
        async work() {
          return {
            stage: 'execute',
            task: { id: ids.task, role: 'executor' },
            definition,
            targetUrl: 'http://fixture.local/login',
            contextId: ids.context,
            run: {
              projectId: ids.project,
              id: ids.run,
              executionMode: 'smoke',
              effectiveConfig: {
                authProfileVersion: null,
                actionPolicy: 'non_submitting',
                allowedOrigins: ['http://fixture.local'],
                budget: { maxActionsPerCase: 30, maxPages: 2, maxDepth: 1 },
              },
            },
          };
        },
        async requireAnonymousOrInput() {
          return true;
        },
        async model(_proof, _role, payload) {
          modelPayloads.push(payload);
          const schema = payload.outputSchema ?? {};
          if (
            Array.isArray(schema.required) &&
            schema.required.includes('bug')
          ) {
            parseContract('ModelRequest', modelRequest(payload));
            return { requestResult: 'ok', data: sampleReport };
          }
          if (clicks >= STEPS)
            return { requestResult: 'ok', data: { done: true, toolCalls: [] } };
          clicks += 1;
          return {
            requestResult: 'ok',
            data: {
              done: false,
              toolCalls: [
                {
                  name: 'click',
                  args: {
                    target: {
                      snapshotId: current.snapshotId,
                      pageId,
                      nodeId: 'btn_query',
                      frameId: 'main',
                    },
                  },
                },
              ],
            },
          };
        },
        async grant() {
          return { step: { id: randomUUID(), seq: ++seq } };
        },
        async record() {},
        async upload(_proof, input) {
          return { ...input, id: randomUUID() };
        },
        async finish() {},
        async stop() {},
        async heartbeat() {
          return { contextVersion: 1, cancelRequested: false };
        },
      },
      browser: {
        async createSession() {
          return {
            id: ids.context,
            activePageId: pageId,
            getPageById() {
              return undefined;
            },
            executeTool(call) {
              if (call.name === 'capture') return captureResult(ids, scratch);
              if (call.name === 'navigate') return success(current);
              if (call.name === 'click') {
                current = snapshot([query, ...fixed, ...rows(clicks)]);
                return success(current);
              }
              if (call.name === 'observe') {
                current = snapshot([query, ...fixed, ...rows('final')]);
                return success(current);
              }
              assert.fail(`unexpected tool: ${call.name}`);
            },
            async close() {},
          };
        },
      },
      scratch,
      heartbeatMs: 10000,
    });
    assert.equal(await worker.once(), true);
    const messages = modelPayloads.at(-1).messages;
    const payload = JSON.parse(messages.at(-1).content[0].text);
    assert.equal(payload.actions.length, STEPS);
    for (const action of payload.actions) {
      const items = (action.textChanges ?? '').split('、').length;
      assert.ok(items <= 2 * TRAIL_TEXT_CHANGE_ITEMS + 2, action.textChanges);
    }
    assert.ok(
      payload.finalObservation.nodes.length >= 60,
      `final page kept ${payload.finalObservation.nodes.length} nodes`,
    );
    assert.ok(
      payload.milestoneObservations?.length > 0,
      'milestones survive verbose step lines',
    );
    assert.equal(
      payload.assignedCase.criteria.some((c) => c.descriptionTruncated),
      false,
    );
    assert.ok(messages[1].content[0].text.length <= REPORT_PART_LIMIT);
    assert.ok(
      Math.ceil(JSON.stringify(messages).length / 4) <= REPORT_INPUT_TOKENS,
    );

    // Force the Tier 2 path: the same 16 steps with verbose step lines
    // (32+32 items each, ~2k characters). The final page and the milestones
    // are restored before any step line.
    const rowsText = (batch) =>
      Array.from(
        { length: 32 },
        (_, j) =>
          `第${batch}批数据行${j}：订单编号ZXCV${1000 + j}状态已完成金额${j * 13}元`,
      ).join('、');
    const verboseTrail = payload.actions.map((action, idx) => ({
      ...action,
      textChanges: `点击后新出现：${rowsText(idx)}；消失：${rowsText(idx - 1)}`,
    }));
    const milestones = Array.from({ length: 10 }, (_, idx) => ({
      seq: idx + 2,
      step: `click · button 查询`,
      url: 'http://fixture.local/login',
      selected: [`button ${idx + 1}`],
      highlights: [`第${idx}批数据行0：订单编号ZXCV1000状态已完成`],
    }));
    let tier2;
    let tier2Messages;
    const tier2Worker = reportWorker((request) => {
      tier2Messages = request.messages;
      tier2 = JSON.parse(request.messages[1].content[0].text);
      return { requestResult: 'ok', data: sampleReport };
    });
    await tier2Worker.agentReport(
      {},
      'executor',
      { definition },
      current,
      verboseTrail,
      new AbortController().signal,
      null,
      null,
      milestones,
    );
    assert.equal(tier2.inputTruncated, true, 'the Tier 2 path ran');
    assert.ok(
      tier2.finalObservation.nodes.length >= 60,
      `Tier 2 kept ${tier2.finalObservation.nodes.length} final nodes`,
    );
    assert.ok(tier2.milestoneObservations?.length > 0);
    assert.ok(
      tier2.actions.some((action) => !action.textChanges),
      'step lines are what gave way',
    );
    assert.ok(
      Math.ceil(JSON.stringify(tier2Messages).length / 4) <=
        REPORT_INPUT_TOKENS,
    );
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test('a document status is inherited only on the same page: another tab at the same URL does not borrow it', async () => {
  const entry = snapshot([account]);
  const otherTab = randomUUID();
  const otherTabSnapshot = () => ({
    ...snapshot([account]),
    pageId: otherTab,
    responseStatus: null,
  });
  const result = await runExecutor({
    proposedCalls: [clickOn(entry)],
    executeTool(call) {
      if (call.name === 'navigate') return success(entry);
      if (call.name === 'click') return success(otherTabSnapshot());
      if (call.name === 'observe') return success(otherTabSnapshot());
      assert.fail(`unexpected tool: ${call.name}`);
    },
  });
  const payload = reportInput(result);
  assert.equal(payload.finalObservation.url, entry.displayUrl);
  assert.equal(payload.finalObservation.status, null);
});

// Review p156 / P5 (production 52665f97, a7dd052d): clicking 新建Workflow on a
// list page only opened a blank form, the SPA changed its route twice and the
// classified create became ACTION_OUTCOME_UNKNOWN, ending a read-only case.
// With browser proof that no write channel was used, it is an ordinary step.
for (const [label, shape] of [
  ['route changes leave the write unconfirmed', { unconfirmed: true }],
  ['the opened form never settles', { unstable: true }],
  ['the entry is confirmed', {}],
]) {
  test(`P5: a create entry proven free of writes settles as succeeded and the case continues: ${label}`, async () => {
    const list = snapshot([account]);
    const open = clickOn(list);
    const cancel = clickOn(list);
    let clicks = 0;
    const result = await runExecutor({
      actionPolicy: 'approved_workflows',
      writeKind: 'create',
      proposedCalls: [open, cancel],
      executeTool(action, options) {
        if (action.name !== 'click') return success(list);
        clicks += 1;
        options.onWritePhase?.('pre_dispatch');
        options.onWritePhase?.('dispatching');
        if (shape.unconfirmed) options.onWritePhase?.('unconfirmed');
        options.onWriteEvidence?.({ mutationObserved: false });
        const form = snapshot([account, accountHint]);
        return success(shape.unstable ? { ...form, settled: false } : form);
      },
    });
    assert.equal(typeof result.toolOptions[1]?.onWriteEvidence, 'function');
    assert.equal(clicks, 2, 'the case goes on to 取消');
    assert.equal(result.records[1].status, 'succeeded');
    assert.equal(result.records[1].noWriteObserved, true);
    assert.equal(result.records[2].status, 'succeeded');
    assert.equal(result.records[2].noWriteObserved, true);
    assert.equal(result.finishes[0]?.failure, undefined);
    assert.equal(result.finishes[0]?.agentReport.status, 'passed');
  });
}

test('P5: a write channel seen by the browser keeps the conservative unknown outcome', async () => {
  const list = snapshot([account]);
  const open = clickOn(list);
  const result = await runExecutor({
    actionPolicy: 'approved_workflows',
    writeKind: 'create',
    proposedCalls: [open, open],
    executeTool(action, options) {
      if (action.name !== 'click') return success(list);
      options.onWritePhase?.('pre_dispatch');
      options.onWritePhase?.('dispatching');
      options.onWritePhase?.('unconfirmed');
      options.onWriteEvidence?.({ mutationObserved: true });
      return success(snapshot([account]));
    },
  });
  assert.deepEqual(result.records[1], {
    status: 'unknown',
    reasonCode: 'ACTION_OUTCOME_UNKNOWN',
    snapshot: null,
    evidence: [],
  });
  assert.equal(result.finishes[0]?.failure.code, 'ACTION_OUTCOME_UNKNOWN');
  assert.deepEqual(result.toolCalls, ['navigate', 'click']);
});

test('P5: a failed write never settles from evidence and ordinary clicks never ask for it', async () => {
  const list = snapshot([account]);
  const failed = await runExecutor({
    actionPolicy: 'approved_workflows',
    writeKind: 'create',
    proposedCalls: [clickOn(list)],
    executeTool(action, options) {
      if (action.name !== 'click') return success(list);
      options.onWritePhase?.('pre_dispatch');
      options.onWritePhase?.('dispatching');
      options.onWriteEvidence?.({ mutationObserved: false });
      return { status: 'failed', reasonCode: 'ACTION_TIMEOUT', data: null };
    },
  });
  assert.equal(failed.records[1].status, 'unknown');
  assert.equal(failed.records[1].noWriteObserved, undefined);
  const ordinary = await runExecutor({
    actionPolicy: 'approved_workflows',
    proposedCalls: [clickOn(list)],
    executeTool: () => success(list),
  });
  assert.equal(
    Object.hasOwn(ordinary.toolOptions[1], 'onWriteEvidence'),
    false,
  );
});

test('P20: actionObservation and compactObservation surface same-origin and cross-origin openPages with openedByAction and clipping', () => {
  const base = snapshot([account]);
  assert.equal('openPages' in actionObservation(base), false);
  assert.equal('openPages' in compactObservation(base), false);

  const tab1Id = base.pageId;
  const tab2Id = '33333333-3333-4333-8333-333333333333';
  const tab3Id = '44444444-4444-4444-8444-444444444444';
  const longUrl = `http://fixture.local/popup?q=${'a'.repeat(600)}`;
  const longTitle = `弹窗标题 ${'字'.repeat(250)}`;
  const withTabs = parseContract('BrowserSnapshot', {
    ...base,
    openPages: [
      {
        pageId: tab1Id,
        displayUrl: 'http://fixture.local/login',
        title: '登录',
        active: true,
        openedByAction: false,
        sameOrigin: true,
        switchable: true,
      },
      {
        pageId: tab2Id,
        displayUrl: longUrl,
        title: longTitle,
        active: false,
        openedByAction: true,
        sameOrigin: true,
        switchable: true,
      },
      {
        pageId: tab3Id,
        displayUrl: 'https://external.example',
        title: '',
        active: false,
        openedByAction: true,
        sameOrigin: false,
        switchable: false,
      },
    ],
  });

  const freshAct = actionObservation(withTabs);
  assert.equal(freshAct.openPages.length, 3);
  assert.deepEqual(freshAct.openPages[0], {
    pageId: tab1Id,
    displayUrl: 'http://fixture.local/login',
    title: '登录',
    active: true,
    openedByAction: false,
    sameOrigin: true,
    switchable: true,
  });
  assert.equal(freshAct.openPages[1].pageId, tab2Id);
  assert.equal(freshAct.openPages[1].openedByAction, true);
  assert.equal(freshAct.openPages[1].sameOrigin, true);
  assert.equal(freshAct.openPages[1].switchable, true);
  assert.ok(freshAct.openPages[1].displayUrl.length <= 501);
  assert.ok(freshAct.openPages[1].displayUrl.endsWith('…'));
  assert.ok(freshAct.openPages[1].title.length <= 201);
  assert.ok(freshAct.openPages[1].title.endsWith('…'));
  assert.deepEqual(freshAct.openPages[2], {
    pageId: tab3Id,
    displayUrl: 'https://external.example',
    title: '',
    active: false,
    openedByAction: true,
    sameOrigin: false,
    switchable: false,
  });

  // Reused snapshot (e.g. after capture, includeDialogs=false) keeps open tabs
  // visible while resetting openedByAction so the artifact call does not claim
  // it opened the tab again.
  const reusedAct = actionObservation(withTabs, null, null, false);
  assert.equal(reusedAct.openPages.length, 3);
  assert.equal(reusedAct.openPages[1].openedByAction, false);
  assert.equal(reusedAct.openPages[2].openedByAction, false);

  const reportObs = compactObservation(withTabs);
  assert.deepEqual(reportObs.openPages, freshAct.openPages);
});

test('P20: trailEntry records pageId only for switch_page, milestones fire on new tabs and tab switches, and denialGuidance explains cross-origin and missing tabs', () => {
  const tab1 = snapshot([account]);
  const tab2Id = '33333333-3333-4333-8333-333333333333';
  const tab3Id = '44444444-4444-4444-8444-444444444444';

  const switchTrail = trailEntry(
    { name: 'switch_page', args: { pageId: tab2Id } },
    tab1,
    true,
    null,
  );
  assert.equal(switchTrail.action, 'switch_page');
  assert.equal(switchTrail.value, tab2Id);

  const observeTrail = trailEntry(
    { name: 'observe', args: { pageId: tab1.pageId } },
    tab1,
    true,
    null,
  );
  assert.equal('value' in observeTrail, false);

  const scrollTrail = trailEntry(
    {
      name: 'scroll',
      args: { pageId: tab1.pageId, direction: 'down', pixels: 100 },
    },
    tab1,
    true,
    null,
  );
  assert.equal('value' in scrollTrail, false);

  // Opening a new tab without changing the active page's URL/DOM still triggers a milestone.
  const afterOpenSamePage = parseContract('BrowserSnapshot', {
    ...snapshot([account]),
    pageId: tab1.pageId,
    displayUrl: tab1.displayUrl,
    title: tab1.title,
    responseStatus: tab1.responseStatus,
    openPages: [
      {
        pageId: tab1.pageId,
        displayUrl: tab1.displayUrl,
        title: tab1.title,
        active: true,
        openedByAction: false,
        sameOrigin: true,
        switchable: true,
      },
      {
        pageId: tab2Id,
        displayUrl: 'http://fixture.local/popup',
        title: '详情弹窗',
        active: false,
        openedByAction: true,
        sameOrigin: true,
        switchable: true,
      },
      {
        pageId: tab3Id,
        displayUrl: 'https://cross.example',
        title: '',
        active: false,
        openedByAction: true,
        sameOrigin: false,
        switchable: false,
      },
    ],
  });
  const openMilestone = buildMilestoneObservation(
    { action: 'click', seq: 2, target: 'button 打开弹窗', executed: true },
    tab1,
    afterOpenSamePage,
    null,
    null,
  );
  assert.ok(openMilestone, 'openedByAction triggers a milestone');
  assert.ok(
    openMilestone.highlights?.some((line) =>
      line.includes('新开标签页：详情弹窗 · http://fixture.local/popup'),
    ),
  );
  assert.ok(
    openMilestone.highlights?.some((line) =>
      line.includes('新开标签页：https://cross.example（跨源/仅摘要）'),
    ),
  );

  // Switching to another pageId triggers a milestone even if URL/title match.
  const afterSwitchSameUrl = parseContract('BrowserSnapshot', {
    ...snapshot([account]),
    pageId: tab2Id,
    displayUrl: tab1.displayUrl,
    title: tab1.title,
    responseStatus: tab1.responseStatus,
  });
  const switchMilestone = buildMilestoneObservation(
    { ...switchTrail, seq: 3 },
    afterOpenSamePage,
    afterSwitchSameUrl,
    null,
    null,
  );
  assert.ok(switchMilestone, 'pageId transition triggers a milestone');
  assert.equal(switchMilestone.step, `switch_page · ${tab2Id}`);

  // Denial guidance differentiates switch_page errors.
  const crossOriginGuide = denialGuidance('TARGET_NOT_ALLOWED', {
    name: 'switch_page',
    args: { pageId: tab3Id },
  });
  assert.match(crossOriginGuide, /allowedOrigins.*switchable=false/);
  assert.match(crossOriginGuide, /仅提供摘要/);

  const genericNotAllowed = denialGuidance('TARGET_NOT_ALLOWED', {
    name: 'navigate',
    args: { url: 'https://cross.example/' },
  });
  assert.match(genericNotAllowed, /allowedOrigins/);

  const missingTabGuide = denialGuidance('TARGET_NOT_FOUND', {
    name: 'switch_page',
    args: { pageId: tab2Id },
  });
  assert.match(missingTabGuide, /目标标签页不存在或已关闭/);
  assert.match(missingTabGuide, /openPages/);
});

test('P20: documentStatus stays isolated per pageId across switch_page, failed navigate on tab 2, close fallback to tab 1, and blank tab without polluting navigationStatus', async () => {
  const tab1Id = pageId;
  const tab2Id = '33333333-3333-4333-8333-333333333333';
  const tab3Id = '44444444-4444-4444-8444-444444444444';
  const blankTabId = '55555555-5555-4555-8555-555555555555';

  const tab1Entry = snapshot([account]);
  const tab2Node = node('popup_btn', {
    role: 'button',
    name: '关闭弹窗',
    text: '关闭弹窗',
  });
  const tab1AfterClick = parseContract('BrowserSnapshot', {
    ...snapshot([account]),
    pageId: tab1Id,
    displayUrl: 'http://fixture.local/login',
    title: '登录',
    responseStatus: null,
    openPages: [
      {
        pageId: tab1Id,
        displayUrl: 'http://fixture.local/login',
        title: '登录',
        active: true,
        openedByAction: false,
        sameOrigin: true,
        switchable: true,
      },
      {
        pageId: tab2Id,
        displayUrl: 'http://fixture.local/popup',
        title: '同源新页',
        active: false,
        openedByAction: true,
        sameOrigin: true,
        switchable: true,
      },
      {
        pageId: tab3Id,
        displayUrl: 'https://other.example',
        title: '',
        active: false,
        openedByAction: true,
        sameOrigin: false,
        switchable: false,
      },
      {
        pageId: blankTabId,
        displayUrl: 'about:blank',
        title: '',
        active: false,
        openedByAction: true,
        sameOrigin: false,
        switchable: true,
      },
    ],
  });
  const tab2AfterSwitch = parseContract('BrowserSnapshot', {
    ...snapshot([tab2Node]),
    pageId: tab2Id,
    displayUrl: 'http://fixture.local/popup',
    title: '同源新页',
    responseStatus: 201,
    openPages: [
      {
        pageId: tab1Id,
        displayUrl: 'http://fixture.local/login',
        title: '登录',
        active: false,
        openedByAction: false,
        sameOrigin: true,
        switchable: true,
      },
      {
        pageId: tab2Id,
        displayUrl: 'http://fixture.local/popup',
        title: '同源新页',
        active: true,
        openedByAction: false,
        sameOrigin: true,
        switchable: true,
      },
      {
        pageId: tab3Id,
        displayUrl: 'https://other.example',
        title: '',
        active: false,
        openedByAction: false,
        sameOrigin: false,
        switchable: false,
      },
      {
        pageId: blankTabId,
        displayUrl: 'about:blank',
        title: '',
        active: false,
        openedByAction: false,
        sameOrigin: false,
        switchable: true,
      },
    ],
  });
  const tab2SpaNull = parseContract('BrowserSnapshot', {
    ...snapshot([tab2Node]),
    pageId: tab2Id,
    displayUrl: 'http://fixture.local/popup/step-2',
    title: '同源新页',
    responseStatus: null,
    openPages: tab2AfterSwitch.openPages,
  });
  const tab2AfterFailedNavObserve = parseContract('BrowserSnapshot', {
    ...snapshot([tab2Node]),
    pageId: tab2Id,
    displayUrl: 'http://fixture.local/popup/step-2',
    title: '同源新页',
    responseStatus: null,
    openPages: tab2AfterSwitch.openPages,
  });
  const blankTabSnap = parseContract('BrowserSnapshot', {
    ...snapshot([]),
    pageId: blankTabId,
    displayUrl: 'about:blank',
    title: '',
    responseStatus: null,
    openPages: tab2AfterSwitch.openPages.map((tab) => ({
      ...tab,
      active: tab.pageId === blankTabId,
    })),
  });
  const tab1FallbackAfterClose = parseContract('BrowserSnapshot', {
    ...snapshot([account]),
    pageId: tab1Id,
    displayUrl: 'http://fixture.local/login',
    title: '登录',
    responseStatus: null,
  });
  const tab1FinalObserve = parseContract('BrowserSnapshot', {
    ...snapshot([account]),
    pageId: tab1Id,
    displayUrl: 'http://fixture.local/login',
    title: '登录',
    responseStatus: null,
  });

  let navCalls = 0;
  let observeCalls = 0;
  let clickCalls = 0;
  const result = await runExecutor({
    maxActionsPerCase: 16,
    proposedRounds: [
      // Round 1: click on tab 1 opens tabs 2, 3, blank
      [clickOn(tab1Entry)],
      // Round 2: attempt cross-origin switch_page(tab3) -> denied TARGET_NOT_ALLOWED
      [{ name: 'switch_page', args: { pageId: tab3Id } }],
      // Round 3: switch_page(tab2) -> 201
      [{ name: 'switch_page', args: { pageId: tab2Id } }],
      // Round 4: observe on tab2 (responseStatus=null) -> inherits tab2's 201, NOT tab1's 200
      [{ name: 'observe', args: {} }],
      // Round 5: failed navigate on tab2 -> clears ONLY tab2's status, NOT tab1's!
      [
        {
          name: 'navigate',
          args: { url: 'http://fixture.local/popup/broken' },
        },
      ],
      // Round 6: observe on tab2 -> null (tab2 cleared by its own failed navigate)
      [{ name: 'observe', args: {} }],
      // Round 7: switch_page(blankTab) -> null (does not inherit tab1's 200)
      [{ name: 'switch_page', args: { pageId: blankTabId } }],
      // Round 8: switch_page(tab2) -> then click close button falls back to tab1 with responseStatus=null -> restores tab1's 200!
      [
        {
          name: 'click',
          args: {
            target: {
              snapshotId: tab2AfterSwitch.snapshotId,
              pageId: tab2Id,
              nodeId: tab2Node.nodeId,
              frameId: 'main',
            },
          },
        },
      ],
    ],
    executeTool(call, _options, session) {
      if (call.name === 'navigate') {
        navCalls += 1;
        if (navCalls === 1) {
          session.activePageId = tab1Id;
          return success(tab1Entry);
        }
        // Failed navigate while activePageId === tab2Id
        assert.equal(session.activePageId, tab2Id);
        return { status: 'failed', reasonCode: 'ACTION_TIMEOUT', data: null };
      }
      if (call.name === 'click') {
        clickCalls += 1;
        if (clickCalls === 1) return success(tab1AfterClick);
        // Second click closes tab 2 and falls back to tab 1
        session.activePageId = tab1Id;
        return success(tab1FallbackAfterClose);
      }
      if (call.name === 'switch_page') {
        if (call.args.pageId === tab3Id) {
          return {
            status: 'denied',
            reasonCode: 'TARGET_NOT_ALLOWED',
            data: null,
          };
        }
        if (call.args.pageId === tab2Id) {
          session.activePageId = tab2Id;
          return success(tab2AfterSwitch);
        }
        if (call.args.pageId === blankTabId) {
          session.activePageId = blankTabId;
          return success(blankTabSnap);
        }
        assert.fail(`unexpected switch_page target: ${call.args.pageId}`);
      }
      if (call.name === 'observe') {
        observeCalls += 1;
        if (observeCalls === 1) return success(tab2SpaNull);
        if (observeCalls === 2) return success(tab2AfterFailedNavObserve);
        return success(tab1FinalObserve);
      }
      assert.fail(`unexpected tool: ${call.name}`);
    },
  });

  // Extract tool observations returned to the model across rounds.
  const toolMessages = result.modelPayloads
    .at(-2)
    .messages.filter(({ role }) => role === 'tool');
  // After Round 1 click: tab 1 keeps 200 and exposes openPages with openedByAction=true.
  const afterClickObs = JSON.parse(toolMessages[0].content[1].text).observation;
  assert.equal(afterClickObs.pageId, tab1Id);
  assert.equal(afterClickObs.status, 200);
  assert.equal(afterClickObs.openPages.length, 4);
  assert.equal(afterClickObs.openPages[1].openedByAction, true);
  assert.equal(afterClickObs.openPages[2].switchable, false);

  // After Round 2 denied switch_page(tab3): cross-origin guidance shown.
  assert.match(toolMessages[1].content[0].text, /"executed":false/);
  assert.match(toolMessages[1].content[0].text, /TARGET_NOT_ALLOWED/);
  assert.match(toolMessages[1].content[1].text, /switchable=false/);

  // After Round 3 switch_page(tab2): status is 201.
  const afterSwitchTab2Obs = JSON.parse(
    toolMessages[2].content[1].text,
  ).observation;
  assert.equal(afterSwitchTab2Obs.pageId, tab2Id);
  assert.equal(afterSwitchTab2Obs.status, 201);

  // After Round 4 observe on tab2 (responseStatus=null): inherits tab2's 201!
  const tab2InheritedObs = JSON.parse(
    toolMessages[3].content[1].text,
  ).observation;
  assert.equal(tab2InheritedObs.pageId, tab2Id);
  assert.equal(tab2InheritedObs.status, 201);

  // Round 5 failed navigate on tab2 -> Round 6 observe on tab2 has null status.
  const tab2ClearedObs = JSON.parse(
    toolMessages[5].content[1].text,
  ).observation;
  assert.equal(tab2ClearedObs.pageId, tab2Id);
  assert.equal(tab2ClearedObs.status, null);

  // Round 7 switch_page(blankTab): about:blank stays null (never inherits tab1's 200).
  const blankObs = JSON.parse(toolMessages[6].content[1].text).observation;
  assert.equal(blankObs.pageId, blankTabId);
  assert.equal(blankObs.status, null);

  // Round 8 close fallback to tab1 + final observe on tab1: tab1 STILL restores 200!
  const tab1FallbackObs = JSON.parse(
    toolMessages[7].content[1].text,
  ).observation;
  assert.equal(tab1FallbackObs.pageId, tab1Id);
  assert.equal(tab1FallbackObs.status, 200);

  const finalPayload = reportInput(result);
  assert.equal(finalPayload.finalObservation.url, 'http://fixture.local/login');
  assert.equal(finalPayload.finalObservation.status, 200);
  assert.ok(
    finalPayload.actions.some(
      (entry) => entry.action === 'switch_page' && entry.value === tab2Id,
    ),
  );
  assert.ok(
    finalPayload.milestoneObservations?.some((m) =>
      m.highlights?.some((line) => line.includes('新开标签页：同源新页')),
    ),
  );
});

test('P28 F3: worker skips redundant recovery observe on TARGET_NOT_ALLOWED origin summary for click and capture, and guides model to navigate back', async () => {
  const genericGuide = denialGuidance('TARGET_NOT_ALLOWED', {
    name: 'observe',
    args: {},
  });
  assert.match(genericGuide, /allowedOrigins/);
  assert.match(genericGuide, /origin/);
  assert.match(genericGuide, /navigate/);
  assert.match(genericGuide, /switch_page/);

  const entry = snapshot([account]);
  const driftedClickSummary = parseContract('BrowserSnapshot', {
    ...snapshot([]),
    pageId,
    displayUrl: 'https://evil.example.test',
    title: '',
    responseStatus: null,
    stateVersion: 2,
    nodes: [],
  });
  const driftedCaptureSummary = parseContract('BrowserSnapshot', {
    ...snapshot([]),
    pageId,
    displayUrl: 'https://evil.example.test',
    title: '',
    responseStatus: null,
    stateVersion: 3,
    nodes: [],
  });
  const recovered = parseContract('BrowserSnapshot', {
    ...snapshot([account]),
    pageId,
    displayUrl: 'http://fixture.local/login',
    title: '登录',
    responseStatus: 200,
    stateVersion: 4,
  });

  let navCalls = 0;
  let observeCalls = 0;
  const result = await runExecutor({
    maxActionsPerCase: 10,
    customCapture: true,
    proposedRounds: [
      [clickOn(entry)],
      [{ name: 'capture', args: { pageId, reason: 'check' } }],
      [{ name: 'navigate', args: { url: 'http://fixture.local/login' } }],
    ],
    executeTool(call) {
      if (call.name === 'navigate') {
        navCalls += 1;
        return success(navCalls === 1 ? entry : recovered);
      }
      if (call.name === 'click') {
        return {
          status: 'denied',
          reasonCode: 'TARGET_NOT_ALLOWED',
          data: {
            reason:
              '当前活动页面（https://evil.example.test）已超出 allowedOrigins 允许范围，请调用 navigate 导航回允许范围内的地址。',
            snapshot: driftedClickSummary,
          },
        };
      }
      if (call.name === 'capture') {
        if (navCalls < 2) {
          return {
            status: 'denied',
            reasonCode: 'TARGET_NOT_ALLOWED',
            data: {
              reason:
                '当前活动页面（https://evil.example.test）已超出 allowedOrigins 允许范围，请调用 navigate 导航回允许范围内的地址。',
              snapshot: driftedCaptureSummary,
            },
          };
        }
        return undefined;
      }
      if (call.name === 'observe') {
        observeCalls += 1;
        return success(recovered);
      }
      assert.fail(`unexpected tool: ${call.name}`);
    },
  });

  // Only the final report observation should call observe — NOT recovery_observation after the two TARGET_NOT_ALLOWED denials.
  assert.equal(observeCalls, 1);

  const toolMessages = result.modelPayloads
    .at(-2)
    .messages.filter(({ role }) => role === 'tool');
  // Round 1 denied click: carries origin summary + navigate recovery instruction.
  assert.match(toolMessages[0].content[0].text, /TARGET_NOT_ALLOWED/);
  assert.equal(toolMessages[0].content.length, 3);
  const clickRecovery = JSON.parse(toolMessages[0].content[2].text);
  assert.equal(clickRecovery.observation.url, 'https://evil.example.test');
  assert.equal(clickRecovery.observation.title, '');
  assert.deepEqual(clickRecovery.observation.nodes, []);
  assert.match(clickRecovery.instruction, /allowedOrigins.*navigate/);

  // Round 2 denied capture: also extracts origin summary and skips recovery observe.
  assert.match(toolMessages[1].content[0].text, /TARGET_NOT_ALLOWED/);
  assert.equal(toolMessages[1].content.length, 3);
  const captureRecovery = JSON.parse(toolMessages[1].content[2].text);
  assert.equal(captureRecovery.observation.url, 'https://evil.example.test');
  assert.match(captureRecovery.instruction, /allowedOrigins.*navigate/);

  // Round 3 navigate back to allowed URL succeeds.
  assert.match(toolMessages[2].content[0].text, /"executed":true/);
});

test('P28 F3: worker does NOT treat an allowed-origin failedSnapshot on TARGET_NOT_ALLOWED as a drifted active page', async () => {
  const tab3Id = '99999999-9999-4999-8999-999999999999';
  const entry = snapshot([account]);
  const allowedFailedSnap = parseContract('BrowserSnapshot', {
    ...snapshot([account]),
    pageId,
    displayUrl: 'http://fixture.local/login',
    title: '登录',
    responseStatus: 200,
    stateVersion: 2,
  });
  const allowedRefreshed = parseContract('BrowserSnapshot', {
    ...snapshot([account]),
    pageId,
    displayUrl: 'http://fixture.local/login',
    title: '登录',
    responseStatus: 200,
    stateVersion: 3,
  });

  let observeCalls = 0;
  const result = await runExecutor({
    maxActionsPerCase: 8,
    proposedRounds: [[{ name: 'switch_page', args: { pageId: tab3Id } }]],
    executeTool(call) {
      if (call.name === 'navigate') return success(entry);
      if (call.name === 'switch_page') {
        return {
          status: 'denied',
          reasonCode: 'TARGET_NOT_ALLOWED',
          data: allowedFailedSnap,
        };
      }
      if (call.name === 'observe') {
        observeCalls += 1;
        return success(allowedRefreshed);
      }
      assert.fail(`unexpected tool: ${call.name}`);
    },
  });

  // Both recovery_observation after denied switch_page AND final report observe must run (2 total).
  assert.equal(observeCalls, 2);

  const toolMessages = result.modelPayloads
    .at(-2)
    .messages.filter(({ role }) => role === 'tool');
  assert.match(toolMessages[0].content[0].text, /TARGET_NOT_ALLOWED/);
  assert.match(toolMessages[0].content[1].text, /switchable=false/);
  const recoveryPayload = JSON.parse(toolMessages[0].content[2].text);
  assert.equal(recoveryPayload.observation.url, 'http://fixture.local/login');
  assert.doesNotMatch(
    recoveryPayload.instruction,
    /当前活动页面已超出 allowedOrigins/,
  );
  assert.match(recoveryPayload.instruction, /平台重新采集的最新观察/);
});

test('reproducer gets the inferred source with the hypothesis at decision and report time', async () => {
  const result = await runExecutor({
    role: 'reproducer',
    proposedRounds: [],
    executeTool: () => success(snapshot([])),
  });
  const first = result.modelPayloads[0].messages.find((m) => m.role === 'user');
  const opening = JSON.parse(first.content[0].text);
  assert.match(opening.instruction, /验收依据和适用前提.*推翻首次判断/);
  for (const input of [opening, reportInput(result)]) {
    assert.equal(input.suspectedBug.expectedSource, 'inferred');
    assert.equal(input.assignedCase.criteria[0].sourceKind, 'inferred');
    assert.deepEqual(
      input.assignedCase.preconditions,
      definition.preconditions,
    );
    assert.equal(input.suspectedBug.actual, opening.suspectedBug.actual);
    assert.equal(input.suspectedBug.evidenceRefs, undefined);
  }
});

test('unchanged query, page, Enter and clear each retain their immediate table, even before a later sort', () => {
  const table = resultTable();
  const before = snapshot([], undefined, undefined, [table]);
  const after = snapshot([], undefined, undefined, [table]);
  for (const [target, action, value] of [
    ['button 查询', 'click'],
    ['button 下一页', 'click'],
    ['button 清除条件', 'click'],
    ['searchbox 名称', 'press', 'Enter'],
  ]) {
    const entry = { seq: 4, action, target, value, executed: true };
    const milestone = buildMilestoneObservation(
      entry,
      before,
      after,
      null,
      null,
    );
    assert.equal(milestone.resultStep, true);
    assert.equal(milestone.tableEvidence[0].pagination, table.pagination);
    assert.deepEqual(milestone.tableEvidence[0].rows[0], table.rows[0].cells);
    assert.equal(
      buildMilestoneObservation(
        { ...entry, executed: false },
        before,
        after,
        null,
        null,
      ),
      null,
    );
  }
  const sorted = snapshot([], undefined, undefined, [
    resultTable('ascending', 55),
  ]);
  const milestone = buildMilestoneObservation(
    { seq: 5, action: 'click', target: 'cell 金额', executed: true },
    after,
    sorted,
    null,
    null,
  );
  const series = milestone.tableEvidence[0].sortValues[0];
  assert.equal(series.column, '金额');
  assert.deepEqual(
    series.values,
    Array.from({ length: 50 }, (_, i) => String(i)),
  );
  assert.equal(series.truncated, true);
  const ambiguous = resultTable('ascending');
  ambiguous.headers[0] = '金额';
  assert.equal(
    buildMilestoneObservation(
      { seq: 6, action: 'click', target: 'cell 金额', executed: true },
      after,
      snapshot([], undefined, undefined, [ambiguous]),
      null,
      null,
    ).tableEvidence[0].sortValues,
    undefined,
  );
});

function resultTable(direction, count = 10) {
  return {
    headers: ['编号', '状态', '分组', '来源', '地区', '金额'],
    pagination: `共 ${count} 条，当前页 1`,
    sort: direction ? [{ column: '金额', direction }] : [],
    rows: Array.from({ length: count }, (_, i) => ({
      cells: [
        `A${i}`,
        '可用',
        '第一组',
        '录入',
        '东区',
        String(direction === 'descending' ? count - i - 1 : i),
      ],
      controlNodeIds: [],
    })),
    totalRows: count,
    rowsOmitted: 0,
    cellsTruncated: 0,
    cellsOmitted: 0,
  };
}

test('early detail and intermediate results survive sampling, row removal and compact report budgets', () => {
  const list = snapshot(
    Array.from({ length: 20 }, (_, i) =>
      node(`filter${i}`, { name: `筛选${i}`, value: `条件${i}` }),
    ),
  );
  const detail = snapshot([
    ...list.nodes.slice(1),
    node('record', {
      role: 'definition',
      name: '编号',
      text: 'A01',
      enabled: false,
    }),
    node('hidden', {
      role: 'definition',
      name: '隐藏',
      text: '不应出现',
      visible: false,
    }),
    node('private', {
      role: 'definition',
      name: '私密',
      text: '不应出现',
      sensitive: true,
    }),
    node('text', { role: 'statictext', text: '来源：录入' }),
  ]);
  const click = (seq, target, after, before = list) =>
    buildMilestoneObservation(
      { seq, action: 'click', target, executed: true },
      before,
      after,
      null,
      null,
    );
  const opened = click(3, 'button 详情', detail);
  const page = (direction) => {
    const table = resultTable(direction, 30);
    for (const row of table.rows) row.cells[3] = '数据'.repeat(100);
    return snapshot([], undefined, undefined, [table]);
  };
  const query = click(4, 'button 搜索', page(), page());
  const asc = click(5, 'cell 金额', page('ascending'), page());
  const desc = click(6, 'cell 金额', page('descending'), page('ascending'));
  const clear = click(7, 'button 清除', page(), page('descending'));
  const ordinary = (seq) => ({
    seq,
    step: 'click · 展开',
    url: 'http://fixture.local/',
    activeModal: '窗口',
    selectionChanges: { selected: ['项目'], deselected: [] },
  });
  const milestones = [
    ordinary(1),
    ordinary(2),
    opened,
    query,
    asc,
    desc,
    clear,
    ...Array.from({ length: 15 }, (_, i) => ordinary(i + 8)),
  ];
  const final = snapshot([
    node('sub', { role: 'heading', text: '导航' }),
    node('hidden', { role: 'h1', text: '隐藏', visible: false }),
    node('primary', { role: 'h1', name: '别名', text: '可见主标题' }),
  ]);
  for (const compact of [false, true]) {
    const { messages } = agentReportMessages(
      'executor',
      {
        definition: compact
          ? { ...definition, outline: Array(20).fill('长步骤'.repeat(1000)) }
          : definition,
      },
      final,
      [],
      null,
      null,
      milestones,
    );
    const input = JSON.parse(messages.at(-1).content[0].text);
    if (compact) assert.equal(input.inputTruncated, true);
    assert.equal(input.finalObservation.title, final.title);
    assert.equal(input.finalObservation.visibleHeading, '可见主标题');
    const step = (seq) =>
      input.milestoneObservations.find((item) => item.seq === seq);
    assert.deepEqual(step(3).fieldValues.slice(0, 2), [
      '编号=A01',
      '来源：录入',
    ]);
    assert.doesNotMatch(JSON.stringify(step(3)), /不应出现/);
    for (const seq of [4, 5, 6, 7]) {
      const table = step(seq).tableEvidence[0];
      const resolved = table.sameAsSeq
        ? step(table.sameAsSeq).tableEvidence[0]
        : table;
      assert.equal(resolved.pagination, '共 30 条，当前页 1');
      assert.equal(resolved.rows[0][0], 'A0');
      assert.ok(resolved.rows.length >= 3);
    }
    for (const seq of [5, 6])
      assert.deepEqual(
        step(seq).tableEvidence[0].sortValues[0].values,
        Array.from({ length: 30 }, (_, i) => String(seq === 5 ? i : 29 - i)),
      );
    assert.ok(estimateTokens(JSON.stringify(messages)) <= REPORT_INPUT_TOKENS);
  }
  assert.match(reportPrompt(false), /visibleHeading.*以可见文字为准/);
});

test('CSS flyout control changes are tied to hover, unchanged click and dismissal in both model views', async () => {
  const trigger = node('more', { role: 'button', name: '更多' });
  const option = node('action', { role: 'menuitem', name: '明细' });
  const nodes = [
    trigger,
    node('other', { role: 'link', name: '明细' }),
    node('private', { role: 'button', name: '不可见', sensitive: true }),
  ];
  const closed = snapshot([trigger]);
  const opened = snapshot([...nodes, option]);
  const clicked = snapshot([...nodes, option]);
  const dismissed = snapshot([
    trigger,
    node('next', { role: 'tooltip', text: '已收起' }),
  ]);
  const call = (name, before) => [
    {
      name,
      args: {
        target: {
          snapshotId: before.snapshotId,
          pageId,
          frameId: 'main',
          nodeId: 'more',
        },
      },
    },
  ];
  const rounds = [opened, clicked, dismissed];
  const result = await runExecutor({
    proposedRounds: [
      call('hover', closed),
      call('click', opened),
      call('hover', clicked),
    ],
    executeTool(action) {
      if (action.name === 'navigate') return success(closed);
      if (action.name === 'observe') return success(dismissed);
      return success(rounds.shift());
    },
  });
  const actions = reportInput(result).actions;
  const expected = [
    { appeared: ['link 明细', 'menuitem 明细'], disappeared: [] },
    { appeared: [], disappeared: [] },
    {
      appeared: ['tooltip 已收起'],
      disappeared: ['link 明细', 'menuitem 明细'],
    },
  ];
  assert.deepEqual(
    actions.map((a) => a.action),
    ['hover', 'click', 'hover'],
  );
  assert.deepEqual(
    actions.map((a) => a.visibilityChanges),
    expected,
  );
  for (const [index, delta] of expected.entries()) {
    const message = result.modelPayloads[index + 1].messages.findLast(
      (m) => m.role === 'tool',
    );
    assert.deepEqual(
      JSON.parse(message.content[1].text).observation.visibilityChanges,
      delta,
    );
  }
  const longTrail = [
    ...actions,
    ...Array.from({ length: 40 }, (_, i) => ({
      action: 'observe',
      executed: true,
      seq: i + 10,
    })),
  ];
  const { messages } = agentReportMessages(
    'executor',
    {
      definition: {
        ...definition,
        outline: Array(20).fill('说明'.repeat(2000)),
      },
    },
    dismissed,
    longTrail,
    null,
    null,
  );
  const compact = JSON.parse(messages.at(-1).content[0].text);
  assert.equal(compact.inputTruncated, true);
  assert.deepEqual(
    compact.actions.slice(0, 3).map((a) => a.visibilityChanges),
    expected,
  );
});

test('table milestone keeps rows, pagination, sort, effective filters, and the clicked source row', () => {
  const table = {
    headers: ['资产IP', '状态'],
    pagination: '共 209 条；当前页=2；每页=20',
    sort: [{ column: '资产IP', direction: 'descending' }],
    rows: [
      {
        cells: ['10.0.0.8', '启用'],
        controlNodeIds: ['detail-row-8'],
      },
    ],
    totalRows: 1,
    rowsOmitted: 0,
    cellsTruncated: 0,
    cellsOmitted: 0,
  };
  const before = snapshot(
    [
      node('detail-row-8', { role: 'menuitem', name: '详情', text: '详情' }),
      node('filter-status', { role: 'textbox', name: '状态', value: '启用' }),
    ],
    undefined,
    undefined,
    [table],
  );
  const after = snapshot(
    [
      node('dialog', { role: 'dialog', name: '资产详情', text: '资产详情' }),
      node('field-ip', { role: 'textbox', name: '资产IP', value: '10.0.0.8' }),
      node('filter-status', { role: 'textbox', name: '状态', value: '启用' }),
    ],
    undefined,
    undefined,
    [table],
  );
  const milestone = buildMilestoneObservation(
    { seq: 7, action: 'click', target: 'button 详情', executed: true },
    before,
    after,
    null,
    null,
    'detail-row-8',
  );
  assert.ok(milestone);
  assert.deepEqual(milestone.tableEvidence[0].rows, [['10.0.0.8', '启用']]);
  assert.equal(milestone.tableEvidence[0].pagination, table.pagination);
  assert.deepEqual(milestone.tableEvidence[0].sort, table.sort);
  assert.ok(milestone.fieldValues.includes('状态=启用'));
  assert.deepEqual(milestone.sourceRow, {
    headers: ['资产IP', '状态'],
    cells: ['10.0.0.8', '启用'],
  });
  assert.equal('tables' in compactObservation(after), false);
  assert.equal('tables' in actionObservation(after), false);
  assert.match(reportPrompt(false), /只影响要用到缺失部分的那条验收标准/);

  // A test id repeated on every row cannot say which row was clicked.
  const repeated = {
    ...table,
    rows: ['10.0.0.8', '10.0.0.9'].map((ip) => ({
      cells: [ip, '启用'],
      controlNodeIds: ['detail-row-8'],
    })),
  };
  assert.equal(
    buildMilestoneObservation(
      { seq: 7, action: 'click', target: 'button 详情', executed: true },
      snapshot(before.nodes, undefined, undefined, [repeated]),
      after,
      null,
      null,
      'detail-row-8',
    ).sourceRow,
    undefined,
  );
});

test('report input preserves every ascending-page timestamp through descending sort and conclusion', (t) => {
  const timestamps = [
    '2025-08-01 08:00:00',
    '2025-08-02 09:00:00',
    '2025-08-03 10:00:00',
    '2025-08-04 11:00:00',
    '2025-08-05 12:00:00',
    '2025-08-06 13:00:00',
    '2025-08-07 14:00:00',
    '2025-08-08 15:00:00',
    '2025-08-09 16:00:00',
    '2025-08-10 17:00:00',
  ];
  const makeTable = (values, direction) => ({
    pagination: '共 209 条；当前页=1；每页=10',
    sort: [{ column: '最近更新时间', direction }],
    headers: ['资产IP', '最近更新时间', '状态', '类型', '来源'],
    rows: values.map((value, index) => [
      `10.0.0.${index + 1}`,
      value,
      '启用',
      '服务器',
      '手工导入',
    ]),
  });
  const ascending = makeTable(timestamps, 'ascending');
  const descending = makeTable([...timestamps].reverse(), 'descending');
  const closed = makeTable([...timestamps].reverse(), 'descending');
  const reportDefinition = {
    ...definition,
    criteria: [
      {
        ...definition.criteria[0],
        description:
          '按最近更新时间升序、降序排序，并核对筛选后的每一行状态、类型、来源和时间值',
      },
    ],
  };
  const result = agentReportMessages(
    'executor',
    { definition: reportDefinition, finding: null },
    snapshot(
      [
        node('filter-status', { role: 'textbox', name: '状态', value: '启用' }),
        node('filter-type', { role: 'textbox', name: '类型', value: '服务器' }),
      ],
      undefined,
      undefined,
      [
        {
          headers: closed.headers,
          pagination: closed.pagination,
          sort: closed.sort,
          rows: closed.rows.map((cells) => ({ cells, controlNodeIds: [] })),
          totalRows: closed.rows.length,
          rowsOmitted: 0,
          cellsTruncated: 0,
          cellsOmitted: 0,
        },
      ],
    ),
    [],
    null,
    null,
    [
      {
        seq: 20,
        step: 'click · 最近更新时间升序',
        url: 'http://fixture.local/assets',
        fieldValues: ['状态=启用', '类型=服务器'],
        tableEvidence: [ascending],
      },
      {
        seq: 21,
        step: 'click · 最近更新时间降序',
        url: 'http://fixture.local/assets',
        fieldValues: ['状态=启用', '类型=服务器'],
        tableEvidence: [descending],
      },
      {
        seq: 22,
        step: 'capture · 结案',
        url: 'http://fixture.local/assets',
        fieldValues: ['状态=启用', '类型=服务器'],
        tableEvidence: [closed],
      },
    ],
  );
  const payloadText = result.messages.at(-1).content[0].text;
  const payload = JSON.parse(payloadText);
  const ascendingTable = payload.milestoneObservations.find(
    (item) => item.seq === 20,
  ).tableEvidence[0];
  assert.deepEqual(
    ascendingTable.rows.map((row) => row[1]),
    timestamps,
  );
  assert.deepEqual(
    payload.milestoneObservations.find((item) => item.seq === 20).fieldValues,
    ['状态=启用', '类型=服务器'],
  );
  assert.equal(
    payload.milestoneObservations.at(-1).tableEvidence[0].sameAsFinalPage,
    true,
  );
  const baseline = structuredClone(result.messages);
  const baselinePayload = JSON.parse(baseline.at(-1).content[0].text);
  delete baselinePayload.finalPageTables;
  baselinePayload.milestoneObservations =
    baselinePayload.milestoneObservations.map(
      ({ tableEvidence: _tableEvidence, ...item }) => item,
    );
  baseline.at(-1).content[0].text = JSON.stringify(baselinePayload);
  const beforeChars = JSON.stringify(baseline).length;
  const afterChars = JSON.stringify(result.messages).length;
  const beforeTokens = estimateTokens(JSON.stringify(baseline));
  const afterTokens = estimateTokens(JSON.stringify(result.messages));
  assert.ok(afterTokens <= REPORT_INPUT_TOKENS);
  assert.ok(afterChars > beforeChars);
  assert.ok(afterTokens > beforeTokens);
  t.diagnostic(
    `report input with table evidence: ${beforeChars} chars/${beforeTokens} tokens -> ${afterChars} chars/${afterTokens} tokens`,
  );
});

test('report table budget drops low-relevance rows first and retains milestone summaries', () => {
  const cells = Array.from(
    { length: 30 },
    (_, index) => `列${index}_${'值'.repeat(120)}`,
  );
  const largeTable = {
    headers: Array.from(
      { length: 64 },
      (_, index) => `字段${index}_${'元数据'.repeat(40)}`,
    ),
    pagination: '共 209 条；当前页=2；每页=20；' + '页信息'.repeat(60),
    sort: Array.from({ length: 16 }, (_, index) => ({
      column: `排序列${index}_${'元数据'.repeat(20)}`,
      direction: 'descending',
    })),
    rows: Array.from({ length: 80 }, (_, row) =>
      cells.map((cell) => `${row}-${cell}`),
    ),
  };
  const smallTable = {
    ...largeTable,
    headers: ['编号'],
    rows: [['R-2']],
  };
  const reportDefinition = {
    ...definition,
    criteria: [
      {
        ...definition.criteria[0],
        description: '确认查询结果与分页、排序后的列表内容一致',
      },
    ],
  };
  const result = agentReportMessages(
    'executor',
    { definition: reportDefinition, finding: null },
    snapshot([]),
    [],
    null,
    null,
    [
      {
        seq: 10,
        step: 'click · button 设置',
        url: 'http://fixture.local/list',
        tableEvidence: [largeTable],
      },
      {
        seq: 11,
        step: 'click · button 查询',
        url: 'http://fixture.local/list',
        tableEvidence: [smallTable],
      },
      {
        seq: 12,
        step: 'click · button 打开',
        url: 'http://fixture.local/list',
        tableEvidence: [smallTable],
      },
    ],
  );
  const payload = JSON.parse(result.messages.at(-1).content[0].text);
  assert.equal(payload.milestoneObservations.length, 3);
  assert.equal(
    payload.milestoneObservations[0].tableEvidence[0].reportBudgetOmitted,
    true,
  );
  assert.equal(
    payload.milestoneObservations[0].tableEvidence[0].rows,
    undefined,
  );
  assert.equal(
    payload.milestoneObservations[0].tableEvidence[0].pagination,
    largeTable.pagination,
  );
  // The same table is sent once, by the latest step; the reference resolves.
  assert.deepEqual(payload.milestoneObservations[1].tableEvidence, [
    { sameAsSeq: 12 },
  ]);
  assert.deepEqual(payload.milestoneObservations[2].tableEvidence[0].rows, [
    ['R-2'],
  ]);
  assert.equal(payload.milestoneObservations[0].step, 'click · button 设置');
});

test('a detail opened from a row menu names the row whose menu was opened', () => {
  const table = {
    headers: ['名称', '状态'],
    sort: [],
    rows: [
      { cells: ['Agent-A', '启用'], controlNodeIds: ['more-a'] },
      { cells: ['Agent-B', '停用'], controlNodeIds: ['more-b'] },
    ],
    totalRows: 2,
    rowsOmitted: 0,
    cellsTruncated: 0,
    cellsOmitted: 0,
  };
  const list = snapshot(
    [node('menu-view', { role: 'menuitem', name: '查看', text: '查看' })],
    undefined,
    undefined,
    [table],
  );
  const detail = snapshot(
    [
      node('dialog', {
        role: 'dialog',
        name: 'Agent 详情',
        text: 'Agent 详情',
      }),
    ],
    undefined,
    undefined,
    [table],
  );
  const recentRow = {
    seq: 4,
    headers: ['名称', '状态'],
    cells: ['Agent-B', '停用'],
  };
  const opened = buildMilestoneObservation(
    { seq: 5, action: 'click', target: 'menuitem 查看', executed: true },
    list,
    detail,
    null,
    null,
    'menu-view',
    recentRow,
  );
  assert.deepEqual(opened.sourceRow, {
    headers: ['名称', '状态'],
    cells: ['Agent-B', '停用'],
    fromSeq: 4,
  });
});

test('report includes auth-expiry recovery metadata for a concise login/reread conclusion', () => {
  const recovery = {
    count: 1,
    failure: { method: 'GET', path: '/api/read-only', status: 401 },
  };
  const result = agentReportMessages(
    'executor',
    { definition, finding: null, authExpiryReadRecovery: recovery },
    snapshot([]),
    [],
    null,
    null,
  );
  const payload = JSON.parse(result.messages.at(-1).content[0].text);
  assert.deepEqual(payload.authExpiryReadRecovery, recovery);
  assert.match(reportPrompt(false), /会话恢复标记.*重新登录后重读成功/);
});

test('report retains value-free grant denials omitted from the bounded action trail', () => {
  const trail = Array.from({ length: 40 }, (_, index) => ({
    action: index === 0 ? 'click' : 'observe',
    ...(index === 0 ? { target: 'button private-control-label' } : {}),
    executed: index !== 0,
    ...(index === 0 ? { reasonCode: 'VERSION_CONFLICT' } : {}),
    seq: index + 1,
  }));
  const result = agentReportMessages(
    'executor',
    { definition, finding: null },
    snapshot([]),
    trail,
    null,
    null,
    [],
    null,
    null,
    [
      {
        tool: 'click',
        reasonCode: 'VERSION_CONFLICT',
        role: 'button',
        name: 'private-control-label',
      },
    ],
  );
  const payload = JSON.parse(result.messages.at(-1).content[0].text);
  assert.equal(
    payload.actions.some((action) => action.seq === 1),
    false,
  );
  assert.deepEqual(payload.grantDenials, [
    { tool: 'click', reasonCode: 'VERSION_CONFLICT' },
  ]);
  assert.doesNotMatch(JSON.stringify(payload), /private-control-label/);
  assert.match(reportPrompt(false), /grantDenials 是平台记录的授权拒绝摘要/);
});

test('report actions retain redacted read failures for explicit transient-failure conclusions', () => {
  const result = agentReportMessages(
    'executor',
    { definition, finding: null },
    snapshot([]),
    [
      {
        action: 'click',
        target: 'button 查询',
        executed: true,
        seq: 12,
        readFailures: [
          { method: 'GET', path: '/api/list/[redacted]', status: 401 },
          { method: 'POST', path: '/api/search', status: 502 },
        ],
        readFailuresOmitted: 2,
      },
    ],
    null,
    null,
  );
  const payload = JSON.parse(result.messages.at(-1).content[0].text);
  assert.deepEqual(payload.actions[0].readFailures, [
    { method: 'GET', path: '/api/list/[redacted]', status: 401 },
    { method: 'POST', path: '/api/search', status: 502 },
  ]);
  assert.equal(payload.actions[0].readFailuresOmitted, 2);
  assert.match(reportPrompt(false), /重试后仍失败/);
});

test('report keeps the retry step beside failed reads and signals omitted older failures', () => {
  const trail = [];
  for (let index = 0; index < 21; index++) {
    trail.push({
      action: 'click',
      target: 'button 查询',
      executed: true,
      seq: index + 1,
      readFailures: [
        { method: 'POST', path: `/api/list/${index}`, status: 401 },
      ],
    });
    trail.push({
      action: 'observe',
      executed: true,
      seq: index + 50,
    });
    trail.push({
      action: 'click',
      target: 'button 再查询',
      executed: true,
      seq: index + 100,
    });
  }
  const result = agentReportMessages(
    'executor',
    { definition, finding: null },
    snapshot([]),
    trail,
    null,
    null,
  );
  const payload = JSON.parse(result.messages.at(-1).content[0].text);
  assert.equal(payload.readFailureTrailOmitted, 1);
  assert.ok(payload.actions.some((action) => action.seq === 50));
  assert.ok(payload.actions.some((action) => action.seq === 100));
  assert.ok(payload.actions.some((action) => action.seq === 1));
});

test('the report inventories visible controls and collapsed dropdown entries separately', () => {
  const nodes = Array.from({ length: 180 }, (_, index) =>
    node(`text-${index}`, {
      role: 'statictext',
      name: `说明${index}`,
      text: `说明${index}`,
    }),
  );
  const page = {
    ...snapshot([
      ...nodes,
      node('search', { role: 'button', name: '搜索' }),
      node('create', { role: 'button', name: '新建任务' }),
      node('create-again', { role: 'button', name: '新建任务' }),
      node('hidden-export', { role: 'button', name: '导出', visible: false }),
    ]),
    dropdownInventory: {
      collapsedItems: [
        { name: '导出', triggerName: '更多' },
        { name: '查看详情' },
      ],
      collapsedItemsOmitted: 2,
      unexpandedTriggers: ['操作'],
      unexpandedTriggersOmitted: 0,
      scanIncomplete: false,
    },
  };
  assert.deepEqual(controlInventory(page), {
    controls: ['搜索', '新建任务'],
    collapsedMenuItems: [
      { name: '导出', triggerName: '更多' },
      { name: '查看详情' },
    ],
    collapsedMenuItemsOmitted: 2,
    unexpandedDropdownTriggers: ['操作'],
    unexpandedDropdownTriggersOmitted: 0,
    dropdownInventoryIncomplete: false,
  });
  const action = actionObservation(page);
  // Visible controls are already in the step's nodes; only the report repeats them.
  assert.equal('controls' in action, false);
  const { controls: _controls, ...dropdownOnly } = controlInventory(page);
  assert.deepEqual(
    {
      collapsedMenuItems: action.collapsedMenuItems,
      collapsedMenuItemsOmitted: action.collapsedMenuItemsOmitted,
      unexpandedDropdownTriggers: action.unexpandedDropdownTriggers,
      unexpandedDropdownTriggersOmitted:
        action.unexpandedDropdownTriggersOmitted,
      dropdownInventoryIncomplete: action.dropdownInventoryIncomplete,
    },
    dropdownOnly,
  );
  const legacyAction = actionObservation(snapshot([]));
  assert.equal('collapsedMenuItems' in legacyAction, false);
  assert.equal('unexpandedDropdownTriggers' in legacyAction, false);
  assert.equal(compactObservation(page).truncated, true);
  const prompt = reportPrompt(false);
  assert.match(prompt, /collapsedMenuItemsOmitted/);
  assert.match(prompt, /unexpandedDropdownTriggersOmitted/);
  assert.match(prompt, /truncated=true 只表示 nodes 不完整/);
  assert.match(prompt, /controls 与 collapsedMenuItems 都没有目标/);
  assert.match(prompt, /unexpandedDropdownTriggers.*没有未核验/);
  assert.match(prompt, /dropdownInventoryIncomplete=false/);
  assert.match(
    prompt,
    /controlsOmitted、collapsedMenuItemsOmitted 与 unexpandedDropdownTriggersOmitted 均为 0（仅 controlsOmitted 缺省按 0 计）/,
  );
  assert.match(prompt, /收起项只证明入口存在，不能直接点击/);
  assert.doesNotMatch(
    prompt,
    /dropdownInventory\.(?:collapsedItems|unexpandedTriggers)/,
  );
  assert.doesNotMatch(prompt, /visible=true|enabled=true/);
  const report = agentReportMessages(
    'executor',
    { definition, finding: null },
    page,
    [],
    null,
    null,
  );
  const payload = JSON.parse(report.messages.at(-1).content[0].text);
  assert.deepEqual(payload.finalObservation.collapsedMenuItems, [
    { name: '导出', triggerName: '更多' },
    { name: '查看详情' },
  ]);
  assert.equal(payload.finalObservation.collapsedMenuItemsOmitted, 2);
  assert.deepEqual(payload.finalObservation.unexpandedDropdownTriggers, [
    '操作',
  ]);
  assert.equal(payload.finalObservation.unexpandedDropdownTriggersOmitted, 0);
  assert.equal(payload.finalObservation.dropdownInventoryIncomplete, false);
  const legacyReport = agentReportMessages(
    'executor',
    { definition, finding: null },
    snapshot([]),
    [],
    null,
    null,
  );
  const legacyFinal = JSON.parse(
    legacyReport.messages.at(-1).content[0].text,
  ).finalObservation;
  assert.equal('collapsedMenuItems' in legacyFinal, false);
  assert.equal('dropdownInventoryIncomplete' in legacyFinal, false);
});

test('report budget trimming accounts for omitted dropdown inventory entries', () => {
  const repeated = (prefix, fill) =>
    Array.from(
      { length: 100 },
      (_, index) =>
        `${prefix}${String(index).padStart(3, '0')}${fill.repeat(40 - prefix.length - 3)}`,
    );
  const itemNames = repeated('收起菜单项', '项');
  const triggerNames = repeated('触发控件', '器');
  const dropdownInventory = {
    collapsedItems: itemNames.map((name, index) => ({
      name,
      triggerName: triggerNames[index],
    })),
    collapsedItemsOmitted: 7,
    unexpandedTriggers: repeated('未展开触发器', '钮'),
    unexpandedTriggersOmitted: 5,
    scanIncomplete: false,
  };
  const longDefinition = {
    ...definition,
    title: '菜单预算用例'.repeat(200),
    summary: '验证收起菜单入口及触发器清单。'.repeat(400),
    preconditions: Array.from({ length: 20 }, () => '前置条件'.repeat(100)),
    outline: Array.from({ length: 30 }, () => '检查菜单入口'.repeat(80)),
    criteria: Array.from({ length: 20 }, (_, index) => ({
      ...definition.criteria[0],
      id: `dropdown_criterion_${index}`,
      description: '确认入口与菜单内容'.repeat(120),
    })),
  };
  const result = agentReportMessages(
    'executor',
    { definition: longDefinition, finding: null },
    { ...snapshot([]), dropdownInventory },
    [],
    null,
    null,
  );
  const payload = JSON.parse(result.messages.at(-1).content[0].text);
  assert.equal(payload.inputTruncated, true);
  assert.ok(
    estimateTokens(JSON.stringify(result.messages)) <= REPORT_INPUT_TOKENS,
  );
  const final = payload.finalObservation;
  assert.equal(
    final.collapsedMenuItems.length + final.collapsedMenuItemsOmitted,
    107,
  );
  assert.equal(
    final.unexpandedDropdownTriggers.length +
      final.unexpandedDropdownTriggersOmitted,
    105,
  );
  assert.ok(final.collapsedMenuItemsOmitted > 7);
  assert.equal(final.dropdownInventoryIncomplete, false);
});
