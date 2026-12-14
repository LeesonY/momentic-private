import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseContract } from '@localqa/contracts';
import { DomainError } from '@localqa/domain';
import { parseAgentReport } from '@localqa/orchestrator';
import { StorageError } from '@localqa/storage';
import {
  Worker,
  shouldContinueAgentCase,
  hasCaseContinuationHardStop,
  MAX_CASE_CONTINUATIONS_PER_CASE,
  CASE_CONTINUATION_MIN_ACTIVE_TIME_MS,
} from '../dist/index.js';

const snapshot = (stateVersion, nodeId = 'main_node_0') =>
  parseContract('BrowserSnapshot', {
    snapshotId: randomUUID(),
    pageId: '22222222-2222-4222-8222-222222222222',
    frameIds: ['main'],
    displayUrl: 'http://fixture.local/home',
    title: 'Home',
    responseStatus: 200,
    capturedAt: '2026-10-17T05:57:00.000Z',
    stateVersion,
    viewport: { width: 1280, height: 720 },
    nodes: [
      {
        nodeId,
        frameId: 'main',
        role: 'text',
        name: '搜索',
        text: '首页',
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

const target = (snap) => ({
  snapshotId: snap.snapshotId,
  pageId: snap.pageId,
  nodeId: snap.nodes[0].nodeId,
});

const isReportSchema = (schema) =>
  Boolean(schema?.properties && 'status' in schema.properties);

/**
 * One executor job for a frozen case. The fake grant spends the case's action
 * allowance after `allowedActions` non-capture actions; captures are evidence
 * and stay allowed. The fake browser returns a fresh snapshot per action and
 * writes a real screenshot file for the report's evidence capture.
 */
async function runCase({
  allowedActions,
  decisions,
  report,
  maxActionsPerCase = 4,
  grant,
  finishError,
  recording = null,
  recordingThrows = false,
  recordingUploadFails = false,
  reports,
  activeTimeLimitSeconds,
  runActionsRemaining = 100,
  reservedRunActions = 0,
  role = 'executor',
  actionPolicy = 'non_submitting',
  writeScope = [],
  writeOutcomeUnknown = false,
  menuFixture = false,
}) {
  const ids = {
    project: randomUUID(),
    run: randomUUID(),
    task: randomUUID(),
    context: randomUUID(),
    case: randomUUID(),
  };
  const scratch = mkdtempSync(join(tmpdir(), 'localqa-case-limit-'));
  const directory = join(scratch, ids.task);
  const snapshots = [];
  const records = [];
  const finishes = [];
  const modelPayloads = [];
  const uploads = [];
  const executeCalls = [];
  let menuOpen = false;
  let grants = 0;
  let finishCalls = 0;
  let stopped = false;
  let round = 0;
  let reportRound = 0;
  const runtime = {
    async availableRunActions() {
      return Math.max(
        0,
        runActionsRemaining - records.length - reservedRunActions,
      );
    },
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
        stage: role === 'reproducer' ? 'reproduce' : 'execute',
        task: { id: ids.task, role },
        targetUrl: 'http://fixture.local/home',
        contextId: ids.context,
        definition: parseContract('CaseDefinition', {
          id: ids.case,
          runId: ids.run,
          projectId: ids.project,
          version: 1,
          title: '登录后首页与主菜单冒烟',
          summary: '检查首页和主要菜单',
          preconditions: [],
          outline: ['打开首页', '检查菜单'],
          criteria: [
            {
              id: 'home_visible',
              kind: 'semantic',
              description: '首页可见',
              sourceKind: 'inferred',
              sourceRef: 'observation:1',
            },
            {
              id: 'menus_checked',
              kind: 'semantic',
              description: '主要菜单都能打开',
              sourceKind: 'inferred',
              sourceRef: 'observation:2',
            },
          ],
        }),
        run: {
          projectId: ids.project,
          id: ids.run,
          executionMode: 'smoke',
          effectiveConfig: {
            authProfileVersion: null,
            actionPolicy,
            allowedOrigins: ['http://fixture.local'],
            writeScope,
            budget: {
              maxActionsPerCase,
              maxActions: runActionsRemaining,
              maxPages: 2,
              maxDepth: 1,
              ...(activeTimeLimitSeconds === undefined
                ? {}
                : { maxActiveSeconds: activeTimeLimitSeconds }),
            },
          },
          ...(activeTimeLimitSeconds === undefined
            ? {
                budgetUsed: {
                  activeSeconds: 0,
                  actions: 0,
                  modelCalls: 0,
                  reproductions: 0,
                  totalTokens: 0,
                },
              }
            : {
                budgetUsed: {
                  activeSeconds: 0,
                  actions: 0,
                  modelCalls: 0,
                  reproductions: 0,
                  totalTokens: 0,
                },
              }),
        },
      };
    },
    async requireAnonymousOrInput() {
      return true;
    },
    async model(_proof, _role, payload) {
      modelPayloads.push(payload);
      if (isReportSchema(payload.outputSchema)) {
        const nextReport = reports?.[reportRound] ?? reports?.at(-1) ?? report;
        reportRound += 1;
        return { requestResult: 'ok', data: nextReport };
      }
      const decision = decisions[round] ?? { done: true, toolCalls: [] };
      round += 1;
      return {
        requestResult: 'ok',
        data:
          typeof decision === 'function'
            ? decision(snapshots.at(-1))
            : decision,
      };
    },
    async grant(_proof, call) {
      if (grant) return grant(call);
      if (call.name === 'capture') return { step: { id: randomUUID() } };
      grants += 1;
      if (grants > allowedActions)
        throw Object.assign(new Error('case limit'), {
          code: 'CASE_ACTION_LIMIT',
        });
      return { step: { id: randomUUID() } };
    },
    async record(_proof, _grant, status, recorded, evidence) {
      records.push({
        status,
        snapshot: recorded,
        evidence: evidence ?? [],
      });
    },
    async upload(_proof, artifact) {
      if (
        recordingUploadFails &&
        ['rrweb', 'console', 'network'].includes(artifact.kind)
      )
        throw new Error('recording upload failed');
      uploads.push(artifact);
      return artifact;
    },
    async finish(_proof, result, results) {
      finishCalls += 1;
      if (finishError && finishCalls === 1) throw finishError;
      finishes.push({ result, results });
    },
    async stop() {
      stopped = true;
    },
    async heartbeat() {
      return { contextVersion: 1, cancelRequested: false };
    },
  };
  const browser = {
    async createSession() {
      return {
        id: ids.context,
        activePageId: '22222222-2222-4222-8222-222222222222',
        getPageById() {
          return undefined;
        },
        getContext() {
          return {
            browser: () => ({ isConnected: () => true }),
            pages: () => [{ isClosed: () => false }],
          };
        },
        getRecording() {
          if (recordingThrows) throw new Error('recording unavailable');
          return recording;
        },
        async executeTool(call, options) {
          executeCalls.push(call.name);
          if (call.name === 'capture') {
            mkdirSync(directory, { recursive: true });
            const file = join(directory, `shot-${randomUUID()}.png`);
            writeFileSync(file, 'png');
            return {
              status: 'succeeded',
              reasonCode: null,
              data: parseContract('Artifact', {
                id: randomUUID(),
                projectId: ids.project,
                runId: ids.run,
                kind: 'screenshot',
                status: 'available',
                bytes: 3,
                sha256: null,
                contentUrl: pathToFileURL(file).href,
                redaction: 'not_needed',
                error: null,
                createdAt: '2026-10-17T05:57:00.000Z',
                taskId: ids.task,
                stepId: null,
                caseId: null,
                snapshotId: null,
              }),
            };
          }
          const next = snapshot(snapshots.length + 1);
          if (menuFixture) {
            if (call.name === 'click') {
              assert.deepEqual(call.args.target, target(snapshots.at(-1)));
              menuOpen = true;
            }
            const trigger = {
              ...next.nodes[0],
              role: 'button',
              name: '更多操作',
              text: '更多操作',
            };
            next.nodes = [trigger];
            if (menuOpen)
              next.nodes.push({
                ...trigger,
                nodeId: 'menu_detail',
                role: 'menuitem',
                name: '查看详情',
                text: '查看详情',
              });
            next.dropdownInventory = {
              collapsedItems: [],
              collapsedItemsOmitted: 0,
              unexpandedTriggers: menuOpen ? [] : ['更多操作'],
              unexpandedTriggersOmitted: 0,
              scanIncomplete: false,
            };
            parseContract('BrowserSnapshot', next);
          }
          snapshots.push(next);
          if (writeOutcomeUnknown && call.name === 'click') {
            options?.onWritePhase?.('unconfirmed');
            return {
              status: 'failed',
              reasonCode: 'BROWSER_FAILED',
              data: next,
            };
          }
          return { status: 'succeeded', reasonCode: null, data: next };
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
      modelPayloads,
      finishes,
      records,
      uploads,
      executeCalls,
      stopped,
      maxActionsPerCase,
    };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

const typeText = () => ({
  done: false,
  toolCalls: [
    { name: 'type_text', args: { target: target(snapshot(1)), text: 'x' } },
  ],
});

const continuationReport = (overrides = {}) => ({
  reportVersion: 2,
  status: 'blocked',
  blockerType: 'agent',
  blockedStep: 'menus_checked',
  blockerEvidence: '菜单验收未完成',
  unattemptedSteps: ['检查菜单'],
  summary: '菜单步骤未尝试。',
  verified: ['首页可见'],
  gaps: ['菜单未检查'],
  criteria: [
    { criterionId: 'home_visible', result: 'passed', reason: '首页可见' },
    { criterionId: 'menus_checked', result: 'unknown', reason: '尚未尝试' },
  ],
  bug: null,
  ...overrides,
});

test('an inconclusive combination query can resume only with pending frozen steps', () => {
  const outline = ['填写第一个条件', '填写第二个条件', '触发查询', '核对结果'];
  const criteria = [{ id: 'combined', description: '结果同时满足两个条件' }];
  const canResume = (unattemptedSteps) => {
    const report = parseAgentReport(
      {
        reportVersion: 2,
        status: 'inconclusive',
        blockerType: null,
        blockedStep: null,
        blockerEvidence: null,
        summary: '只验证了单条件查询',
        verified: ['第一个条件已回显'],
        gaps: ['第二个字段未填值'],
        criteria: [
          {
            criterionId: 'combined',
            result: 'unknown',
            reason: '组合查询未完成',
          },
        ],
        bug: null,
        unattemptedSteps,
      },
      { outline, criteria },
    );
    assert.ok(report);
    return shouldContinueAgentCase({
      report,
      role: 'executor',
      continuationCount: 0,
      remainingActions: 4,
      remainingRunActions: 8,
      remainingActiveTimeMs: null,
      hardStop: false,
    });
  };
  assert.equal(canResume(outline.slice(1)), true);
  assert.equal(canResume(['另建测试数据']), false);
  assert.equal(canResume([]), false);
});

test('continuation gate requires an explicit pending frozen step and has two bounded attempts', () => {
  const eligible = {
    report: continuationReport(),
    role: 'executor',
    continuationCount: 0,
    remainingActions: 2,
    remainingRunActions: 3,
    remainingActiveTimeMs: CASE_CONTINUATION_MIN_ACTIVE_TIME_MS,
    hardStop: false,
  };
  assert.equal(shouldContinueAgentCase(eligible), true);
  assert.equal(
    shouldContinueAgentCase({ ...eligible, role: 'reproducer' }),
    true,
  );
  assert.equal(MAX_CASE_CONTINUATIONS_PER_CASE, 2);
  assert.equal(
    shouldContinueAgentCase({ ...eligible, continuationCount: 1 }),
    true,
    'one prior continuation still permits the final bounded attempt',
  );
  const safe = {
    caseLimitReached: false,
    repeatedActionStalled: false,
    exploreWriteNoProgress: false,
    cancelled: false,
    authDenied: false,
    browserGone: false,
    environmentBlocked: false,
    hardStopReasonCode: null,
    actionReasonCodes: [],
  };
  for (const [name, change] of [
    ['case action cap', { caseLimitReached: true }],
    ['repeated-action circuit breaker', { repeatedActionStalled: true }],
    ['write-denial no-progress stop', { exploreWriteNoProgress: true }],
    ['cancellation', { cancelled: true }],
    ['login failure', { authDenied: true }],
    ['browser unavailable', { browserGone: true }],
    ['HTTP authorization/server failure', { environmentBlocked: true }],
    ['capture failure', { hardStopReasonCode: 'CAPTURE_FAILED' }],
    [
      'run-wide action budget spent during final observation',
      { hardStopReasonCode: 'BUDGET_EXCEEDED' },
    ],
    [
      'unsettled business write',
      { actionReasonCodes: ['ACTION_OUTCOME_UNKNOWN'] },
    ],
    ['run budget stop', { actionReasonCodes: ['BUDGET_EXCEEDED'] }],
  ])
    assert.equal(
      hasCaseContinuationHardStop({ ...safe, ...change }),
      true,
      name,
    );
  assert.equal(hasCaseContinuationHardStop(safe), false);
  for (const [name, change] of [
    ['no report', { report: null }],
    [
      'no pending steps',
      { report: continuationReport({ unattemptedSteps: [] }) },
    ],
    [
      'environment stop',
      { report: continuationReport({ blockerType: 'environment' }) },
    ],
    ['data stop', { report: continuationReport({ blockerType: 'data' }) }],
    [
      'platform stop',
      { report: continuationReport({ blockerType: 'platform' }) },
    ],
    ['case action budget exhausted', { remainingActions: 0 }],
    [
      'run action budget lacks a step plus the closing screenshot and observation',
      { remainingRunActions: 2 },
    ],
    ['active time insufficient', { remainingActiveTimeMs: 1 }],
    ['hard stop', { hardStop: true }],
    ['continuation cap reached', { continuationCount: 2 }],
  ])
    assert.equal(
      shouldContinueAgentCase({ ...eligible, ...change }),
      false,
      name,
    );
  assert.equal(
    shouldContinueAgentCase({
      ...eligible,
      report: continuationReport({
        status: 'passed',
        blockerType: null,
        blockedStep: null,
        blockerEvidence: null,
        criteria: [
          { criterionId: 'home_visible', result: 'passed', reason: 'ok' },
          { criterionId: 'menus_checked', result: 'passed', reason: 'ok' },
        ],
      }),
    }),
    true,
    'a reported done state does not override a pending frozen step',
  );
});

const clickReadOnly = (current) => ({
  done: false,
  toolCalls: [{ name: 'click', args: { target: target(current) } }],
});

test('P73: a pending menu outline step is continued as one safe read-only action', async () => {
  const final = continuationReport({
    status: 'passed',
    blockerType: null,
    blockedStep: null,
    blockerEvidence: null,
    unattemptedSteps: [],
    summary: '菜单已核验。',
    verified: ['首页可见', '菜单可打开'],
    gaps: [],
    criteria: [
      { criterionId: 'home_visible', result: 'passed', reason: '首页可见' },
      {
        criterionId: 'menus_checked',
        result: 'passed',
        reason: '菜单已打开并核对',
      },
    ],
  });
  const result = await runCase({
    allowedActions: 8,
    maxActionsPerCase: 8,
    menuFixture: true,
    decisions: [
      { done: true, toolCalls: [] },
      clickReadOnly,
      { done: true, toolCalls: [] },
    ],
    reports: [continuationReport(), final],
  });
  const reports = result.modelPayloads.filter((payload) =>
    isReportSchema(payload.outputSchema),
  );
  assert.equal(reports.length, 2);
  const [before, after] = reports.map(({ messages }) =>
    JSON.parse(messages.at(-1).content[0].text),
  );
  assert.deepEqual(before.finalObservation.unexpandedDropdownTriggers, [
    '更多操作',
  ]);
  assert.deepEqual(after.finalObservation.unexpandedDropdownTriggers, []);
  assert.deepEqual(
    after.actions.find((action) => action.action === 'click').visibilityChanges
      .appeared,
    ['menuitem 查看详情'],
  );
  assert.equal(result.finishes.length, 1);
  assert.equal(result.finishes[0].result.agentReport.summary, final.summary);
  assert.equal(
    result.executeCalls.filter((name) => name === 'click').length,
    1,
    'the continuation performs one browser click and does not duplicate it',
  );
  assert.deepEqual(result.finishes[0].result.agentContinuation, {
    attempts: 1,
    maxAttempts: MAX_CASE_CONTINUATIONS_PER_CASE,
    reasonCode: 'AGENT_BLOCKED_UNATTEMPTED_STEPS',
    stepsTaken: 1,
    outcome: 'passed',
  });
  const continuationPayload = result.modelPayloads.find((payload) =>
    payload.messages.some((message) =>
      message.content?.some((part) => part.text?.includes('"continuation"')),
    ),
  );
  assert.ok(continuationPayload);
  const continuation = JSON.parse(
    continuationPayload.messages.at(-1).content[0].text,
  ).continuation;
  assert.deepEqual(continuation.unattemptedSteps, ['检查菜单']);
  assert.deepEqual(continuation.observation.unexpandedDropdownTriggers, [
    '更多操作',
  ]);
  const serialized = JSON.stringify(continuationPayload.messages);
  assert.match(serialized, /actionPolicy.*non_submitting/u);
  assert.match(serialized, /writeScope/u);
});

test('P73: unknown writes and exhausted budgets cannot enter continuation', async () => {
  const report = continuationReport();
  const base = {
    report,
    role: 'executor',
    continuationCount: 0,
    remainingActions: 4,
    remainingRunActions: 8,
    remainingActiveTimeMs: CASE_CONTINUATION_MIN_ACTIVE_TIME_MS,
    hardStop: false,
  };
  assert.equal(
    shouldContinueAgentCase({
      ...base,
      hardStop: hasCaseContinuationHardStop({
        caseLimitReached: false,
        repeatedActionStalled: false,
        exploreWriteNoProgress: false,
        cancelled: false,
        authDenied: false,
        browserGone: false,
        environmentBlocked: false,
        hardStopReasonCode: null,
        actionReasonCodes: ['ACTION_OUTCOME_UNKNOWN'],
      }),
    }),
    false,
    'a write with unknown outcome is never followed by a continuation',
  );
  assert.equal(
    shouldContinueAgentCase({ ...base, remainingActions: 0 }),
    false,
    'case budget exhaustion blocks continuation',
  );
  assert.equal(
    shouldContinueAgentCase({ ...base, remainingRunActions: 2 }),
    false,
    'run budget must leave room for continuation closeout',
  );

  const writeResult = await runCase({
    allowedActions: 8,
    maxActionsPerCase: 8,
    actionPolicy: 'approved_workflows',
    writeScope: ['http://fixture.local/'],
    writeOutcomeUnknown: true,
    decisions: [
      {
        done: false,
        toolCalls: [{ name: 'click', args: { target: target(snapshot(1)) } }],
      },
      { done: true, toolCalls: [] },
    ],
    reports: [continuationReport()],
    grant: (call) => ({
      step: { id: randomUUID() },
      ...(call.name === 'click' ? { businessWriteKind: 'save' } : {}),
    }),
  });
  assert.equal(writeResult.finishes.length, 1);
  assert.equal(writeResult.stopped, false);
  assert.equal(writeResult.finishes[0].result.agentContinuation, undefined);
  assert.equal(
    writeResult.modelPayloads.filter((payload) =>
      isReportSchema(payload.outputSchema),
    ).length,
    0,
  );
  assert.equal(
    writeResult.executeCalls.filter((name) => name === 'click').length,
    1,
    'an unknown-outcome write is never re-executed for continuation',
  );
});

test('one continuation reuses the case session and only the final report is committed', async () => {
  const first = continuationReport({
    status: 'passed',
    blockerType: null,
    blockedStep: null,
    blockerEvidence: null,
    criteria: [
      { criterionId: 'home_visible', result: 'passed', reason: '首页可见' },
      { criterionId: 'menus_checked', result: 'passed', reason: '菜单已查看' },
    ],
  });
  const final = continuationReport({
    status: 'passed',
    blockerType: null,
    blockedStep: null,
    blockerEvidence: null,
    unattemptedSteps: [],
    summary: '首页与菜单均已核验。',
    verified: ['首页可见', '菜单可打开'],
    gaps: [],
    criteria: [
      { criterionId: 'home_visible', result: 'passed', reason: '首页可见' },
      {
        criterionId: 'menus_checked',
        result: 'passed',
        reason: '菜单已逐项检查',
      },
    ],
  });
  const result = await runCase({
    allowedActions: 8,
    maxActionsPerCase: 8,
    decisions: [
      {
        done: false,
        toolCalls: [{ name: 'click', args: { target: target(snapshot(1)) } }],
      },
      { done: true, toolCalls: [] },
      typeText(),
      { done: true, toolCalls: [] },
    ],
    grant: (call) => {
      if (call.name === 'click')
        throw Object.assign(new Error('target not found'), {
          code: 'TARGET_NOT_FOUND',
          denial: { role: 'button', name: `菜单\0${'项'.repeat(210)}` },
        });
      return { step: { id: randomUUID() } };
    },
    reservedRunActions: 93,
    reports: [first, final],
  });
  const reports = result.modelPayloads.filter((payload) =>
    isReportSchema(payload.outputSchema),
  );
  assert.equal(reports.length, 2, 'first report is only an eligibility signal');
  assert.equal(result.finishes.length, 1, 'the task is settled once');
  const [denied] = result.finishes[0].result.grantDenials;
  assert.equal(denied.name.length, 200);
  assert.doesNotMatch(denied.name, /\0/);
  assert.equal(denied.targetNotFound.snapshotLag, null);
  assert.equal(denied.targetNotFound.observedLag, 0);
  assert.deepEqual(result.finishes[0].result.targetNotFoundCounts, {
    total: 1,
    neverObserved: 0,
    fromOldSnapshot: 0,
    observationTruncated: 0,
  });
  assert.equal(
    result.uploads.filter((artifact) => artifact.kind === 'screenshot').length,
    2,
    'each report is written from its own screenshot and fresh observation',
  );
  assert.equal(result.finishes[0].result.agentReport.summary, final.summary);
  assert.deepEqual(result.finishes[0].result.agentContinuation, {
    attempts: 1,
    maxAttempts: MAX_CASE_CONTINUATIONS_PER_CASE,
    reasonCode: 'UNATTEMPTED_STEPS',
    stepsTaken: 1,
    outcome: 'passed',
  });
  assert.deepEqual(
    result.finishes[0].results.map((item) => [item.criterionId, item.result]),
    [
      ['home_visible', 'passed'],
      ['menus_checked', 'passed'],
    ],
  );
  const continuationRequest = result.modelPayloads.find((payload) =>
    payload.messages.some((message) =>
      message.content?.some((part) =>
        part.text?.includes('仅在当前浏览器继续核验所列尚未成功完成的步骤'),
      ),
    ),
  );
  assert.ok(
    continuationRequest,
    'the same worker receives a scoped continuation',
  );
  const continuationText = continuationRequest.messages
    .flatMap((message) => message.content ?? [])
    .map((part) => part.text)
    .find((text) => text?.includes('"continuation"'));
  assert.ok(continuationText);
  const continuation = JSON.parse(continuationText).continuation;
  assert.match(
    continuation.instruction,
    /续做只为补完步骤，无需强行给出结论。/u,
  );
  const review = continuationRequest.messages[0].content[0].text;
  assert.match(
    review,
    /user_spec 明确要求的能力.*满足前提、完整核查.*确认缺失就判该项 failed.*观察依据/u,
  );
  assert.match(review, /未尝试或证据不足的验收项仍判 unknown 并写入 gaps/u);
  assert.match(
    review,
    /无已证实问题或明确阻断且有 unknown 时 status=inconclusive、bug=null/u,
  );
  assert.match(continuation.instruction, /只读重读沿用剩余次数/);
  assert.doesNotMatch(continuation.instruction, /入口不存在用 environment/);
  assert.deepEqual(continuation.unattemptedSteps, ['检查菜单']);
  assert.ok(continuation.caseBudget.remainingActions > 0);
  assert.equal(continuation.runActionsRemaining, 3);
  assert.deepEqual(
    continuation.rejectedActions.map((item) => item.reasonCode),
    ['TARGET_NOT_FOUND'],
  );
  assert.match(continuation.rejectedActions[0].recovery, /滚动或展开相关菜单/);
  assert.match(
    continuation.instruction,
    /尚未成功完成的步骤.*写结果未知的动作/,
  );
  const serialized = JSON.stringify(continuationRequest.messages);
  assert.match(serialized, /检查菜单/);
  assert.match(serialized, /remainingActions/);
  assert.match(serialized, /writeScope/);
  assert.match(serialized, /TARGET_NOT_FOUND/);
  assert.match(serialized, /先重新 observe/);
  assert.match(serialized, /滚动或展开相关菜单/);
});

test('a reproducer can use the same bounded continuation path', async () => {
  const final = continuationReport({
    status: 'issue_found',
    blockerType: null,
    blockedStep: null,
    blockerEvidence: null,
    unattemptedSteps: [],
    summary: '问题按冻结步骤再次出现。',
    verified: [],
    gaps: [],
    criteria: [
      { criterionId: 'home_visible', result: 'passed', reason: '首页可见' },
      {
        criterionId: 'menus_checked',
        result: 'failed',
        reason: '问题再次出现',
      },
    ],
    bug: {
      title: '菜单无法打开',
      expected: '展开菜单',
      actual: '点击后没有展开',
      steps: ['打开首页', '点击菜单'],
    },
  });
  const result = await runCase({
    role: 'reproducer',
    allowedActions: 8,
    maxActionsPerCase: 8,
    decisions: [
      { done: true, toolCalls: [] },
      typeText(),
      { done: true, toolCalls: [] },
    ],
    reports: [continuationReport(), final],
  });
  const reportCalls = result.modelPayloads.filter((payload) =>
    isReportSchema(payload.outputSchema),
  );
  assert.equal(reportCalls.length, 2);
  assert.equal(result.finishes[0].result.stage, 'reproduce');
  assert.equal(result.finishes[0].result.agentReport.summary, final.summary);
});

test('finishing a continuation without trying a step is questioned exactly once', async () => {
  const reminder = /续做后还没有执行任何动作/;
  const reminders = (result) =>
    result.modelPayloads
      .filter((payload) => !isReportSchema(payload.outputSchema))
      .map(
        (payload) =>
          payload.messages.filter((message) =>
            message.content?.some((part) => reminder.test(part.text ?? '')),
          ).length,
      );
  const done = { done: true, toolCalls: [] };
  const logged = [];
  const info = console.info;
  console.info = (line) => logged.push(String(line));
  let resumed;
  let refused;
  try {
    resumed = await runCase({
      allowedActions: 8,
      maxActionsPerCase: 8,
      decisions: [done, done, typeText(), done],
      reports: [
        continuationReport(),
        continuationReport({
          status: 'passed',
          blockerType: null,
          blockedStep: null,
          blockerEvidence: null,
          unattemptedSteps: [],
          summary: '菜单步骤已尝试并通过。',
          verified: ['首页可见', '菜单可打开'],
          gaps: [],
          criteria: [
            {
              criterionId: 'home_visible',
              result: 'passed',
              reason: '首页可见',
            },
            {
              criterionId: 'menus_checked',
              result: 'passed',
              reason: '菜单已检查',
            },
          ],
        }),
      ],
    });
    refused = await runCase({
      allowedActions: 8,
      maxActionsPerCase: 8,
      decisions: [done, done, done, done],
      reports: [continuationReport(), continuationReport()],
    });
  } finally {
    console.info = info;
  }
  assert.deepEqual(reminders(resumed), [0, 0, 1, 1]);
  assert.deepEqual(reminders(refused), [0, 0, 1], 'no second reminder');
  for (const result of [resumed, refused])
    assert.equal(
      result.modelPayloads.filter((payload) =>
        isReportSchema(payload.outputSchema),
      ).length,
      2,
      'the reminder itself never costs a report',
    );
  assert.deepEqual(
    logged
      .filter((line) => line.includes('worker.case.continuation_result'))
      .map((line) => JSON.parse(line).stepsTaken),
    [1, 0],
  );
});

test('continuations are allowed twice, remain bounded, and persist the final result', async () => {
  const stillBlocked = continuationReport({
    summary: '首轮续做后仍未完成菜单检查。',
  });
  const final = continuationReport({
    summary: '达到两次续做上限后仍有菜单步骤待核验。',
  });
  const result = await runCase({
    allowedActions: 8,
    maxActionsPerCase: 8,
    decisions: [
      { done: true, toolCalls: [] },
      typeText(),
      { done: true, toolCalls: [] },
      typeText(),
      { done: true, toolCalls: [] },
    ],
    reports: [continuationReport(), stillBlocked, final],
  });
  assert.equal(
    result.modelPayloads.filter((payload) =>
      isReportSchema(payload.outputSchema),
    ).length,
    3,
  );
  assert.equal(result.finishes[0].result.agentReport.summary, final.summary);
  assert.deepEqual(result.finishes[0].result.agentContinuation, {
    attempts: 2,
    maxAttempts: MAX_CASE_CONTINUATIONS_PER_CASE,
    reasonCode: 'AGENT_BLOCKED_UNATTEMPTED_STEPS',
    stepsTaken: 2,
    outcome: 'blocked',
  });
  const continuationPrompts = new Set(
    result.modelPayloads
      .flatMap((payload) => payload.messages)
      .flatMap((message) => message.content ?? [])
      .map((part) => part.text)
      .filter((text) => text?.includes('"continuation"')),
  );
  assert.equal(continuationPrompts.size, 2);
});

test('a blocked fallback keeps the continuation outcome and failure code', async () => {
  const done = { done: true, toolCalls: [] };
  const { finishes } = await runCase({
    allowedActions: 8,
    maxActionsPerCase: 8,
    decisions: [done, typeText(), done],
    reports: [
      continuationReport(),
      continuationReport({ unattemptedSteps: [] }),
    ],
    finishError: new StorageError('VALIDATION_ERROR'),
  });
  assert.equal(finishes.length, 1);
  assert.deepEqual(finishes[0].result.agentContinuation, {
    attempts: 1,
    maxAttempts: 2,
    reasonCode: 'AGENT_BLOCKED_UNATTEMPTED_STEPS',
    stepsTaken: 1,
    outcome: 'blocked',
    resultCode: 'VALIDATION_ERROR',
  });
});

test('confirmed non-agent blockers are reported without a forced continuation', async () => {
  for (const [blockerType, blockerEvidence] of [
    ['environment', '已展开菜单并滚动到底，重新观察后仍没有入口'],
    ['data', '列表为空，没有可用的前置记录'],
    ['platform', '当前授权不允许提交写操作'],
  ]) {
    const report = continuationReport({
      blockerType,
      blockerEvidence,
      summary: blockerEvidence,
      gaps: [blockerEvidence],
    });
    const result = await runCase({
      allowedActions: 8,
      maxActionsPerCase: 8,
      decisions: [{ done: true, toolCalls: [] }],
      report,
    });
    assert.equal(result.finishes.length, 1);
    assert.equal(result.finishes[0].result.agentContinuation, undefined);
    assert.equal(
      result.finishes[0].result.agentReport.blockerEvidence,
      blockerEvidence,
    );
    assert.equal(
      result.finishes[0].result.agentReport.blockerType,
      blockerType,
    );
    assert.equal(
      result.modelPayloads.filter((payload) =>
        isReportSchema(payload.outputSchema),
      ).length,
      1,
    );
  }
});

test('a continuation is skipped when active time or available run action budget is exhausted', async () => {
  for (const options of [
    { activeTimeLimitSeconds: 0.001 },
    { runActionsRemaining: 1 },
    { runActionsRemaining: 100, reservedRunActions: 95 },
    // Entry, screenshot and closing observation are spent; two are left.
    { runActionsRemaining: 5 },
  ]) {
    const result = await runCase({
      allowedActions: 8,
      maxActionsPerCase: 8,
      decisions: [{ done: true, toolCalls: [] }],
      report: continuationReport(),
      ...options,
    });
    assert.equal(result.finishes.length, 1);
    assert.equal(result.finishes[0].result.agentContinuation, undefined);
    assert.equal(result.finishes[0].result.agentReport.blockerType, 'agent');
    assert.equal(
      result.modelPayloads.filter((payload) =>
        isReportSchema(payload.outputSchema),
      ).length,
      1,
    );
  }
});

test('a spent case allowance still produces a report and never stops the session', async () => {
  const { modelPayloads, finishes, records, stopped } = await runCase({
    allowedActions: 2,
    decisions: [
      typeText(),
      typeText(),
      typeText(),
      { done: true, toolCalls: [] },
    ],
    report: {
      reportVersion: 2,
      status: 'blocked',
      blockerType: 'platform',
      blockedStep: 'menus_checked',
      blockerEvidence: 'caseActionLimit 已到上限，平台拒绝后续浏览器动作',
      unattemptedSteps: ['检查菜单'],
      summary: '首页已打开，菜单只检查了一部分就到达动作上限。',
      verified: ['首页正常显示'],
      gaps: ['菜单未全部检查'],
      criteria: [
        {
          criterionId: 'home_visible',
          result: 'passed',
          reason: '首页标题和主体在观察里可见',
        },
        {
          criterionId: 'menus_checked',
          result: 'unknown',
          reason: '动作上限已用完，只检查了部分菜单',
        },
      ],
      bug: null,
    },
  });
  // Two decisions acted, the third was refused with CASE_ACTION_LIMIT; the
  // report call is the last model request.
  const reportPayload = modelPayloads.at(-1);
  assert.equal(isReportSchema(reportPayload.outputSchema), true);
  assert.equal(
    modelPayloads.filter((payload) => isReportSchema(payload.outputSchema))
      .length,
    1,
    'case-action-limit hard stop does not trigger a continuation report',
  );
  const reportInput = JSON.parse(reportPayload.messages[1].content[0].text);
  assert.deepEqual(reportInput.caseBudget, {
    maxActions: 4,
    actionsUsed: 2,
    limitReached: true,
  });
  assert.ok(reportInput.actions.length >= 2);
  assert.equal(
    reportInput.actions.at(-1).reasonCode,
    'CASE_ACTION_LIMIT',
    'the refused action is in the trail',
  );
  // The verdict keeps the evidence-backed criterion and the limit gap.
  const settled = finishes.at(-1);
  assert.equal(settled.result.stage, 'execute');
  assert.deepEqual(settled.result.caseActionLimit, {
    maxActions: 4,
    actionsUsed: 2,
  });
  assert.deepEqual(
    settled.results.map((entry) => [entry.criterionId, entry.result]),
    [
      ['home_visible', 'passed'],
      ['menus_checked', 'unknown'],
    ],
  );
  assert.ok(
    settled.result.agentReport.gaps.some((gap) =>
      gap.includes('本用例动作上限已用完'),
    ),
  );
  // Captures are evidence: the report's screenshot was still taken.
  assert.equal(settled.result.agentReport.status, 'blocked');
  assert.equal(stopped, false, 'the session must not be stopped');
  assert.ok(records.some((record) => record.status === 'succeeded'));
});

test('the observation carries a decreasing remaining action count', async () => {
  const { modelPayloads } = await runCase({
    allowedActions: 2,
    decisions: [typeText(), typeText(), { done: true, toolCalls: [] }],
    report: {
      status: 'passed',
      summary: '完成',
      verified: [],
      gaps: [],
      criteria: [
        { criterionId: 'home_visible', result: 'passed', reason: 'ok' },
        { criterionId: 'menus_checked', result: 'passed', reason: 'ok' },
      ],
      bug: null,
    },
  });
  const observationJson = (payload) => {
    const parts = payload.messages.flatMap((message) => message.content);
    for (let index = parts.length - 1; index >= 0; index -= 1) {
      const text = parts[index].text ?? '';
      if (!text.startsWith('{')) continue;
      try {
        const parsed = JSON.parse(text);
        if (parsed.caseBudget) return parsed;
      } catch {
        /* not the observation JSON */
      }
    }
    return null;
  };
  const budgets = modelPayloads
    .filter((payload) => !isReportSchema(payload.outputSchema))
    .map((payload) => observationJson(payload).caseBudget.remainingActions);
  assert.deepEqual(budgets, [2, 1]);
});

test('a run-level budget stop keeps its old behaviour', async () => {
  const ids = {
    project: randomUUID(),
    run: randomUUID(),
    task: randomUUID(),
    context: randomUUID(),
  };
  const scratch = mkdtempSync(join(tmpdir(), 'localqa-case-budget-'));
  let stopped = false;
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
        targetUrl: 'http://fixture.local/home',
        contextId: ids.context,
        definition: parseContract('CaseDefinition', {
          id: randomUUID(),
          runId: ids.run,
          projectId: ids.project,
          version: 1,
          title: '预算',
          summary: '预算',
          preconditions: [],
          outline: ['打开'],
          criteria: [
            {
              id: 'c1',
              kind: 'semantic',
              description: 'c1',
              sourceKind: 'inferred',
              sourceRef: 'observation:1',
            },
          ],
        }),
        run: {
          projectId: ids.project,
          id: ids.run,
          executionMode: 'smoke',
          effectiveConfig: {
            authProfileVersion: null,
            actionPolicy: 'non_submitting',
            allowedOrigins: ['http://fixture.local'],
            budget: { maxActionsPerCase: 4, maxPages: 2, maxDepth: 1 },
          },
        },
      };
    },
    async requireAnonymousOrInput() {
      return true;
    },
    async model() {
      return { requestResult: 'ok', data: { done: true, toolCalls: [] } };
    },
    async grant() {
      throw new DomainError('BUDGET_EXCEEDED');
    },
    async record() {},
    async upload() {
      throw new Error('unexpected upload');
    },
    async finish() {},
    async stop() {
      stopped = true;
    },
    async heartbeat() {
      return { contextVersion: 1, cancelRequested: false };
    },
  };
  const browser = {
    async createSession() {
      return {
        id: ids.context,
        activePageId: '22222222-2222-4222-8222-222222222222',
        getPageById() {
          return undefined;
        },
        async executeTool() {
          return { status: 'succeeded', reasonCode: null, data: snapshot(1) };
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
    await worker.once();
    assert.equal(stopped, true, 'a run budget stop is unchanged');
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test('the recovery observe being refused still ends in a report, not a stop', async () => {
  const { modelPayloads, finishes, stopped } = await runCase({
    allowedActions: 99,
    decisions: [typeText(), { done: true, toolCalls: [] }],
    report: {
      reportVersion: 2,
      status: 'blocked',
      blockerType: 'platform',
      blockedStep: 'menus_checked',
      blockerEvidence: '平台拒绝恢复观察，返回 CASE_ACTION_LIMIT',
      unattemptedSteps: ['检查菜单'],
      summary: '动作被拒后平台刷新观察也到达上限，用已有证据出结论。',
      verified: [],
      gaps: ['密码框的失败提示没有看到'],
      criteria: [
        { criterionId: 'home_visible', result: 'passed', reason: '首页可见' },
        {
          criterionId: 'menus_checked',
          result: 'unknown',
          reason: '没有继续动作',
        },
      ],
      bug: null,
    },
    grant: (call) => {
      if (call.name === 'navigate' || call.name === 'capture')
        return { step: { id: randomUUID() } };
      // The action itself is stale, and the platform's recovery observation is
      // refused by the case allowance: both are the agent's to handle.
      if (call.name === 'type_text')
        throw Object.assign(new Error('stale'), { code: 'VERSION_CONFLICT' });
      throw Object.assign(new Error('case limit'), {
        code: 'CASE_ACTION_LIMIT',
      });
    },
  });
  assert.equal(isReportSchema(modelPayloads.at(-1).outputSchema), true);
  assert.equal(
    modelPayloads.filter((payload) => isReportSchema(payload.outputSchema))
      .length,
    1,
    'recovery observation refused at the case cap cannot continue',
  );
  const settled = finishes.at(-1);
  assert.deepEqual(settled.result.caseActionLimit, {
    maxActions: 4,
    actionsUsed: 1,
  });
  assert.ok(
    settled.result.agentReport.gaps.some((gap) =>
      gap.includes('本用例动作上限已用完'),
    ),
  );
  assert.equal(stopped, false);
});

const explorerSnapshot = (label) =>
  parseContract('BrowserSnapshot', {
    snapshotId: randomUUID(),
    pageId: '22222222-2222-4222-8222-222222222222',
    frameIds: ['main'],
    displayUrl: `http://fixture.local/${label}`,
    title: label,
    responseStatus: 200,
    capturedAt: '2026-10-17T05:55:00.000Z',
    stateVersion: 1,
    viewport: { width: 1280, height: 720 },
    nodes: [
      {
        nodeId: 'main_node_0',
        frameId: 'main',
        role: 'main',
        name: label,
        text: label,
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

test('an explorer that reaches its page limit ends exploration without stopping the session', async () => {
  const ids = {
    project: randomUUID(),
    run: randomUUID(),
    task: randomUUID(),
    context: randomUUID(),
  };
  const scratch = mkdtempSync(join(tmpdir(), 'localqa-explore-limit-'));
  const finishes = [];
  const modelPayloads = [];
  let stopped = false;
  let round = 0;
  const urls = [
    'http://fixture.local/one',
    'http://fixture.local/two',
    'http://fixture.local/three',
  ];
  const decisions = [
    { done: false, toolCalls: [{ name: 'navigate', args: { url: urls[0] } }] },
    { done: false, toolCalls: [{ name: 'navigate', args: { url: urls[1] } }] },
    { done: true, toolCalls: [] },
  ];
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
        targetUrl: 'http://fixture.local/entry',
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
      const decision = decisions[round] ?? { done: true, toolCalls: [] };
      round += 1;
      return { requestResult: 'ok', data: decision };
    },
    async grant() {
      return { step: { id: randomUUID() } };
    },
    async record() {},
    async upload() {
      throw new Error('unexpected upload');
    },
    async finish(_proof, result) {
      finishes.push(result);
    },
    async stop() {
      stopped = true;
    },
    async heartbeat() {
      return { contextVersion: 1, cancelRequested: false };
    },
  };
  const browser = {
    async createSession() {
      return {
        id: ids.context,
        activePageId: '22222222-2222-4222-8222-222222222222',
        getPageById() {
          return undefined;
        },
        async executeTool(call) {
          const label = call.name === 'navigate' ? call.args.url : 'observe';
          return {
            status: 'succeeded',
            reasonCode: null,
            data: explorerSnapshot(label),
          };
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
    const settled = finishes.at(-1);
    assert.equal(settled.stage, 'explore');
    // Entry + one model navigation: the third navigation is refused.
    assert.equal(settled.pages.length, 2);
    assert.deepEqual(settled.modelActionDenialReasons, {
      EXPLORE_PAGE_LIMIT: 1,
    });
    assert.deepEqual(settled.exploreLimit, {
      pages: 2,
      maxPages: 2,
      maxDepth: 1,
    });
    assert.deepEqual(settled.grantDenials, [
      {
        tool: 'navigate',
        reasonCode: 'EXPLORE_PAGE_LIMIT',
        role: null,
        name: null,
      },
    ]);
    assert.equal(stopped, false, 'the session must not be stopped');
    const guidance = modelPayloads
      .flatMap((payload) => payload.messages.flatMap((m) => m.content))
      .map((part) => part.text ?? '')
      .find((text) => text.includes('探索的页面数或深度已达上限'));
    assert.ok(guidance, 'the explorer is told the page limit was reached');
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test('a failed finish is logged with its code before the blocked report', async (t) => {
  const warn = t.mock.method(console, 'warn');
  const { finishes, stopped } = await runCase({
    allowedActions: 2,
    decisions: [typeText(), { done: true, toolCalls: [] }],
    report: {
      status: 'passed',
      summary: '完成',
      verified: [],
      gaps: [],
      criteria: [
        { criterionId: 'home_visible', result: 'passed', reason: 'ok' },
        { criterionId: 'menus_checked', result: 'passed', reason: 'ok' },
      ],
      bug: null,
    },
    // Simulates the verdict guard rejecting the report shape (23514).
    finishError: new StorageError('VALIDATION_ERROR'),
  });
  assert.equal(finishes.length, 1, 'the blocked report was still written');
  assert.equal(finishes[0].result.agentReport.status, 'blocked');
  assert.equal(stopped, false);
  const logged = warn.mock.calls
    .map((call) => String(call.arguments[0]))
    .find((line) => line.includes('worker.case.blocked'));
  assert.ok(logged, 'the blocked case is logged with its code');
  assert.equal(JSON.parse(logged).code, 'VALIDATION_ERROR');
});

test('recording evidence is uploaded before finish and passed as TaskRecording', async () => {
  const recording = {
    events: [
      { type: 4, data: { href: 'http://fixture.local/home' }, timestamp: 1000 },
      { type: 2, data: { node: { type: 0, childNodes: [] } }, timestamp: 1001 },
    ],
    consoleEntries: [
      {
        at: '2026-10-18T06:53:00.000Z',
        level: 'log',
        source: 'console',
        text: 'console marker',
      },
    ],
    networkEntries: [
      {
        at: '2026-10-18T06:53:00.000Z',
        method: 'GET',
        url: 'http://fixture.local/home',
        resourceType: 'document',
        status: 200,
        failed: false,
        durationMs: 5,
      },
    ],
    status: 'recording',
    error: null,
    notes: [],
    startedAt: '2026-10-18T06:53:00.000Z',
    endedAt: '2026-10-18T06:53:01.000Z',
    viewport: { width: 1280, height: 720 },
  };
  const { finishes, uploads } = await runCase({
    allowedActions: 2,
    decisions: [{ done: true, toolCalls: [] }],
    report: {
      status: 'passed',
      summary: '完成',
      verified: [],
      gaps: [],
      criteria: [
        { criterionId: 'home_visible', result: 'passed', reason: 'ok' },
        { criterionId: 'menus_checked', result: 'passed', reason: 'ok' },
      ],
      bug: null,
    },
    recording,
  });
  assert.deepEqual(
    uploads
      .map((artifact) => artifact.kind)
      .filter((kind) => kind !== 'screenshot')
      .sort(),
    ['console', 'network', 'rrweb'],
  );
  const settled = finishes.at(-1);
  assert.equal(settled.result.taskRecording.status, 'available');
  assert.ok(settled.result.taskRecording.rrwebArtifactId);
  assert.ok(settled.result.taskRecording.consoleArtifactId);
  assert.ok(settled.result.taskRecording.networkArtifactId);
  assert.deepEqual(settled.result.taskRecording.viewport, {
    width: 1280,
    height: 720,
  });
});

test('a recording persistence failure is missing evidence, not a failed task', async () => {
  const { finishes, uploads } = await runCase({
    allowedActions: 2,
    decisions: [{ done: true, toolCalls: [] }],
    report: {
      status: 'passed',
      summary: '完成',
      verified: [],
      gaps: [],
      criteria: [
        { criterionId: 'home_visible', result: 'passed', reason: 'ok' },
        { criterionId: 'menus_checked', result: 'passed', reason: 'ok' },
      ],
      bug: null,
    },
    recordingThrows: true,
  });
  assert.equal(finishes.length, 1);
  assert.equal(finishes[0].result.taskRecording.status, 'missing');
  assert.match(
    finishes[0].result.taskRecording.error,
    /Recording unavailable: recording unavailable/,
  );
  assert.equal(
    uploads.some((artifact) => artifact.kind === 'rrweb'),
    false,
  );
});

test('a recording upload failure keeps the task and marks evidence degraded', async () => {
  const recording = {
    events: [
      { type: 4, data: { href: 'http://fixture.local/' }, timestamp: 1 },
    ],
    consoleEntries: [],
    networkEntries: [],
    status: 'recording',
    error: null,
    notes: [],
    startedAt: '2026-10-18T06:53:00.000Z',
    endedAt: '2026-10-18T06:53:01.000Z',
    viewport: { width: 1280, height: 720 },
  };
  const { finishes } = await runCase({
    allowedActions: 2,
    decisions: [{ done: true, toolCalls: [] }],
    report: {
      status: 'passed',
      summary: '完成',
      verified: [],
      gaps: [],
      criteria: [
        { criterionId: 'home_visible', result: 'passed', reason: 'ok' },
        { criterionId: 'menus_checked', result: 'passed', reason: 'ok' },
      ],
      bug: null,
    },
    recording,
    recordingUploadFails: true,
  });
  assert.equal(finishes.length, 1);
  assert.equal(finishes[0].result.taskRecording.status, 'missing');
  assert.match(
    finishes[0].result.taskRecording.error,
    /rrweb evidence upload failed: recording upload failed/,
  );
});

test('a degraded browser recording is passed through as TaskRecording degraded', async () => {
  const recording = {
    events: [
      { type: 4, data: { href: 'http://fixture.local/' }, timestamp: 1 },
    ],
    consoleEntries: [],
    networkEntries: [],
    status: 'degraded',
    error: 'rrweb recording failed: binding failed',
    notes: ['Console entries were truncated to the latest 2000.'],
    startedAt: '2026-10-18T06:53:00.000Z',
    endedAt: '2026-10-18T06:53:01.000Z',
    viewport: { width: 1280, height: 720 },
  };
  const { finishes } = await runCase({
    allowedActions: 2,
    decisions: [{ done: true, toolCalls: [] }],
    report: {
      status: 'passed',
      summary: '完成',
      verified: [],
      gaps: [],
      criteria: [
        { criterionId: 'home_visible', result: 'passed', reason: 'ok' },
        { criterionId: 'menus_checked', result: 'passed', reason: 'ok' },
      ],
      bug: null,
    },
    recording,
  });
  const taskRecording = finishes.at(-1).result.taskRecording;
  assert.equal(taskRecording.status, 'degraded');
  assert.match(taskRecording.error, /binding failed/);
  assert.match(taskRecording.error, /truncated to the latest 2000/);
});
