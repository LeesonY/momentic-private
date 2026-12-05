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
  redactMessages,
} from '@localqa/model-gateway';
import { roleToolSchemas } from '@localqa/orchestrator';
import {
  actionObservation,
  compactObservation,
  reportPrompt,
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

function snapshot(nodes, dialogs, downloads) {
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
  status: 'blocked',
  summary: '仅做输入验证',
  verified: [],
  gaps: [],
  criteria: [],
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

/** One executor job with fake runtime, fake browser and fake model. */
async function runExecutor({ proposedCalls, executeTool }) {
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
  let round = 0;
  let seq = 0;
  const runtime = {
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
            budget: { maxActionsPerCase: 8, maxPages: 2, maxDepth: 1 },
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
          },
        };
      }
      round += 1;
      if (round === 1)
        return {
          requestResult: 'ok',
          data: { done: false, toolCalls: proposedCalls },
        };
      return { requestResult: 'ok', data: { done: true, toolCalls: [] } };
    },
    async grant() {
      return { step: { id: randomUUID(), seq: ++seq } };
    },
    async record(_proof, _grant, status, recorded, evidence, reasonCode) {
      records.push({
        status,
        reasonCode: reasonCode ?? null,
        snapshot: recorded ?? null,
        evidence: evidence ?? [],
      });
    },
    async upload(_proof, input) {
      return { ...input, id: randomUUID() };
    },
    async finish(_proof, result) {
      finishes.push(result);
    },
    async stop() {
      throw new Error('unexpected run termination');
    },
    async heartbeat() {
      return { contextVersion: 1, cancellationRequested: false };
    },
  };
  const browser = {
    async createSession() {
      return {
        id: ids.context,
        activePageId: pageId,
        getPageById() {
          return undefined;
        },
        executeTool: (call) => {
          toolCalls.push(call.name);
          return call.name === 'capture'
            ? captureResult(ids, scratch)
            : executeTool(call);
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
    return { records, finishes, modelPayloads, toolCalls };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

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
  assert.deepEqual(result.toolCalls, [
    'navigate',
    'capture',
    'capture',
    'observe',
  ]);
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
    JSON.parse(toolMessage.content.at(-1).text).observation.dialogs,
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
    seq: 5,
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
      criteria: criteria.map(({ id, description }) => ({ id, description })),
    };
    const { title, expected, actual, reproSteps } = finding;
    const raw = {
      assignedCase,
      suspectedBug: { title, expected, actual, reproSteps },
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

test('download events flow into action observation and the report trail with status and safe source', async () => {
  const download = parseContract('DownloadNote', {
    suggestedFilename: '季度报表.csv',
    url: 'https://fixture.test/reports/export?token=%5Bredacted%5D',
    status: 'completed',
    failureReason: null,
  });
  const failedDownload = parseContract('DownloadNote', {
    suggestedFilename: '季度报表.csv',
    url: download.url,
    status: 'failed',
    failureReason: 'HTTP 500',
  });
  const observed = snapshot([account], undefined, [download, failedDownload]);
  assert.deepEqual(actionObservation(observed).downloads, [
    download,
    failedDownload,
  ]);
  assert.deepEqual(compactObservation(observed).downloads, [
    '下载「季度报表.csv」：浏览器下载完成；来源 https://fixture.test/reports/export?token=%5Bredacted%5D',
    '下载「季度报表.csv」：下载失败；来源 https://fixture.test/reports/export?token=%5Bredacted%5D；原因 HTTP 500',
  ]);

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
  assert.ok(packed.actions[0].downloads[1].includes('HTTP 500'));
  assert.ok(packed.finalObservation.downloads[0].includes('季度报表.csv'));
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
